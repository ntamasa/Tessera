// The offline checks of `publish --dry-run`: story blockers, their reasons, and the critical path.
// Run: node --test skills/jira/scripts/jira.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./jira.mjs", import.meta.url));

function dryRun(issues, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jira-test-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(join(dir, "tickets.json"), JSON.stringify({ ...extra, issues }));
    const r = spawnSync(process.execPath, [SCRIPT, "publish", "tickets.json", "--dry-run"], { cwd: dir, encoding: "utf8" });
    return { ok: r.status === 0, out: r.stdout + r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const story = (id, blockedBy = [], more = {}) => ({
  id, type: "story", summary: id, blockedBy, needs: Object.fromEntries(blockedBy.map((b) => [b, `the table of ${b}`])), ...more,
});
const sub = (id, parent, blockedBy = []) => ({ id, type: "subtask", parent, summary: id, blockedBy });

test("one base story, the rest in parallel: no warning", () => {
  const r = dryRun([story("S1"), story("S2", ["S1"]), story("S3", ["S1"]), story("S4", ["S1"])]);
  assert.ok(r.ok, r.out);
  assert.match(r.out, /stories to build: 4\nlongest chain: 2 \(S1 -> S2\)\nmost at the same time: 3\n/);
  assert.doesNotMatch(r.out, /WARNING/);
});

test("two chains and a lone story", () => {
  // S1 -> S2 -> S3, S1 -> S4 -> S5, and S6 alone: S3, S5 and S6 can run together.
  const r = dryRun([story("S1"), story("S2", ["S1"]), story("S3", ["S2"]), story("S4", ["S1"]), story("S5", ["S4"]), story("S6")]);
  assert.match(r.out, /longest chain: 3 \(S1 -> S2 -> S3\)\nmost at the same time: 3\n/);
});

test("a chain over half of the stories warns, the share can be set", () => {
  const serial = [story("S1"), story("S2", ["S1"]), story("S3", ["S2"]), story("S4")];
  assert.match(dryRun(serial).out, /WARNING: the longest chain has more than 50%/);
  assert.doesNotMatch(dryRun(serial, { maxChainShare: 0.8 }).out, /WARNING/);
  assert.match(dryRun(serial, { maxChainShare: 2 }).out, /maxChainShare must be/);
  assert.doesNotMatch(dryRun([story("S1"), story("S2", ["S1"])]).out, /WARNING/);
});

test("a blocker needs a reason, a subtask's blocker in its own story doesn't", () => {
  const r = dryRun([story("S1"), story("S2", ["S1"], { needs: { S1: " " } })]);
  assert.ok(!r.ok);
  assert.match(r.out, /S2: blocked by S1 without a reason/);
  assert.match(dryRun([story("S1", [], { needs: { S9: "x" } })]).out, /"needs" names S9/);
  assert.ok(dryRun([story("S1"), sub("S1.1", "S1"), sub("S1.2", "S1", ["S1.1"])]).ok);
});

test("a cycle is an error, by id or by Jira key", () => {
  assert.match(dryRun([story("S1", ["S2"]), story("S2", ["S1"])]).out, /dependency cycle among: S1, S2/);
  assert.match(dryRun([story("S1", ["AB-2"], { key: "AB-1" }), story("S2", ["AB-1"], { key: "AB-2" })]).out, /dependency cycle among: S1, S2/);
});

test("Done stories are neither checked nor counted", () => {
  const done = (id, by) => ({ ...story(id, by), needs: undefined, done: true, key: `AB-${id.slice(1)}` });
  const r = dryRun([done("S1", []), done("S2", ["S1"]), done("S3", ["S2"]), story("S4", ["S3"]), story("S5", ["AB-3"])]);
  assert.ok(r.ok, r.out);
  assert.match(r.out, /stories to build: 2 \(3 Done, not counted\)\nlongest chain: 1 \(S4\)\nmost at the same time: 2\n/);
});

test("a subtask can't wait for another story behind its story's back", () => {
  const subs = [sub("S1.1", "S1"), sub("S2.1", "S2", ["S1.1"])];
  assert.match(dryRun([story("S1"), story("S2"), ...subs]).out, /S2\.1: blocked by S1\.1 of S1, but S2 isn't blocked by S1/);
  assert.ok(dryRun([story("S1"), story("S2", ["S1"]), ...subs]).ok);
});
