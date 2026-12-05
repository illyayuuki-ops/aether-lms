// Build a kiosk installer pre-configured for a known role and server.
//
// The problem this solves: a student PC needs two facts before it can run —
// where the server is, and what role it plays. The generic installer ships
// config.default.json with a localhost URL and no role, so every PC has to be
// walked through the four-card setup screen by hand. For a lab of 30 machines
// that is 30 chances to pick the wrong card.
//
// The fix is at build time, not install time. config.js already falls back to
// config.default.json inside the app package:
//
//   configCandidates() = [%APPDATA%\...\config.json,
//                         <resources>/config.default.json,
//                         <app>/config.default.json]
//
// So a build that bakes role + address into config.default.json produces an
// installer that needs no setup screen at all, with no NSIS macro and no
// post-install file copying.
//
// Usage (no PowerShell required):
//
//   pnpm --dir artifacts/kiosk-electron run build:student -- http://192.168.1.135:3000
//   pnpm --dir artifacts/kiosk-electron run build:server
//
// Output lands in artifacts/kiosk-electron/release/ with a distinct product
// name, so the server installer and the student installer can sit side by side.

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const CONFIG_DEFAULT = path.join(ROOT, "config.default.json");
const PACKAGE_JSON = path.join(ROOT, "package.json");

const ROLES = ["server", "server-login", "kiosk", "librarian"];

function fail(msg) {
  console.error(`\n  ${msg}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const out = { role: "kiosk", serverUrl: "", outDir: "" };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--role") out.role = argv[++i];
    else if (a.startsWith("--role=")) out.role = a.slice(7);
    else if (a === "--out") out.outDir = argv[++i];
    else if (a.startsWith("--out=")) out.outDir = a.slice(6);
    else rest.push(a);
  }
  // A bare first argument is the server URL, so the common case is one line.
  if (rest.length > 0) out.serverUrl = rest[0];
  return out;
}

// Mirrors normalizeUrl() in src/config.js so a typo fails here rather than on
// every student PC after install.
function normalizeUrl(raw) {
  if (typeof raw !== "string") return null;
  let value = raw.trim().replace(/\/+$/, "");
  if (!value) return null;
  if (!/^https?:\/\//i.test(value)) {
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

// Locate electron-builder's CLI entry point.
//
// Checked in order of reliability:
//   1. Resolve the package's declared "bin" via Node resolution - the most
//      exact answer and independent of where pnpm put the store.
//   2. The well-known relative path inside the package.
//   3. The pnpm/npm shim in node_modules/.bin (used only as a path here, never
//      executed through a shell).
function resolveElectronBuilderCli() {
  const candidates = [];

  try {
    const pkgJson = require.resolve("electron-builder/package.json", { paths: [ROOT] });
    const pkg = JSON.parse(fs.readFileSync(pkgJson, "utf8"));
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin && pkg.bin["electron-builder"];
    if (bin) candidates.push(path.join(path.dirname(pkgJson), bin));
  } catch { /* not resolvable from here; try the paths below */ }

  candidates.push(path.join(ROOT, "node_modules", "electron-builder", "cli.js"));
  candidates.push(path.join(ROOT, "node_modules", "electron-builder", "out", "cli", "cli.js"));

  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }

  fail(
    "Could not find electron-builder.\n\n" +
      "  Run this first, from the repository root:\n" +
      "    pnpm install --no-frozen-lockfile\n\n" +
      "  Looked for:\n    " + candidates.join("\n    ")
  );
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!ROLES.includes(args.role)) {
    fail(`Unknown role "${args.role}". Expected one of: ${ROLES.join(", ")}`);
  }

  // The server role is always localhost by definition; config.js rewrites it
  // anyway. Anything that points at a remote server needs an address.
  const needsUrl = args.role !== "server";
  let serverUrl = "";
  if (needsUrl) {
    if (!args.serverUrl) {
      fail(
        "A server address is required for a client install.\n\n" +
          "  Example:\n" +
          "    pnpm --dir artifacts/kiosk-electron run build:student -- http://192.168.1.135:3000\n"
      );
    }
    serverUrl = normalizeUrl(args.serverUrl);
    if (!serverUrl) {
      fail(
        `"${args.serverUrl}" is not a usable server address.\n\n` +
          "  Expected something like http://192.168.1.135:3000\n"
      );
    }
    if (/localhost|127\.0\.0\.1/i.test(serverUrl)) {
      console.warn(
        "\n  WARNING: this build points at localhost, which is correct only on\n" +
          "  the server PC itself. Student PCs will not be able to reach it.\n"
      );
    }
  }

  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON, "utf8"));
  const baseName = pkg.build.productName || "Aether LMS Kiosk";

  // Distinct product name and install path per role, so two builds do not
  // overwrite each other and Windows shows them as separate apps.
  const suffix =
    args.role === "kiosk" ? "Student" :
    args.role === "server" ? "Server" :
    args.role === "server-login" ? "Server + Login" :
    "Librarian";

  const productName = `${baseName} ${suffix}`;

  const config = {
    mode: args.role,
    serverUrl: args.role === "server" ? "http://localhost:3000" : serverUrl,
    autoLaunch: true,
    comment:
      "Generated by scripts/build-kiosk.mjs. Baked at build time so this " +
      "installer needs no setup screen. Rebuild if the server address changes.",
  };

  // Preserve any existing file so a failed build cannot leave the tree dirty.
  const original = fs.existsSync(CONFIG_DEFAULT)
    ? fs.readFileSync(CONFIG_DEFAULT, "utf8")
    : null;

  console.log("");
  console.log("  Baked configuration");
  console.log("  -------------------");
  console.log(`  role        : ${config.mode}`);
  console.log(`  serverUrl   : ${config.serverUrl}`);
  console.log(`  productName : ${productName}`);
  console.log("");

  let exitCode = 0;
  try {
    fs.writeFileSync(
      CONFIG_DEFAULT,
      JSON.stringify(config, null, 2) + "\n",
      "utf8"
    );

    // Run electron-builder's CLI through node directly, with NO shell.
    //
    // The product name contains spaces ("Aether LMS Kiosk Student"). With
    // shell:true - which spawnSync needs on Windows to find "npx" - Node joins
    // the argument array into a single command string, and those spaces split
    // it apart again. electron-builder then sees four arguments and exits with
    // "Unknown arguments: LMS, Kiosk, Student".
    //
    // Invoking the CLI entry point with node avoids the shell, so every
    // argument stays one argv element no matter what it contains.
    const cliPath = resolveElectronBuilderCli();
    const cliArgs = [
      cliPath,
      "--win",
      "--x64",
      "--config.productName=" + productName,
    ];
    if (args.outDir) {
      cliArgs.push("--config.directories.output=" + args.outDir);
    }

    console.log("  Building installer...");
    const result = spawnSync(process.execPath, cliArgs, {
      cwd: ROOT,
      stdio: "inherit",
    });
    exitCode = result.status == null ? 1 : result.status;
  } finally {
    // Always restore the tracked default, even if the build threw.
    if (original !== null) {
      fs.writeFileSync(CONFIG_DEFAULT, original, "utf8");
    } else {
      try { fs.unlinkSync(CONFIG_DEFAULT); } catch { }
    }
  }

  if (exitCode !== 0) {
    fail("Build failed. config.default.json has been restored.");
  }

  console.log("");
  console.log(`  Done. Installer is in ${path.join(ROOT, args.outDir || "release")}`);
  console.log("  Copy it to the PC and double-click. No setup screen.");
  console.log("");
}

main();
