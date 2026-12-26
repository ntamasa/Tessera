// What the metrics recognise in agents' prompts, reports and commands: ids and categories, never the text itself.

export const FACTORY_AGENTS = new Set(["implementer", "ticket-writer", "ticket-checker", "spec-writer", "installer",
  "reviewer-code", "reviewer-spec", "reviewer-tests", "reviewer-security", "reviewer-ui-ux"]);

const KEY = /\b[A-Z][A-Z0-9]+-\d+\b/g;
export const keysIn = (s) => [...new Set(String(s || "").match(KEY) || [])];
export const field = (text, name) => (String(text || "").match(new RegExp(`(?:^|\\s)${name}:[ \\t]*(.+)`, "m")) || [])[1]?.trim() || "";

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
  ["own_test", /^(?!.*ticket).*\b(?:my|own)\b[^.;]*\btest/i], // only when the report says the test is its own mistake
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

export function parseCheckerReport(report) {
  return { verdict: (field(report, "verdict").match(/^(OK|GAPS)\b/) || [null])[0] };
}

// The ticket-writer's last relay block: { key, checker } when it's done, else null.
export function parseTicketsDone(message) {
  const block = [...String(message || "").matchAll(/```relay\s*\n([\s\S]*?)\n\s*```/g)].pop()?.[1];
  let done;
  try { done = JSON.parse(block).done; } catch { return null; }
  if (!done || typeof done !== "object") return null;
  const c = done.checker;
  const n = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
  return {
    key: keysIn(done.key)[0] || null,
    checker: c && typeof c === "object" && (c.rounds > 0 || c.failed === true)
      ? { rounds: n(c.rounds), gaps: n(c.gaps), fixed: n(c.fixed), dismissed: n(c.dismissed), unverified: n(c.unverified), failed: c.failed === true } : null,
  };
}

export function parseReviewReport(report) {
  const findings = [];
  for (const part of String(report || "").split(/^\s*\d+\.\s+(?=\[(?:rule|judgement)\])/m).slice(1)) {
    findings.push({ kind: part.match(/^\[(\w+)\]/)[1], thread: (field(part, "thread").match(/t:(\d+)/) || [])[1] || null });
  }
  return { pr: Number((field(report, "pr").match(/#?(\d+)/) || [])[1]) || null, verdict: (field(report, "verdict").match(/PASS|CHANGES/) || [null])[0], findings };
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
