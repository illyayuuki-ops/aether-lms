// Tests for the kiosk shell's role and address logic.
//
// The shell has no build step, so this suite imports its CommonJS modules
// directly. It covers the decisions that are cheap to get wrong and expensive
// to discover in a lab: which role locks the PC, which page it opens, and
// which address failover will try.
"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeUrl,
  isUnlockedRole,
  startPageFor,
  serverList,
  setupComplete,
  normalizeRole,
  adoptDiscoveredServer,
  startDiscoveryBeacon,
  listenForServers,
  roleServesStudents,
  roleLocksOnSession,
  roleLocksIdle,
  roleNeedsAdminAccess,
  loadConfig,
} = require("../src/config");

describe("normalizeUrl", () => {
  it("accepts full URLs and strips trailing slashes", () => {
    assert.equal(normalizeUrl("http://192.168.1.50:3000/"), "http://192.168.1.50:3000");
    assert.equal(normalizeUrl("  http://10.0.0.5:3000  "), "http://10.0.0.5:3000");
    assert.equal(normalizeUrl("https://lib.example.com"), "https://lib.example.com");
  });

  it("assumes http for a bare IPv4 address", () => {
    assert.equal(normalizeUrl("192.168.1.50"), "http://192.168.1.50");
    assert.equal(normalizeUrl("192.168.1.50:3000"), "http://192.168.1.50:3000");
  });

  it("rejects anything that is not a usable address", () => {
    assert.equal(normalizeUrl(""), null);
    assert.equal(normalizeUrl(null), null);
    assert.equal(normalizeUrl("not a url"), null);
    assert.equal(normalizeUrl("notaurl"), null);
    assert.equal(normalizeUrl("ftp://x.com"), null);
    assert.equal(normalizeUrl("javascript:alert(1)"), null);
  });
});

describe("normalizeRole", () => {
  it("accepts the four current roles", () => {
    for (const mode of ["server", "server-login", "kiosk", "librarian"]) {
      assert.equal(normalizeRole({ mode }), mode);
    }
  });

  it("maps a legacy server+serveStudents config to the locked variant", () => {
    // Configs written before the four options existed meant a fully locked
    // server. Loosening that silently would change behaviour on upgrade.
    assert.equal(normalizeRole({ mode: "server", serveStudents: true }), "server-locked");
  });

  it("returns null for an unconfigured PC or an unknown mode", () => {
    assert.equal(normalizeRole({}), null);
    assert.equal(normalizeRole({ mode: "nonsense" }), null);
    assert.equal(normalizeRole(null), null);
  });
});

describe("role capabilities", () => {
  const matrix = {
    //                    unlocked serves lockSession lockIdle admin
    server:              [true,  false, false,      false,   true],
    "server-login":      [false, true,  true,       false,   true],
    kiosk:               [false, true,  true,       true,    false],
    librarian:           [true,  false, false,      false,   true],
  };

  for (const [mode, expected] of Object.entries(matrix)) {
    it(`${mode} has the documented capabilities`, () => {
      const config = { mode };
      assert.deepEqual(
        [
          isUnlockedRole(config),
          roleServesStudents(config),
          roleLocksOnSession(config),
          roleLocksIdle(config),
          roleNeedsAdminAccess(config),
        ],
        expected
      );
    });
  }

  it("never lets a server that serves students lock while idle", () => {
    // This is the whole point of server-login: it locks during a session but
    // must never lock an idle PC, because that strands the librarian.
    const config = { mode: "server-login" };
    assert.equal(roleLocksOnSession(config), true);
    assert.equal(roleLocksIdle(config), false);
  });

  it("keeps the legacy locked-server behaviour locking while idle", () => {
    const config = { mode: "server", serveStudents: true };
    assert.equal(roleLocksIdle(config), true);
    assert.equal(roleLocksOnSession(config), true);
  });
});

describe("startPageFor", () => {
  const base = { serverUrl: "http://192.168.1.50:3000" };

  it("sends unlocked roles to the admin dashboard", () => {
    assert.equal(startPageFor({ ...base, mode: "librarian" }), "http://192.168.1.50:3000/admin");
    assert.equal(startPageFor({ ...base, mode: "server" }), "http://192.168.1.50:3000/admin");
  });

  it("sends locked roles to the student login", () => {
    assert.equal(startPageFor({ ...base, mode: "kiosk" }), "http://192.168.1.50:3000/");
    assert.equal(startPageFor({ ...base, mode: "server-login" }), "http://192.168.1.50:3000/");
    assert.equal(
      startPageFor({ ...base, mode: "server", serveStudents: true }),
      "http://192.168.1.50:3000/"
    );
  });
});

describe("serverList", () => {
  it("puts the primary address first", () => {
    assert.deepEqual(
      serverList({
        serverUrl: "http://a:3000",
        serverUrls: ["http://b:3000", "http://a:3000/", "http://c:3000"],
      }),
      ["http://a:3000", "http://b:3000", "http://c:3000"]
    );
  });

  it("works with a single address", () => {
    assert.deepEqual(serverList({ serverUrl: "http://a:3000" }), ["http://a:3000"]);
  });

  it("drops unusable backup addresses instead of failing", () => {
    assert.deepEqual(
      serverList({ serverUrl: "http://a:3000", serverUrls: ["notaurl", "http://b:3000"] }),
      ["http://a:3000", "http://b:3000"]
    );
  });

  it("returns an empty list when nothing is configured", () => {
    assert.deepEqual(serverList({}), []);
    assert.deepEqual(serverList(null), []);
  });
});

describe("setupComplete", () => {
  it("is false until a role has been chosen", () => {
    assert.equal(setupComplete({}), false);
    assert.equal(setupComplete({ serverUrl: "http://localhost:3000" }), false);
    assert.equal(setupComplete(null), false);
  });

  it("is true once a role exists", () => {
    assert.equal(setupComplete({ mode: "kiosk" }), true);
    assert.equal(setupComplete({ mode: "server", serveStudents: true }), true);
    assert.equal(setupComplete({ mode: "server-login" }), true);
  });
});

// ─── Build-time role baking ─────────────────────────────────────────────────
// scripts/build-kiosk.js writes mode + serverUrl into config.default.json so a
// role-specific installer needs no setup screen. If loadConfig() ever stopped
// honouring that file, every student PC would silently fall back to the setup
// wizard at rollout time - the exact failure this suite exists to prevent.
describe("baked config (build-time role)", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const DEFAULT_FILE = path.join(__dirname, "..", "config.default.json");

  function withBaked(baked, fn) {
    const original = fs.readFileSync(DEFAULT_FILE, "utf8");
    try {
      fs.writeFileSync(DEFAULT_FILE, JSON.stringify(baked));
      fn();
    } finally {
      fs.writeFileSync(DEFAULT_FILE, original);
    }
  }

  it("a baked kiosk skips setup and opens the student login", () => {
    withBaked({ mode: "kiosk", serverUrl: "http://192.168.1.135:3000", autoLaunch: true }, () => {
      const cfg = loadConfig();
      assert.equal(cfg.mode, "kiosk");
      assert.equal(cfg.serverUrl, "http://192.168.1.135:3000");
      assert.equal(setupComplete(cfg), true, "must not show the setup screen");
      assert.equal(startPageFor(cfg), "http://192.168.1.135:3000/");
      assert.equal(roleLocksIdle(cfg), true);
    });
  });

  it("a baked librarian opens the dashboard on the remote server", () => {
    withBaked({ mode: "librarian", serverUrl: "http://192.168.1.135:3000", autoLaunch: true }, () => {
      const cfg = loadConfig();
      assert.equal(setupComplete(cfg), true);
      assert.equal(startPageFor(cfg), "http://192.168.1.135:3000/admin");
      assert.equal(roleLocksIdle(cfg), false);
    });
  });

  it("a baked server is always localhost regardless of the stored address", () => {
    withBaked({ mode: "server", serverUrl: "http://10.0.0.9:3000", autoLaunch: true }, () => {
      const cfg = loadConfig();
      assert.equal(cfg.serverUrl, "http://localhost:3000");
      assert.equal(startPageFor(cfg), "http://localhost:3000/admin");
      assert.equal(roleLocksIdle(cfg), false);
    });
  });
});

// ─── Boot-time discovery ────────────────────────────────────────────────────
// A role-baked installer carries one hardcoded server address. If the server's
// IP changes, discovery is the only thing that recovers the PC without a
// rebuild, so it is worth testing against real sockets rather than mocks.
//
// The beacon advertises DEFAULT_HTTP_PORT (3000), so these tests serve a fake
// API on exactly that port.
const DISCOVERY_HTTP_PORT = 3000;

async function withFakeApi(fn) {
  const http = require("node:http");
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ database: "aether_lms" }));
  });
  await new Promise((resolve) => server.listen(DISCOVERY_HTTP_PORT, "0.0.0.0", resolve));
  try {
    return await fn();
  } finally {
    server.close();
  }
}

describe("boot-time discovery", () => {
  it("server role never scans", async () => {
    const adopted = await adoptDiscoveredServer(
      { mode: "server", serverUrl: "http://10.255.255.1:3000" },
      { scanMs: 100, probeMs: 100 }
    );
    assert.equal(adopted, null);
  });

  it("returns null when no server answers", async () => {
    const adopted = await adoptDiscoveredServer(
      { mode: "kiosk", serverUrl: "http://10.255.255.1:3000" },
      { scanMs: 300, probeMs: 200 }
    );
    assert.equal(adopted, null);
  });

  it("a healthy install returns immediately instead of scanning", async () => {
    await withFakeApi(async () => {
      const started = Date.now();
      const adopted = await adoptDiscoveredServer(
        { mode: "kiosk", serverUrl: `http://127.0.0.1:${DISCOVERY_HTTP_PORT}` },
        { scanMs: 4000, probeMs: 500 }
      );
      const elapsed = Date.now() - started;
      assert.equal(adopted, null, "a reachable address must not be replaced");
      // Regression guard: probeServer used to leave a keep-alive socket open,
      // which pinched this to the full scanMs timeout.
      assert.ok(elapsed < 1500, `expected a fast return, took ${elapsed}ms`);
    });
  });

  it("adopts a live server when the baked address is dead", async () => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aether-discovery-"));
    const previous = process.env.APPDATA;
    process.env.APPDATA = tmp;
    const beacon = startDiscoveryBeacon();
    assert.ok(beacon, "beacon should start");
    try {
      await withFakeApi(async () => {
        const adopted = await adoptDiscoveredServer(
          { mode: "kiosk", serverUrl: "http://192.0.2.99:3000" },
          { scanMs: 2000, probeMs: 500 }
        );
        assert.ok(adopted, "should adopt the server that answered");
        assert.match(adopted, new RegExp(`:${DISCOVERY_HTTP_PORT}$`));

        // Persisted so the NEXT boot needs no scan at all.
        const onDisk = JSON.parse(
          fs.readFileSync(path.join(tmp, "Aether LMS Kiosk", "config.json"), "utf8")
        );
        assert.equal(onDisk.serverUrl, adopted);
        assert.equal(onDisk.mode, "kiosk", "the role is preserved");
        assert.equal(
          onDisk.bakedServerUrl,
          "http://192.0.2.99:3000",
          "the build-time address is remembered for diagnostics"
        );
      });
    } finally {
      process.env.APPDATA = previous;
      beacon.stop();
    }
  });

  it("does not adopt a beacon that is not a working API", async () => {
    const beacon = startDiscoveryBeacon();
    assert.ok(beacon);
    try {
      // Beacon replies, but nothing serves /api/healthz.
      const adopted = await adoptDiscoveredServer(
        { mode: "kiosk", serverUrl: "http://192.0.2.99:3000" },
        { scanMs: 1500, probeMs: 300 }
      );
      assert.equal(adopted, null, "a discovery reply alone is not enough");
    } finally {
      beacon.stop();
    }
  });
});

// ─── Bundled database (server role) ─────────────────────────────────────────
// The server installer carries PostgreSQL inside the app, so these are the
// facts that decide whether a fresh PC can come up with no prerequisites at
// all. They are pure-logic tests: the binaries are Windows-only and cannot run
// in CI, so what is asserted here is the wiring around them.
describe("bundled database", () => {
  const dbHost = require("../src/db-host");
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");

  it("defaults to a port that cannot collide with a real PostgreSQL", () => {
    // 5432 is what an installed PostgreSQL owns. Using it would mean either
    // failing to start or, worse, connecting to the school's existing database.
    assert.notEqual(dbHost.DEFAULT_DB_PORT, 5432);
    assert.equal(dbHost.DEFAULT_DB_PORT, 5433);
  });

  it("keeps the data directory inside the app's own folder", () => {
    const root = path.join(os.tmpdir(), "aether-dir-test");
    assert.equal(dbHost.dataDir(root), path.join(root, "pgdata"));
  });

  it("reports a cluster as uninitialised until PG_VERSION exists", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-init-"));
    assert.equal(dbHost.isInitialised(root), false);
    fs.mkdirSync(dbHost.dataDir(root), { recursive: true });
    fs.writeFileSync(path.join(dbHost.dataDir(root), "PG_VERSION"), "17\n");
    assert.equal(dbHost.isInitialised(root), true);
  });

  it("fails with an explanatory message when the binaries are absent", async () => {
    // Better a sentence than a path.join(null) stack trace on a school PC.
    const result = await dbHost.initCluster(null, os.tmpdir(), "x", () => {});
    assert.equal(result.ok, false);
    assert.match(result.error, /binaries were not found/i);
  });

  it("builds a connection string that survives a password with symbols", () => {
    const url = dbHost.connectionString(5433, "p@ss:word/with?chars");
    assert.match(url, /^postgresql:\/\//);
    const parsed = new URL(url);
    assert.equal(parsed.port, "5433");
    assert.equal(parsed.username, "aether");
    assert.equal(decodeURIComponent(parsed.password), "p@ss:word/with?chars");
    assert.equal(parsed.pathname, "/aether_lms");
  });

  it("can point at the maintenance database for CREATE DATABASE", () => {
    const url = dbHost.connectionString(5433, "pw", "postgres");
    assert.match(url, /\/postgres$/);
  });
});

describe("bundled API server", () => {
  const appServer = require("../src/app-server");

  it("returns a failure object instead of throwing when there is no data dir", async () => {
    const result = await appServer.startLocalServer({ log: () => {} });
    assert.equal(result.ok, false);
    assert.ok(result.error);
  });

  it("explains a missing PostgreSQL instead of crashing", async () => {
    const os = require("node:os");
    const result = await appServer.startLocalServer({
      dataRoot: os.tmpdir(),
      resourcesPath: "/nonexistent",
      log: () => {},
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /bundled PostgreSQL is missing/i);
    // The message has to say how to fix it, not just that it broke.
    assert.match(result.error, /bundle:postgres/);
  });

  it("polls an HTTP endpoint without leaking keep-alive sockets", async () => {
    const http = require("node:http");
    const server = http.createServer((req, res) => { res.writeHead(200); res.end("ok"); });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address();
    try {
      const res = await appServer.waitForHttp(`http://127.0.0.1:${port}/api/healthz`, 5000);
      assert.equal(res.ok, true);
      assert.equal(res.status, 200);
    } finally {
      server.close();
    }
  });

  it("gives up rather than hanging when nothing is listening", async () => {
    const started = Date.now();
    const res = await appServer.waitForHttp("http://127.0.0.1:1/nope", 1200);
    assert.equal(res.ok, false);
    assert.ok(Date.now() - started < 8000, "must respect its own timeout");
  });
});

describe("bundled data import", () => {
  const dbHost = require("../src/db-host");
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");

  it("skips cleanly when the build carried no export", async () => {
    const result = await dbHost.importSeedFile({}, null, () => {});
    assert.equal(result.ok, true);
    assert.equal(result.skipped, "no seed file");
  });

  it("refuses a file with no INSERT statements", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aether-seed-"));
    const file = path.join(dir, "seed-data.sql");
    fs.writeFileSync(file, "-- pg_dump header only\nSET client_encoding = 'UTF8';\n");
    // No client is touched, so a bare object is enough to prove the guard.
    const result = await dbHost.importSeedFile(
      { query: () => Promise.resolve({ rows: [] }) },
      file,
      () => {}
    );
    assert.equal(result.ok, false);
    assert.match(result.error, /no INSERT statements/i);
  });

  it("uses a marker row so a restart cannot import twice", () => {
    // The value ends up in aether_migrations; changing it would re-import the
    // whole library on every launch.
    assert.equal(dbHost.SEED_MARKER, "__seed-data.sql");
  });
});
