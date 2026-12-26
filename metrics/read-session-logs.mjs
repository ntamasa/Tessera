// Turns Claude Code session logs into metric rows. Reads only: never writes to the logs.
// Only numbers, ids and categories leave this file: no prompt, code, command text or tool output.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

export const FACTORY_AGENTS = new Set(["implementer", "ticket-writer", "ticket-checker", "spec-writer", "installer",
  "reviewer-code", "reviewer-spec", "reviewer-tests", "reviewer-security", "reviewer-ui-ux"]);

const KEY = /\b[A-Z][A-Z0-9]+-\d+\b/g;
const keysIn = (s) => [...new Set(String(s || "").match(KEY) || [])];
const field = (text, name) => (String(text || "").match(new RegExp(`(?:^|\\s)${name}:[ \\t]*(.+)`, "m")) || [])[1]?.trim() || "";
const blocks = (x) => (Array.isArray(x.message?.content) ? x.message.content : []);
const textOf = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => b.text || "").join("\n") : "");
const later = (a, b) => (!a || b > a ? b : a);
const model = (m) => (/^[\w.:-]{1,60}$/.test(m || "") && m !== "<synthetic>" ? m : null);

// ---------- Commands ----------

// `J=~/.claude/.../jira.mjs; node $J read X` -> the script's name in place of the variable.
const expand = (cmd) => {
  let c = String(cmd || "");
  for (const [, name, path] of c.matchAll(/(?:^|[\s;&(])(\w+)=["']?([^\s;&|"'$()]+\.mjs)["']?/g)) {
    c = c.replace(new RegExp(`"?\\$(?:${name}\\b|\\{${name}\\})"?`, "g"), () => path);
  }
  return c;
};
// Only what the shell would run: heredoc bodies and quoted text don't count.
const runnable = (c) => c
  .replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s*(\n|$|\)))/g, " $3\n")
  .replace(/\b(bash|sh|zsh)\s+-l?c\s+(['"])([\s\S]*?)\2/g, "; $3 ;")
  .replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "Q");
const PREFIX = /^(?:(?:\w+=\S*|sudo|env|time|nohup|command|exec|do|then|else|!|\{|timeout(?:\s+-\S+)*\s+\S+)\s+)*/;
const PM = "(?:npm|pnpm|yarn|bun)\\s+(?:.*\\s)?";
const END = "(?=[\\s:]|$)";
// A command line gets the first kind that any of its parts matches, so the slow part wins.
const KINDS = [
  ["e2e", new RegExp(`^(?:(?:npx|bunx)\\s+(?:-\\S+\\s+)*)?(?:playwright\\s+test|cypress\\s+run)${END}|^${PM}(?:run\\s+)?(?:test:)?e2e${END}`)],
  ["unit", new RegExp(`^(?:(?:npx|bunx)\\s+(?:-\\S+\\s+)*)?(?:vitest|jest|pytest|ng\\s+test)${END}|^${PM}(?:run\\s+)?(?:test|t)${END}|^(?:\\S*/)?(?:gradlew?|mvnw?)\\s.*(?:test|verify|check)${END}|^(?:dotnet|cargo|go)\\s+test${END}`)],
  ["build", new RegExp(`^(?:(?:npx|bunx)\\s+(?:-\\S+\\s+)*)?(?:tsc|ng\\s+build|vite\\s+build)${END}|^${PM}(?:run\\s+)?build${END}|^(?:\\S*/)?(?:gradlew?|mvnw?|make)${END}|^(?:dotnet|cargo|go)\\s+build${END}`)],
  ["docker", /^(?:docker|docker-compose|podman)(?=\s|$)/],
  ["install", new RegExp(`^${PM}(?:ci|i|install|add)${END}|^pip3?\\s+install${END}`)],
  ["jira", /^node\s+\S*jira\.mjs(?=\s|$)|^node\s+Q\s+(?:read|search|publish|transition)(?=\s|$)/],
  ["github", /^gh\s|^node\s+\S*pr-threads\.mjs(?=\s|$)/],
  ["wait", /^sleep\s/],
  ["git", /^git\s/],
];
export function commandKind(cmd) {
  const parts = runnable(expand(cmd)).split(/&&|\|\||[;|&\n]|\$\(|[()`]/).map((s) => s.trim().replace(PREFIX, ""));
  for (const [kind, re] of KINDS) if (parts.some((p) => re.test(p))) return kind;
  return "other";
}

// ---------- Reports ----------

const TRIGGERS = [
  ["machine", /docker|daemon|not installed|install(?:ing|ation)?\b|environment|setup\/check|suite fails|setup or the/i],
  ["faulty_test", /test\b.*looks? wrong|test-lock|red (?:commit|test).*wrong|locked/i],
  ["red_after_3", /still red|3 (?:honest )?attempts/i],
  ["contradiction", /contradict|conflict|doesn't exist|does not exist|already exists/i],
  ["out_of_scope", /dependency|out of scope/i],
  ["uncovered_behavior", /behaviou?r|don't cover|failure should/i],
  ["missing_detail", /name|path|signature|error|status|message|seam|mock|setup|isn't in the tickets|not in (?:the )?tickets/i],
];
const triggerOf = (t) => (TRIGGERS.find(([, re]) => re.test(t)) || ["other"])[0];

export function parseImplementerReport(report) {
  const status = (field(report, "status").match(/DONE|BLOCKED/) || [null])[0];
  const blockers = [];
  if (status === "BLOCKED") {
    const body = report.slice(Math.max(0, report.search(/^blockers:/m)));
    for (const part of body.split(/^\s*\d+\.\s+(?=subtasks?:)/m).slice(1)) {
      blockers.push({ subtasks: keysIn(field(part, "subtasks?")), trigger: triggerOf(field(part, "trigger")) });
    }
  }
  return { status, blockers };
}

export function parseReviewReport(report) {
  const findings = [];
  for (const part of String(report || "").split(/^\s*\d+\.\s+(?=\[(?:rule|judgement)\])/m).slice(1)) {
    findings.push({ kind: part.match(/^\[(\w+)\]/)[1], thread: (field(part, "thread").match(/t:(\d+)/) || [])[1] || null });
  }
  return { verdict: (field(report, "verdict").match(/PASS|CHANGES/) || [null])[0], findings };
}

// `pr-threads.mjs reply <pr> t:<id>`, or t:$id inside `for id in 1 2 3; do`.
export function parseDecisions(command) {
  const cmd = expand(command);
  const out = [];
  for (const m of cmd.matchAll(/pr-threads\.mjs["']?\s+reply\s+(\d+)\s+["']?t:(\$\{?(\w+)\}?|\d+)["']?([^\n;|]*)/g)) {
    const flags = m[4].split("<<")[0];
    const decision = (flags.match(/--decision\s+(\w+)/) || [])[1] || (/--resolve\b/.test(flags) ? "fixed" : null);
    if (!["dismissed", "kept", "repeat", "fixed"].includes(decision)) continue;
    const ids = m[3]
      ? (cmd.slice(0, m.index).match(new RegExp(`for\\s+${m[3]}\\s+in\\s+([\\d\\s]+)`, "g")) || []).slice(-1).join("").match(/\d{4,}/g) || []
      : [m[2]];
    for (const thread of ids) out.push({ pr: Number(m[1]), thread, decision });
  }
  return out;
}

// The class (A, B or C) spec-triage gave a blocker, from the text it passed on. Never guessed: null if unclear.
export function triageClass(text, subtasks) {
  const t = String(text || "");
  for (const k of subtasks) {
    const m = t.match(new RegExp(`\\b${k}\\b[^\\n.]{0,60}?\\bclass ([ABC])\\b`));
    if (m) return m[1];
  }
  const all = new Set([...t.matchAll(/\bclass ([ABC])\b/g)].map((m) => m[1]));
  return all.size === 1 && subtasks.some((k) => t.includes(k)) ? [...all][0] : null;
}

// ---------- Logs ----------

function readLog(path) {
  const out = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* a line cut off by a crash */ }
  }
  return out;
}

function loadSession(dir, file) {
  const id = basename(file, ".jsonl");
  const sub = join(dir, id, "subagents");
  const agents = [];
  for (const f of existsSync(sub) ? readdirSync(sub).filter((f) => f.endsWith(".meta.json")) : []) {
    const log = join(sub, f.replace(/\.meta\.json$/, ".jsonl"));
    let meta;
    try { meta = JSON.parse(readFileSync(join(sub, f), "utf8")); } catch { continue; }
    if (FACTORY_AGENTS.has(meta.agentType) && existsSync(log)) agents.push({ id: f.replace(/^agent-|\.meta\.json$/g, ""), meta, log });
  }
  return { id, path: join(dir, file), agents };
}

const projectOf = (records) => {
  const cwd = records.find((x) => x.cwd)?.cwd || "";
  return basename(cwd.replace(/\\/g, "/").replace(/\/\.claude\/worktrees\/.*$/, "")) || "unknown";
};
const containerOf = (records) => {
  for (const x of records) {
    const m = String(x.gitBranch || "").match(/^(?:epic|bug)\/([A-Z][A-Z0-9]+-\d+)/);
    if (m) return m[1];
  }
  return null;
};

// Tokens, model, end time, tool calls and waits of one log.
function measure(records, runId) {
  const usage = new Map();
  const calls = new Map();
  const commands = [];
  const background = new Map();
  let end = null, mod = null, handback = null, report = "";
  for (const x of records) {
    const ts = x.timestamp;
    if (!ts || (x.type !== "assistant" && x.type !== "user")) continue;
    // A message to an agent that had already answered: it was waiting for that answer.
    if (handback && x.type === "user" && typeof x.message?.content === "string" && !x.message.content.startsWith("<system-reminder>")) {
      commands.push({ id: `${runId}:wait:${handback}`, kind: "relay_wait", started_at: handback, ended_at: ts, background: false, failed: false });
      handback = null;
    }
    end = later(end, ts);
    if (x.type === "assistant") {
      const m = x.message;
      mod = model(m.model) || mod;
      if (m.usage) usage.set(m.id || x.uuid, m.usage); // one message is logged in several records with the same usage
      for (const b of blocks(x)) {
        if (b.type === "text" && !handback) report = b.text;
        if (b.type !== "tool_use") continue;
        if (b.name === "SubagentHandback") { report = String(b.input?.message || ""); handback = ts; }
        else if (b.name === "Bash" || b.name === "PowerShell") calls.set(b.id, { kind: commandKind(b.input?.command), ts, bg: !!b.input?.run_in_background });
        else if (b.name === "AskUserQuestion") calls.set(b.id, { kind: "user_question", ts, bg: false });
      }
    } else {
      for (const b of blocks(x)) {
        const c = b.type === "tool_result" && calls.get(b.tool_use_id);
        if (!c) continue;
        const row = { id: b.tool_use_id, kind: c.kind, started_at: c.ts, ended_at: ts, background: c.bg, failed: !!b.is_error };
        commands.push(row);
        calls.delete(b.tool_use_id);
        const bg = textOf(b.content).match(/running in background with ID: (\w+)/);
        if (bg) { row.background = true; background.set(bg[1], row); }
      }
      const done = textOf(x.message?.content).match(/<task-id>(\w+)<\/task-id>/);
      const row = done && background.get(done[1]);
      if (row) { row.ended_at = ts; background.delete(done[1]); }
    }
  }
  // Started in the background and its end was never logged: the length is unknown.
  for (const row of background.values()) row.ended_at = null;
  const sum = (k) => [...usage.values()].reduce((a, u) => a + (u[k] || 0), 0);
  return {
    end, model: mod, report, commands,
    tokens: { input_tokens: sum("input_tokens"), output_tokens: sum("output_tokens"), cache_read_tokens: sum("cache_read_input_tokens"), cache_write_tokens: sum("cache_creation_input_tokens") },
  };
}

/**
 * Rows per original session of one project folder.
 * @param dir       a folder under ~/.claude/projects
 * @param who       { machine, user }
 * @param options.since     leave out runs that ended before this time
 * @param options.endedAt   (session id) => end of its main run in an earlier reading, for sessions whose log is gone
 * @returns Map<session id, { project, rows: object[] }>
 */
export function readProjectLogs(dir, who, { since = "", endedAt = () => null } = {}) {
  const sessions = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => loadSession(dir, f));
  const factory = [];
  for (const s of sessions) {
    if (!s.agents.length) continue; // not a factory session: nothing of it is read
    s.records = readLog(s.path);
    s.parents = s.records.filter((x) => x.type === "derived-from").flatMap((x) => (x.sessions || []).map((p) => p.id)).filter((p) => p && p !== s.id);
    s.first = s.records.find((x) => x.timestamp)?.timestamp || "";
    factory.push(s);
  }
  // A continued session starts with a copy of the old one: the original goes first, the copy keeps only what's new.
  factory.sort((a, b) => a.parents.includes(b.id) - b.parents.includes(a.id) || a.parents.length - b.parents.length || (a.first < b.first ? -1 : 1));

  const seen = new Set(), seenAgents = new Set(), seenCalls = new Set();
  const runs = [], commands = [], decisions = [], notes = [], agentCalls = new Map();
  const present = new Set(factory.map((s) => s.id));

  for (const s of factory) {
    const cutoff = s.parents.filter((p) => !present.has(p)).map((p) => endedAt(p)).filter(Boolean).sort().pop() || "";
    const own = s.records.filter((x) => !(x.uuid && seen.has(x.uuid)) && !(x.timestamp && x.timestamp <= cutoff));
    s.records.forEach((x) => x.uuid && seen.add(x.uuid));
    s.project = projectOf(s.records);
    for (const x of s.records) {
      if (x.type !== "assistant") continue;
      for (const b of blocks(x)) {
        if (b.type === "tool_use" && b.name === "Agent" && !agentCalls.has(b.id)) {
          agentCalls.set(b.id, x.timestamp);
          if (/\bspec-triage\b/.test(b.input?.prompt || "")) notes.push({ ts: x.timestamp, text: b.input.prompt });
        }
        if (b.type === "text" && /\bclass [ABC]\b/.test(b.text)) notes.push({ ts: x.timestamp, text: b.text });
        if (b.type === "tool_use" && (b.name === "Bash" || b.name === "PowerShell")) {
          for (const d of parseDecisions(b.input?.command || "")) decisions.push({ ...d, ts: x.timestamp, project: s.project });
        }
      }
    }
    const talk = own.filter((x) => x.timestamp && (x.type === "assistant" || x.type === "user"));
    if (talk.length) {
      const id = `main:${s.id}`;
      const m = measure(own, id);
      runs.push({ id, session_id: s.id, project: s.project, agent_type: "main", model: m.model, epic: containerOf(own), story: null, pr: null, head: null, caller: null, started_at: talk[0].timestamp, ended_at: m.end, ...m.tokens, result: null });
      for (const c of m.commands) if (!seenCalls.has(c.id)) { seenCalls.add(c.id); commands.push({ ...c, run_id: id }); }
    }
  }

  for (const s of factory) {
    for (const a of s.agents) {
      if (seenAgents.has(a.id)) continue;
      seenAgents.add(a.id);
      const records = readLog(a.log);
      const id = `agent:${a.id}`;
      const m = measure(records, id);
      const prompt = records.find((x) => x.type === "user" && typeof x.message?.content === "string");
      if (!m.end || !prompt) continue;
      const text = prompt.message.content;
      const type = a.meta.agentType;
      const run = {
        id, session_id: records.find((x) => x.sessionId)?.sessionId || s.id, project: s.project, agent_type: type, model: m.model || model(a.meta.model),
        epic: containerOf(records), story: null, pr: null, head: null, caller: null,
        // The log's first records can carry the parent session's start: the Agent call is the real start.
        started_at: agentCalls.get(a.meta.toolUseId) || prompt.timestamp, ended_at: m.end, ...m.tokens,
        result: m.report && a.meta.finished ? "FINISHED" : "UNFINISHED",
      };
      const extra = { text, subtasks: [], blockers: [], findings: [] };
      if (type === "implementer") {
        run.story = keysIn(field(text, "story"))[0] || null;
        extra.subtasks = keysIn(field(text, "subtasks"));
        const r = parseImplementerReport(m.report);
        run.result = r.status || "UNFINISHED";
        extra.blockers = r.blockers;
      } else if (type.startsWith("reviewer-")) {
        const key = keysIn(field(text, "key"))[0] || null;
        if (field(text, "kind").startsWith("final") && key === run.epic) run.story = null; else run.story = key;
        run.pr = Number((field(text, "pr").match(/#?(\d+)/) || [])[1]) || null;
        run.head = (field(text, "head").match(/^[0-9a-f]{7,40}/) || [null])[0];
        const r = parseReviewReport(m.report);
        run.result = r.verdict || "UNFINISHED";
        extra.findings = r.findings;
      } else {
        run.caller = (text.match(/\b(spec-triage|review-triage)\b/) || [])[1] || null;
      }
      runs.push(Object.assign(run, { extra }));
      for (const c of m.commands) if (!seenCalls.has(c.id)) { seenCalls.add(c.id); commands.push({ ...c, run_id: id }); }
    }
  }

  // The planning agents get no story in their input: find it by the keys they were given.
  const storyOf = new Map();
  for (const r of runs) if (r.agent_type === "implementer" && r.story) { storyOf.set(r.story, r.story); r.extra.subtasks.forEach((k) => storyOf.set(k, r.story)); }
  for (const r of runs) {
    if (r.agent_type !== "ticket-writer" && r.agent_type !== "spec-writer" && r.agent_type !== "ticket-checker") continue;
    r.story = keysIn(r.extra.text).map((k) => storyOf.get(k)).find(Boolean) || null;
  }

  // The first runs of a story can start before the session is on the epic branch: take the epic from its other runs.
  const epicOf = new Map(runs.filter((r) => r.story && r.epic).map((r) => [r.story, r.epic]));
  for (const r of runs) if (r.story && !r.epic) r.epic = epicOf.get(r.story) || null;

  const out = new Map();
  const put = (r, table, row) => {
    if (!out.has(r.session_id)) out.set(r.session_id, { project: r.project, rows: [] });
    out.get(r.session_id).rows.push({ table, ...row });
  };
  const recent = runs.filter((r) => r.ended_at >= since);
  const byId = new Map(recent.map((r) => [r.id, r]));
  for (const r of recent) {
    const { extra, ...row } = r;
    put(r, "runs", { ...row, ...who });
    if (!extra) continue;
    const next = runs.filter((o) => o.agent_type === "implementer" && o.story === r.story && o.project === r.project && o.started_at > r.ended_at).map((o) => o.started_at).sort()[0] || "9";
    extra.blockers.forEach((b, i) => {
      const classes = notes.filter((n) => n.ts >= r.ended_at && n.ts <= next).map((n) => triageClass(n.text, b.subtasks)).filter(Boolean);
      put(r, "blockers", { id: `${r.id}:b${i + 1}`, run_id: r.id, subtasks: b.subtasks, trigger: b.trigger, triage_class: (b.trigger !== "machine" && classes[0]) || null }); // machine blockers skip triage
    });
    extra.findings.forEach((f, i) => {
      const d = decisions.filter((d) => d.project === r.project && d.pr === r.pr && d.thread === f.thread && d.ts >= r.ended_at).sort((x, y) => (x.ts < y.ts ? -1 : 1))[0];
      put(r, "findings", { id: `${r.id}:f${i + 1}`, run_id: r.id, pr: r.pr, reviewer: r.agent_type.slice("reviewer-".length), kind: f.kind, thread: f.thread, decision: d?.decision || null });
    });
  }
  for (const c of commands) if (byId.has(c.run_id)) put(byId.get(c.run_id), "commands", c);
  return out;
}
