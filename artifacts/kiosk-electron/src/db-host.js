"use strict";
// ─── Bundled PostgreSQL ─────────────────────────────────────────────────────
//
// The server role used to require a PostgreSQL install, a Windows service, a
// password, and a .env file with a DATABASE_URL in it. That is four ways to get
// it wrong before anyone can log a student in, and it is the main reason
// standing up a second library is a whole afternoon.
//
// So the server build carries PostgreSQL inside the app. This module starts it
// on demand:
//
//   1. initdb once, into %APPDATA%\Aether LMS Kiosk\pgdata
//   2. start the server as a child process on a private port
//   3. create the database if it does not exist
//   4. apply the tracked SQL migrations
//
// The data directory lives in the app's own folder, so uninstalling the app is
// the only thing that touches it, and business-as-usual means nobody has to
// know PostgreSQL exists.
//
// The binaries come from @embedded-postgres/windows-x64 (a plain npm package of
// real postgres binaries, no installer) and are shipped in the app's resources.

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");

const DEFAULT_DB_PORT = 5433;   // deliberately NOT 5432: a real PostgreSQL may
                                // already own that, and we must not fight it.
const DB_NAME = "aether_lms";
const DB_USER = "aether";
const DEFAULT_DB_PASSWORD = "aether_local";

// Where the postgres binaries ended up after packaging.
//   packaged : <app>/resources/postgres/bin/postgres.exe
//   dev      : <repo>/node_modules/@embedded-postgres/windows-x64/native/bin
function postgresBinDir(options = {}) {
  const candidates = [];
  if (options.resourcesPath) {
    candidates.push(path.join(options.resourcesPath, "postgres", "bin"));
  }
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, "postgres", "bin"));
  }
  // electron-builder lays extraResources out beside the app bundle.
  candidates.push(path.join(__dirname, "..", "..", "postgres", "bin"));
  candidates.push(path.join(__dirname, "..", "postgres", "bin"));
  // Development: the npm package in the repo.
  candidates.push(
    path.join(__dirname, "..", "..", "..", "node_modules",
      "@embedded-postgres", "windows-x64", "native", "bin")
  );

  for (const dir of candidates) {
    for (const exe of ["postgres.exe", "postgres"]) {
      if (fs.existsSync(path.join(dir, exe))) return dir;
    }
  }
  return null;
}

function isPortFree(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => srv.close(() => resolve(true)));
    srv.listen(port, host);
  });
}

// Finds a free port at or after `start`. The data directory records the port it
// was initialised with, so a first run of 5433 sticks with 5433 forever.
async function findFreePort(start = DEFAULT_DB_PORT, attempts = 20) {
  for (let i = 0; i < attempts; i++) {
    const port = start + i;
    if (await isPortFree(port)) return port;
  }
  return null;
}

function dataDir(rootDir) {
  return path.join(rootDir, "pgdata");
}

function isInitialised(rootDir) {
  // initdb writes PG_VERSION last; its presence means the cluster is usable.
  return fs.existsSync(path.join(dataDir(rootDir), "PG_VERSION"));
}

function connectionString(port, password = DEFAULT_DB_PASSWORD, database = DB_NAME) {
  return `postgresql://${DB_USER}:${encodeURIComponent(password)}@127.0.0.1:${port}/${database}`;
}

function runExe(exe, args, env) {
  return new Promise((resolve) => {
    const child = spawn(exe, args, { env: { ...process.env, ...(env || {}) } });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { err += d.toString(); });
    child.on("error", (e) => resolve({ ok: false, out, err: err + e.message, code: -1 }));
    child.on("close", (code) => resolve({ ok: code === 0, out, err, code }));
  });
}

// initdb wants the password in a file, never argv (argv is world-readable on
// Windows via WMI, and would appear in any process listing).
async function initCluster(binDir, rootDir, password, log) {
  if (!binDir) {
    return {
      ok: false,
      error:
        "PostgreSQL binaries were not found. The server build must include " +
        "@embedded-postgres/windows-x64 and copy native/bin to resources/postgres/bin.",
    };
  }
  const dir = dataDir(rootDir);
  fs.mkdirSync(dir, { recursive: true });

  const pwFile = path.join(rootDir, ".pgpw");
  fs.writeFileSync(pwFile, password, "utf8");
  try {
    log(`initdb -> ${dir}`);
    const result = await runExe(
      path.join(binDir, process.platform === "win32" ? "initdb.exe" : "initdb"),
      [
        "-D", dir,
        "-U", DB_USER,
        "--pwfile", pwFile,
        "--auth-local=trust",
        "--auth-host=scram-sha-256",
        "-E", "UTF8",
        "--locale=C",
      ]
    );
    if (!result.ok) {
      return { ok: false, error: result.err || result.out };
    }
    return { ok: true };
  } finally {
    try { fs.unlinkSync(pwFile); } catch { /* best effort */ }
  }
}

// Starts postgres and resolves once it answers on the port.
async function startCluster(binDir, rootDir, port, log) {
  if (!binDir) {
    return { ok: false, error: "PostgreSQL binaries were not found (see postgresBinDir)." };
  }
  const dir = dataDir(rootDir);
  const exe = path.join(binDir, process.platform === "win32" ? "postgres.exe" : "postgres");

  // -h 127.0.0.1 keeps the database on this machine. Kiosks talk to the API,
  // never to the database, so this is not a limitation.
  const child = spawn(exe, [
    "-D", dir,
    "-p", String(port),
    "-h", "127.0.0.1",
  ], { stdio: ["ignore", "pipe", "pipe"] });

  let stderrBuf = "";
  child.stderr.on("data", (d) => {
    stderrBuf += d.toString();
    if (stderrBuf.length > 8000) stderrBuf = stderrBuf.slice(-8000);
  });

  let exited = null;
  child.on("exit", (code) => { exited = code; });

  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (exited !== null && exited !== 0) {
      return { ok: false, error: `postgres exited with code ${exited}\n${stderrBuf}` };
    }
    if (await isPortFree(port) === false) {
      // Something now owns the port: that is our postgres accepting.
      return { ok: true, child };
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  try { child.kill(); } catch { /* already gone */ }
  return { ok: false, error: `postgres did not start within 30s\n${stderrBuf}` };
}

// Creates the application database if it is missing.
//
// initdb gives us a cluster whose only database is `postgres`; connecting to
// `aether_lms` before this runs fails with "database does not exist". CREATE
// DATABASE cannot run inside a transaction, so it is not something the
// migration runner can do for us.
async function ensureDatabase(pgModule, port, password, log) {
  const client = new pgModule.Client({
    connectionString: connectionString(port, password, "postgres"),
  });
  await client.connect();
  try {
    const { rows } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [DB_NAME]);
    if (rows.length === 0) {
      // The name is a constant in this file, never user input, so the
      // interpolation is safe; PG has no parameter form for identifiers.
      await client.query(`CREATE DATABASE ${DB_NAME}`);
      log(`created database ${DB_NAME}`);
    }
    return { ok: true, created: rows.length === 0 };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    await client.end().catch(() => {});
  }
}

// Applies the tracked migrations with the same bookkeeping table and the same
// semantics as scripts/apply-migrations.ps1 - a second copy of the logic, but
// the app has to work with no repo, no pnpm and no PowerShell on the machine.
async function applyMigrations(client, migrationsDir, log) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS aether_migrations (
      filename    text PRIMARY KEY,
      applied_at  timestamptz NOT NULL DEFAULT now()
    )
  `);

  const { rows } = await client.query("SELECT filename FROM aether_migrations");
  const done = new Set(rows.map((r) => r.filename));

  if (!fs.existsSync(migrationsDir)) {
    return { ok: false, error: `migrations folder not found: ${migrationsDir}` };
  }
  const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();

  let applied = 0;
  for (const name of files) {
    if (done.has(name)) continue;
    const sql = fs.readFileSync(path.join(migrationsDir, name), "utf8");
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO aether_migrations (filename) VALUES ($1)", [name]);
      await client.query("COMMIT");
      applied++;
      log(`applied ${name}`);
    } catch (err) {
      await client.query("ROLLBACK");
      return { ok: false, error: `${name}: ${err.message}` };
    }
  }
  return { ok: true, applied, total: files.length };
}

// ─── Seed data (first launch only) ─────────────────────────────────────────
//
// The server installer can carry an export of an existing library's data. It
// arrives as ordinary INSERT statements, produced by
// scripts/export-for-installer.ps1 with --column-inserts, so every value is
// named and a later schema change cannot shift the columns.
//
// Imported exactly once, guarded by a row in aether_migrations, so a restart
// or a reboot never doubles the students.

const SEED_MARKER = "__seed-data.sql";

async function importSeedFile(client, seedPath, log) {
  if (!seedPath || !fs.existsSync(seedPath)) {
    return { ok: true, skipped: "no seed file" };
  }

  // Already imported? The marker is written in the same transaction as the
  // data, so a crash mid-import leaves neither.
  const { rows } = await client.query(
    "SELECT 1 FROM aether_migrations WHERE filename = $1",
    [SEED_MARKER]
  );
  if (rows.length > 0) {
    return { ok: true, skipped: "already imported" };
  }

  const sql = fs.readFileSync(seedPath, "utf8");

  // pg_dump writes \connect and SET statements; the data itself is plain SQL.
  // Anything outside a statement we recognise is skipped deliberately rather
  // than executed blind.
  const statements = sql
    .split(/\r?\n/)
    .filter((line) => /^INSERT INTO\s/i.test(line.trim()) || /^INSERT INTO\s/i.test(line));

  if (statements.length === 0) {
    return { ok: false, error: `${path.basename(seedPath)} contains no INSERT statements` };
  }

  log(`importing ${statements.length} rows from ${path.basename(seedPath)}`);

  await client.query("BEGIN");
  try {
    let done = 0;
    for (const statement of statements) {
      await client.query(statement);
      done++;
    }
    await client.query(
      "INSERT INTO aether_migrations (filename) VALUES ($1) ON CONFLICT DO NOTHING",
      [SEED_MARKER]
    );
    await client.query("COMMIT");
    log(`imported ${done} rows`);
    return { ok: true, imported: done };
  } catch (err) {
    await client.query("ROLLBACK");
    return { ok: false, error: err.message };
  }
}

module.exports = {
  DEFAULT_DB_PORT,
  DB_NAME,
  DB_USER,
  DEFAULT_DB_PASSWORD,
  postgresBinDir,
  isPortFree,
  findFreePort,
  dataDir,
  isInitialised,
  connectionString,
  ensureDatabase,
  initCluster,
  startCluster,
  applyMigrations,
  SEED_MARKER,
  importSeedFile,
};
