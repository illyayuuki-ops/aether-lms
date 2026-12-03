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
