#!/usr/bin/env node
// The factory's metrics database: Postgres in a container, filled from JSONL rows, read through reports.
// Node 18+, no dependencies.
//
//   setup                        start the database and create its tables. Safe to run again
//   check                        is it in place? Changes nothing
//   load [file or folder ...]    load JSONL rows (default: what's new in sessions/)
//   report [stories|epics|commands|blockers|findings] [--project <name>]
//   up | down                    start or stop the local database (down keeps the data)
//
// Data lives in ~/.claude/tessera-metrics (or TESSERA_METRICS_HOME):
//   db.env        TESSERA_DB_PASSWORD and TESSERA_DB_PORT of the local database, or TESSERA_DB_URL
//                 (postgres://user:password@host:port/db?sslmode=require) to use another Postgres instead
//   sessions/     *.jsonl, one row per line: { "table": "runs", ...the columns of schema.sql }

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const HERE = dirname(SELF);
const CLAUDE = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const HOME = process.env.TESSERA_METRICS_HOME || join(CLAUDE, "tessera-metrics");
const DB_ENV = join(HOME, "db.env");
const SESSIONS = join(HOME, "sessions");
const STATE = join(HOME, "state.json"); // when each database was last loaded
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

function cmdSetup() {
  if (!dbUrl()) cmdUp();
  cmdLoad([]); // creates the tables
}

// One line for setup-factory's check: OK or MISSING, tab, detail, tab, fix.
function cmdCheck() {
  const say = (detail, fix) => { console.log(["MISSING", detail, fix].join("\t")); process.exitCode = 1; };
  if (!dbUrl()) {
    if (spawnSync("docker", ["compose", "version"]).status !== 0) return say("Docker with Compose isn't installed (the metrics database runs in it)", "you: install Docker: https://docs.docker.com/get-docker/");
    if (spawnSync("docker", ["info"], { timeout: 20000 }).status !== 0) return say("Docker isn't running", "you: start Docker");
  }
  if (!dbUrl() && !dbEnv().TESSERA_DB_PASSWORD) return say("the metrics database isn't set up", "auto: node ~/.claude/metrics/metrics.mjs setup");
  try { psql("select 1 from runs limit 1;", ["-q"]); } catch { return say("the metrics database doesn't answer", dbUrl() ? "you: check TESSERA_DB_URL" : "auto: node ~/.claude/metrics/metrics.mjs setup"); }
  console.log(["OK", "the metrics database answers", ""].join("\t"));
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

// Loads JSONL files. Without paths: this machine's sessions that this database doesn't have yet.
function load(paths = []) {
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

const [cmd, ...argv] = process.argv.slice(2);
const commands = { setup: cmdSetup, check: cmdCheck, report: cmdReport, load: cmdLoad, up: cmdUp, down: cmdDown };
try {
  if (!commands[cmd]) fail(`usage: metrics.mjs <${Object.keys(commands).join("|")}>  (see the top of the script)`);
  commands[cmd](argv);
} catch (e) {
  console.error(`metrics: ${e.message}`);
  process.exitCode = 1;
}
