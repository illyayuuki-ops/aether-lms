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

// Throws rather than exits.
//
// process.exit() does NOT run finally blocks, so calling it while
// config.default.json holds the baked role left the baked file behind. That is
// exactly how a "mode": "server" build got committed to main and turned every
// later student installer into a server install. Throwing lets the restore in
// finally() run first; the CLI wrapper at the bottom prints and exits.
function buildFailure(msg) {
  const err = new Error(msg);
  err.aetherBuildFailure = true;
  return err;
}

function fail(msg) {
  throw buildFailure(msg);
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
  // anyway. A student build no longer needs an address supplied by hand: the
  // kiosk finds the server on the LAN at first boot (adoptDiscoveredServer in
  // config.js). Baking a guessed address is worse than baking none, because a
  // stale guess is indistinguishable from a working one until deployment.
  const needsUrl = args.role !== "server" && args.role !== "kiosk";
  let serverUrl = "";
  if (needsUrl) {
    if (!args.serverUrl) {
      fail(
        "A server address is required for a librarian install.\n\n" +
          "  Example:\n" +
          "    pnpm --dir artifacts/kiosk-electron run build:librarian -- http://192.168.1.135:3000\n\n" +
          "  Student installs discover the server themselves and need no address.\n"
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

  // Safety net: the tracked config.default.json must be a NEUTRAL default with
  // no "mode" key. If it is not, a previous build left a baked value behind
  // and every future build inherits it. This actually happened - a stray
  // "mode": "server" was committed, which would have silently turned every
  // student installer into a server build.
  if (fs.existsSync(CONFIG_DEFAULT)) {
    try {
      const tracked = JSON.parse(fs.readFileSync(CONFIG_DEFAULT, "utf8"));
      if (tracked && typeof tracked === "object" && "mode" in tracked) {
        fail(
          "config.default.json has a baked role (" + tracked.mode + ") and should be neutral.\n\n" +
            "  Restore it before building:\n" +
            "    git checkout -- artifacts/kiosk-electron/config.default.json\n"
        );
      }
    } catch (err) {
      fail("config.default.json is not valid JSON: " + err.message);
    }
  } else {
    // Never present is also wrong: the app reads it as its fallback.
    fail(
      "config.default.json is missing.\n\n" +
        "  Restore it:\n" +
        "    git checkout -- artifacts/kiosk-electron/config.default.json\n"
    );
  }

  const config = {
    mode: args.role,
    // Server: itself. Kiosk without an address: an unreachable placeholder, so
    // the first-boot probe fails fast and discovery takes over immediately
    // instead of hanging on a made-up address.
    serverUrl:
      args.role === "server"
        ? "http://localhost:3000"
        : serverUrl || "http://0.0.0.0:3000",
    autoLaunch: true,
    comment:
      "Generated by scripts/build-kiosk.js. Baked at build time so this " +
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
  let pkgTextForRestore = null;
  try {
    fs.writeFileSync(
      CONFIG_DEFAULT,
      JSON.stringify(config, null, 2) + "\n",
      "utf8"
    );

    // A server install ships the database, the API and the schema. A student
    // install ships none of them.
    //
    // These are written into package.json for the duration of the build rather
    // than passed as --config.extraResources=<json>. That flag is NOT parsed as
    // JSON: there is no JSON.parse anywhere in electron-builder's option
    // handling, so the value is treated as a literal string and silently
    // produces nothing. The build then succeeds and the installer quietly has
    // no database in it - which is exactly what happened once.
    //
    // package.json is rewritten here and restored in the same finally block
    // that restores config.default.json.
    const SERVER_RESOURCES = [
      { from: "config.default.json", to: "config.default.json" },
      { from: "migrations", to: "migrations" },
      { from: "server", to: "server" },
      { from: "postgres", to: "postgres" },
    ];
    // An export of the existing library, produced by
    // scripts/export-for-installer.ps1 and dropped in the repository root,
    // travels inside the installer and is imported on first launch.
    const SEED_FILE = path.join(ROOT, "..", "..", "seed-data.sql");
    if (fs.existsSync(SEED_FILE)) {
      SERVER_RESOURCES.push({ from: "seed-data.sql", to: "seed-data.sql" });
    }
    const BASE_RESOURCES = [{ from: "config.default.json", to: "config.default.json" }];

    const pkgText = fs.readFileSync(PACKAGE_JSON, "utf8");
    pkgTextForRestore = pkgText;
    const pkgJson = JSON.parse(pkgText);
    pkgJson.build.extraResources =
      args.role === "server" ? SERVER_RESOURCES : BASE_RESOURCES;
    fs.writeFileSync(PACKAGE_JSON, JSON.stringify(pkgJson, null, 2) + "\n", "utf8");

    // A server install has to run with no repo and no prerequisites, so the
    // database engine, the built API, the web UI and the migrations are staged
    // into the app before packaging. A student install gets none of this: it is
    // a network client with no database.
    //
    // This runs BEFORE electron-builder is resolved. When it was the other way
    // round, a missing electron-builder aborted the build before the staging
    // ever ran, so the reported reason had nothing to do with the real problem.
    if (args.role === "server") {
      console.log("  Staging the database and API for a standalone server...");

      const seedSrc = path.join(ROOT, "..", "..", "seed-data.sql");
      if (fs.existsSync(seedSrc)) {
        const rows = fs.readFileSync(seedSrc, "utf8")
          .split(/\r?\n/).filter((l) => /^INSERT INTO\s/i.test(l.trim())).length;
        fs.copyFileSync(seedSrc, path.join(ROOT, "seed-data.sql"));
        console.log(`  seed-data.sql        ${rows} rows will be imported on first launch`);
        if (rows === 0) {
          fail(
            "seed-data.sql contains no INSERT statements, so this build would\n" +
            "  install an empty library. Re-run scripts/export-for-installer.ps1."
          );
        }
      } else {
        console.log("  seed-data.sql        none - the installer starts with an empty database");
      }

      for (const script of ["bundle-postgres.js", "stage-server-assets.js"]) {
        const staged = spawnSync(process.execPath, [path.join(__dirname, script)], {
          cwd: ROOT,
          stdio: "inherit",
        });
        if (staged.status !== 0) {
          fail(
            script +
              " failed. This build would not work on a clean PC, so it was stopped."
          );
        }
      }
    } else {
      // A stale postgres/ from an earlier server build must not leak into a
      // student installer. extraResources already excludes it, but leaving the
      // folder behind invites exactly that mistake.
      for (const leaked of ["postgres", "server", "migrations"]) {
        try { fs.rmSync(path.join(ROOT, leaked), { recursive: true, force: true }); } catch { }
      }
    }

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
    // Put package.json back exactly as it was, before anything else. A build
    // killed mid-way must not leave a server-shaped package.json behind.
    if (typeof pkgTextForRestore === "string") {
      try { fs.writeFileSync(PACKAGE_JSON, pkgTextForRestore, "utf8"); } catch { /* read-only tree */ }
    }
    // Always restore the tracked default, even if the build threw.
    if (original !== null) {
      fs.writeFileSync(CONFIG_DEFAULT, original, "utf8");
      // Prove it: a silent failure here poisons every later build.
      try {
        const after = fs.readFileSync(CONFIG_DEFAULT, "utf8");
        if (after !== original) {
          console.error(
            "\n  WARNING: config.default.json did not restore cleanly.\n" +
              "  Run: git checkout -- artifacts/kiosk-electron/config.default.json\n"
          );
        }
      } catch { /* nothing more we can do */ }
    } else {
      try { fs.unlinkSync(CONFIG_DEFAULT); } catch { }
    }
  }

  if (exitCode !== 0) {
    fail("Build failed. config.default.json has been restored.");
  }

  console.log("");
  if (args.role === "server") {
    console.log(`  Done. Standalone server installer is in ${path.join(ROOT, args.outDir || "release")}`);
    console.log("  It contains PostgreSQL and the API. No Node, no pnpm, no .env.");
  } else {
    console.log(`  Done. Installer is in ${path.join(ROOT, args.outDir || "release")}`);
  }
  console.log("  Copy it to the PC and double-click. No setup screen.");
  console.log("");
}

try {
  main();
} catch (err) {
  if (err && err.aetherBuildFailure) {
    console.error(`\n  ${err.message}\n`);
    process.exit(1);
  }
  throw err;
}
