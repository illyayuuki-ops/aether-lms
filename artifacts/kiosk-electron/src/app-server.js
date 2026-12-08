"use strict";
// ─── Running the API server from inside the app ─────────────────────────────
//
// The server role used to mean: install Node, install PostgreSQL, configure a
// service, write a .env, run pnpm, register a scheduled task. This module
// replaces all of that for the one installer case.
//
// On boot, a server-role PC:
//   1. starts the bundled PostgreSQL (db-host.js)
//   2. creates the database and applies migrations (first run only)
//   3. starts the bundled API as a child process, with DATABASE_URL injected
//   4. the window then loads http://localhost:3000/admin as usual
//
// The child is the same built API the repo produces (artifacts/api-server/
// dist/index.mjs); it is not a second implementation. It is shipped in the
// app's resources folder.
//
// This is deliberately NOT used by kiosk or librarian installs: they have no
// database and talk to a server over the LAN.

const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const dbHost = require("./db-host");

const API_PORT = 3000;

function firstExisting(candidates) {
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

// Where the built API entry point ended up after packaging.
function apiEntryPoint(options = {}) {
  const resources = options.resourcesPath || process.resourcesPath;
  return firstExisting([
    resources ? path.join(resources, "server", "index.mjs") : null,
    path.join(__dirname, "..", "server", "index.mjs"),
    // Development: the repo build output.
    path.join(__dirname, "..", "..", "api-server", "dist", "index.mjs"),
  ]);
}

// The web UI the API serves (index.html + assets). The API looks for these
// relative to its own directory, so they are copied beside index.mjs.
function migrationsDir(options = {}) {
  const resources = options.resourcesPath || process.resourcesPath;
  return firstExisting([
    resources ? path.join(resources, "migrations") : null,
    path.join(__dirname, "..", "migrations"),
    path.join(__dirname, "..", "..", "..", "lib", "db", "drizzle"),
  ]);
}

// The bundled data export, if the build included one.
function seedFile(options = {}) {
  const resources = options.resourcesPath || process.resourcesPath;
  return firstExisting([
    resources ? path.join(resources, "seed-data.sql") : null,
    path.join(__dirname, "..", "seed-data.sql"),
    // Development: exported at the repository root by export-for-installer.ps1
    path.join(__dirname, "..", "..", "..", "seed-data.sql"),
  ]);
}

function waitForHttp(url, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const attempt = () => {
      const req = http.get(url, { timeout: 2000, agent: false }, (res) => {
        res.resume();
        resolve({ ok: true, status: res.statusCode });
      });
      req.on("timeout", () => { req.destroy(); retry(); });
      req.on("error", () => retry());
    };
    const retry = () => {
      if (Date.now() > deadline) {
        resolve({ ok: false, error: `nothing answered on ${url} within ${timeoutMs / 1000}s` });
        return;
      }
      setTimeout(attempt, 400);
    };
    attempt();
  });
}

// Resolves { ok: true, url, stop() } or { ok: false, error } - never throws, so
// a broken database shows an explanatory window instead of a dead app with no
// visible reason.
async function startLocalServer(options = {}) {
  const log = options.log || ((m) => console.log(`[app-server] ${m}`));
  const rootDir = options.dataRoot;
  if (!rootDir) return { ok: false, error: "no data directory supplied" };

  // ── 1. PostgreSQL ──
  const binDir = dbHost.postgresBinDir(options);
  if (!binDir) {
    return {
      ok: false,
      error:
        "This is a server install, but the bundled PostgreSQL is missing from it.\n\n" +
        "Rebuild the installer with:\n" +
        "  pnpm --dir artifacts/kiosk-electron run bundle:postgres\n" +
        "  pnpm --dir artifacts/kiosk-electron run build:server",
    };
  }

  const password = options.dbPassword || dbHost.DEFAULT_DB_PASSWORD;

  if (!dbHost.isInitialised(rootDir)) {
    log("initialising the database (first run, this takes a minute)");
    const init = await dbHost.initCluster(binDir, rootDir, password, log);
    if (!init.ok) return { ok: false, error: `Could not create the database:\n\n${init.error}` };
  }

  // Reuse the port the cluster was created with so a restart after a reboot
  // always finds its own data.
  const portFile = path.join(rootDir, "db-port.txt");
  let port = null;
  if (fs.existsSync(portFile)) {
    const saved = parseInt(fs.readFileSync(portFile, "utf8").trim(), 10);
    if (Number.isInteger(saved) && saved > 0) port = saved;
  }
  if (port === null) {
    port = await dbHost.findFreePort(dbHost.DEFAULT_DB_PORT);
    if (port === null) return { ok: false, error: "No free port for the database (tried 5433-5452)." };
    try { fs.writeFileSync(portFile, String(port), "utf8"); } catch { /* non-fatal */ }
  }

  log(`starting PostgreSQL on port ${port}`);
  const started = await dbHost.startCluster(binDir, rootDir, port, log);
  if (!started.ok) return { ok: false, error: `PostgreSQL did not start:\n\n${started.error}` };

  const stopDb = () => { try { started.child.kill(); } catch { /* gone */ } };

  // ── 2. database + schema ──
  let pg;
  try {
    pg = require("pg");
  } catch (err) {
    stopDb();
    return { ok: false, error: `The database driver (pg) is missing from this build:\n\n${err.message}` };
  }

  const made = await dbHost.ensureDatabase(pg, port, password, log);
  if (!made.ok) {
    stopDb();
    return { ok: false, error: `Could not create the application database:\n\n${made.error}` };
  }

  const dir = migrationsDir(options);
  if (!dir) {
    stopDb();
    return { ok: false, error: "The schema migrations are missing from this build." };
  }

  const client = new pg.Client({ connectionString: dbHost.connectionString(port, password) });
  try {
    await client.connect();
    const migrated = await dbHost.applyMigrations(client, dir, log);
    if (!migrated.ok) {
      stopDb();
      return { ok: false, error: `A database migration failed:\n\n${migrated.error}` };
    }
    log(`schema up to date (${migrated.total} migrations)`);

    // First launch on a server installer that carries a data export.
    const seedPath = seedFile(options);
    if (seedPath) {
      const seeded = await dbHost.importSeedFile(client, seedPath, log);
      if (!seeded.ok) {
        stopDb();
        return {
          ok: false,
          error:
            "The bundled data could not be imported:\n\n" +
            seeded.error +
            "\n\nNothing was changed; the import is rolled back as a whole.",
        };
      }
      if (seeded.imported) log(`seeded ${seeded.imported} rows from the bundled export`);
    }
  } finally {
    await client.end().catch(() => {});
  }

  // ── 3. the API ──
  const entry = apiEntryPoint(options);
  if (!entry) {
    stopDb();
    return { ok: false, error: "The API server is missing from this build." };
  }

  const env = {
    ...process.env,
    DATABASE_URL: dbHost.connectionString(port, password),
    PORT: String(API_PORT),
    HOST: "0.0.0.0",
    NODE_ENV: "production",
  };
  // The first-admin seed needs credentials in production. Generate once and
  // keep them in config.json rather than making someone type them.
  if (options.masterAdminUsername) env.MASTER_ADMIN_USERNAME = options.masterAdminUsername;
  if (options.masterAdminPassword) env.MASTER_ADMIN_PASSWORD = options.masterAdminPassword;

  log("starting the API server");
  const api = spawn(process.execPath, [entry], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let apiErr = "";
  api.stdout.on("data", (d) => process.stdout.write(`[api] ${d}`));
  api.stderr.on("data", (d) => {
    apiErr += d.toString();
    if (apiErr.length > 8000) apiErr = apiErr.slice(-8000);
    process.stderr.write(`[api] ${d}`);
  });

  const health = await waitForHttp(`http://127.0.0.1:${API_PORT}/api/healthz`);
  if (!health.ok) {
    try { api.kill(); } catch { /* gone */ }
    stopDb();
    return { ok: false, error: `The API did not answer:\n\n${health.error}\n\n${apiErr}` };
  }

  log("API is up");

  return {
    ok: true,
    url: `http://localhost:${API_PORT}`,
    port,
    dbPort: port,
    apiPort: API_PORT,
    stop() {
      try { api.kill(); } catch { /* gone */ }
      stopDb();
    },
  };
}

module.exports = { API_PORT, apiEntryPoint, migrationsDir, seedFile, waitForHttp, startLocalServer };
