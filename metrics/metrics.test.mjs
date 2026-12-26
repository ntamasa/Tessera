// TESSERA_DB_TEST=1 node --test metrics/metrics.test.mjs     in a throwaway container (needs Docker, port 5544)

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./metrics.mjs", import.meta.url));
const at = (min) => new Date(Date.UTC(2026, 0, 5, 10, 0) + min * 60000).toISOString();

// One story: blocked, ticket fixed (5 minutes waiting for an answer), built, reviewed.
function rows(machine) {
  const run = (id, agent_type, from, to, x = {}) => ({ table: "runs", id: `${machine}:${id}`, machine, user: `user-${machine}`, project: "shop", session_id: machine,
    agent_type, model: "m", epic: "SHOP-1", story: "SHOP-2", pr: null, head: null, caller: null, started_at: at(from), ended_at: at(to), input_tokens: 1, output_tokens: 1, cache_read_tokens: 1, cache_write_tokens: 1, result: "DONE", ...x });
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
  const env = { ...process.env, TESSERA_METRICS_HOME: dir, COMPOSE_PROJECT_NAME: "tessera-metrics-test", TESSERA_DB_URL: "", TESSERA_DB_PASSWORD: "test", TESSERA_DB_PORT: "5544" };
  const run = (args, extra = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...env, ...extra } });
  const ok = (r) => assert.equal(r.status, 0, r.stderr);
  const compose = (...args) => spawnSync("docker", ["compose", "-f", join(SCRIPT, "..", "compose.yaml"), ...args], { encoding: "utf8", env });
  t.after(() => compose("down", "-v"));
  const sql = (q) => compose("exec", "-T", "db", "psql", "-U", "metrics", "-d", "metrics", "-Atc", q).stdout.trim();

  assert.match(run(["check"]).stdout, /^MISSING\t.*\tauto: .*setup/);
  ok(run(["setup"])); ok(run(["setup"])); ok(run(["load", join(dir, "sessions")]));
  assert.match(run(["check"]).stdout, /^OK\t/);
  assert.equal(sql("select count(*) from runs"), "5");
  assert.equal(sql("select lead_min, agents_min, build_min, tickets_min, review_min, implementer_runs, blockers, review_rounds from story_metrics"), "45.0|38.0|30.0|3.0|5.0|2|1|1");
  assert.equal(sql("select rework_pct, parallelism from epic_metrics"), "|1.00");

  const url = { TESSERA_DB_URL: "postgres://metrics:test@127.0.0.1:5544/metrics" };
  ok(run(["load", join(dir, "other.jsonl")], url));
  assert.equal(sql("select count(*), count(distinct machine) from runs"), "10|2");
  assert.match(run(["report", "stories", "--project", "shop"], url).stdout, /SHOP-2/);
  assert.notEqual(run(["report", "--project", "x' or 1=1"]).status, 0);
});
