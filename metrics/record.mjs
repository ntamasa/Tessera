#!/usr/bin/env node
// The metrics hook: Claude Code runs it when an agent starts or ends and after its commands (see HOOKS in metrics.mjs).
// It appends rows to sessions/<session>.jsonl at once, then has metrics.mjs load them in the background. So whatever
// happens to the session, finished work is already stored. Only factory sessions are recorded.
// It never prints and always exits 0: a metrics error can't affect a run. Errors go to record.log.

import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FACTORY_AGENTS, commandKind, field, keysIn, parseCheckerReport, parseDecisions, parseImplementerReport, parseReviewReport, parseTicketsDone, triageClass } from "./parse.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HOME = process.env.TESSERA_METRICS_HOME || join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "tessera-metrics");
const SESSIONS = join(HOME, "sessions");
const SETTLED = new Set(["DONE", "BLOCKED", "PASS", "CHANGES", "OK", "GAPS"]);
const DAY = 86400000;

const now = new Date();
const time = (ms) => new Date(ms).toISOString();
const readRows = (p) => (existsSync(p) ? readFileSync(p, "utf8") : "").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
const append = (path, rows) => { if (rows.length) { mkdirSync(SESSIONS, { recursive: true }); appendFileSync(path, rows.map((r) => JSON.stringify(r) + "\n").join(""), { mode: 0o600 }); } };

// The rows of recent sessions, with the file each is in: a fix, a triage or a decision can come in a later session.
function recent() {
  if (!existsSync(SESSIONS)) return [];
  return readdirSync(SESSIONS).filter((f) => f.endsWith(".jsonl")).map((f) => join(SESSIONS, f))
    .filter((p) => now - statSync(p).mtimeMs < 14 * DAY).flatMap((path) => readRows(path).map((row) => ({ path, row })));
}

function place(cwd) {
  const git = (args) => { try { return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; } };
  // The common git folder is the main checkout's, also from an agent's worktree.
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const root = common ? dirname(common) : String(cwd || "").replace(/\\/g, "/").replace(/\/\.claude\/worktrees\/.*$/, "");
  const branch = common ? git(["-C", root, "branch", "--show-current"]) : "";
  return { project: basename(root) || "unknown", epic: (branch.match(/^(?:epic|bug)\/([A-Z][A-Z0-9]+-\d+)/) || [])[1] || null };
}

/** What an agent's prompt says about its run. */
function assignment(type, prompt, project) {
  if (type === "implementer") return { story: keysIn(field(prompt, "story"))[0] || null, subtasks: keysIn(field(prompt, "subtasks")) };
  if (type.startsWith("reviewer-")) {
    const final = field(prompt, "kind").startsWith("final");
    const key = keysIn(field(prompt, "key"))[0] || null;
    return {
      ...(final && key ? { epic: key } : { story: key }),
      pr: Number((field(prompt, "pr").match(/#?(\d+)/) || [])[1]) || null, head: (field(prompt, "head").match(/^[0-9a-f]{7,40}/) || [null])[0],
    };
  }
  // The planning agents get no story in their input: find it by the keys they were given.
  const storyOf = new Map();
  for (const { row: r } of recent()) {
    if (r.table !== "runs" || !r.story || (r.project && r.project !== project)) continue;
    storyOf.set(r.story, r.story);
    (r.subtasks || []).forEach((k) => storyOf.set(k, r.story));
  }
  return { caller: (prompt.match(/\b(spec-triage|review-triage)\b/) || [])[1] || null, story: keysIn(prompt).map((k) => storyOf.get(k)).find(Boolean) || null };
}

function record(input, config) {
  const { hook_event_name: event, session_id: session, tool_name: tool } = input;
  if (!/^[\w-]+$/.test(session || "")) return false;
  const path = join(SESSIONS, `${session}.jsonl`);
  const type = input.agent_id ? input.agent_type : null;
  const mainId = `main:${session}`;
  const isFactory = existsSync(path) || (type ? FACTORY_AGENTS.has(type) : input.agent_type === "factory")
    || (tool === "Agent" && FACTORY_AGENTS.has(input.tool_input?.subagent_type));
  if (!isFactory || (type && !FACTORY_AGENTS.has(type))) return false;

  const at = now.toISOString();
  const rows = [];
  const base = () => ({ ...config, ...place(input.cwd), session_id: session });
  if (!existsSync(path)) rows.push({ table: "runs", id: mainId, ...base(), agent_type: "main", started_at: at, ended_at: null, result: null });
  const runId = type ? `agent:${input.agent_id}` : mainId;
  let changed = true;

  if (event === "SubagentStart") {
    const own = readRows(path).filter((r) => r.table === "runs" && r.id === runId);
    const stopped = own.map((r) => r.ended_at).filter(Boolean).pop();
    if (!own.some((r) => r.started_at)) rows.push({ table: "runs", id: runId, ...base(), agent_type: type, started_at: at, result: "RUNNING" });
    else {
      // It had answered and got a message: until now it waited.
      rows.push({ table: "runs", id: runId, result: "RUNNING" });
      if (stopped) rows.push({ table: "commands", id: `${runId}:wait:${stopped}`, run_id: runId, kind: "relay_wait", started_at: stopped, ended_at: at, background: false, failed: false });
    }
  } else if (event === "SubagentStop") {
    const report = String(input.last_assistant_message || "");
    const before = readRows(path).filter((r) => r.table === "runs" && r.id === runId && SETTLED.has(r.result)).pop()?.result;
    let result = "FINISHED";
    if (type === "implementer") {
      const r = parseImplementerReport(report);
      result = r.status || before || "UNFINISHED"; // an agent can stop again after its report
      // A waiting implementer goes on after the decision and can be blocked again: the first report's blockers stay.
      const waits = readRows(path).filter((c) => c.run_id === runId && c.kind === "relay_wait").length;
      r.blockers.forEach((b, i) => rows.push({ table: "blockers", id: `${runId}:${waits ? `w${waits}:` : ""}b${i + 1}`, run_id: runId, subtasks: b.subtasks, trigger: b.trigger }));
    } else if (type.startsWith("reviewer-")) {
      const r = parseReviewReport(report);
      result = r.verdict || before || "UNFINISHED";
      r.findings.forEach((f, i) => rows.push({ table: "findings", id: `${runId}:f${i + 1}`, run_id: runId, pr: r.pr, reviewer: type.slice("reviewer-".length), kind: f.kind, thread: f.thread }));
    } else if (type === "ticket-checker") {
      result = parseCheckerReport(report).verdict || before || "UNFINISHED";
    } else if (type === "ticket-writer") {
      const done = parseTicketsDone(report);
      if (done) {
        // A first publish starts before the epic exists: the writer and its checkers get it now.
        const merged = new Map();
        for (const r of readRows(path)) if (r.table === "runs") merged.set(r.id, { ...merged.get(r.id), ...Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null)) });
        const own = merged.get(runId) || {};
        const epic = own.epic || done.key;
        if (!own.epic && epic) rows.push({ table: "runs", id: runId, epic });
        for (const r of merged.values()) {
          if (r.agent_type === "ticket-checker" && r.started_at >= own.started_at) rows.push({ table: "runs", id: r.id, epic: r.epic || epic, story: r.story || own.story || null, caller: own.caller || null });
        }
        if (done.checker) rows.push({ table: "ticket_checks", id: `${runId}:check`, run_id: runId, ...done.checker });
      }
    }
    rows.push({ table: "runs", id: runId, model: input.model || null, ended_at: at, result }, { table: "runs", id: mainId, ended_at: at });
  } else if (tool === "Agent") {
    const id = input.tool_response?.agentId;
    const agent = input.tool_input?.subagent_type;
    if (!id || !FACTORY_AGENTS.has(agent)) return false;
    const prompt = String(input.tool_input.prompt || "");
    const { project } = place(input.cwd);
    rows.push({ table: "runs", id: `agent:${id}`, model: input.tool_response.resolvedModel || null, ...assignment(agent, prompt, project) });
    if (/\bspec-triage\b/.test(prompt)) {
      const all = recent();
      const done = new Set(all.filter(({ row }) => row.table === "blockers" && row.triage_class).map(({ row }) => row.id));
      for (const { path: p, row: b } of all) {
        if (b.table !== "blockers" || !b.subtasks || done.has(b.id) || b.trigger === "machine") continue; // machine blockers skip triage
        const triage_class = triageClass(prompt, b.subtasks);
        if (triage_class) append(p, [{ table: "blockers", id: b.id, triage_class }]);
      }
    }
  } else if (tool === "AskUserQuestion" && !type) {
    const asked = event === "PreToolUse";
    rows.push({ table: "commands", id: input.tool_use_id, run_id: runId, kind: "user_question", ...(asked ? { started_at: at } : { ended_at: at }), background: false, failed: event === "PostToolUseFailure" });
    changed = !asked;
  } else if ((tool === "Bash" || tool === "PowerShell") && event !== "PreToolUse") {
    const command = String(input.tool_input?.command || "");
    // In the background, only the start is known.
    const background = !!(input.tool_input?.run_in_background || input.tool_response?.backgroundTaskId);
    rows.push({ table: "commands", id: input.tool_use_id, run_id: runId, kind: commandKind(command), started_at: time(now - (input.duration_ms || 0)), ended_at: background ? null : at, background, failed: event === "PostToolUseFailure" });
    changed = false; // loaded when the agent ends
    if (!type && /pr-threads/.test(command)) {
      const { project } = place(input.cwd);
      const all = recent();
      const projectOf = new Map(all.filter(({ row }) => row.project).map(({ row }) => [row.id, row.project]));
      for (const d of parseDecisions(command)) {
        const f = all.filter(({ row }) => row.table === "findings" && row.kind && row.pr === d.pr && row.thread === d.thread && projectOf.get(row.run_id) === project).pop();
        if (f) { append(f.path, [{ table: "findings", id: f.row.id, decision: d.decision }]); changed = true; }
      }
    }
  } else if (event === "SessionEnd") {
    rows.push({ table: "runs", id: mainId, ended_at: at }, ...interrupted(readRows(path)));
  } else return false;

  append(path, rows);
  return changed;
}

/** Agents that never ended: their last sign of life is their end. */
function interrupted(rows) {
  const last = new Map();
  for (const r of rows) {
    if (r.table === "runs" && r.id.startsWith("agent:")) last.set(r.id, { ...last.get(r.id), ...Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null)) });
  }
  return [...last.values()].filter((r) => r.result === "RUNNING" && r.started_at).map((r) => {
    const signs = rows.filter((c) => c.run_id === r.id).map((c) => c.ended_at || c.started_at);
    return { table: "runs", id: r.id, ended_at: [r.started_at, r.ended_at, ...signs].filter(Boolean).sort().pop(), result: "INTERRUPTED" };
  });
}

// A power cut or a killed terminal sends no event: a session silent for 6 hours is over.
function closeDeadSessions(current) {
  if (!existsSync(SESSIONS)) return;
  for (const f of readdirSync(SESSIONS)) {
    const p = join(SESSIONS, f);
    if (!f.endsWith(".jsonl") || f === `${current}.jsonl`) continue;
    const quiet = now - statSync(p).mtimeMs;
    if (quiet > DAY / 4 && quiet < 30 * DAY) append(p, interrupted(readRows(p)));
  }
}

const note = (e) => { try { appendFileSync(join(HOME, "record.log"), `${now.toISOString()} ${e.message}\n`, { mode: 0o600 }); } catch { /* nothing more to do */ } };
try {
  const config = JSON.parse(readFileSync(join(HOME, "config.json"), "utf8"));
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (record(input, { machine: config.machine, user: config.user })) {
    if (input.hook_event_name === "SubagentStart") closeDeadSessions(input.session_id);
    const log = openSync(join(HOME, "load.log"), "w", 0o600);
    spawn(process.execPath, [join(HERE, "metrics.mjs"), "load"], { detached: true, windowsHide: true, stdio: ["ignore", log, log], cwd: HOME }).unref();
  }
} catch (e) {
  if (existsSync(HOME)) note(e);
}
