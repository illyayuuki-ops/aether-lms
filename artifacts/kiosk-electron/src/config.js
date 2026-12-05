"use strict";
// ─── Roles, stored config, and LAN discovery ────────────────────────────────
//
// The app has three roles, chosen once by the librarian on first launch:
//
//   "server"   — this PC runs the API + database. Opens the admin dashboard,
//                never locks the PC. Server address is always localhost.
//   "kiosk"    — a student PC. Locks down, shows the student login screen,
//                points at a remote server address.
//   "librarian"— the librarian's own PC on a *client* install. Opens the admin
//                dashboard, never locks the PC, points at a remote server.
//
// Everything is driven by config.json; setup writes it and restarts.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const dgram = require("node:dgram");

const APP_DIR_NAME = "Aether LMS Kiosk";
const CONFIG_FILE_NAME = "config.json";
// Written only once setup has completed. The NSIS installer checks for this
// file so an upgrade never resets a configured PC back to the setup wizard.
const MODE_FILE_NAME = "mode.txt";

// UDP port the server listens on to advertise itself. Not HTTP — deliberately
// unused so a stray browser or scanner does not confuse discovery.
const DISCOVERY_PORT = 41234;
const DISCOVERY_MAGIC = "AETHER_LMS_KIOSK_SERVER_V1";
const DEFAULT_HTTP_PORT = 3000;

const DEFAULT_PORT = 3000;

function appDataDir() {
  return process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
}

function configDir() {
  return path.join(appDataDir(), APP_DIR_NAME);
}

function configPath() {
  return path.join(configDir(), CONFIG_FILE_NAME);
}

function modePath() {
  return path.join(configDir(), MODE_FILE_NAME);
}

// Candidate read locations, most specific first.
function configCandidates() {
  const list = [configPath()];
  try {
    if (typeof process.resourcesPath === "string") {
      list.push(path.join(process.resourcesPath, "config.default.json"));
    }
  } catch { /* resourcesPath unavailable outside Electron */ }
  list.push(path.join(__dirname, "..", "config.default.json"));
  return list;
}

// normalizeUrl — trims trailing slashes and rejects anything that is not
// http(s) with a parseable host, so a bad value can never reach loadURL().
function normalizeUrl(raw) {
  if (typeof raw !== "string") return null;
  let value = raw.trim().replace(/\/+$/, "");
  if (!value) return null;
  if (!/^https?:\/\//i.test(value)) {
    // Bare "192.168.1.50" or "192.168.1.50:3000" is a reasonable thing for a
    // human to type into a setup box; assume http.
    // Only treat it as a host if it plausibly is one: an IPv4 literal or a
    // dotted name. A bare word like "notaurl" is a typo, not a host.
    const looksLikeIpv4 = /^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(value);
    const looksLikeHost = /^[\w-]+(\.[\w-]+)+(:\d+)?$/.test(value);
    if (looksLikeIpv4 || looksLikeHost) value = "http://" + value;
    else return null;
  }
  try {
    const parsed = new URL(value);
    if (!parsed.hostname) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function loadConfig() {
  for (const candidate of configCandidates()) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8").replace(/^\uFEFF/, ""));
      if (!parsed || typeof parsed !== "object") continue;
      // A config with no role predates the role system: it is a bare kiosk.
      if (!parsed.mode) parsed.mode = "kiosk";
      if (parsed.mode === "server") {
        // The server is always local by definition; ignore a stale remote value.
        parsed.serverUrl = `http://localhost:${DEFAULT_HTTP_PORT}`;
      }
      const normalized = normalizeUrl(parsed.serverUrl);
      parsed.serverUrl = normalized || `http://localhost:${DEFAULT_HTTP_PORT}`;
      return parsed;
    } catch {
      // Corrupt config — fall through to the next candidate, then defaults.
    }
  }
  return { mode: null, serverUrl: `http://localhost:${DEFAULT_HTTP_PORT}`, autoLaunch: true };
}

function saveConfig(config) {
  fs.mkdirSync(configDir(), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(config, null, 2), "utf8");
  // Marker read by installer.nsh: "this PC has been through setup".
  if (config && config.mode) {
    try { fs.writeFileSync(modePath(), config.mode + "\r\n", "utf8"); } catch { }
  }
}

// Removes the config and the marker, returning the PC to the setup wizard.
function clearConfig() {
  try { fs.unlinkSync(configPath()); } catch { }
  try { fs.unlinkSync(modePath()); } catch { }
}

// ─── Role behaviour ─────────────────────────────────────────────────────────
// Four roles, chosen once. The older `serveStudents` boolean is still honoured
// for configs written before these options existed.
//
//   server        — hosts the API + DB, opens /admin, never locks
//   server-login  — the server PC, but also shows the student login screen.
//                   Students use it, and it locks ONLY while a student session
//                   is running; ending the session releases the lock. The
//                   librarian keeps normal access in between, so this can never
//                   trap them the way a fully-locked server does.
//   kiosk         — a student station: locks down, auto-starts on login
//   librarian     — that librarian's own PC: /admin only, never locks

const ROLES = ["server", "server-login", "kiosk", "librarian"];

// Normalises the stored shape. Returns one of ROLES, or null when the PC has
// not been through setup.
function normalizeRole(config) {
  if (!config) return null;
  let mode = config.mode;
  if (!mode) return null;
  // Pre-existing config: a server with serveStudents was a fully locked server.
  // Keep that behaviour under its own name rather than silently loosening it.
  if (mode === "server" && config.serveStudents) return "server-locked";
  if (!ROLES.includes(mode) && mode !== "server-locked") return null;
  return mode;
}

// True when this PC shows the student login screen at all.
function roleServesStudents(config) {
  const role = normalizeRole(config);
  return role === "kiosk" || role === "server-login" || role === "server-locked";
}

// True when the PC locks while a student session is running. This is the
// "never traps the librarian" rule: a lock only ever applies to an active
// session, and ends when the session ends.
function roleLocksOnSession(config) {
  const role = normalizeRole(config);
  return role === "kiosk" || role === "server-login" || role === "server-locked";
}

// True when the PC could be locked down with no session running — i.e. it could
// strand someone. Only a dedicated student station gets that treatment.
function roleLocksIdle(config) {
  const role = normalizeRole(config);
  return role === "kiosk" || role === "server-locked";
}

// Roles that open the admin dashboard directly and never lock by default.
function isUnlockedRole(config) {
  const role = normalizeRole(config);
  return role === "server" || role === "librarian";
}

// A server that students use still needs the admin dashboard reachable; the
// in-page shield icon handles that. This flag lets the UI offer it explicitly.
function roleNeedsAdminAccess(config) {
  const role = normalizeRole(config);
  return role === "server" || role === "server-login" || role === "librarian";
}

// The page the window should open for a given role.
function startPageFor(config) {
  if (isUnlockedRole(config)) {
    return `${config.serverUrl}/admin`;
  }
  return `${config.serverUrl}/`; // student login
}

// ─── "is the app set up yet?" ───────────────────────────────────────────────
// setupComplete distinguishes "never configured" from "configured, but the
// stored server is currently unreachable". Without it, a server that is simply
// switched off would throw agency PCs back into the setup wizard.
function setupComplete(config) {
  return Boolean(config && config.mode);
}

// ─── LAN discovery ──────────────────────────────────────────────────────────
// Two libraries on two different LANs each find their own server with no
// typing and no per-school rebuild.
//
// Protocol: the client broadcasts a probe to DISCOVERY_PORT containing the
// ephemeral port it is listening on; the server replies unicast to that port.
// Unicast replies are used rather than a periodic broadcast because broadcast
// delivery is unreliable on Windows, is filtered by many switches and Wi-Fi
// access points, and cannot be exercised in tests. The probe is also sent to
// loopback so server and client on one machine still pair up.

// Broadcast addresses to probe.
//
// 255.255.255.255 is the obvious one and the least reliable: Windows often
// drops it, many switches and every Wi-Fi access point rate-limit or filter
// it, and a PC with multiple adapters may pick the wrong one to send on.
// Directed subnet broadcasts (192.168.1.255) are delivered far more often,
// and sending to every interface's own broadcast means a PC with both Wi-Fi
// and Ethernet reaches both networks.
function discoveryTargets() {
  const targets = new Set(["255.255.255.255"]);
  try {
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const net of nets[name] || []) {
        if (net.family !== "IPv4" && net.family !== 4) continue;
        if (net.internal) continue;                       // loopback
        if (!net.address || !net.netmask) continue;
        const addr = net.address.split(".").map(Number);
        const mask = net.netmask.split(".").map(Number);
        if (addr.length !== 4 || mask.length !== 4) continue;
        if (addr.some(Number.isNaN) || mask.some(Number.isNaN)) continue;
        const bcast = addr.map((octet, i) => (octet & mask[i]) | (~mask[i] & 255));
        targets.add(bcast.join("."));
      }
    }
  } catch { /* no usable interfaces — the global broadcast is still tried */ }
  // Loopback last: a server on this same PC.
  targets.add("127.0.0.1");
  return Array.from(targets);
}

function discoveryProbe(replyPort) {
  return Buffer.from(JSON.stringify({
    magic: DISCOVERY_MAGIC,
    replyPort,
  }));
}

function beaconPayload() {
  return Buffer.from(JSON.stringify({
    magic: DISCOVERY_MAGIC,
    port: DEFAULT_HTTP_PORT,
  }));
}

// Server side: answer probes. Called once on the server-role PC.
function startDiscoveryBeacon() {
  let socket;
  try {
    socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
  } catch {
    return null;
  }

  socket.on("message", (msg, rinfo) => {
    let data;
    try { data = JSON.parse(msg.toString("utf8")); } catch { return; }
    if (data.magic !== DISCOVERY_MAGIC) return;
    if (!data.replyPort) return;
    const reply = beaconPayload();
    try {
      socket.send(reply, 0, reply.length, data.replyPort, rinfo.address, () => { });
    } catch { /* client vanished mid-request — nothing to do */ }
  });

  // A bind failure here is not fatal: the admin can always type the address.
  socket.on("error", () => { try { socket.close(); } catch { } });

  try {
    socket.bind(DISCOVERY_PORT, () => {
      try { socket.setBroadcast(true); } catch { }
    });
  } catch {
    return null;
  }

  return {
    stop() {
      try { socket.close(); } catch { }
    },
  };
}

// Client side: broadcast a probe, collect replies for `durationMs`.
// Resolves with a de-duplicated array of { url, host }.
function listenForServers(durationMs = 4000) {
  return new Promise((resolve) => {
    const found = new Map();
    let socket;
    try {
      socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    } catch {
      resolve([]);
      return;
    }

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try { clearTimeout(timer); } catch { }
      try { socket.close(); } catch { }
      resolve(Array.from(found.values()));
    };

    socket.on("message", (msg, rinfo) => {
      try {
        const data = JSON.parse(msg.toString("utf8"));
        if (data.magic !== DISCOVERY_MAGIC) return;
        const url = `http://${rinfo.address}:${data.port || DEFAULT_HTTP_PORT}`;
        if (!found.has(url)) found.set(url, { url, host: rinfo.address });
      } catch { /* ignore unrelated UDP traffic */ }
    });

    socket.on("error", finish);

    socket.bind(0, () => {
      let replyPort = 0;
      try { replyPort = socket.address().port; } catch { }
      try { socket.setBroadcast(true); } catch { }
      const probe = discoveryProbe(replyPort);
      const targets = discoveryTargets();
      for (const host of targets) {
        try {
          socket.send(probe, 0, probe.length, DISCOVERY_PORT, host, () => { });
        } catch { /* no route on this interface */ }
      }
      // A server may be bound but not yet ready for the first probe; repeat
      // once so a slow-starting server is still found.
      setTimeout(() => {
        if (settled) return;
        for (const host of targets) {
          try {
            socket.send(probe, 0, probe.length, DISCOVERY_PORT, host, () => { });
          } catch { }
        }
      }, 1200);
    });

    const timer = setTimeout(finish, durationMs);
  });
}

// ─── Failover across multiple servers ──────────────────────────────────────
// A deployment may run two or more server PCs. Only ONE of them owns the
// database at a time (a second idle copy would drift — see the README), but the
// app should keep working when the front-line address is down.
//
// serverUrl stays the primary address for backward compatibility; serverUrls
// holds the full ordered list when failover is configured.

function serverList(config) {
  if (!config) return [];
  // Primary first, then any additional addresses, de-duplicated.
  const ordered = [config.serverUrl];
  if (Array.isArray(config.serverUrls)) ordered.push(...config.serverUrls);
  const list = [];
  for (const raw of ordered) {
    const normalized = normalizeUrl(raw);
    if (normalized && !list.includes(normalized)) list.push(normalized);
  }
  return list;
}

// resolveActiveServer — returns the first reachable address, or null.
// Used at startup and when the current server stops answering.
async function resolveActiveServer(config, timeoutMs = 2500) {
  for (const url of serverList(config)) {
    const result = await probeServer(url, timeoutMs);
    if (result.ok) return result.url;
  }
  return null;
}

// ─── Boot-time server discovery ─────────────────────────────────────────────
// A role-baked installer carries ONE server address compiled in at build time.
// That is what makes double-click-to-working possible, but it also means a
// DHCP change, a re-addressed server, or a build pointed at yesterday's IP
// leaves every kiosk showing "cannot connect" with no way to recover.
//
// So: if the baked address does not answer, scan the LAN. Whatever server
// replies is used for this run AND written back to config.json, so the next
// boot starts from the right address with no scan at all.
//
// Deliberately conservative:
//   - Only runs when the configured address is unreachable. A working install
//     never pays the 4-second scan.
//   - Never runs for a server-role PC: it IS the server, its address is
//     localhost by definition, and scanning would be meaningless.
//   - Gives up silently and returns null if nothing answers, so the caller
//     falls back to the existing "cannot connect" page.
//
// Returns the URL it adopted, or null if nothing changed.

async function adoptDiscoveredServer(config, options = {}) {
  const { scanMs = 4000, probeMs = 2500, timeoutMs } = options;

  // A server PC hosts the app. Discovery is for clients.
  const role = normalizeRole(config);
  if (role === "server" || role === "server-login" || role === "server-locked") {
    return null;
  }

  // If the configured address already answers, there is nothing to fix.
  const configured = config && config.serverUrl ? normalizeUrl(config.serverUrl) : null;
  if (configured) {
    const reachable = await probeServer(configured, probeMs);
    if (reachable.ok) return null;
  }

  // Ask the LAN. listenForServers() resolves with an empty array on failure.
  let candidates = [];
  try {
    candidates = await listenForServers(scanMs);
  } catch {
    return null;
  }
  if (!Array.isArray(candidates) || candidates.length === 0) return null;

  // Prefer private-range addresses over link-local, and de-duplicate. A reply
  // from 127.0.0.1 means the server is on THIS pc, which is only right for a
  // server install — but it may also be a stray probe echo, so it sorts last.
  const rank = (url) => {
    try {
      const host = new URL(url).hostname;
      if (host === "127.0.0.1" || host === "localhost") return 2;
      if (host.startsWith("169.254.")) return 3;
      return 0;
    } catch { return 1; }
  };
  const ordered = candidates
    .map((c) => normalizeUrl(c && c.url))
    .filter(Boolean)
    .sort((a, b) => rank(a) - rank(b));

  // Confirm each candidate is really our API before adopting it. A random
  // device answering on the discovery port must not become the server.
  for (const url of ordered) {
    const result = await probeServer(url, probeMs);
    if (result.ok) {
      if (config && url !== configured) {
        const updated = { ...config, serverUrl: url };
        // Remember the address we were built with, so a later run can tell
        // that this PC has moved off its baked address.
        if (configured && !updated.bakedServerUrl) updated.bakedServerUrl = configured;
        try { saveConfig(updated); } catch { /* read-only profile: still use it */ }
      }
      return url;
    }
  }

  return null;
}

// ─── Reachability probe ─────────────────────────────────────────────────────
// setup uses this to bounce a half-typed address back before saving.
function probeServer(url, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const normalized = normalizeUrl(url);
    if (!normalized) { resolve({ ok: false, reason: "invalid" }); return; }

    // agent:false is load-bearing. Since Node 19 http.get() keeps connections
    // alive by default, so the socket stays open after the response ends and
    // the process (or the ephemeral server in tests) never fully goes idle.
    // The health probe is a one-shot request: it must not leave a socket open.
    const req = http.get(`${normalized}/api/healthz`, { timeout: timeoutMs, agent: false }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        try {
          const data = JSON.parse(body);
          resolve({ ok: true, database: data.database || "unknown", url: normalized });
        } catch {
          // Something answered but it is not our API (wrong port, a router page).
          resolve({ ok: false, reason: "not-aether", url: normalized });
        }
      });
    });
    req.on("timeout", () => { req.destroy(); resolve({ ok: false, reason: "timeout", url: normalized }); });
    req.on("error", (err) => { resolve({ ok: false, reason: err.code || "unreachable", url: normalized }); });
  });
}

module.exports = {
  APP_DIR_NAME,
  DISCOVERY_MAGIC,
  DEFAULT_PORT,
  DEFAULT_HTTP_PORT,
  appDataDir,
  configDir,
  configPath,
  modePath,
  clearConfig,
  normalizeUrl,
  loadConfig,
  saveConfig,
  setupComplete,
  startPageFor,
  ROLES,
  normalizeRole,
  isUnlockedRole,
  roleServesStudents,
  roleLocksOnSession,
  roleLocksIdle,
  roleNeedsAdminAccess,
  serverList,
  resolveActiveServer,
  adoptDiscoveredServer,
  startDiscoveryBeacon,
  listenForServers,
  probeServer,
};
