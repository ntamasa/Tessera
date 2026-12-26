// node --test metrics/metrics.test.mjs                       reading the logs and the hook, on made-up data
// TESSERA_DB_TEST=1 node --test metrics/metrics.test.mjs     also the database, in a throwaway container (needs Docker, port 5544)

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { commandKind, parseDecisions, parseImplementerReport, parseReviewReport, triageClass } from "./read-session-logs.mjs";

const SCRIPT = fileURLToPath(new URL("./metrics.mjs", import.meta.url));
const at = (min) => new Date(Date.UTC(2026, 0, 5, 10, 0) + min * 60000).toISOString();
let n = 0;
const base = (ts, x) => ({ uuid: `u${++n}`, timestamp: at(ts), cwd: "/home/someone/shop", gitBranch: "epic/SHOP-1-cart", ...x });
const says = (ts, ...content) => base(ts, { type: "assistant", message: { id: `m${n}`, model: "claude-haiku-5-5", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 }, content } });
const call = (id, name, input) => ({ type: "tool_use", id, name, input });
const result = (ts, id, content = "ok") => base(ts, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content }] } });
const prompt = (ts, text) => base(ts, { type: "user", message: { content: text } });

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

// One story: blocked, ticket fixed, built, reviewed. The second session continues (and so copies) the first.
function logs(claude, { agentSuffix = "" } = {}) {
  const dir = join(claude, "projects", "-home-someone-shop");
  const S = `s1${agentSuffix}`;
  const save = (path, records) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, records.map((r) => JSON.stringify(r)).join("\n") + "\n"); };
  const main = [
    says(0, call("a1", "Agent", { prompt: "story: SHOP-2" })),
    says(11, call("a2", "Agent", { prompt: "caller: spec-triage\nchange: SHOP-3 (class C, not done): settle first" })),
    says(20, call("a3", "Agent", { prompt: "story: SHOP-2" })),
    says(40, call("a4", "Agent", { prompt: "pr: #7" })),
    says(50, call("c9", "Bash", { command: "T=~/x/pr-threads.mjs; for id in 50001; do node $T reply 7 t:$id --resolve; done; node $T reply 7 t:50002 --decision kept --resolve" })),
    result(51, "c9"),
  ];
  const agents = {
    [`i1${agentSuffix}`]: ["implementer", "a1", [
      base(-300, { type: "attachment" }), // the parent session's start: not this run's
      prompt(0.1, "story: SHOP-2 (story) \"Cart\"\nsubtasks: SHOP-3, SHOP-4"),
      says(1, call("c1", "Bash", { command: "npm test -- SECRET" })), result(4, "c1"),
      says(4, call("c2", "Bash", { command: "npx playwright test", run_in_background: true })), result(4.1, "c2", "Command running in background with ID: bg1"),
      prompt(8, "<task-id>bg1</task-id>"),
      says(10, call("h1", "SubagentHandback", { message: BLOCKED })), result(10, "h1")]],
    [`t1${agentSuffix}`]: ["ticket-writer", "a2", [
      prompt(11, "spec: spec.md\ncaller: spec-triage\nchange: SHOP-3 (class C)"),
      says(13, call("h2", "SubagentHandback", { message: "a question" })), result(13, "h2"),
      prompt(18, "RELAY ANSWERS"),
      says(19, call("h3", "SubagentHandback", { message: "done" })), result(19, "h3")]],
    [`i2${agentSuffix}`]: ["implementer", "a3", [prompt(20, "story: SHOP-2\nsubtasks: SHOP-3, SHOP-4"), says(40, call("h4", "SubagentHandback", { message: "IMPLEMENTER REPORT\nstatus:   DONE" })), result(40, "h4")]],
    [`r1${agentSuffix}`]: ["reviewer-code", "a4", [prompt(40, "pr: #7 https://x   kind: story   key: SHOP-2\nbase: 1111111   head: abcdef1234"), says(45, call("h5", "SubagentHandback", { message: CHANGES })), result(45, "h5")]],
  };
  for (const session of [S, `s2${agentSuffix}`]) {
    const records = session === S ? main : [{ type: "derived-from", sessions: [{ id: S }] }, ...main, says(60, { type: "text", text: "goes on" }), says(62, { type: "text", text: "end" })];
    save(join(dir, `${session}.jsonl`), records);
    for (const [id, [agentType, toolUseId, log]] of Object.entries(agents)) {
      save(join(dir, session, "subagents", `agent-${id}.jsonl`), log.map((r) => ({ ...r, sessionId: S })));
      save(join(dir, session, "subagents", `agent-${id}.meta.json`), [{ agentType, toolUseId, finished: true, description: "SECRET" }]);
    }
  }
  save(join(claude, "projects", "-private", "p1.jsonl"), [prompt(0, "SECRET, not a factory session")]);
  return dir;
}

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "metrics-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: dir, TESSERA_METRICS_HOME: join(dir, "m"), COMPOSE_PROJECT_NAME: "tessera-metrics-test", TESSERA_DB_URL: "" };
  const run = (args, extra = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...env, ...extra } });
  return { dir, env, run };
}
const rowsOf = (dir) => {
  const root = join(dir, "m", "sessions", "shop");
  const text = readdirSync(root).sort().map((f) => readFileSync(join(root, f), "utf8")).join("");
  return { text, rows: text.split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
};
const mins = (r) => (new Date(r.ended_at) - new Date(r.started_at)) / 60000;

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
  assert.deepEqual(parseReviewReport(CHANGES), { verdict: "CHANGES", findings: [{ kind: "rule", thread: "50001" }, { kind: "judgement", thread: "50002" }] });
  assert.deepEqual(parseDecisions("for t in 50001 50002; do node x/pr-threads.mjs reply 7 t:$t --resolve </dev/null; done"),
    [{ pr: 7, thread: "50001", decision: "fixed" }, { pr: 7, thread: "50002", decision: "fixed" }]);
  assert.deepEqual(parseDecisions("node x/pr-threads.mjs reply 7 t:50001 --decision dismissed --resolve <<'EOF'\nwhy\nEOF"), [{ pr: 7, thread: "50001", decision: "dismissed" }]);
  assert.equal(triageClass("A-1 (class A), A-2 (class C, not done)", ["A-2"]), "C");
  assert.equal(triageClass("both class C. A-1: do this", ["A-1"]), "C");
  assert.equal(triageClass("A-1 is class A or class C", ["A-9"]), null);
  assert.equal(triageClass("A-1: no class here", ["A-1"]), null);
});

// A machine that measures since `since`, with no usable database unless one is given.
const configure = (dir, { user = "user-1", machine = "m1", since = at(-9999), env = "TESSERA_DB_URL=postgres://x:y@127.0.0.1:1/none\n" } = {}) => {
  mkdirSync(join(dir, "m"), { recursive: true });
  writeFileSync(join(dir, "m", "config.json"), JSON.stringify({ user, machine, since }));
  writeFileSync(join(dir, "m", "db.env"), env);
};
const touch = (path) => { const t = new Date(Date.now() + 5000); utimesSync(path, t, t); };

test("collect: one row per run, real start times, waits, decisions, and nothing private", (t) => {
  const { dir, run } = sandbox(t);
  logs(dir);
  configure(dir);
  const r = run(["collect"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /the next collect loads them/, "no database: the sessions are saved");

  const { text, rows } = rowsOf(dir);
  assert.ok(!/SECRET|someone|npm test|class C/.test(text), "no prompt, path, command or report text");
  const runs = rows.filter((x) => x.table === "runs");
  assert.deepEqual(runs.map((x) => x.id).sort(), ["agent:i1", "agent:i2", "agent:r1", "agent:t1", "main:s1", "main:s2"]);
  const get = (id) => runs.find((x) => x.id === id);
  assert.equal(mins(get("agent:i1")), 10);
  assert.equal(get("agent:t1").story, "SHOP-2");
  assert.equal(mins(get("main:s2")), 2, "the copied part belongs to the first session");
  assert.deepEqual([get("agent:i1").result, get("agent:i2").result, get("agent:r1").result], ["BLOCKED", "DONE", "CHANGES"]);
  assert.deepEqual([get("agent:r1").pr, get("agent:r1").epic, get("agent:i1").machine, get("agent:i1").user], [7, "SHOP-1", "m1", "user-1"]);

  const cmds = rows.filter((x) => x.table === "commands");
  assert.equal(new Set(cmds.map((c) => c.id)).size, cmds.length);
  assert.equal(mins(cmds.find((c) => c.id === "c2")).toFixed(1), "4.0", "a background command ends at its notification");
  assert.equal(mins(cmds.find((c) => c.kind === "relay_wait")), 5);
  assert.deepEqual(rows.filter((x) => x.table === "blockers").map((b) => [b.subtasks, b.trigger, b.triage_class]), [[["SHOP-3"], "faulty_test", "C"]]);
  assert.deepEqual(rows.filter((x) => x.table === "findings").map((f) => [f.kind, f.decision]), [["rule", "fixed"], ["judgement", "kept"]]);

  // Logs deleted: what was read stays, and a copy doesn't take over the old session.
  const project = join(dir, "projects", "-home-someone-shop");
  rmSync(join(project, "s1.jsonl")); rmSync(join(project, "s1"), { recursive: true });
  touch(join(project, "s2.jsonl"));
  run(["collect"]);
  const after = rowsOf(dir).rows;
  assert.equal(after.length, rows.length);
  assert.equal(mins(after.find((x) => x.id === "main:s2")), 2);
});

test("collect starts empty: runs that ended before the setup are left out, also from a copy", (t) => {
  const { dir, run } = sandbox(t);
  logs(dir);
  configure(dir, { since: at(55) });
  run(["collect"]);
  assert.deepEqual(rowsOf(dir).rows.map((r) => r.id), ["main:s2"]);
});

test("setup adds one hook, keeps the other settings, and leaves broken settings alone", (t) => {
  const { dir, run } = sandbox(t);
  const settings = join(dir, "settings.json");
  assert.match(run(["setup"]).stderr, /choose a pseudonym/);
  assert.notEqual(run(["setup", "--user", "a@b.c"]).status, 0, "an email isn't a pseudonym");
  configure(dir);
  writeFileSync(settings, "{ broken");
  assert.notEqual(run(["setup"]).status, 0);
  assert.equal(readFileSync(settings, "utf8"), "{ broken");
  const other = { hooks: [{ type: "command", command: "echo bye" }] };
  writeFileSync(settings, JSON.stringify({ theme: "dark", hooks: { Stop: [other], SessionEnd: [other] } }));
  for (let i = 0; i < 2; i++) run(["setup"]); // the database is unreachable here, the hook is still there
  const s = JSON.parse(readFileSync(settings, "utf8"));
  assert.equal(s.theme, "dark");
  assert.deepEqual([s.hooks.Stop, s.hooks.SessionEnd.length, s.hooks.SessionEnd[0]], [[other], 2, other]);
  assert.match(s.hooks.SessionEnd[1].hooks[0].command, /metrics\.mjs" collect --background$/);
});

test("the hook returns at once and collects in the background", async (t) => {
  const { dir, run } = sandbox(t);
  assert.equal(run(["collect", "--background"]).status, 0, "not set up: silent");
  logs(dir);
  configure(dir);
  const start = Date.now();
  assert.equal(run(["collect", "--background"]).status, 0);
  assert.ok(Date.now() - start < 1500, "within SessionEnd's default time limit");
  const log = () => { try { return readFileSync(join(dir, "m", "collect.log"), "utf8"); } catch { return ""; } };
  for (let i = 0; i < 300 && !/next collect/.test(log()); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(rowsOf(dir).rows.filter((x) => x.table === "runs").length, 6);
});

test("database: collecting twice adds nothing, two machines fit together, overlaps count once", { skip: !process.env.TESSERA_DB_TEST && "set TESSERA_DB_TEST=1" }, (t) => {
  const a = sandbox(t), b = sandbox(t);
  const local = "TESSERA_DB_PASSWORD=test\nTESSERA_DB_PORT=5544\n";
  logs(a.dir); logs(b.dir, { agentSuffix: "b" });
  configure(a.dir, { env: local });
  configure(b.dir, { user: "user-2", machine: "m2", env: "TESSERA_DB_URL=postgres://metrics:test@127.0.0.1:5544/metrics\n" });
  const compose = (...args) => spawnSync("docker", ["compose", "-f", join(SCRIPT, "..", "compose.yaml"), ...args], { encoding: "utf8", env: { ...a.env, TESSERA_DB_PASSWORD: "test", TESSERA_DB_PORT: "5544" } });
  t.after(() => compose("down", "-v"));
  const sql = (q) => compose("exec", "-T", "db", "psql", "-U", "metrics", "-d", "metrics", "-Atc", q).stdout.trim();

  assert.match(a.run(["check"]).stdout, /^MISSING\t.*\tauto: .*setup --user/);
  const first = a.run(["collect"]); // starts the stopped database by itself
  assert.equal(first.status, 0, first.stderr);
  assert.equal(a.run(["setup"]).status, 0);
  assert.match(a.run(["check"]).stdout, /^OK\t/);
  touch(join(a.dir, "projects", "-home-someone-shop", "s2.jsonl"));
  assert.equal(a.run(["collect"]).status, 0);
  assert.equal(sql("select count(*) from runs"), "6");
  assert.equal(sql("select lead_min, agents_min, build_min, tickets_min, review_min, implementer_runs, blockers, review_rounds from story_metrics"), "45.0|38.0|30.0|3.0|5.0|2|1|1");
  assert.equal(sql("select rework_pct, parallelism from epic_metrics"), "|1.00");

  const r = b.run(["collect"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(sql("select count(*), count(distinct machine), count(distinct \"user\") from runs"), "12|2|2");
  assert.match(b.run(["report", "stories", "--project", "shop"]).stdout, /SHOP-2/);
  assert.notEqual(a.run(["report", "--project", "x' or 1=1"]).status, 0);
});
