// node --test metrics/metrics.test.mjs                       the hook and the setup, on made-up events
// TESSERA_DB_TEST=1 node --test metrics/metrics.test.mjs     also the database, in a throwaway container (needs Docker, port 5544)

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { commandKind, parseCheckerReport, parseDecisions, parseImplementerReport, parseReviewReport, parseTicketsDone, triageClass } from "./parse.mjs";

const SCRIPT = fileURLToPath(new URL("./metrics.mjs", import.meta.url));
const HOOK = fileURLToPath(new URL("./record.mjs", import.meta.url));

const BLOCKED = `IMPLEMENTER REPORT
status:   BLOCKED
story:    SHOP-2
blockers:
  1. subtasks: SHOP-3
     trigger:  a test from a red commit looks wrong
     question: SECRET question text?
tests: none`;
const CHANGES = `REVIEW REPORT
reviewer: code   pr: #7
verdict:  CHANGES
findings:
  1. [rule] SECRET title
     thread:   t:50001
  2. [judgement] Another
     thread:   t:50002`;

test("command kinds: the slowest part wins, quoted text and heredocs don't count", () => {
  const cases = {
    "cd frontend && npm test 2>&1 | tail -5": "unit", "npx vitest run a.spec.ts": "unit", "./gradlew -p backend spotlessCheck test": "unit",
    "docker compose up -d --build --wait && npx playwright test": "e2e", "E2E_RESET=1 npx playwright test": "e2e",
    "npm run build": "build", "npx tsc --noEmit": "build", "timeout 900 docker compose up -d": "docker", "npm ci": "install",
    "node ~/.claude/skills/jira/scripts/jira.mjs read A-1": "jira", "J=~/x/jira.mjs; node $J read A-1": "jira", "gh pr view 3": "github",
    "sleep 30; cat log": "wait", "git status": "git", 'grep -rn "npx playwright test" README.md': "other",
    'git commit -m "A-1: Run npm test && docker compose up"': "git", "cat > a.md <<'EOF'\nnpm test\nEOF": "other", "": "other",
  };
  for (const [cmd, kind] of Object.entries(cases)) assert.equal(commandKind(cmd), kind, cmd);
});

test("reports, decisions and triage classes", () => {
  assert.deepEqual(parseImplementerReport(BLOCKED), { status: "BLOCKED", blockers: [{ subtasks: ["SHOP-3"], trigger: "faulty_test" }] });
  assert.deepEqual(parseImplementerReport("no report"), { status: null, blockers: [] });
  assert.deepEqual(parseReviewReport(CHANGES), { pr: 7, verdict: "CHANGES", findings: [{ kind: "rule", thread: "50001" }, { kind: "judgement", thread: "50002" }] });
  assert.deepEqual(parseDecisions("for t in 50001 50002; do node x/pr-threads.mjs reply 7 t:$t --resolve </dev/null; done"),
    [{ pr: 7, thread: "50001", decision: "fixed" }, { pr: 7, thread: "50002", decision: "fixed" }]);
  assert.deepEqual(parseDecisions("node x/pr-threads.mjs reply 7 t:50001 --decision dismissed --resolve <<'EOF'\nwhy\nEOF"), [{ pr: 7, thread: "50001", decision: "dismissed" }]);
  assert.equal(triageClass("A-1 (class A), A-2 (class C, not done)", ["A-2"]), "C");
  assert.equal(triageClass("both class C. A-1: do this", ["A-1"]), "C");
  assert.equal(triageClass("A-1 is class A or class C", ["A-9"]), null);
  assert.equal(triageClass("A-1: no class here", ["A-1"]), null);
});

// A project on its epic branch, and a machine that records.
function machine(t, { configured = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "metrics-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }));
  const shop = join(dir, "shop"), home = join(dir, "m");
  mkdirSync(shop); mkdirSync(home);
  execFileSync("git", ["init", "-q", "-b", "epic/SHOP-1-cart", shop]);
  if (configured) writeFileSync(join(home, "config.json"), JSON.stringify({ user: "user-1", machine: "m1" }));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: dir, TESSERA_METRICS_HOME: home, COMPOSE_PROJECT_NAME: "tessera-metrics-none", TESSERA_DB_URL: "" };
  const hook = (event, x = {}, session = "s1") => {
    const r = spawnSync(process.execPath, [HOOK], { encoding: "utf8", env, input: JSON.stringify({ session_id: session, cwd: shop, hook_event_name: event, ...x }) });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""]);
  };
  const agent = (id, type) => ({
    start: () => hook("SubagentStart", { agent_id: id, agent_type: type }),
    // Claude Code reports the Agent call (with the prompt) next to the start.
    given: (prompt, session) => hook("PostToolUse", { tool_name: "Agent", tool_input: { subagent_type: type, prompt }, tool_response: { agentId: id, resolvedModel: "claude-x" } }, session),
    bash: (tool_use_id, command, ms = 1000, x = {}) => hook("PostToolUse", { agent_id: id, agent_type: type, tool_name: "Bash", tool_use_id, tool_input: { command }, duration_ms: ms, ...x }),
    stop: (last_assistant_message) => hook("SubagentStop", { agent_id: id, agent_type: type, model: "claude-x", last_assistant_message }),
  });
  const sessions = join(home, "sessions");
  const text = () => (existsSync(sessions) ? readdirSync(sessions).map((f) => readFileSync(join(sessions, f), "utf8")).join("") : "");
  const get = (id) => Object.assign({}, ...text().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.id === id).map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null))));
  const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env });
  return { dir, sessions, hook, agent, text, get, run };
}

test("a story: every run is stored as it happens, and nothing private", (t) => {
  const { hook, agent, text, get } = machine(t);
  const i1 = agent("i1", "implementer");
  i1.start();
  assert.equal(get("agent:i1").result, "RUNNING", "stored at the start");
  i1.given("story: SHOP-2 (story) \"SECRET\"\nsubtasks: SHOP-3, SHOP-4");
  i1.bash("c1", "npm test -- SECRET", 90000);
  i1.bash("c2", "npx playwright test", 5, { tool_response: { backgroundTaskId: "b1" } });
  i1.stop(BLOCKED);
  const r = get("agent:i1");
  assert.deepEqual([r.project, r.epic, r.story, r.model, r.result, r.user, r.machine], ["shop", "SHOP-1", "SHOP-2", "claude-x", "BLOCKED", "user-1", "m1"]);
  assert.ok(r.ended_at >= r.started_at);
  const c1 = get("c1");
  assert.deepEqual([c1.kind, new Date(c1.ended_at) - new Date(c1.started_at), c1.run_id], ["unit", 90000, "agent:i1"]);
  assert.deepEqual([get("c2").kind, get("c2").background, get("c2").ended_at], ["e2e", true, undefined]);
  assert.deepEqual([get("agent:i1:b1").subtasks, get("agent:i1:b1").trigger], [["SHOP-3"], "faulty_test"]);

  // The ticket-writer asks, waits, goes on. A later session can do the triage.
  const t1 = agent("t1", "ticket-writer");
  t1.given("caller: spec-triage\nchange: SHOP-3 (class C, not done): settle first", "s2");
  t1.start(); t1.stop("SECRET question"); t1.start(); t1.stop("done");
  assert.equal(get("agent:i1:b1").triage_class, "C");
  assert.deepEqual([get("agent:t1").story, get("agent:t1").caller, get("agent:t1").result], ["SHOP-2", "spec-triage", "FINISHED"]);
  assert.equal(text().match(/"relay_wait"/g).length, 1);

  // An agent can stop again after its report: the result stays.
  const i2 = agent("i2", "implementer");
  i2.start(); i2.stop("IMPLEMENTER REPORT\nstatus:   DONE"); i2.start(); i2.stop("Acknowledged.");
  assert.equal(get("agent:i2").result, "DONE");

  // A waiting implementer goes on after the decision: a second blocker doesn't overwrite the first.
  const iw = agent("iw", "implementer");
  iw.start(); iw.stop(BLOCKED); iw.start(); iw.stop(BLOCKED); iw.start(); iw.stop("IMPLEMENTER REPORT\nstatus:   DONE");
  assert.deepEqual([get("agent:iw:b1").trigger, get("agent:iw:w1:b1").trigger, get("agent:iw").result], ["faulty_test", "faulty_test", "DONE"]);

  const r1 = agent("r1", "reviewer-code");
  r1.start(); r1.given("pr: #7 https://x   kind: story   key: SHOP-2\nbase: 1111111   head: abcdef1234"); r1.stop(CHANGES);
  assert.deepEqual([get("agent:r1").pr, get("agent:r1").head, get("agent:r1").story, get("agent:r1").result], [7, "abcdef1234", "SHOP-2", "CHANGES"]);
  hook("PostToolUse", { tool_name: "Bash", tool_use_id: "c9", duration_ms: 10, tool_input: { command: "T=~/x/pr-threads.mjs; for id in 50001; do node $T reply 7 t:$id --resolve; done; node $T reply 7 t:50002 --decision kept --resolve" } });
  assert.deepEqual([get("agent:r1:f1").decision, get("agent:r1:f2").decision, get("agent:r1:f1").reviewer], ["fixed", "kept", "code"]);

  hook("PreToolUse", { tool_name: "AskUserQuestion", tool_use_id: "q1", tool_input: { questions: "SECRET" } });
  hook("PostToolUse", { tool_name: "AskUserQuestion", tool_use_id: "q1", tool_input: { questions: "SECRET" } });
  assert.ok(get("q1").ended_at > get("q1").started_at);
  assert.ok(!/SECRET|npm test|class C|metrics-test/.test(text()), "no prompt, path, command or report text");
});

test("the ticket check: counted on publishing, tied to the new epic, no text stored", (t) => {
  const { agent, text, get } = machine(t);
  const report = "CHECKER REPORT\nverdict: GAPS\nround:   1\nchecked: S1.1\ngaps:\n  1. drafts: S1.1\n     question: SECRET?";
  assert.equal(parseCheckerReport(report).verdict, "GAPS");
  assert.equal(parseTicketsDone("no block"), null);
  assert.equal(parseTicketsDone('```relay\n{ "done": { "key": "SHOP-1", "checker": { "rounds": 0, "failed": false } } }\n```').checker, null);
  assert.equal(parseImplementerReport("status: BLOCKED\nblockers:\n  1. subtasks: SHOP-3\n     trigger: the test-lock hook blocks me, my red test is wrong").blockers[0].trigger, "own_test");
  const w = agent("w1", "ticket-writer"), c = agent("c1", "ticket-checker");
  w.start(); w.given("spec: spec.md\ncaller: spec-triage");
  w.stop('```relay\n{ "request": { "agent": "ticket-checker", "prompt": "SECRET" } }\n```');
  c.start(); c.given("spec: spec.md\ndrafts: S1.1"); c.stop(report);
  w.start();
  w.stop('SECRET\n```relay\n{ "say": "SECRET", "done": { "key": "SHOP-1", "checker": { "rounds": 1, "gaps": 3, "fixed": 2, "dismissed": 1, "unverified": 0, "failed": false } } }\n```');
  assert.deepEqual([get("agent:c1").result, get("agent:c1").epic, get("agent:c1").caller], ["GAPS", "SHOP-1", "spec-triage"]);
  const k = get("agent:w1:check");
  assert.deepEqual([k.table, k.run_id, k.rounds, k.gaps, k.fixed, k.dismissed, k.failed], ["ticket_checks", "agent:w1", 1, 3, 2, 1, false]);
  assert.ok(!/SECRET/.test(text()));
});

test("an interrupted agent keeps its start and its commands", (t) => {
  const { sessions, hook, agent, get } = machine(t);
  const i1 = agent("i1", "implementer");
  i1.start(); i1.bash("c1", "npm test");
  // Power cut: no event at all. The next agent, hours later, closes it.
  const old = new Date(Date.now() - 7 * 3600000);
  utimesSync(join(sessions, "s1.jsonl"), old, old);
  hook("SubagentStart", { agent_id: "i2", agent_type: "implementer" }, "s2");
  assert.deepEqual([get("agent:i1").result, get("agent:i1").ended_at], ["INTERRUPTED", get("c1").ended_at]);
  assert.equal(get("agent:i2").result, "RUNNING");
  hook("SessionEnd", {}, "s2");
  assert.equal(get("agent:i2").result, "INTERRUPTED");
});

test("nothing is recorded outside the factory, or before the setup", (t) => {
  const a = machine(t);
  a.hook("SubagentStart", { agent_id: "e1", agent_type: "Explore" });
  a.hook("PostToolUse", { tool_name: "Bash", tool_use_id: "c1", tool_input: { command: "npm test" }, duration_ms: 5 });
  a.hook("SessionEnd");
  assert.equal(a.text(), "");
  const b = machine(t, { configured: false });
  b.agent("i1", "implementer").start();
  assert.equal(b.text(), "");
});

test("setup adds its hooks once, keeps the other settings, and leaves broken settings alone", (t) => {
  const { dir, run } = machine(t, { configured: false });
  const settings = join(dir, "settings.json");
  // No database to reach here: the setup fails at its last step, after the hooks.
  writeFileSync(join(dir, "m", "db.env"), "TESSERA_DB_URL=postgres://x:y@127.0.0.1:1/none\n");
  assert.match(run(["setup"]).stderr, /choose a pseudonym/);
  assert.match(run(["setup", "--user", "a@b.c"]).stderr, /no name or email/);
  assert.match(run(["check"]).stdout, /^MISSING\t.*--user/);
  writeFileSync(settings, "{ broken");
  run(["setup", "--user", "user-1"]);
  assert.equal(readFileSync(settings, "utf8"), "{ broken");
  const other = { hooks: [{ type: "command", command: "echo bye" }] };
  writeFileSync(settings, JSON.stringify({ theme: "dark", hooks: { Notification: [other], SessionEnd: [other] } }));
  run(["setup"]);
  const once = readFileSync(settings, "utf8");
  run(["setup"]);
  assert.equal(readFileSync(settings, "utf8"), once);
  const s = JSON.parse(once);
  assert.equal(s.theme, "dark");
  assert.deepEqual([s.hooks.Notification, s.hooks.SessionEnd.length, s.hooks.SessionEnd[0]], [[other], 2, other]);
  for (const e of ["SubagentStart", "SubagentStop", "PreToolUse", "PostToolUse", "PostToolUseFailure"]) assert.match(s.hooks[e][0].hooks[0].command, /record\.mjs"$/);
});

const at = (min) => new Date(Date.UTC(2026, 0, 5, 10, 0) + min * 60000).toISOString();

// One story: blocked, ticket fixed (5 minutes waiting for an answer), built, reviewed.
function rows(machine) {
  const run = (id, agent_type, from, to, x = {}) => ({ table: "runs", id: `${machine}:${id}`, machine, user: `user-${machine}`, project: "shop", session_id: machine,
    agent_type, model: "m", epic: "SHOP-1", story: "SHOP-2", pr: null, head: null, caller: null, started_at: at(from), ended_at: at(to), result: "DONE", ...x });
  return [
    run("i1", "implementer", 0, 10, { result: "BLOCKED" }), run("t1", "ticket-writer", 11, 19), run("i2", "implementer", 20, 40),
    run("r1", "reviewer-code", 40, 45, { pr: 7, head: "abcdef1" }), run("r2", "reviewer-spec", 40, 43, { pr: 7, head: "abcdef1" }),
    { table: "commands", id: `${machine}:c1`, run_id: `${machine}:t1`, kind: "relay_wait", started_at: at(13), ended_at: at(18), background: false, failed: false },
    { table: "blockers", id: `${machine}:b1`, run_id: `${machine}:i1`, subtasks: ["SHOP-3"], trigger: "faulty_test", triage_class: "C" },
    { table: "findings", id: `${machine}:f1`, run_id: `${machine}:r1`, pr: 7, reviewer: "code", kind: "rule", thread: "1", decision: "fixed" },
  ];
}

test("loading twice adds nothing, two machines fit together, overlaps count once", { skip: !process.env.TESSERA_DB_TEST && "set TESSERA_DB_TEST=1" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "metrics-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const save = (path, list) => writeFileSync(join(dir, path), list.map((r) => JSON.stringify(r)).join("\n") + "\n");
  mkdirSync(join(dir, "sessions"));
  save("sessions/s1.jsonl", rows("m1")); save("other.jsonl", rows("m2"));
  writeFileSync(join(dir, "db.env"), "TESSERA_DB_PASSWORD=test\nTESSERA_DB_PORT=5544\n");
  const env = { ...process.env, TESSERA_METRICS_HOME: dir, CLAUDE_CONFIG_DIR: dir, COMPOSE_PROJECT_NAME: "tessera-metrics-test", TESSERA_DB_URL: "", TESSERA_DB_PASSWORD: "test", TESSERA_DB_PORT: "5544" };
  const run = (args, extra = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...env, ...extra } });
  const ok = (r) => assert.equal(r.status, 0, r.stderr);
  const compose = (...args) => spawnSync("docker", ["compose", "-f", join(SCRIPT, "..", "compose.yaml"), ...args], { encoding: "utf8", env });
  t.after(() => compose("down", "-v"));
  const sql = (q) => compose("exec", "-T", "db", "psql", "-U", "metrics", "-d", "metrics", "-Atc", q).stdout.trim();

  assert.match(run(["check"]).stdout, /^MISSING\t.*\tauto: .*setup/);
  ok(run(["setup", "--user", "user-1"])); ok(run(["setup"])); ok(run(["load", join(dir, "sessions")]));
  assert.match(run(["check"]).stdout, /^OK\t/);
  assert.equal(sql("select count(*) from runs"), "5");
  assert.equal(sql("select lead_min, agents_min, build_min, tickets_min, review_min, implementer_runs, blockers, review_rounds from story_metrics"), "45.0|38.0|30.0|3.0|5.0|2|1|1");
  assert.equal(sql("select rework_pct, parallelism from epic_metrics"), "|1.00");

  const url = { TESSERA_DB_URL: "postgres://metrics:test@127.0.0.1:5544/metrics" };
  ok(run(["load", join(dir, "other.jsonl")], url));
  assert.equal(sql("select count(*), count(distinct machine) from runs"), "10|2");
  assert.match(run(["report", "stories", "--project", "shop"], url).stdout, /SHOP-2/);

  // Rows that complete each other, also over two loads; a command without its run is left out.
  const live = (list) => { save("sessions/live.jsonl", list); ok(run(["load", join(dir, "sessions", "live.jsonl")])); };
  const start = { table: "runs", id: "agent:x", machine: "m1", user: "u", project: "shop", session_id: "s", agent_type: "implementer", started_at: at(100), result: "RUNNING" };
  live([start, { table: "commands", id: "lost", run_id: "agent:unknown", kind: "git", started_at: at(1), background: false, failed: false }]);
  assert.equal(sql("select result, ended_at is null from runs where id = 'agent:x'"), "RUNNING|t");
  live([start, { table: "runs", id: "agent:x", story: "SHOP-9" }, { table: "runs", id: "agent:x", ended_at: at(110), result: "DONE" }]);
  assert.equal(sql("select result, story from runs where id = 'agent:x'"), "DONE|SHOP-9");
  assert.equal(sql("select epic, build_min from story_metrics where story = 'SHOP-9'"), "|10.0");

  // The ticket check: a checked story next to the one before it, and a cause corrected by hand that a new load keeps.
  const later = (id, agent_type, from, to, x) => ({ ...start, id, agent_type, epic: "SHOP-8", started_at: at(from), ended_at: at(to), result: "DONE", ...x });
  const checked = [later("agent:w", "ticket-writer", 200, 210), later("agent:c", "ticket-checker", 203, 205), later("agent:i", "implementer", 220, 230, { story: "SHOP-20" }), later("agent:j", "implementer", 236, 240, { story: "SHOP-20" }),
    { table: "ticket_checks", id: "agent:w:check", run_id: "agent:w", rounds: 1, gaps: 4, fixed: 3, dismissed: 1, unverified: 0, failed: false },
    { table: "blockers", id: "agent:i:b1", run_id: "agent:i", subtasks: ["SHOP-21"], trigger: "missing_detail" }];
  live(checked);
  assert.equal(sql("select stories, blockers, ticket_gaps, gaps_per_story from ticket_gap_metrics where checked"), "1|1|1|1.00");
  assert.equal(sql("select checks, gaps, dismissed_pct, checker_min, gap_loop_min from ticket_check_metrics where epic = 'SHOP-8'"), "1|4|25.0|2.0|6.0");
  assert.equal(sql("select distinct cause from blocker_metrics where trigger = 'faulty_test'"), "other");
  sql("update blockers set cause = 'ticket_gap' where trigger = 'faulty_test'");
  live(checked);
  assert.equal(sql("select distinct cause from blocker_metrics where trigger = 'faulty_test'"), "ticket_gap");
  assert.match(run(["report", "gaps", "checks"]).stdout, /SHOP-8/);
  compose("stop");
  ok(run(["load"])); // starts a stopped database by itself
  assert.notEqual(run(["report", "--project", "x' or 1=1"]).status, 0);
});
