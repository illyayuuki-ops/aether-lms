"use strict";
// ─── First-run setup window ─────────────────────────────────────────────────
//
// One screen, three roles. Rendered as a local data: URL so it works even when
// no server is reachable yet — which is the whole point, since choosing the
// server address is what the screen is for.

const path = require("node:path");
const { BrowserWindow } = require("electron");
const {
  normalizeUrl,
  probeServer,
  listenForServers,
  saveConfig,
} = require("./config");

const ROLES = [
  {
    id: "server",
    title: "Server (this PC)",
    blurb: "Runs the database and the website, and advertises itself so other PCs find it.",
  },
  {
    id: "kiosk",
    title: "Student kiosk",
    blurb: "Locks the PC down and shows the student login screen.",
  },
  {
    id: "librarian",
    title: "Librarian only",
    blurb: "Your own PC. Opens the admin dashboard, never locks.",
  },
];

function buildSetupHtml(prefill) {
  // Serialised with JSON.stringify so values cannot break out of the script tag.
  const rolesJson = JSON.stringify(ROLES);
  const prefillJson = JSON.stringify(prefill || {});

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Aether LMS — Set up this PC</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    background: #0f172a; color: #e2e8f0;
    font-family: "Segoe UI", system-ui, sans-serif; padding: 24px;
  }
  .card {
    width: 100%; max-width: 620px; background: #1e293b; border: 1px solid #334155;
    border-radius: 20px; padding: 32px; box-shadow: 0 24px 64px rgba(0,0,0,.45);
  }
  h1 { margin: 0 0 4px; font-size: 24px; }
  .sub { margin: 0 0 24px; color: #94a3b8; font-size: 14px; }
  .roles { display: grid; gap: 10px; margin-bottom: 24px; }
  .role {
    display: flex; gap: 14px; align-items: flex-start; padding: 16px;
    border: 2px solid #334155; border-radius: 14px; cursor: pointer;
    transition: border-color .15s, background .15s;
  }
  .role:hover { border-color: #475569; background: #243146; }
  .role.selected { border-color: #3b82f6; background: #1e3a5f; }
  .role input { margin-top: 3px; accent-color: #3b82f6; width: 18px; height: 18px; }
  .role .t { font-weight: 600; font-size: 15px; }
  .role .b { color: #94a3b8; font-size: 13px; margin-top: 3px; line-height: 1.4; }
  .field { margin-bottom: 16px; }
  label { display: block; font-size: 13px; font-weight: 600; color: #cbd5e1; margin-bottom: 6px; }
  .row { display: flex; gap: 8px; }
  input[type=text] {
    flex: 1; padding: 12px 14px; border-radius: 10px; border: 2px solid #334155;
    background: #0f172a; color: #e2e8f0; font-size: 14px; outline: none;
  }
  input[type=text]:focus { border-color: #3b82f6; }
  button {
    padding: 12px 18px; border-radius: 10px; border: none; font-size: 14px;
    font-weight: 600; cursor: pointer; font-family: inherit;
  }
  .ghost { background: #334155; color: #e2e8f0; }
  .ghost:hover { background: #475569; }
  .primary { background: #3b82f6; color: #fff; width: 100%; padding: 14px; }
  .primary:hover { background: #2563eb; }
  .primary:disabled { background: #1e3a5f; color: #64748b; cursor: not-allowed; }
  .hint { font-size: 12px; color: #64748b; margin-top: 6px; line-height: 1.5; }
  .status { font-size: 13px; margin-top: 10px; min-height: 18px; }
  .ok { color: #4ade80; }
  .warn { color: #fbbf24; }
  .bad { color: #f87171; }
  #netFields.hidden, #serverFields.hidden, .hidden { display: none; }
  .check {
    display: flex; gap: 12px; align-items: flex-start; padding: 14px;
    border: 2px solid #334155; border-radius: 12px; cursor: pointer; margin-bottom: 20px;
  }
  .check:hover { border-color: #475569; }
  .check input { margin-top: 3px; accent-color: #3b82f6; width: 17px; height: 17px; }
  .check .t { display: block; font-weight: 600; font-size: 14px; }
  .check .b { display: block; color: #94a3b8; font-size: 12px; margin-top: 3px; line-height: 1.45; }
  .advanced { border-top: 1px solid #334155; padding-top: 14px; margin-bottom: 16px; }
  .advanced summary { cursor: pointer; font-size: 13px; color: #94a3b8; font-weight: 600; }
  .advanced summary:hover { color: #cbd5e1; }
  textarea {
    width: 100%; margin-top: 8px; padding: 10px 12px; border-radius: 10px;
    border: 2px solid #334155; background: #0f172a; color: #e2e8f0;
    font-size: 13px; font-family: ui-monospace, monospace; outline: none; resize: vertical;
  }
  textarea:focus { border-color: #3b82f6; }
  code { background: #0f172a; padding: 1px 6px; border-radius: 4px; font-size: 12px; }
</style>
</head>
<body>
<div class="card">
  <h1>Set up this PC</h1>
  <p class="sub">Choose what this computer is for. You can change this later in Settings.</p>

  <div class="roles" id="roles"></div>

  <div id="serverFields" class="hidden">
    <label class="check">
      <input type="checkbox" id="serveStudents">
      <span>
        <span class="t">Let students log in on this PC too</span>
        <span class="b">Adds the student login screen alongside the admin dashboard.
        Turn this on if this server also sits in the library. It keeps Ctrl+M as
        the librarian's escape.</span>
      </span>
    </label>
  </div>

  <div id="netFields" class="hidden">
    <div class="field">
      <label for="serverUrl">Server address</label>
      <div class="row">
        <input id="serverUrl" type="text" placeholder="http://192.168.1.50:3000" autocomplete="off" spellcheck="false">
        <button class="ghost" id="scanBtn" type="button">Find server</button>
      </div>
      <div class="hint">
        Leave blank and click <b>Find server</b> if the server PC is already running on
        this network — it is detected automatically.
      </div>
      <div class="status" id="netStatus"></div>
    </div>

    <details class="advanced">
      <summary>Backup servers (optional)</summary>
      <div class="hint" style="margin-top:8px">
        One address per line, tried in order if the main server stops answering.
        A backup must run on the <b>same database</b> as the main server — see the
        README on why two separate databases will not stay in sync.
      </div>
      <textarea id="backupUrls" rows="2" placeholder="http://192.168.1.51:3000" spellcheck="false"></textarea>
      <div class="status" id="backupStatus"></div>
    </details>
  </div>

  <button class="primary" id="go" disabled>Continue</button>
  <div class="hint" id="goHint">Select a role to continue.</div>
</div>

<script>
  const ROLES = ${rolesJson};
  const PREFILL = ${prefillJson};

  const rolesEl   = document.getElementById("roles");
  const netFields = document.getElementById("netFields");
  const serverFields = document.getElementById("serverFields");
  const serveStudentsEl = document.getElementById("serveStudents");
  const backupUrlsEl = document.getElementById("backupUrls");
  const backupStatus = document.getElementById("backupStatus");
  const urlInput  = document.getElementById("serverUrl");
  const netStatus = document.getElementById("netStatus");
  const scanBtn   = document.getElementById("scanBtn");
  const goBtn     = document.getElementById("go");
  const goHint    = document.getElementById("goHint");

  let selected = null;
  let probedUrl = null;      // last address confirmed reachable
  let probing = false;

  function setStatus(text, cls) {
    netStatus.textContent = text || "";
    netStatus.className = "status " + (cls || "");
  }

  function renderRoles() {
    rolesEl.innerHTML = ROLES.map(r => \`
      <label class="role" data-id="\${r.id}">
        <input type="radio" name="role" value="\${r.id}">
        <span>
          <span class="t">\${r.title}</span>
          <span class="b">\${r.blurb}</span>
        </span>
      </label>\`).join("");
  }

  function selectRole(id) {
    selected = id;
    document.querySelectorAll(".role").forEach(el => {
      el.classList.toggle("selected", el.dataset.id === id);
    });
    const radio = document.querySelector('.role[data-id="' + id + '"] input');
    if (radio) radio.checked = true;

    const needsNetwork = id === "kiosk" || id === "librarian";
    netFields.classList.toggle("hidden", !needsNetwork);
    serverFields.classList.toggle("hidden", id !== "server");
    updateContinue();
    if (needsNetwork && !probedUrl && !urlInput.value.trim()) {
      autoScan();
    }
  }

  function updateContinue() {
    if (!selected) { goBtn.disabled = true; goHint.textContent = "Select a role to continue."; return; }
    if (selected === "server") {
      goBtn.disabled = false;
      goHint.textContent = serveStudentsEl.checked
        ? "This PC hosts the database and also shows the student login."
        : "This PC hosts the database and the website.";
      return;
    }
    if (probing) { goBtn.disabled = true; goHint.textContent = "Checking the server address…"; return; }
    // Require a confirmed reachable server: a typo here strands a student PC
    // with a kiosk screen that can never log anyone in.
    if (probedUrl) { goBtn.disabled = false; goHint.textContent = "This PC will use the server at " + probedUrl; return; }
    goBtn.disabled = true;
    goHint.textContent = "Enter a server address, or click Find server.";
  }

  async function probe(value) {
    if (!value || !value.trim()) { setStatus("Enter an address first.", "bad"); return; }
    probing = true; updateContinue();
    setStatus("Checking " + value + " …", "warn");
    const result = await window.aetherSetup.probeServer(value);
    probing = false;
    if (result.ok) {
      probedUrl = result.url;
      urlInput.value = result.url;
      if (result.database === "up") setStatus("Connected. Database is online.", "ok");
      else setStatus("Server answered, but its database is down.", "warn");
    } else {
      probedUrl = null;
      const reasons = {
        invalid: "That does not look like an address.",
        timeout: "No answer — is the server PC switched on?",
        "not-aether": "Something answered, but it is not Aether LMS.",
        ECONNREFUSED: "Nothing is listening on that address.",
        ENOTFOUND: "That host name could not be found.",
      };
      setStatus(reasons[result.reason] || ("Could not reach " + value + "."), "bad");
    }
    updateContinue();
  }

  // A PC often has several interfaces (Wi-Fi, Ethernet, a VPN, VirtualBox), so
  // the same server can answer from more than one address. Rank the replies so
  // the real LAN address wins over loopback and link-local.
  function rankAddress(url) {
    try {
      const host = new URL(url).hostname;
      if (host === "127.0.0.1" || host === "localhost") return 3;
      if (host.startsWith("169.254.")) return 2;   // link-local / APIPA
      if (/^10\./.test(host)) return 0;
      if (/^192\.168\./.test(host)) return 0;
      if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return 0;
      return 1;
    } catch { return 1; }
  }

  async function autoScan() {
    scanBtn.disabled = true;
    setStatus("Looking for a server on this network…", "warn");
    const found = await window.aetherSetup.discoverServers();
    scanBtn.disabled = false;

    if (!found.length) {
      setStatus("No server found automatically. Type its address above.", "warn");
      updateContinue();
      return;
    }

    found.sort((a, b) => rankAddress(a.url) - rankAddress(b.url));
    const best = found[0].url;
    urlInput.value = best;

    await probe(best);
    if (!probedUrl) {
      // The first choice did not answer; try the next distinct address.
      for (const candidate of found.slice(1)) {
        urlInput.value = candidate.url;
        await probe(candidate.url);
        if (probedUrl) break;
      }
    }
    if (probedUrl && found.length > 1) {
      setStatus("Connected to " + probedUrl + ". Found " + found.length +
        " addresses — change it above if this is the wrong one.", "ok");
    }
  }

  scanBtn.addEventListener("click", autoScan);
  urlInput.addEventListener("input", () => {
    // Any edit invalidates a previous confirmation.
    if (probedUrl && normalizeClient(urlInput.value) !== probedUrl) probedUrl = null;
    updateContinue();
  });
  urlInput.addEventListener("blur", () => {
    if (urlInput.value.trim() && !probedUrl) probe(urlInput.value);
  });
  urlInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); probe(urlInput.value); }
  });

  function parseBackups() {
    return String(backupUrlsEl.value || "")
      // Escaped for the template literal: these reach the page as /\\r?\\n/.
      .split(/\\r?\\n/)
      .map(l => l.trim())
      .filter(Boolean);
  }

  function normalizeClient(raw) {
    let v = String(raw || "").trim().replace(/\\/+$/, "");
    if (!v) return "";
    if (!/^https?:\\/\\//i.test(v)) v = "http://" + v;
    try { return new URL(v).origin; } catch { return ""; }
  }

  rolesEl.addEventListener("click", (e) => {
    const label = e.target.closest(".role");
    if (label) selectRole(label.dataset.id);
  });

  goBtn.addEventListener("click", async () => {
    if (!selected) return;
    goBtn.disabled = true;
    goBtn.textContent = "Applying…";
    const payload = {
      mode: selected,
      serverUrl: selected === "server" ? "http://localhost:3000" : (probedUrl || normalizeClient(urlInput.value)),
      serveStudents: selected === "server" ? serveStudentsEl.checked : false,
    };
    if (selected !== "server") {
      const backups = parseBackups();
      const invalid = backups.filter(b => !normalizeClient(b));
      if (invalid.length) {
        goBtn.disabled = false;
        goBtn.textContent = "Continue";
        setStatus("Backup server address looks wrong: " + invalid[0], "bad");
        return;
      }
      if (backups.length) payload.serverUrls = backups.map(normalizeClient);
    }
    const res = await window.aetherSetup.completeSetup(payload);
    if (!res || !res.ok) {
      goBtn.disabled = false;
      goBtn.textContent = "Continue";
      setStatus((res && res.error) || "Could not save the settings.", "bad");
    }
    // On success the main process closes this window and relaunches.
  });

  serveStudentsEl.addEventListener("change", updateContinue);

  // Prefill from an earlier attempt or a server-ip.txt next to the installer.
  if (PREFILL.serveStudents) serveStudentsEl.checked = true;
  if (PREFILL.serverUrls) backupUrlsEl.value = PREFILL.serverUrls.join("\\n");
  if (PREFILL.mode) selectRole(PREFILL.mode);
  if (PREFILL.serverUrl) urlInput.value = PREFILL.serverUrl;
  updateContinue();
</script>
</body>
</html>`;
}

function openSetupWindow(prefill, onDone) {
  const win = new BrowserWindow({
    width: 760,
    height: 780,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    title: "Aether LMS — Set up this PC",
    backgroundColor: "#0f172a",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "setup-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const html = buildSetupHtml(prefill);
  win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
  win.on("closed", () => { if (onDone) onDone(); });
  return win;
}

module.exports = { openSetupWindow, ROLES, normalizeUrl, probeServer, listenForServers, saveConfig };
