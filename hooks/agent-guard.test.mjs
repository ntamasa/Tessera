// The red test lock and its approvals, in a real git repository.
// Run: node --test hooks/agent-guard.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HOOK = fileURLToPath(new URL("./agent-guard.mjs", import.meta.url));

function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), "guard-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const commit = (msg, files) => { for (const [f, c] of Object.entries(files)) writeFileSync(join(dir, f), c); git("add", "-A"); git("commit", "-qm", msg); return git("rev-parse", "HEAD"); };
  const red = (key, files) => { const h = commit(`${key}: red`, files); git("notes", "--ref=factory-red", "add", "-m", key, "HEAD"); return h; };
  const approve = (hash, key, ...files) => git("notes", "--ref=factory-approved", "add", "-m", [key, ...files].join("\n"), hash);
  const call = (tool_name, tool_input, agent_type = "implementer") =>
    spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd: dir, tool_name, tool_input, agent_type }), encoding: "utf8" });
  const ok = (r, why) => assert.equal(r.status, 0, `${why || ""} ${r.stderr}`);
  const no = (r, re) => { assert.equal(r.status, 2, "should be blocked"); assert.match(r.stderr, re); };
  const edit = (f, who) => call("Edit", { file_path: join(dir, f) }, who);
  const sh = (command, who) => call("Bash", { command }, who);
  git("init", "-q");
  const base = commit("start", { "app.js": "0", "old.test.js": "0" });
  return { git, commit, red, approve, edit, sh, ok, no, base };
}

test("the lock as before: red test locked, code free, green ends it", (t) => {
  const { red, commit, edit, sh, ok, no } = repo(t);
  ok(edit("a.test.js"));
  red("A-1", { "a.test.js": "1" });
  no(edit("a.test.js"), /red commit \(HEAD\)/);
  no(sh("sed -i s/1/2/ a.test.js"), /red commit \(HEAD\)/);
  no(sh("git commit --amend -m x"), /amend/);
  no(sh("git reset --soft HEAD~1"), /amend/);
  ok(edit("app.js"));
  ok(sh("npx vitest run a.test.js > out.log 2>&1"));
  ok(sh("git stash apply refs/factory-wip/A-1 && node --test a.test.js"));
  no(sh("git stash apply refs/factory-wip/A-1 && rm a.test.js"), /red commit \(HEAD\)/);
  no(sh("git stash apply stash@{0} -- a.test.js"), /red commit \(HEAD\)/);
  commit("A-1: green", { "app.js": "1" });
  ok(edit("a.test.js"));
});

test("no agent can approve, or change marks", (t) => {
  const { red, sh, ok, no } = repo(t);
  red("A-1", { "a.test.js": "1" });
  for (const c of [
    "git notes --ref=factory-approved add -m 'A-1' HEAD", "git notes --ref factory-approved add -m A-1", "GIT_NOTES_REF=refs/x git notes list",
    "git notes add -m A-1 HEAD", "git config core.notesRef x", "git update-ref refs/notes/factory-approved HEAD", "git push . HEAD:refs/notes/factory-approved",
    "echo factory-approved > x", "git notes --ref=factory-red remove HEAD",
  ]) no(sh(c), /approves|can only be added/);
  no(sh("git reflog expire --expire=now --all"), /reflog/);
  ok(sh("git notes --ref=factory-approved show HEAD"));
  ok(sh('git notes --ref=factory-red add -m "A-1" HEAD'));
});

test("an approval unlocks its files for exactly one correction", (t) => {
  const { git, red, approve, commit, edit, sh, ok, no } = repo(t);
  const first = red("A-1", { "a.test.js": "1", "b.test.js": "1" });
  approve(first, "A-1", "a.test.js");
  ok(edit("a.test.js"));
  no(edit("b.test.js"), /red commit \(HEAD\)/);
  ok(sh('git add a.test.js && git commit -m "A-1: Fix" -- a.test.js && git notes --ref=factory-red add -m "A-1" HEAD'));
  commit("A-1: fixed test", { "a.test.js": "2" });
  no(edit("app.js"), /Mark the corrected/);
  no(sh("git commit -am x"), /Mark the corrected/);
  ok(sh("npm test"));
  ok(sh('git notes --ref=factory-red add -m "A-1" HEAD'));
  git("notes", "--ref=factory-red", "add", "-m", "A-1", "HEAD");
  no(edit("a.test.js"), /red commit \(HEAD\)/);
  ok(edit("app.js"));
  // Going back to the approved commit doesn't give a second correction.
  git("reset", "-q", "--hard", first);
  no(edit("a.test.js"), /you dropped/);
});

test("code can't go into the correction's commit", (t) => {
  const { git, red, approve, commit, edit, sh, ok, no } = repo(t);
  approve(red("A-1", { "a.test.js": "1" }), "A-1", "a.test.js");
  commit("A-1: both", { "a.test.js": "2", "app.js": "1" });
  no(sh('git notes --ref=factory-red add -m "A-1" HEAD'), /only the corrected test/);
  no(edit("app.js"), /only the corrected test/);
  ok(sh("git reset --soft HEAD~1"));
  git("reset", "-q", "--soft", "HEAD~1");
  ok(edit("a.test.js"));
});

test("an approval for another subtask doesn't count: a bug's reproduction test stays locked", (t) => {
  const { red, approve, edit, no } = repo(t);
  approve(red("BUG-1", { "a.test.js": "1" }), "BUG-2", "a.test.js");
  no(edit("a.test.js"), /red commit \(HEAD\)/);
});

test("dropping a red commit doesn't unlock its test in the same worktree", (t) => {
  const { git, red, edit, sh, ok, no, base } = repo(t);
  red("A-1", { "a.test.js": "1" });
  git("reset", "-q", "--hard", base);
  no(edit("a.test.js"), /you dropped/);
  no(sh("cat > a.test.js <<'EOF'\n1\nEOF"), /you dropped/);
  ok(edit("a.test.js", "reviewer-tests"));
  ok(edit("app.js"));
  ok(sh("git clean -fd && git switch --detach"));
});

test("a new worktree starts without the old run's dropped commits", (t) => {
  const { git, red, ok, base } = repo(t);
  red("A-1", { "a.test.js": "1" });
  git("reset", "-q", "--hard", base);
  const wt = mkdtempSync(join(tmpdir(), "guard-wt-"));
  t.after(() => rmSync(wt, { recursive: true, force: true }));
  git("worktree", "add", "-q", "--detach", join(wt, "w"), base);
  ok(spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd: join(wt, "w"), tool_name: "Write", tool_input: { file_path: join(wt, "w", "a.test.js") }, agent_type: "implementer" }), encoding: "utf8" }));
});

test("the unfinished code is saved and brought back around the correction", (t) => {
  const { git, red, approve, sh, ok } = repo(t);
  const first = red("A-1", { "a.test.js": "1" });
  const save = 'git add -A && git update-ref refs/factory-wip/A-1 "$(git stash create)" && git reset --hard HEAD';
  ok(sh(save)); ok(sh("git stash apply refs/factory-wip/A-1")); ok(sh("git update-ref -d refs/factory-wip/A-1"));
  const cwd = git("rev-parse", "--show-toplevel");
  const run = (c) => execFileSync("sh", ["-c", c], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  writeFileSync(join(cwd, "app.js"), "half"); writeFileSync(join(cwd, "new.js"), "new");
  run(save);
  assert.equal(git("status", "--porcelain"), "");
  approve(first, "A-1", "a.test.js");
  writeFileSync(join(cwd, "a.test.js"), "2"); run('git commit -qam "A-1: fix" && git notes --ref=factory-red add -m A-1 HEAD');
  run("git stash apply refs/factory-wip/A-1");
  assert.match(run("cat app.js new.js a.test.js"), /halfnew2/);
});
