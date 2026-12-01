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
  roleCanServeStudents,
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

describe("isUnlockedRole", () => {
  it("never locks a librarian PC", () => {
    assert.equal(isUnlockedRole({ mode: "librarian" }), true);
  });

  it("locks a student kiosk", () => {
    assert.equal(isUnlockedRole({ mode: "kiosk" }), false);
  });

  it("keeps a plain server unlocked", () => {
    assert.equal(isUnlockedRole({ mode: "server" }), true);
  });

  it("locks a server that also serves students", () => {
    // This is the case that would otherwise strand a librarian: the box locks
    // itself when a student uses it, so Ctrl+M must remain the escape.
    assert.equal(isUnlockedRole({ mode: "server", serveStudents: true }), false);
    assert.equal(roleCanServeStudents({ mode: "server", serveStudents: true }), true);
    assert.equal(roleCanServeStudents({ mode: "librarian", serveStudents: true }), false);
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
  });
});
