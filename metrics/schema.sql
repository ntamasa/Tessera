-- Tables and views of the metrics database. Safe to run again: `load` runs it every time.
-- Every primary key comes from a globally unique id, so the rows of several machines fit in one database.

create table if not exists runs (
  id text primary key,              -- agent:<agent id> or main:<session id>
  machine text not null,
  "user" text not null,             -- a pseudonym, never a name or email
  project text not null,
  session_id text not null,
  agent_type text not null,         -- main = the orchestrating session
  model text,
  epic text, story text,
  pr int, head text,                -- reviewers only
  caller text,                      -- spec-triage | review-triage, for tickets and specs fixed in a loop
  started_at timestamptz not null,
  ended_at timestamptz,             -- null while it runs
  result text                       -- RUNNING, then DONE | BLOCKED | PASS | CHANGES | OK | GAPS | FINISHED | UNFINISHED (no report) | INTERRUPTED
);
create table if not exists commands (
  id text primary key,
  run_id text not null references runs on delete cascade,
  kind text not null,               -- unit e2e build docker install jira github git wait other | relay_wait user_question
  started_at timestamptz not null,
  ended_at timestamptz,             -- null: ran in the background, its end is unknown
  background boolean not null, failed boolean not null
);
create table if not exists blockers (
  id text primary key,
  run_id text not null references runs on delete cascade,
  subtasks text[] not null,
  trigger text not null,
  triage_class text,                -- A | B | C, null if unknown
  cause text                        -- only a correction by hand: blocker_causes works it out from the trigger
);
alter table blockers add column if not exists cause text;
create table if not exists ticket_checks (
  id text primary key,
  run_id text not null references runs on delete cascade, -- the ticket-writer that published
  rounds int not null,
  gaps int not null, fixed int not null, dismissed int not null, unverified int not null,
  failed boolean not null           -- the check failed, and the user approved publishing without it
);
create table if not exists findings (
  id text primary key,
  run_id text not null references runs on delete cascade,
  pr int, reviewer text not null,
  kind text not null,               -- rule | judgement
  thread text,
  decision text                     -- fixed | dismissed | kept | repeat, null while open
);
create index if not exists commands_run on commands (run_id);

drop view if exists story_metrics, epic_metrics, command_metrics, blocker_metrics, finding_metrics, ticket_gap_metrics, ticket_check_metrics, blocker_causes, spans, review_rounds;

create or replace function minutes(r tstzmultirange) returns numeric language sql immutable as
$$ select coalesce(round(sum(extract(epoch from upper(x) - lower(x)))::numeric / 60, 1), 0) from unnest(r) x $$;

-- The time a run really worked: without the time an agent waited for the answer to a question.
create view spans as
select r.id, r.project, r.agent_type, r.story, r.pr, r.started_at, r.ended_at,
  coalesce(r.epic, case when r.story is not null then max(r.epic) over (partition by r.project, r.story) end) as epic, -- a story can start before its epic branch is checked out
  tstzmultirange(tstzrange(r.started_at, greatest(r.ended_at, r.started_at)))
  - coalesce((select range_agg(tstzrange(c.started_at, c.ended_at)) from commands c where c.run_id = r.id and c.kind = 'relay_wait' and c.ended_at >= c.started_at), '{}') as busy
from runs r;

-- A round is one reviewed head commit of a PR, however many reviewers ran on it.
create view review_rounds as
select project, pr, story, head, dense_rank() over (partition by project, pr order by min(started_at)) as round, min(started_at) as started_at
from runs where pr is not null and head is not null group by project, pr, story, head;

-- Per story. Overlapping agents count once: every phase is a union of time ranges, not a sum.
create view story_metrics as
with s as (
  select project, story, max(epic) as epic, min(started_at) as started_at, max(ended_at) as ended_at,
    range_agg(busy) as busy,
    range_agg(busy) filter (where agent_type = 'implementer') as build,
    range_agg(busy) filter (where agent_type in ('ticket-writer', 'ticket-checker')) as tickets,
    range_agg(busy) filter (where agent_type = 'spec-writer') as spec,
    range_agg(busy) filter (where agent_type like 'reviewer-%') as review,
    count(*) filter (where agent_type = 'implementer') as implementer_runs
  from spans where story is not null and agent_type <> 'main' group by project, story)
select project, epic, story, started_at, ended_at,
  round(extract(epoch from ended_at - started_at)::numeric / 60, 1) as lead_min,
  minutes(busy) as agents_min, minutes(build) as build_min, minutes(tickets) as tickets_min, minutes(spec) as spec_min, minutes(review) as review_min,
  implementer_runs,
  (select count(*) from blockers b join runs r on r.id = b.run_id where r.project = s.project and r.story = s.story) as blockers,
  (select count(distinct (v.pr, v.head)) from review_rounds v where v.project = s.project and v.story = s.story) as review_rounds
from s;

-- Per epic. rework_pct: of the build, ticket and spec time, how much came after the story's first review.
-- parallelism: implementer time per minute in which at least one implementer worked (1 = one at a time).
create view epic_metrics as
with first_review as (select project, story, min(started_at) as at from runs where pr is not null group by project, story),
work as (
  select s.*, minutes(s.busy) as min, coalesce(s.started_at > f.at, false) as rework
  from spans s left join first_review f using (project, story)
  where s.epic is not null and s.agent_type in ('implementer', 'ticket-writer', 'ticket-checker', 'spec-writer'))
select project, epic, count(distinct story) as stories, sum(min) as work_min,
  round(100 * sum(min) filter (where rework) / nullif(sum(min), 0), 1) as rework_pct,
  round(sum(min) filter (where agent_type = 'implementer') / nullif(minutes(range_agg(busy) filter (where agent_type = 'implementer')), 0), 2) as parallelism
from work group by project, epic;

-- Where the agents' time goes. Parallel calls of one run count once.
create view command_metrics as
with r as (select project, agent_type, count(*) as runs, sum(minutes(busy)) as run_min from spans group by project, agent_type),
per_run as (
  select r.project, r.agent_type, c.kind, count(*) as calls, count(*) filter (where c.failed) as failed,
    minutes(range_agg(tstzrange(c.started_at, c.ended_at)) filter (where c.ended_at >= c.started_at)) as min
  from commands c join runs r on r.id = c.run_id group by r.project, r.agent_type, c.kind, c.run_id)
select p.project, p.agent_type, p.kind, sum(p.calls) as calls, sum(p.failed) as failed, sum(p.min) as min, r.runs, r.run_min
from per_run p join r using (project, agent_type) group by p.project, p.agent_type, p.kind, r.runs, r.run_min;

-- Why an implementer stopped. ticket_gap: the ticket lacked or contradicted something. A test that looks wrong can be
-- the ticket's fault or the implementer's, so it stays `other` until someone sets blockers.cause.
create view blocker_causes as
select b.id, b.run_id, b.trigger, b.triage_class, r.project, r.epic, r.story, r.started_at, r.ended_at,
  coalesce(b.cause, case
    when b.trigger in ('missing_detail', 'contradiction', 'uncovered_behavior', 'out_of_scope') then 'ticket_gap'
    when b.trigger = 'own_test' then 'own_test'
    when b.trigger = 'red_after_3' then 'runtime_only'
    when b.trigger = 'machine' then 'environment'
    else 'other' end) as cause
from blockers b join spans r on r.id = b.run_id;

create view blocker_metrics as
select project, epic, cause, trigger, triage_class, count(*) as blockers, count(distinct story) as stories
from blocker_causes group by project, epic, cause, trigger, triage_class;

-- Does the ticket check help? Stories whose tickets were checked before their first build, against the others.
create view ticket_gap_metrics as
with s as (
  select project, story, max(epic) as epic, min(started_at) as first_build
  from spans where agent_type = 'implementer' and story is not null group by project, story),
c as (
  select s.project, s.story,
    exists (select from ticket_checks k join runs r on r.id = k.run_id where not k.failed and r.project = s.project and r.epic = s.epic and r.started_at < s.first_build) as checked,
    (select count(*) from blocker_causes b where b.project = s.project and b.story = s.story) as blockers,
    (select count(*) from blocker_causes b where b.project = s.project and b.story = s.story and b.cause = 'ticket_gap') as gaps
  from s)
select project, checked, count(*) as stories, sum(blockers) as blockers, sum(gaps) as ticket_gaps, round(sum(gaps) / count(*), 2) as gaps_per_story
from c group by project, checked;

-- What the check finds and costs, next to the loops that ticket gaps still cost.
-- gap_loop_min: from an implementer stopping on a ticket gap to the story's next implementer.
create view ticket_check_metrics as
with k as (
  select r.project, r.epic, count(*) as checks, sum(k.rounds) as rounds, sum(k.gaps) as gaps, sum(k.fixed) as fixed, sum(k.dismissed) as dismissed,
    sum(k.unverified) as unverified, count(*) filter (where k.failed) as failed
  from ticket_checks k join spans r on r.id = k.run_id group by r.project, r.epic),
t as (select project, epic, sum(minutes(busy)) as min from spans where agent_type = 'ticket-checker' group by project, epic),
g as (
  select b.project, b.epic, sum(extract(epoch from n.next - b.ended_at)) / 60 as min
  from (select distinct run_id, project, epic, story, ended_at from blocker_causes where cause = 'ticket_gap') b
  cross join lateral (select min(started_at) as next from runs r where r.agent_type = 'implementer' and r.project = b.project and r.story = b.story and r.started_at >= b.ended_at) n
  group by b.project, b.epic),
e as (select project, epic from k union select project, epic from t union select project, epic from g)
select e.project, e.epic, coalesce(k.checks, 0) as checks, k.rounds, k.gaps, k.fixed, k.dismissed, k.unverified, k.failed,
  round(100.0 * k.dismissed / nullif(k.gaps, 0), 1) as dismissed_pct, coalesce(t.min, 0) as checker_min, round(coalesce(g.min, 0), 1) as gap_loop_min
from e
left join k on k.project = e.project and k.epic is not distinct from e.epic
left join t on t.project = e.project and t.epic is not distinct from e.epic
left join g on g.project = e.project and g.epic is not distinct from e.epic;

create view finding_metrics as
select r.project, f.pr, v.round, f.reviewer, f.kind, coalesce(f.decision, 'open') as decision, count(*) as findings
from findings f join runs r on r.id = f.run_id left join review_rounds v on v.project = r.project and v.pr = r.pr and v.head = r.head and v.story is not distinct from r.story
group by r.project, f.pr, v.round, f.reviewer, f.kind, coalesce(f.decision, 'open');
