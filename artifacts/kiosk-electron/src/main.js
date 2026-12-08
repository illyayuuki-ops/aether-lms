"use strict";
const { app, BrowserWindow, globalShortcut, ipcMain, shell, screen, powerMonitor } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const {
  configPath,
  clearConfig,
  loadConfig,
  saveConfig,
  setupComplete,
  startPageFor,
  normalizeRole,
  isUnlockedRole,
  roleServesStudents,
  roleLocksOnSession,
  roleLocksIdle,
  roleNeedsAdminAccess,
  serverList,
  resolveActiveServer,
  adoptDiscoveredServer,
  normalizeUrl,
  probeServer,
  listenForServers,
  startDiscoveryBeacon,
  appDataDir,
  APP_DIR_NAME,
} = require("./config");
const { openSetupWindow } = require("./setup-window");
const { startLocalServer } = require("./app-server");

let mainWindow = null;
let badgeWindow = null;
let isLocked = false;
let isSessionActive = false;
let isDesktopMode = false;

// Disable hardware acceleration BEFORE app is ready if config says so
let _earlyConfig = null;
try {
  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  const earlyPaths = [
    path.join(appData, "Aether LMS Kiosk", "config.json"),
    path.join(__dirname, "..", "config.default.json"),
    path.join(process.resourcesPath, "config.default.json"),
  ];
  for (const p of earlyPaths) {
    if (fs.existsSync(p)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
        if (parsed.disableGpu || parsed.disableHardwareAcceleration) {
          app.disableHardwareAcceleration();
        }
        _earlyConfig = parsed;
        break;
      } catch { }
    }
  }
} catch { }

// ─── Runtime role ───────────────────────────────────────────────────────────
// loadConfig() lives in config.js. This wrapper caches the result so the rest
// of main.js can read the current role without re-reading disk.
let _config = null;
let discoveryBeacon = null;
// Set when this app started its own database + API (server role, standalone).
// Holds { url, stop() } and must be torn down on quit.
let localServer = null;

function currentConfig() {
  if (!_config) _config = loadConfig();
  return _config;
}

function currentRole() {
  return currentConfig().mode || null;
}

// Roles that must never lock the PC down (config.js owns the rule: a server
// that also serves students locks like a kiosk).
function roleIsUnlocked() {
  return isUnlockedRole(currentConfig());
}

// Is this server's API hosted somewhere we did not start? An install created
// by the old repo-based setup (scripts/start-server.ps1, a scheduled task)
// already has an API on port 3000. Starting a second one would fail to bind,
// and starting a second database would risk pointing the app at an empty one.
//
// So: if something already answers on 3000, leave it alone. This is what lets
// an existing school server keep working when it updates the app.
//
// config.json can state the answer outright ("externalServer": true) for a PC
// whose API is managed outside the app. Otherwise the port is probed once, at
// boot, because that is the only reliable signal.
const API_PORT_HINT = 3000;

function isExternallyHosted(config) {
  if (config && typeof config.externalServer === "boolean") return config.externalServer;
  return probePortSync(API_PORT_HINT);
}

// Blocking TCP check, 300 ms. Async would be nicer, but this decides whether a
// database starts, and the boot sequence is simpler if the answer is known
// before it begins.
function probePortSync(port) {
  try {
    const { execFileSync } = require("node:child_process");
    const code =
      "const n=require('node:net');" +
      `const s=n.connect(${port},'127.0.0.1');` +
      "s.on('connect',()=>{s.destroy();process.exit(0)});" +
      "s.on('error',()=>process.exit(1));" +
      "setTimeout(()=>process.exit(1),300);";
    execFileSync(process.execPath, ["-e", code], { timeout: 2000, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// Starts the bundled PostgreSQL + API and remembers the handle for teardown.
async function startBundledStack(config) {
  try {
    const result = await startLocalServer({
      dataRoot: path.join(appDataDir(), APP_DIR_NAME),
      masterAdminUsername: config.masterAdminUsername,
      masterAdminPassword: config.masterAdminPassword,
    });
    if (result.ok) {
      localServer = result;
      // The window loads from localhost regardless of what the baked address
      // says: on a server install the API is right here.
      _config = { ...currentConfig(), serverUrl: `http://localhost:${result.apiPort}` };
    }
    return result;
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
}

// A server install that cannot start its own database must say so in a window.
// Quitting silently, or showing a blank browser error, leaves the librarian
// with nothing to act on.
function showFatalStartupError(detail) {
  const { BrowserWindow } = require("electron");
  const win = new BrowserWindow({
    width: 820,
    height: 620,
    title: "Aether LMS — server could not start",
    autoHideMenuBar: true,
  });
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    body{font-family:Segoe UI,system-ui,sans-serif;background:#0f172a;color:#e2e8f0;padding:32px;line-height:1.6}
    h1{font-size:20px;margin:0 0 8px} p{margin:0 0 16px;color:#94a3b8}
    pre{background:#1e293b;padding:16px;border-radius:10px;white-space:pre-wrap;font-size:13px;
        color:#fca5a5;border:1px solid #334155}
    code{background:#1e293b;padding:2px 6px;border-radius:4px;color:#bae6fd}</style></head><body>
    <h1>This server PC could not start its database</h1>
    <p>Nothing was changed. Fix the cause below, then close this window and reopen Aether LMS.</p>
    <pre>${String(detail).replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]))}</pre>
    </body></html>`;
  win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
  if (mainWindow) mainWindow = null;
}

// A server that also serves students may be locked *during a session* but must
// never be locked while idle: locking an idle server PC strands the librarian
// with no way in except Ctrl+M.
// Roles that run the API and database on this PC, and so advertise themselves.
function hostsServer(config) {
  const role = normalizeRole(config);
  return role === "server" || role === "server-login" || role === "server-locked";
}

function locksMayApply(sessionOnly) {
  const config = currentConfig();
  if (sessionOnly) return roleLocksOnSession(config);
  return roleLocksIdle(config);
}

// The address currently in use. When failover is configured this is whichever
// server answered last, which may not be the primary in config.json.
let activeServerUrl = null;

function currentServerUrl() {
  return activeServerUrl || currentConfig().serverUrl;
}

// Picks the address this run should talk to.
//
// Two mechanisms, in order:
//   1. Failover across an explicitly configured list (serverUrls).
//   2. LAN discovery, when the configured address does not answer at all.
//      A baked installer carries one hardcoded address; if the server's IP
//      changed, discovery is the only way the PC recovers without a rebuild.
//      adoptDiscoveredServer() also writes the new address to config.json, so
//      this costs 4 seconds on the first boot after a change and nothing on
//      every boot after that.
async function resolveActiveServerAsync() {
  const config = currentConfig();
  try {
    if (serverList(config).length >= 2) {
      const url = await resolveActiveServer(config);
      if (url) {
        if (url !== config.serverUrl) console.log(`[kiosk] primary down, using ${url}`);
        activeServerUrl = url;
        return;
      }
    }
  } catch { /* fall through to discovery */ }

  try {
    const adopted = await adoptDiscoveredServer(config);
    if (adopted) {
      console.log(`[kiosk] adopted discovered server ${adopted}`);
      activeServerUrl = adopted;
      // currentConfig() is cached; refresh so startPageFor() and the SSE
      // connection point at the address we just adopted.
      _config = loadConfig();
    }
  } catch { /* keep the primary; the error page explains the problem */ }
}

// ─── Global-shortcut lockdown helpers ──────────────────────────────────────────
// Block Alt+F4, Super, Super+D/L/R/Tab, Ctrl+Escape so students can't escape
// to the desktop while the session is locked or active.
const LOCKDOWN_SHORTCUTS = ["Alt+F4", "Super", "Super+D", "Super+L", "Super+R", "Super+Tab", "Ctrl+Escape"];

function registerShortcuts() {
  for (const a of LOCKDOWN_SHORTCUTS) {
    try { globalShortcut.register(a, () => {}); } catch { }
  }
}

function unregisterShortcuts() {
  for (const a of LOCKDOWN_SHORTCUTS) {
    try { globalShortcut.unregister(a); } catch { }
  }
}

// ─── Lock / Session-active / Unlock ────────────────────────────────────────────
// lock()            — full kiosk lockdown (server-initiated or set-locked true)
// sessionActive()   — same chrome as lock(), but session is still running
// unlock()          — release everything
function applyKioskChrome() {
  if (!mainWindow) return;
  mainWindow.setTitle("Aether LMS Kiosk");
  mainWindow.setFullScreen(true);
  mainWindow.setAlwaysOnTop(true, "screen-saver");
  mainWindow.setMenuBarVisibility(false);
  mainWindow.setClosable(false);
  mainWindow.setMinimizable(true);
  mainWindow.show();
  mainWindow.focus();
  registerShortcuts();
}

function lock() {
  if (!mainWindow) return;
  // Only a dedicated student station locks while idle. This is what stops a
  // server that serves students from locking itself outside a session.
  if (!locksMayApply(false)) return;
  isLocked = true;
  isSessionActive = false;
  isDesktopMode = false;
  closeBadge();
  applyKioskChrome();
}

function sessionActive() {
  if (!mainWindow) return;
  if (!locksMayApply(true)) return;
  isSessionActive = true;
  isLocked = false;
  isDesktopMode = false;
  closeBadge();
  applyKioskChrome();
}

function unlock() {
  if (!mainWindow) return;
  isLocked = false;
  isSessionActive = false;
  unregisterShortcuts();
  mainWindow.setFullScreen(false);
  mainWindow.setAlwaysOnTop(false);
  mainWindow.setClosable(true);
  mainWindow.setMinimizable(true);
  mainWindow.show();
  mainWindow.focus();
}

// ─── Desktop mode — badge floats on the side, desktop stays visible ──────────
function closeBadge() {
  if (badgeWindow && !badgeWindow.isDestroyed()) {
    const b = badgeWindow;
    badgeWindow = null;
    b.close();
  }
  badgeWindow = null;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function createBadge(sessionInfo) {
  closeBadge();

  const name = escapeHtml((sessionInfo && sessionInfo.name) ? sessionInfo.name : "Student");
  const pc = String((sessionInfo && sessionInfo.computerNumber) ? sessionInfo.computerNumber : "?").padStart(2, "0");

  const workArea = screen.getPrimaryDisplay().workArea;
  const width = 340;
  const height = 108;

  badgeWindow = new BrowserWindow({
    width,
    height,
    x: workArea.x + workArea.width - width - 16,
    y: workArea.y + 16,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    // Fixed position: students must not be able to drag the session badge away.
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    backgroundColor: "#0f172a",
    webPreferences: {
      // The badge is trusted app chrome, but it still must not run with Node
      // access. It talks to the main process via the shared preload bridge.
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const badgeHtml = `<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background:#0f172a;font-family:sans-serif;overflow:hidden;user-select:none">
  <div style="display:flex;flex-direction:column;gap:8px;padding:12px 14px;box-sizing:border-box">
    <div style="display:flex;align-items:center;gap:8px">
      <div style="width:8px;height:8px;border-radius:50%;background:#4ade80;animation:pulse 2s infinite;flex-shrink:0"></div>
      <span style="color:white;font-size:14px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1">${name}</span>
      <span style="color:rgba(255,255,255,0.5);font-size:12px;flex-shrink:0">PC ${pc}</span>
    </div>
    <div id="actions" style="display:flex;gap:10px">
      <button id="end" style="flex:1;background:#1e293b;color:#fca5a5;border:1px solid #7f1d1d;border-radius:10px;padding:10px 0;font-size:12px;font-weight:600;cursor:pointer">End Session</button>
      <button id="back" style="flex:1;background:#2563eb;color:white;border:none;border-radius:10px;padding:10px 0;font-size:13px;font-weight:700;cursor:pointer">↩ Back to Kiosk</button>
    </div>
    <div id="confirm" style="display:none;gap:10px">
      <span style="color:#fca5a5;font-size:11px;align-self:center;flex:1">End this session?</span>
      <button id="cancel" style="background:#334155;color:white;border:none;border-radius:8px;padding:8px 12px;font-size:12px;font-weight:600;cursor:pointer">Cancel</button>
      <button id="really" style="background:#dc2626;color:white;border:none;border-radius:8px;padding:8px 12px;font-size:12px;font-weight:700;cursor:pointer">Yes, end</button>
    </div>
  </div>
  <style>@keyframes pulse{0%,100%{opacity:1}50%{opacity:.5}}</style>
  <script>
    // "End Session" is destructive, so it asks for confirmation first — a
    // single misclick on the badge must never log the student out.
    const actions = document.getElementById('actions');
    const confirmBox = document.getElementById('confirm');

    document.getElementById('end').onclick = () => {
      actions.style.display = 'none';
      confirmBox.style.display = 'flex';
    };
    document.getElementById('cancel').onclick = () => {
      confirmBox.style.display = 'none';
      actions.style.display = 'flex';
    };
    document.getElementById('really').onclick = () => window.aetherKiosk.endSession();
    document.getElementById('back').onclick = () => window.aetherKiosk.restore();
  </script>
</body>
</html>`;

  badgeWindow.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(badgeHtml));

  badgeWindow.on("closed", () => {
    // Badge closed by hand — bring the kiosk window back
    if (badgeWindow !== null) {
      badgeWindow = null;
      if (isDesktopMode) exitDesktopMode();
    }
  });
}

function enterDesktopMode(sessionInfo) {
  if (!mainWindow || isDesktopMode) return;
  isDesktopMode = true;

  // "Desktop mode" means the student may use the PC, so Windows shortcuts are
  // released — but the kiosk window itself STAYS fullscreen and on top. It used
  // to call minimize(), which dropped the student onto a bare desktop with only
  // a small floating badge and no way to get back.
  mainWindow.setTitle("Aether LMS Session");
  mainWindow.setFullScreen(true);
  mainWindow.setAlwaysOnTop(true, "screen-saver");
  mainWindow.setClosable(false);
  mainWindow.show();
  mainWindow.focus();

  mainWindow.webContents.send("kiosk:desktop-mode-changed", true);
}

function exitDesktopMode() {
  isDesktopMode = false;
  closeBadge();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    // Re-apply kiosk chrome so the window is locked again before we hand
    // control back to the React layer.
    if (isLocked || isSessionActive) {
      applyKioskChrome();
      registerShortcuts();
    }
    mainWindow.webContents.send("kiosk:desktop-mode-changed", false);
  }
}

// ─── Connect to server SSE for remote lock/unlock ─────────────────────────────
function connectToServerEvents(serverUrl) {
  const url = new URL(`${serverUrl}/api/kiosk/events`);
  const protocol = url.protocol === "https:" ? require("https") : require("http");

  function connect() {
    const req = protocol.get(url.href, (res) => {
      res.setEncoding("utf8");
      let buffer = "";
      res.on("data", (chunk) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          if (line.startsWith("data: ")) {
            try {
              const data = JSON.parse(line.slice(6));
              if (data.type === "lock") lock();
              else if (data.type === "unlock") unlock();
              else if (data.type === "session") sessionActive();
            } catch { }
          }
        }
      });
      res.on("end", () => setTimeout(connect, 5000));
    });
    req.on("error", () => setTimeout(connect, 5000));
    req.end();
  }
  connect();
}

// ─── Create window ────────────────────────────────────────────────────────────
function createWindow() {
  const config = currentConfig();
  const serverUrl = currentServerUrl();
  // Server and librarian roles open straight into the admin dashboard; a server
  // that also serves students, and a kiosk, open the student login.
  const startUrl = startPageFor({ ...config, serverUrl });
  const unlockedRole = roleIsUnlocked();

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    frame: false,
    autoHideMenuBar: true,
    backgroundColor: "#0f172a",
    title: "Aether LMS Kiosk",
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      // The preload only uses contextBridge/ipcRenderer, which work in a
      // sandboxed renderer, so enable the OS-level sandbox too.
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  mainWindow.webContents.on("before-input-event", (event, input) => {
    if (!isLocked && !isSessionActive) return;
    const key = input.key?.toLowerCase();
    if (key === "f12" ||
      (input.control && input.shift && key === "i") ||
      (input.control && input.shift && key === "j") ||
      (input.control && key === "u")) {
      event.preventDefault();
    }
  });

  mainWindow.webContents.on("context-menu", (e) => { if (isLocked || isSessionActive) e.preventDefault(); });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // Only hand http(s) links to the system browser; never launch arbitrary
    // protocols (file:, smb:, custom handlers) from the renderer.
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        shell.openExternal(url);
      }
    } catch {
      /* ignore malformed URLs */
    }
    return { action: "deny" };
  });

  // When a server goes down mid-session, try the next configured address before
  // showing an error. A single-server deployment just falls straight through.
  let failoverInFlight = false;
  async function tryFailover() {
    if (failoverInFlight) return false;
    const list = serverList(config);
    if (list.length < 2) return false;
    failoverInFlight = true;
    try {
      const remaining = list.filter((u) => u !== serverUrl);
      for (const candidate of remaining) {
        const check = await probeServer(candidate);
        if (check.ok) {
          activeServerUrl = check.url;
          const page = startPageFor({ ...config, serverUrl: check.url });
          console.log(`[kiosk] failing over to ${check.url}`);
          await mainWindow.loadURL(page);
          connectToServerEvents(check.url);
          return true;
        }
      }
      return false;
    } finally {
      failoverInFlight = false;
    }
  }

  mainWindow.webContents.on("did-fail-load", (_e, code) => {
    if (code === -3) return;
    // A dead primary with a live standby should switch over silently.
    tryFailover().then((switched) => { if (!switched) showLoadError(); });
  });

  function showLoadError() {
    // Unlocked roles get a plain retry page; only the kiosk should look locked.
    if (unlockedRole) {
      mainWindow && mainWindow.loadURL(
        `data:text/html,<body style="background:%23f8fafc;color:%23334155;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center;max-width:460px"><h2>Cannot reach the Aether LMS server</h2><p style="color:%2364748b;font-size:14px">Tried <code>${serverUrl}</code>. Start the server, then press Ctrl+R to retry.</p></div></body>`
      );
      return;
    }
    mainWindow && mainWindow.loadURL(
      `data:text/html,<body style="background:#0f172a;color:white;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center"><h2>Aether LMS</h2><p>Cannot connect to server.</p><p style="color:#94a3b8;font-size:13px">Make sure the server is running, then press Ctrl+R to retry.</p></div></body>`
    );
  }

  mainWindow.once("ready-to-show", () => {
    mainWindow.setClosable(true);
    mainWindow.setMinimizable(true);
    mainWindow.setFullScreen(false);
    mainWindow.show();
    mainWindow.focus();
  });

  mainWindow.loadURL(startUrl).catch((err) => {
    console.error("[kiosk] Failed to load URL:", startUrl, err);
  });

  mainWindow.webContents.on("render-process-gone", (_e, details) => {
    console.error("[kiosk] render-process-gone", details);
  });

  mainWindow.webContents.on("preload-error", (_e, preloadPath, err) => {
    console.error("[kiosk] preload-error", preloadPath, err);
  });

  mainWindow.on("close", (e) => { if (isLocked || isSessionActive) e.preventDefault(); });

  // Restored from the taskbar while in desktop mode — leave desktop mode
  mainWindow.on("restore", () => {
    if (isDesktopMode) exitDesktopMode();
  });
}

// ─── IPC handlers ─────────────────────────────────────────────────────────────

ipcMain.on("kiosk:lock", () => lock());
ipcMain.on("kiosk:unlock", () => unlock());
ipcMain.on("kiosk:session-active", () => sessionActive());
// Backwards-compatible: accepts boolean true/false (old API) or
// string "locked" | "session" | "unlocked" (new API).
ipcMain.on("kiosk:set-locked", (_e, locked) => {
  if (locked === "session") sessionActive();
  else if (locked === "locked" || locked === true) lock();
  else if (locked === "unlocked" || locked === false) unlock();
  else if (locked) lock(); // unknown truthy -> lock
  else unlock();
});

// System idle time (seconds) — used by kiosk to detect real OS-level inactivity
ipcMain.handle("kiosk:get-system-idle-time", async () => {
  try {
    return powerMonitor.getSystemIdleTime();
  } catch {
    return 0;
  }
});

// Desktop mode from React session hook
ipcMain.on("kiosk:set-desktop-mode", (_e, enabled, sessionInfo) => {
  if (enabled) enterDesktopMode(sessionInfo);
  else if (isDesktopMode) exitDesktopMode();
});

// Go to Desktop button
ipcMain.on("kiosk:desktop-mode", (_e, sessionInfo) => {
  if (!roleServesStudents(currentConfig())) return;
  enterDesktopMode(sessionInfo);
});

// Restore from desktop mode
ipcMain.on("kiosk:restore", () => exitDesktopMode());

// End Session button on the floating badge — forward to the React page
ipcMain.on("kiosk:end-session", () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("kiosk:end-session");
  }
});

// ─── First-run setup ─────────────────────────────────────────────────────────
// Shown once, when config.json has no mode yet. Writes the role, then restarts
// so every role-dependent decision is made against a settled config.

let setupWindow = null;

ipcMain.handle("setup:probe", async (_e, url) => probeServer(url));

ipcMain.handle("setup:discover", async () => {
  return listenForServers(3500);
});

ipcMain.handle("setup:complete", async (_e, payload) => {
  try {
    const mode = payload && payload.mode;
    if (!["server", "server-login", "kiosk", "librarian"].includes(mode)) {
      return { ok: false, error: "Unknown role." };
    }

    const hostsDb = mode === "server" || mode === "server-login";
    let serverUrl = "http://localhost:3000";
    let serverUrls = [];
    if (!hostsDb) {
      const normalized = normalizeUrl(payload.serverUrl);
      if (!normalized) return { ok: false, error: "Enter a valid server address." };
      // Re-verify before saving: a typo here means a student PC that can never
      // log anyone in, which is far harder to diagnose later than right now.
      const check = await probeServer(normalized);
      if (!check.ok) return { ok: false, error: "That server did not respond. Check the address." };
      serverUrl = normalized;

      // Backup addresses are optional, but an unusable one must not be saved
      // silently: it would only surface later, during an outage.
      const rawBackups = Array.isArray(payload.serverUrls) ? payload.serverUrls : [];
      for (const raw of rawBackups) {
        const backup = normalizeUrl(raw);
        if (!backup) return { ok: false, error: `Backup address looks wrong: ${raw}` };
        if (backup !== serverUrl && !serverUrls.includes(backup)) serverUrls.push(backup);
      }
    }

    const previous = currentConfig();
    saveConfig({
      mode,
      serverUrl,
      ...(serverUrls.length ? { serverUrls } : {}),
      // A student station (and nothing else) starts with Windows. A server that
      // also serves students deliberately does not: it is still a server, and
      // hijacking the librarian's login screen would be unwelcome.
      autoLaunch: mode === "kiosk",
      // Carry over any operator tweaks already present.
      ...(previous.disableGpu ? { disableGpu: true } : {}),
    });

    _config = null;
    relaunchAfterSetup();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err && err.message) || "Could not save settings." };
  }
});

function relaunchAfterSetup() {
  try {
    if (setupWindow && !setupWindow.isDestroyed()) setupWindow.destroy();
  } catch { }
  setupWindow = null;
  app.relaunch();
  app.exit(0);
}

function showSetupWindow() {
  if (setupWindow && !setupWindow.isDestroyed()) {
    setupWindow.focus();
    return;
  }
  // Prefill: an existing config (after "Reset setup") or a server-ip.txt placed
  // next to the installer, which keeps bulk deployment scriptable.
  const existing = loadConfig();
  const prefill = {};
  if (existing.serverUrl && !existing.serverUrl.includes("localhost")) {
    prefill.serverUrl = existing.serverUrl;
  }
  try {
    const sidecar = path.join(path.dirname(process.execPath), "server-ip.txt");
    const alt = path.join(__dirname, "..", "server-ip.txt");
    for (const candidate of [sidecar, alt]) {
      if (fs.existsSync(candidate)) {
        const first = fs.readFileSync(candidate, "utf8").split(/\r?\n/)[0].trim();
        const normalized = normalizeUrl(first);
        if (normalized) prefill.serverUrl = normalized;
        break;
      }
    }
  } catch { }
  setupWindow = openSetupWindow(prefill, () => { setupWindow = null; });
}

// Exposed for the diagnostics page / support: re-run the role chooser.
ipcMain.on("kiosk:reset-setup", () => {
  clearConfig();
  app.relaunch();
  app.exit(0);
});

// ─── Global shortcuts ─────────────────────────────────────────────────────────
app.whenReady().then(() => {
  const config = currentConfig();

  // No role chosen yet → this is a fresh install. Show the setup screen and
  // stop here; completeSetup() relaunches into the chosen role.
  if (!setupComplete(config)) {
    showSetupWindow();
    return;
  }

  const serverUrl = config.serverUrl;

  // Server role: advertise this PC on the LAN so client installs find it
  // without anyone typing an IP address. This stays on even when the server
  // also serves students — it is still the box that owns the database.
  if (hostsServer(config)) {
    discoveryBeacon = startDiscoveryBeacon();
  }

  // Auto-launch on login is wanted by kiosks, not by the server or a
  // librarian's own workstation.
  const startsOnLogin = normalizeRole(config) === "kiosk" || roleLocksIdle(config);
  if (config.autoLaunch !== false && startsOnLogin) {
    app.setLoginItemSettings({
      openAtLogin: true,
      openAsHidden: false,
      name: "Aether LMS Kiosk",
    });
  } else if (config.mode) {
    // Clear a stale login item left behind by a previous kiosk role.
    app.setLoginItemSettings({ openAtLogin: false, name: "Aether LMS Kiosk" });
  }

  // A server install carries its own database and API. Start them before the
  // window loads, otherwise the window asks for /admin from an API that is not
  // listening yet and shows a load error on a perfectly healthy machine.
  //
  // A server that also serves students (server-login) gets the same treatment:
  // it still owns the database.
  const bootLocalServer = hostsServer(config) && !isExternallyHosted(config);

  const afterEnvironment = bootLocalServer
    ? startBundledStack(config).then((result) => {
        if (!result.ok) {
          showFatalStartupError(result.error);
          return false;
        }
        return true;
      })
    : Promise.resolve(true);

  afterEnvironment.then((ready) => {
    if (!ready) return;
    // Pick a reachable server up front so a dead primary does not flash an
    // error page before failover has had a chance to run.
    resolveActiveServerAsync().then(() => {
      createWindow();
      connectToServerEvents(currentServerUrl());
    });
  });

  globalShortcut.register("Control+R", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.executeJavaScript(`
        window.localStorage.setItem('kiosk_reload_in_progress', 'true');
      `).then(() => {
        mainWindow.webContents.reload();
      }).catch(() => {
        mainWindow.webContents.reload();
      });
    }
  });
  globalShortcut.register("Control+M", () => {
    isLocked = false;
    isSessionActive = false;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setClosable(true);
      mainWindow.setFullScreen(false);
    }
    app.quit();
  });
  globalShortcut.register("Control+Q", () => {
    if (!isLocked && !isSessionActive) app.quit();
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
  if (discoveryBeacon) { try { discoveryBeacon.stop(); } catch { } }
  // Kill the API and PostgreSQL this app started. A stray postgres.exe would
  // hold the data directory open and make the next launch fail to start.
  if (localServer) { try { localServer.stop(); } catch { } }
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) { app.quit(); }
else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}
