#!/usr/bin/env node
// Factory run metrics. A SessionEnd hook runs `collect` after every session: session logs -> JSONL -> Postgres.
// It works in the background, after the session: an error here can't stop or slow down a factory run.
// Node 18+, no dependencies.
//
//   setup --user <pseudonym> [--machine <name>]   once per machine: config, hook, database. Safe to run again
//   check                                         is all of it in place? Changes nothing
//   collect [--background]                        read the finished sessions and load them (the hook runs this)
//   report [stories|epics|commands|blockers|findings] [--project <name>]
//   load <file or folder ...>                     load JSONL files again, or another machine's
//   up | down                                     start or stop the local database (down keeps the data)
//
// Data lives in ~/.claude/tessera-metrics (or TESSERA_METRICS_HOME):
//   config.json   the pseudonyms, and when measuring started
//   db.env        TESSERA_DB_PASSWORD and TESSERA_DB_PORT of the local database, or TESSERA_DB_URL
//                 (postgres://user:password@host:port/db?sslmode=require) to use another Postgres instead
//   sessions/     <project>/<session>.jsonl, the lasting copy: Claude Code deletes its logs after 30 days
//   collect.log   what the last background run said

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readProjectLogs } from "./read-session-logs.mjs";

const SELF = fileURLToPath(import.meta.url);
const HERE = dirname(SELF);
const CLAUDE = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const HOME = process.env.TESSERA_METRICS_HOME || join(CLAUDE, "tessera-metrics");
const CONFIG = join(HOME, "config.json");
const DB_ENV = join(HOME, "db.env");
const SESSIONS = join(HOME, "sessions");
const STATE = join(HOME, "state.json"); // what is already read and loaded, so a collect only does what's new
const LOCK = join(HOME, "collect.lock");
const SETTINGS = join(CLAUDE, "settings.json");
const HOOK = `node "${SELF.replace(/\\/g, "/")}" collect --background`;
const TABLES = ["runs", "commands", "blockers", "findings"];
const REPORTS = {
  stories: "select project, epic, story, lead_min, agents_min, build_min, tickets_min, spec_min, review_min, implementer_runs as builds, blockers, review_rounds as rounds from story_metrics",
  epics: "select * from epic_metrics",
  commands: "select project, agent_type, kind, calls, failed, min, runs, run_min from command_metrics",
  blockers: "select * from blocker_metrics",
  findings: "select * from finding_metrics",
};
const ORDER = { stories: "project, story", epics: "project, epic", commands: "project, min desc", blockers: "project, blockers desc", findings: "project, pr, round, reviewer, kind" };

class Fail extends Error {}
const fail = (msg) => { throw new Fail(msg); };
const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
const readRows = (p) => readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

function write(path, text, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, text, { mode });
  renameSync(`${path}.tmp`, path); // never a half-written file
}

const option = (argv, name) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return null;
  const [, v] = argv.splice(i, 2);
  return v || fail(`--${name} needs a value`);
};

// ---------- Setup ----------

const isOurHook = (h) => /metrics\/metrics\.mjs"? collect\b/.test(String(h?.command || "").replace(/\\/g, "/"));

function readSettings() {
  if (!existsSync(SETTINGS)) return {};
  const s = readJson(SETTINGS);
  if (!s || typeof s !== "object" || Array.isArray(s)) fail(`${SETTINGS} isn't valid JSON: fix it first, it was left alone`);
  return s;
}
const hookOf = (settings) => (settings.hooks?.SessionEnd || []).flatMap((g) => g.hooks || []).find(isOurHook);

function installHook() {
  const settings = readSettings();
  if (hookOf(settings)?.command === HOOK) return;
  const others = (settings.hooks?.SessionEnd || []).map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !isOurHook(h)) })).filter((g) => g.hooks.length);
  settings.hooks = { ...settings.hooks, SessionEnd: [...others, { hooks: [{ type: "command", command: HOOK, timeout: 10 }] }] };
  writeFileSync(SETTINGS, JSON.stringify(settings, null, 2) + "\n"); // in place: it may be a link
}

function cmdSetup(argv) {
  const old = readJson(CONFIG) || {};
  const user = option(argv, "user") || old.user;
  const machine = option(argv, "machine") || old.machine || `machine-${randomBytes(3).toString("hex")}`;
  if (!user) fail("choose a pseudonym: setup --user user-1 (the same one on each of your machines, a different one for each person)");
  for (const v of [user, machine]) if (!/^[\w-]{1,40}$/.test(v)) fail(`"${v}": only letters, digits, - and _ (no name or email)`);
  write(CONFIG, JSON.stringify({ user, machine, since: old.since || new Date().toISOString() }, null, 2) + "\n");
  installHook();
  if (!dbUrl()) cmdUp();
  cmdLoad([]);
  console.log(`metrics are on: user ${user}, machine ${machine}`);
}

// One line for setup-factory's check: OK or MISSING, tab, detail, tab, fix.
function cmdCheck() {
  const say = (detail, fix) => { console.log(["MISSING", detail, fix].join("\t")); process.exitCode = 1; };
  if (!dbUrl()) {
    if (spawnSync("docker", ["compose", "version"]).status !== 0) return say("Docker with Compose isn't installed (the metrics database runs in it)", "you: install Docker: https://docs.docker.com/get-docker/");
    if (spawnSync("docker", ["info"], { timeout: 20000 }).status !== 0) return say("Docker isn't running", "you: start Docker");
  }
  const c = readJson(CONFIG);
  if (!c?.user || !c?.machine || !c?.since || hookOf(readSettings())?.command !== HOOK || (!dbUrl() && !dbEnv().TESSERA_DB_PASSWORD)) return say("run metrics aren't set up", "auto: node ~/.claude/metrics/metrics.mjs setup --user <pseudonym>");
  try { psql("select 1 from runs limit 1;", ["-q"]); } catch { return say("the metrics database doesn't answer", dbUrl() ? "you: check TESSERA_DB_URL" : "auto: node ~/.claude/metrics/metrics.mjs setup"); }
  console.log(["OK", `${c.user} on ${c.machine}`, ""].join("\t"));
}

// ---------- Session logs -> JSONL ----------

const newest = (dir) => Math.max(0, ...readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => statSync(join(dir, f)).mtimeMs));

/** Reads the logs into SESSIONS. `since`: leave out runs that ended before it. */
export function readLogs({ since } = {}) {
  const who = readJson(CONFIG);
  if (!who?.user || !who?.machine) fail("not set up: run setup --user <pseudonym> first");
  const projects = join(CLAUDE, "projects");
  if (!existsSync(projects)) return { sessions: 0, rows: 0 };

  const files = jsonlFiles(SESSIONS);
  const endedAt = (session) => {
    const f = files.find((f) => f.endsWith(`${session}.jsonl`));
    return f ? readRows(f).find((r) => r.id === `main:${session}`)?.ended_at : null;
  };
  const state = readJson(STATE) || {};
  const read = { ...state.read };

  let sessions = 0, rows = 0;
  for (const d of readdirSync(projects, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const dir = join(projects, d.name);
    try {
      const latest = newest(dir);
      if (since && (latest < Date.parse(since) || latest <= (read[d.name] || 0))) continue;
      for (const [session, s] of readProjectLogs(dir, { machine: who.machine, user: who.user }, { since, endedAt })) {
        const path = join(SESSIONS, s.project.replace(/[^\w.-]/g, "_"), `${session}.jsonl`);
        const before = existsSync(path) ? readFileSync(path, "utf8") : "";
        // Logs disappear with time: what an earlier reading knew and this one doesn't, stays.
        const merged = new Map((before ? readRows(path) : []).map((r) => [`${r.table} ${r.id}`, r]));
        for (const r of s.rows) {
          const known = Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null));
          merged.set(`${r.table} ${r.id}`, { ...r, ...merged.get(`${r.table} ${r.id}`), ...known });
        }
        const text = [...merged.values()].map((r) => JSON.stringify(r)).join("\n") + "\n";
        if (text !== before) write(path, text);
        sessions++; rows += merged.size;
      }
      read[d.name] = latest;
    } catch (e) { console.error(`metrics: skipped ${d.name}: ${e.message}`); process.exitCode = 1; }
  }
  write(STATE, JSON.stringify({ ...state, read }, null, 2) + "\n");
  return { sessions, rows };
}

function jsonlFiles(path) {
  if (!existsSync(path)) return [];
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).sort().flatMap((f) => {
    const p = join(path, f);
    return statSync(p).isDirectory() ? jsonlFiles(p) : f.endsWith(".jsonl") ? [p] : [];
  });
}

// ---------- Database ----------

function dbEnv() {
  if (!existsSync(DB_ENV)) return {};
  return Object.fromEntries(readFileSync(DB_ENV, "utf8").split(/\r?\n/).map((l) => l.match(/^(\w+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]]));
}

const dbUrl = () => process.env.TESSERA_DB_URL || dbEnv().TESSERA_DB_URL || "";

const docker = (args, opts = {}) => {
  const r = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 1 << 28, ...opts });
  if (r.error && r.error.code !== "EPIPE") fail(r.error.code === "ENOENT" ? "docker isn't installed" : r.error.message);
  return r;
};
const compose = (args, opts = {}) => docker(["compose", "-f", join(HERE, "compose.yaml"), ...args], { ...opts, env: { ...process.env, ...dbEnv() } });

// Passwords travel in the environment, never as an argument other processes could see.
function psql(input, args = []) {
  const flags = ["-X", "-v", "ON_ERROR_STOP=1", ...args];
  const url = dbUrl();
  let r;
  if (url) {
    let u;
    try { u = new URL(url); } catch { fail("TESSERA_DB_URL isn't a valid postgres:// URL"); }
    const pg = {
      PGHOST: u.hostname, PGPORT: u.port || "5432", PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password),
      PGDATABASE: decodeURIComponent(u.pathname.slice(1)) || "postgres", PGSSLMODE: u.searchParams.get("sslmode") || "prefer", PGCONNECT_TIMEOUT: "10",
    };
    const env = { ...process.env, ...pg };
    r = spawnSync("psql", flags, { input, encoding: "utf8", maxBuffer: 1 << 28, env });
    // No psql on this machine: use the one in the Postgres image (host network, so localhost means this machine).
    if (r.error?.code === "ENOENT") r = docker(["run", "--rm", "-i", "--network", "host", ...Object.keys(pg).flatMap((k) => ["-e", k]), "postgres:18", "psql", ...flags], { input, env });
  } else {
    r = compose(["exec", "-T", "db", "psql", "-U", "metrics", "-d", "metrics", ...flags], { input });
  }
  if (r.error && r.error.code !== "EPIPE") fail(r.error.message); // EPIPE: it stopped before reading, stderr says why
  if (r.status !== 0) fail(`the database refused or isn't running (start it with up):\n${String(r.stderr).trim().split("\n").slice(-4).join("\n")}`);
  return r.stdout;
}

function cmdUp() {
  if (dbUrl()) fail("TESSERA_DB_URL is set: there is no local database to start");
  if (!existsSync(DB_ENV)) write(DB_ENV, `TESSERA_DB_PASSWORD=${randomBytes(24).toString("hex")}\nTESSERA_DB_PORT=5433\n`);
  const r = compose(["up", "-d", "--wait"], { stdio: ["ignore", "inherit", "inherit"] });
  if (r.status !== 0) fail(`docker compose failed. If the port is taken, change TESSERA_DB_PORT in ${DB_ENV}`);
  console.log(`database on localhost:${dbEnv().TESSERA_DB_PORT}, user and database "metrics", password in ${DB_ENV}`);
}

function cmdDown() {
  if (compose(["down"], { stdio: ["ignore", "inherit", "inherit"] }).status !== 0) fail("docker compose failed");
}

/** Loads JSONL files. Without paths: this machine's sessions that this database doesn't have yet. */
export function load(paths = []) {
  const state = readJson(STATE) || {};
  const target = dbUrl() ? dbUrl().replace(/^.*@/, "").replace(/\?.*$/, "") : "local";
  // A new, empty database gets everything.
  const last = paths.length || !psql("select to_regclass('runs');", ["-q", "-At"]).trim() ? 0 : state.loaded?.[target] || 0;
  const started = Date.now();
  const files = paths.length
    ? paths.flatMap((p) => (existsSync(p) ? jsonlFiles(p) : fail(`no such file or folder: ${p}`)))
    : jsonlFiles(SESSIONS).filter((f) => statSync(f).mtimeMs >= last);
  const rows = files.flatMap(readRows);
  const schema = readFileSync(join(HERE, "schema.sql"), "utf8");
  const upsert = TABLES.map((t) => `
    do $$ declare cols text; sets text; begin
      select string_agg(quote_ident(attname), ', ' order by attnum), string_agg(format('%1$I = excluded.%1$I', attname), ', ') filter (where attname <> 'id')
        into cols, sets from pg_attribute where attrelid = '${t}'::regclass and attnum > 0 and not attisdropped;
      execute format('insert into ${t} (%1$s) select distinct on (id) %1$s from (select r.* from stage, jsonb_populate_record(null::${t}, row) r where row->>''table'' = ''${t}'') x order by id on conflict (id) do update set %2$s', cols, sets);
    end $$;`).join("\n");
  // One transaction: a failed load changes nothing. JSON never holds the raw bytes 1 and 2, so they're safe as quote and delimiter.
  psql(`set client_min_messages = warning;\n${schema}\ncreate temp table stage (row jsonb);\ncopy stage from stdin with (format csv, quote E'\\x01', delimiter E'\\x02');\n${rows.map((r) => JSON.stringify(r)).join("\n")}\n\\.\n${upsert}\n`, ["-q", "-1", "-f", "-"]);
  if (!paths.length) write(STATE, JSON.stringify({ ...state, loaded: { ...state.loaded, [target]: started } }, null, 2) + "\n");
  return { files: files.length, rows: rows.length };
}

function cmdLoad(argv) {
  const r = load(argv);
  console.log(`loaded ${r.rows} rows from ${r.files} sessions`);
}

function cmdReport(argv) {
  const project = option(argv, "project");
  if (project && !/^[\w. -]+$/.test(project)) fail("--project: letters, digits, dot, space, - and _ only");
  const names = argv.length ? argv : Object.keys(REPORTS);
  for (const n of names) if (!REPORTS[n]) fail(`unknown report "${n}": ${Object.keys(REPORTS).join(", ")}`);
  const sql = names.map((n) => `\\echo ${n}\nselect * from (${REPORTS[n]}) q ${project ? `where project = '${project}'` : ""} order by ${ORDER[n]};`).join("\n");
  process.stdout.write(psql(sql, ["-q", "-P", "footer=off"]));
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Sessions can end at the same time: one collect at a time, the others wait for their turn.
function locked(work) {
  mkdirSync(HOME, { recursive: true });
  for (let i = 0; ; i++) {
    try { mkdirSync(LOCK); break; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (Date.now() - (statSync(LOCK, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > 600000) rmSync(LOCK, { recursive: true, force: true }); // left by a crash
      else if (i >= 120) fail("another collect is still running");
      else sleep(1000);
    }
  }
  try { return work(); } finally { rmSync(LOCK, { recursive: true, force: true }); }
}

function cmdCollect(argv) {
  if (argv.includes("--background")) {
    // The session is closing: hand the work to a process of its own and let it go.
    if (!existsSync(CONFIG)) return;
    const log = openSync(join(HOME, "collect.log"), "w", 0o600);
    spawn(process.execPath, [SELF, "collect"], { detached: true, windowsHide: true, stdio: ["ignore", log, log], cwd: HOME }).unref();
    return;
  }
  locked(() => {
    const c = readJson(CONFIG);
    const r = readLogs({ since: c?.since || new Date().toISOString() });
    console.log(`read ${r.sessions} factory sessions, ${r.rows} rows`);
    try {
      try { cmdLoad([]); } catch (e) {
        if (dbUrl()) throw e;
        cmdUp(); // the database may just be stopped
        cmdLoad([]);
      }
    } catch (e) {
      if (!(e instanceof Fail)) throw e;
      fail(`the sessions are saved, the next collect loads them.\n${e.message}`);
    }
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(SELF)) {
  const [cmd, ...argv] = process.argv.slice(2);
  const commands = { setup: cmdSetup, check: cmdCheck, collect: cmdCollect, report: cmdReport, load: cmdLoad, up: cmdUp, down: cmdDown };
  try {
    if (!commands[cmd]) fail(`usage: metrics.mjs <${Object.keys(commands).join("|")}>  (see the top of the script)`);
    commands[cmd](argv);
  } catch (e) {
    console.error(`metrics: ${e.message}`);
    process.exitCode = 1;
  }
}
