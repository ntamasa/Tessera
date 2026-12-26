#!/usr/bin/env node
// The optional agent panel (a Claude Code mod). Tessera works the same without it.
//   node agent-panel.mjs status     what is installed, and what to ask (changes nothing)
//   node agent-panel.mjs install    copy or update the panel in ~/.claude/skills/agent-panel
//   node agent-panel.mjs skip       remember "no" (not installed: never ask again; installed: skip this version)
//   node agent-panel.mjs key        add Alt+A to keybindings.json, unless it is taken
//   node agent-panel.mjs skip-key   remember "no" for Alt+A
//   node agent-panel.mjs uninstall  remove the panel and its Alt+A line
// Never touches ~/.claude/agent-panel.json (the user's own dolls and colors).

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const CLAUDE = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const SOURCE = join(dirname(SELF), "..", "..", "..", "optional", "agent-panel");
const TARGET = join(CLAUDE, "skills", "agent-panel");
const CHOICES = join(CLAUDE, "factory-setup.json");
const KEYS = join(CLAUDE, "keybindings.json");
const ACTION = "abovePrompt:focus";

const readJson = (path) => JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
const writeJson = (path, value) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
};
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

const manifest = (dir) => {
  try {
    const m = readJson(join(dir, ".claude-plugin", "plugin.json"));
    return m.name === "agent-panel" ? m : null;
  } catch {
    return null;
  }
};

// Claude Code generates these next to the plugin: they are never part of the source.
const isGenerated = (rel) => rel === "tsconfig.json" || /^\.claude-plugin[\\/]types([\\/]|$)/.test(rel);
const sourceFiles = () =>
  readdirSync(SOURCE, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => join(d.parentPath ?? d.path, d.name).slice(SOURCE.length + 1))
    .filter((rel) => !isGenerated(rel));
// Line endings may differ (git on Windows).
const text = (path) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");
const isSame = () => sourceFiles().every((rel) => existsSync(join(TARGET, rel)) && text(join(SOURCE, rel)) === text(join(TARGET, rel)));

const compareVersions = (a, b) => {
  const [x, y] = [a, b].map((v) => String(v).split(".").map(Number));
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
};

function readChoices() {
  if (!existsSync(CHOICES)) return {};
  const all = readJson(CHOICES);
  if (!isObject(all)) throw new Error("not a JSON object");
  return all;
}
const panelChoices = (all) => (isObject(all.agentPanel) ? all.agentPanel : {});
function choose(change) {
  const all = readChoices();
  writeJson(CHOICES, { ...all, agentPanel: { ...panelChoices(all), ...change } });
}

const isAltA = (key) => /^(alt|meta|opt|option)\+a$/i.test(key.trim().split(/\s+/)[0]);

// free | set | taken | invalid
function keyState() {
  if (!existsSync(KEYS)) return { state: "free", config: null };
  let config;
  try {
    config = readJson(KEYS);
  } catch {
    return { state: "invalid" };
  }
  if (!isObject(config) || (config.bindings !== undefined && !Array.isArray(config.bindings))) return { state: "invalid" };
  const used = (config.bindings || []).flatMap((block) =>
    Object.entries(isObject(block?.bindings) ? block.bindings : {})
      .filter(([key]) => isAltA(key))
      .map(([key, action]) => ({ context: block.context, key, action })));
  if (used.some((u) => u.action === ACTION)) return { state: "set", config };
  if (used.length) return { state: "taken", by: used.map((u) => `${u.key} -> ${u.action} (${u.context})`).join(", "), config };
  return { state: "free", config };
}

// panel: no-source | not-installed | installed | update | newer | foreign
export function status() {
  const source = manifest(SOURCE);
  const target = manifest(TARGET);
  const key = keyState();
  let choices = {};
  let problem = "";
  try {
    choices = panelChoices(readChoices());
  } catch (e) {
    problem = `${CHOICES} can't be read (${e.message}): nothing is asked until it's fixed or deleted`;
  }
  let panel;
  if (!target) panel = existsSync(TARGET) ? "foreign" : source ? "not-installed" : "no-source";
  else if (!source) panel = "installed";
  else {
    const order = compareVersions(source.version, target.version);
    panel = order < 0 ? "newer" : order === 0 && isSame() ? "installed" : "update";
  }
  let ask = "none";
  if (problem) ask = "none";
  else if (panel === "not-installed") ask = choices.skipped ? "none" : "install";
  else if (panel === "update" && choices.skippedVersion !== source.version) ask = "update";
  else if (target && key.state === "free" && !choices.keySkipped) ask = "key";
  return { panel, installed: target?.version, available: source?.version, key: key.state, keyTakenBy: key.by, skipped: Boolean(choices.skipped), ask, problem };
}

export function describe(s = status()) {
  if (s.problem) return s.problem;
  const alt = { set: "Alt+A set", free: "Alt+A not set", taken: `Alt+A taken by ${s.keyTakenBy}`, invalid: "keybindings.json isn't valid" }[s.key];
  switch (s.panel) {
    case "no-source": return "not installed, and its files (optional/agent-panel) aren't in the Claude Code folder";
    case "not-installed": return `not installed${s.skipped ? " (skipped)" : ""}`;
    case "foreign": return "skills/agent-panel exists but isn't this plugin: left alone";
    case "update": return s.installed === s.available
      ? `${s.installed} installed, its files differ from Tessera's; ${alt}`
      : `${s.installed} installed, ${s.available} available; ${alt}`;
    case "newer": return `${s.installed} installed, newer than Tessera's ${s.available}; ${alt}`;
    default: return `${s.installed} installed; ${alt}`;
  }
}

function install() {
  const s = status();
  if (s.panel === "foreign") throw new Error(`${TARGET} exists but isn't this plugin: nothing was written`);
  if (s.panel === "newer") return `kept ${s.installed}, it's newer than ${s.available}`;
  if (!s.available) throw new Error(`no source in ${SOURCE}: copy Tessera's optional/ folder into ${CLAUDE} first`);
  for (const rel of sourceFiles()) {
    mkdirSync(dirname(join(TARGET, rel)), { recursive: true });
    cpSync(join(SOURCE, rel), join(TARGET, rel));
  }
  choose({ skipped: undefined, skippedVersion: undefined });
  return `installed ${s.available} in ${TARGET}`;
}

function skip() {
  const s = status();
  if (s.panel === "update") {
    choose({ skippedVersion: s.available });
    return `update to ${s.available} skipped`;
  }
  choose({ skipped: true });
  return "skipped, it won't be asked again";
}

function addKey() {
  const k = keyState();
  if (k.state === "set") return "Alt+A was already set";
  if (k.state === "taken") return `not changed: Alt+A is taken by ${k.by}. Ctrl+X Tab works`;
  if (k.state === "invalid") return `not changed: ${KEYS} isn't valid. Ctrl+X Tab works`;
  const config = k.config || {
    $schema: "https://www.schemastore.org/claude-code-keybindings.json",
    $docs: "https://code.claude.com/docs/en/keybindings",
  };
  const blocks = config.bindings || [];
  const chat = blocks.find((b) => b?.context === "Chat" && isObject(b.bindings));
  if (chat) chat.bindings["alt+a"] = ACTION;
  else blocks.push({ context: "Chat", bindings: { "alt+a": ACTION } });
  writeJson(KEYS, { ...config, bindings: blocks });
  return `Alt+A added to ${KEYS}`;
}

function uninstall() {
  const done = [];
  if (status().panel === "foreign") throw new Error(`${TARGET} isn't this plugin: nothing was removed`);
  if (existsSync(TARGET)) {
    rmSync(TARGET, { recursive: true, force: true });
    done.push(`removed ${TARGET}`);
  }
  const k = keyState();
  if (k.state === "set") {
    for (const block of k.config.bindings)
      for (const [key, action] of Object.entries(block?.bindings || {})) if (isAltA(key) && action === ACTION) delete block.bindings[key];
    writeJson(KEYS, k.config);
    done.push(`Alt+A removed from ${KEYS}`);
  }
  choose({ skipped: true });
  return done.join("; ") || "nothing to remove";
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(SELF)) {
  const commands = {
    status: () => JSON.stringify(status(), null, 2),
    install,
    skip,
    key: addKey,
    "skip-key": () => (choose({ keySkipped: true }), "Alt+A skipped, it won't be asked again"),
    uninstall,
  };
  const command = commands[process.argv[2] || "status"];
  if (!command) {
    console.error(`agent-panel: unknown command, use one of: ${Object.keys(commands).join(", ")}`);
    process.exit(2);
  }
  try {
    console.log(command());
  } catch (e) {
    console.error(`agent-panel: ${e.message}`);
    process.exit(1);
  }
}
