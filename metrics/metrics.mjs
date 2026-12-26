#!/usr/bin/env node
// Factory run metrics: Claude Code session logs -> JSONL export -> Postgres. Run by hand, after a factory run.
// Node 18+, no dependencies. The factory never calls it, so an error here can't stop a run.
//
//   init --user <pseudonym> [--machine <name>]   once per machine
//   collect                                      export, then load: the usual command
//   export                                       logs -> JSONL (works without a database)
//   load [file or folder ...]                    JSONL -> database (default: this machine's exports)
//   report [stories|epics|commands|blockers|findings] [--project <name>]
//   up | down                                    start or stop the local database (down keeps the data)
//
// Data lives in ~/.claude/tessera-metrics (or METRICS_HOME): config.json, db.env, export/<project>/<session>.jsonl.
// The JSONL files are the lasting source: Claude Code deletes its logs after 30 days, the database can be rebuilt.
// METRICS_DATABASE_URL (postgres://user:password@host:port/db?sslmode=require) sends load and report to another Postgres.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { exportProject } from "./export.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLAUDE = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const HOME = process.env.METRICS_HOME || join(CLAUDE, "tessera-metrics");
const CONFIG = join(HOME, "config.json");
const DB_ENV = join(HOME, "db.env");
const EXPORTS = join(HOME, "export");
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

// ---------- Export ----------

function cmdInit(argv) {
  const old = readJson(CONFIG) || {};
  const user = option(argv, "user") || old.user;
  const machine = option(argv, "machine") || old.machine || `machine-${randomBytes(3).toString("hex")}`;
  if (!user) fail("choose a pseudonym: init --user user-1 (the same one on each of your machines, a different one for each person)");
  for (const v of [user, machine]) if (!/^[\w-]{1,40}$/.test(v)) fail(`"${v}": only letters, digits, - and _ (no name or email)`);
  write(CONFIG, JSON.stringify({ user, machine }, null, 2) + "\n");
  console.log(`user ${user}, machine ${machine}  (${CONFIG})`);
}

function cmdExport() {
  const who = readJson(CONFIG);
  if (!who?.user || !who?.machine) fail("not set up: run init --user <pseudonym> first");
  const projects = join(CLAUDE, "projects");
  if (!existsSync(projects)) fail(`no session logs in ${projects}`);

  const files = jsonlFiles(EXPORTS);
  const fileOf = (session) => files.find((f) => f.endsWith(`${session}.jsonl`));
  const endedAt = (session) => {
    const f = fileOf(session);
    return f ? readRows(f).find((r) => r.id === `main:${session}`)?.ended_at : null;
  };

  let sessions = 0, rows = 0;
  for (const d of readdirSync(projects, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    let out;
    try { out = exportProject(join(projects, d.name), { machine: who.machine, user: who.user }, endedAt); }
    catch (e) { console.error(`metrics: skipped ${d.name}: ${e.message}`); process.exitCode = 1; continue; }
    for (const [session, s] of out) {
      const path = join(EXPORTS, s.project.replace(/[^\w.-]/g, "_"), `${session}.jsonl`);
      // Logs disappear with time: what an earlier export knew and this one doesn't, stays.
      const merged = new Map((existsSync(path) ? readRows(path) : []).map((r) => [`${r.table} ${r.id}`, r]));
      for (const r of s.rows) {
        const known = Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null));
        merged.set(`${r.table} ${r.id}`, { ...r, ...merged.get(`${r.table} ${r.id}`), ...known });
      }
      write(path, [...merged.values()].map((r) => JSON.stringify(r)).join("\n") + "\n");
      sessions++; rows += merged.size;
    }
  }
  console.log(`exported ${sessions} factory sessions, ${rows} rows -> ${EXPORTS}`);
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
  if (!existsSync(DB_ENV)) fail("the local database isn't set up: run up first (or set METRICS_DATABASE_URL)");
  return Object.fromEntries(readFileSync(DB_ENV, "utf8").split(/\r?\n/).map((l) => l.match(/^(\w+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]]));
}

const docker = (args, opts = {}) => {
  const r = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 1 << 28, ...opts });
  if (r.error && r.error.code !== "EPIPE") fail(r.error.code === "ENOENT" ? "docker isn't installed" : r.error.message);
  return r;
};
const compose = (args, opts = {}) => docker(["compose", "-f", join(HERE, "compose.yaml"), ...args], { ...opts, env: { ...process.env, ...dbEnv() } });

// Passwords travel in the environment, never as an argument other processes could see.
function psql(input, args = []) {
  const flags = ["-X", "-v", "ON_ERROR_STOP=1", ...args];
  const url = process.env.METRICS_DATABASE_URL;
  let r;
  if (url) {
    let u;
    try { u = new URL(url); } catch { fail("METRICS_DATABASE_URL isn't a valid postgres:// URL"); }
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
  if (!existsSync(DB_ENV)) write(DB_ENV, `METRICS_DB_PASSWORD=${randomBytes(24).toString("hex")}\nMETRICS_DB_PORT=5433\n`);
  const r = compose(["up", "-d", "--wait"], { stdio: ["ignore", "inherit", "inherit"] });
  if (r.status !== 0) fail(`docker compose failed. If the port is taken, change METRICS_DB_PORT in ${DB_ENV}`);
  console.log(`database on localhost:${dbEnv().METRICS_DB_PORT}, user and database "metrics", password in ${DB_ENV}`);
}

function cmdDown() {
  if (compose(["down"], { stdio: ["ignore", "inherit", "inherit"] }).status !== 0) fail("docker compose failed");
}

function cmdLoad(argv) {
  const files = (argv.length ? argv : [EXPORTS]).flatMap((p) => (existsSync(p) ? jsonlFiles(p) : fail(`no such file or folder: ${p}`)));
  if (!files.length) fail("nothing to load: run export first");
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
  console.log(`loaded ${rows.length} rows from ${files.length} files`);
}

function cmdReport(argv) {
  const project = option(argv, "project");
  if (project && !/^[\w. -]+$/.test(project)) fail("--project: letters, digits, dot, space, - and _ only");
  const names = argv.length ? argv : Object.keys(REPORTS);
  for (const n of names) if (!REPORTS[n]) fail(`unknown report "${n}": ${Object.keys(REPORTS).join(", ")}`);
  const sql = names.map((n) => `\\echo ${n}\nselect * from (${REPORTS[n]}) q ${project ? `where project = '${project}'` : ""} order by ${ORDER[n]};`).join("\n");
  process.stdout.write(psql(sql, ["-q", "-P", "footer=off"]));
}

function cmdCollect() {
  cmdExport();
  try { cmdLoad([]); } catch (e) {
    if (!(e instanceof Fail)) throw e;
    fail(`the export is ready, but it wasn't loaded. Run load later.\n${e.message}`);
  }
}

const [cmd, ...argv] = process.argv.slice(2);
const commands = { init: cmdInit, export: cmdExport, load: cmdLoad, collect: cmdCollect, report: cmdReport, up: cmdUp, down: cmdDown };
try {
  if (!commands[cmd]) fail(`usage: metrics.mjs <${Object.keys(commands).join("|")}>  (see the top of the script)`);
  commands[cmd](argv);
} catch (e) {
  console.error(`metrics: ${e.message}`);
  process.exitCode = 1;
}
