#!/usr/bin/env node
// PreToolUse hook of the factory's agents (implementer, reviewer-*, ticket-writer). Stateless.
//
// 1. No agent merges, approves, edits or closes a PR: the merge gate workflow merges.
//    Only reviewer agents may comment on a PR (findings, replies in their threads, verdict), and they never
//    resolve threads or post decisions: to-review answers findings and resolves them.
// 2. Agents only read Jira: jira.mjs write commands are blocked. to-implement / to-review update Jira.
//    Only the ticket-writer publishes.
// 3. While HEAD is a red commit (marked with a git note in refs/notes/factory-red), the files in it
//    can't be changed, and the marks can't be removed. The green commit moves HEAD, which ends the lock.
//    A bug's fix runs on top of the reproduction subtask's red commit, so its test stays locked
//    during the whole fix. Commit messages play no part.
//    A faulty red test is corrected only with an approval: a note in refs/notes/factory-approved on the red commit
//    (its subtask key, then one file per line), which only to-implement writes. It unlocks those files until the
//    next commit, which must hold only them and be marked red again. So one approval is one correction.
//    Dropping a red commit (reset, rebase) doesn't unlock its files either, as long as the worktree lives.
// 4. The ticket-writer only writes tickets: it never runs code, tests, builds, installs or Docker. This looks at
//    command patterns, so a test started from inside a script file can slip through: its skill forbids that too.
//
// Exit 2 blocks the tool call; stderr goes back to the agent.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

const block = (reason) => { console.error(reason); process.exit(2); };
const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const norm = (p) => p.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();

let input;
try { input = JSON.parse(readFileSync(0, "utf8")); } catch { process.exit(0); }
const cwd = input.cwd || process.cwd();
const tool = input.tool_name || "";
const ti = input.tool_input || {};
const cmd = String(ti.command || "");
const isShell = tool === "Bash" || tool === "PowerShell";
const isReviewer = String(input.agent_type || "").startsWith("reviewer");
const isTicketWriter = String(input.agent_type || "") === "ticket-writer";

// 1. GitHub
if (isShell) {
  if (/\bgh\s+pr\s+(merge|review|close|edit|ready|reopen)\b/.test(cmd) || /\bgh\s+api\b.*\/merge\b/.test(cmd) || /\bgh\s+label\b/.test(cmd)) {
    block("Agents never merge, approve, edit or close PRs: the merge gate workflow merges when every reviewer has passed.");
  }
  if (/\bgh\s+pr\s+comment\b/.test(cmd) && !isReviewer) {
    block("Only reviewer agents comment on PRs.");
  }
  const pt = cmd.match(/pr-threads\.mjs["']?\s+(\w+)/);
  if (pt && !["list", "human"].includes(pt[1])) {
    if (!isReviewer) block("Only reviewer agents comment on PRs.");
    if (!["finding", "reply", "verdict"].includes(pt[1]) || /\s--(resolve|decision|final)\b/.test(cmd)) {
      block("Reviewers post findings, replies in their own threads and their verdict. to-review answers and resolves findings.");
    }
  }
}

// 2. Jira
if (isShell && !isTicketWriter && /jira\.mjs["']?\s+(create|update|link|attach|transition|comment|publish)\b/.test(cmd)) {
  block("Agents only read Jira (read, search). The orchestrating skill updates Jira.");
}

// 3. Red test lock
// Red marks are only ever added: removing, overwriting or editing one would lift a lock.
const gitNotes = cmd.match(/\bgit\b[^|;&\n]*\bnotes\b[^|;&\n]*/g) || [];
if (isShell && (gitNotes.some((c) => /\b(remove|prune|edit|append|copy|merge)\b|\s(-f|--force)\b/.test(c)) || /refs[\\/]+notes/.test(cmd))) {
  block("Red-commit marks (git notes in refs/notes/factory-red) can only be added, never removed or changed.");
}
if (isShell && (gitNotes.some((c) => /\badd\b/.test(c) && !/--ref[=\s]+["']?factory-red\b/.test(c)) || /NOTES_REF|notesRef/i.test(cmd)
  || (/factory-approved/.test(cmd) && !gitNotes.some((c) => /factory-approved["']?\s+(show|list)\b/.test(c))))) {
  block("Agents only add the red mark (git notes --ref=factory-red add). Only to-implement approves a red test's correction: stop and report the blocker.");
}
if (isShell && /\bgit\b[^|;&\n]*\breflog\s+(expire|delete)\b/.test(cmd)) block("The reflog shows which red commits this run made: don't change it.");

// 4. Ticket-writer
// Only what the shell would run: heredoc bodies and quoted text (ticket drafts, grep patterns, commit messages) don't count.
const runnable = (c) => c
  .replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s*(\n|$|\)))/g, " $3\n")
  .replace(/\b(bash|sh|zsh)\s+-l?c\s+(['"])([\s\S]*?)\2/g, "; $3 ;")
  .replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "Q");
const PREFIX = /^(?:(?:\w+=\S*|sudo|env|time|nohup|command|exec|do|then|else|!|\{|timeout(?:\s+-\S+)*\s+\S+)\s+)*/;
const RUNS = /^(?:\S*\/)?(?:npx|bunx|ng|vitest|jest|playwright|tsc|vite|pytest|gradle|gradlew|mvn|mvnw|make|docker|docker-compose|podman|(?:npm|pnpm|yarn|bun)\s+(?:.*\s)?(?:test|t|start|run|run-script|ci|install|i|exec|build)|(?:dotnet|cargo|go)\s+(?:test|build|run))(?=\s|$)/;
const runsCode = (c) => runnable(c).split(/&&|\|\||[;|&\n]|\$\(|[()`]/).some((s) => RUNS.test(s.trim().replace(PREFIX, "")));
if (isTicketWriter) {
  if (isShell && runsCode(cmd)) {
    block("The ticket-writer only writes tickets: it never runs code, tests, builds, installs or Docker. Read the code instead; the implementer proves it works.");
  }
  process.exit(0); // the red test lock is for the agents that write code
}

const lines = (args) => { try { return git(args, cwd).split("\n").map((l) => l.trim()).filter(Boolean); } catch { return []; } };
const noteOf = (ref, rev) => lines(["notes", `--ref=${ref}`, "show", rev]);
const filesOf = (rev) => lines(["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", rev]);
// The files a red commit's approval unlocks. It must name the same subtask as the red mark.
const approvedFiles = (rev) => {
  const [key] = noteOf("factory-red", rev);
  const [forKey, ...files] = noteOf("factory-approved", rev);
  return key && forKey === key ? files.map(norm) : [];
};

const root = lines(["rev-parse", "--show-toplevel"])[0];
const marked = new Set(lines(["notes", "--ref=factory-red", "list"]).map((l) => l.split(" ")[1]));
if (!root || !marked.size) process.exit(0);
const head = lines(["rev-parse", "HEAD"])[0];
const isEdit = ["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool);

// The commit right after an approved red commit is the corrected test: only its files, marked red before anything else.
const unlocked = marked.has(head) ? [] : approvedFiles("HEAD^");
if (unlocked.length) {
  const extra = filesOf("HEAD").filter((f) => !unlocked.includes(norm(f)));
  const undo = /\bgit\s+reset\s+--soft\s+HEAD(~1?|\^)\s*$/.test(cmd);
  const changes = isEdit || (isShell && /\bgit\b[^|;&\n]*\b(commit|merge|stash|cherry-pick|rebase|reset|notes\s.*add)\b/.test(cmd));
  if (extra.length && changes && !undo) {
    block(`The commit after an approved red commit may hold only the corrected test (${unlocked.join(", ")}), not ${extra.join(", ")}. Undo it with: git reset --soft HEAD~1`);
  }
  if (!extra.length && changes && !undo && !/\bgit\s+notes\b.*\badd\b/.test(cmd)) {
    block("Mark the corrected test's commit as red first: git notes --ref=factory-red add -m \"<SUBTASK KEY>\" HEAD");
  }
}

const approved = marked.has(head) ? approvedFiles("HEAD") : [];
const inHead = marked.has(head) ? filesOf("HEAD").filter((f) => !approved.includes(norm(f))) : [];
// Red commits this worktree had and dropped. Reviewers move between commits and never write tests.
const dropped = isReviewer ? [] : [...new Set(lines(["reflog", "--format=%H", "HEAD"]))].filter((c) => marked.has(c) && c !== head)
  .filter((c) => { try { git(["merge-base", "--is-ancestor", c, "HEAD"], cwd); return false; } catch { return true; } }).flatMap(filesOf);
const locked = [...new Set([...inHead, ...dropped])];

const why = (f) => dropped.includes(f)
  ? `${f} was in a red commit you dropped. It stays locked for the rest of this run: stop and report the blocker.`
  : `${f} is in the red commit (HEAD). Make it pass by changing the code, not the test. If the test looks wrong, stop and report it as a blocker.`;

if (isEdit) {
  const p = ti.file_path || ti.notebook_path;
  if (!p) process.exit(0);
  const rel = norm(relative(root, isAbsolute(p) ? p : resolve(cwd, p)));
  const hit = locked.find((f) => norm(f) === rel);
  if (hit) block(why(hit));
}

// Running a locked test is fine, also with its output redirected: a `>` only counts when it points at a locked file.
const redirectsTo = (c) => [...c.matchAll(/>[>|&]?\s*["']?([^\s"'|;&<>()]+)/g)].map((m) => norm(m[1]));
const WRITES = [/\btee\b/, /\bsed\s+-i/, /\brm\b/, /\bmv\b/, /\bcp\b/, /\btruncate\b/, /\bgit\s+(checkout|restore|rm|mv|stash|reset|commit)\b/,
  /Set-Content|Add-Content|Out-File|Remove-Item|Move-Item|Copy-Item|Clear-Content|WriteAll(Text|Lines|Bytes)|writeFile/i];
if (isShell) {
  const hit = locked.find((f) => redirectsTo(cmd).some((t) => t === norm(f) || t.endsWith(`/${norm(f)}`)));
  if (hit) block(why(hit));
}
// Bringing the saved code back, or resetting to HEAD, never changes a committed test: the rest of the command still counts.
const risky = cmd.replace(/\bgit\s+stash\s+apply\s+["']?refs\/factory-wip\/[\w-]+["']?|\bgit\s+reset\s+--hard\s+HEAD(?![~^@\w])/g, " ");
if (isShell && WRITES.some((re) => re.test(risky))) {
  const c = norm(risky);
  const hit = locked.find((f) => c.includes(norm(f)));
  if (hit) block(why(hit));
  if (marked.has(head) && (/\bgit\s+commit\b.*--amend/.test(cmd) || (/\bgit\s+reset\b/.test(cmd) && !/--hard\b/.test(cmd)))) {
    block("Don't amend or soft-reset the red commit: make the test pass by changing the code. If you're stopping on a blocker, use the reset --hard from the implementer skill.");
  }
}
process.exit(0);
