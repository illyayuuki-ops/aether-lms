"use strict";
// Copies the bundled PostgreSQL binaries into the app's resources folder so
// electron-builder ships them.
//
// Run before a SERVER build only. The student installer has no database, so
// this would add ~110 MB to every student PC for nothing.
//
//   node scripts/bundle-postgres.js
//
// Output: artifacts/kiosk-electron/postgres/{bin,lib,share}
// which package.json already lists as an extraResource.
//
// The three parts are all required, and the reason is worth writing down:
//
//   bin/   postgres.exe and initdb.exe
//   lib/   the DLLs those executables load
//   share/ initdb's boot files (postgres.bki and friends) and the catalog
//          scripts postgres needs to serve a query
//
// share/ is the one that is easy to leave out and impossible to notice until a
// real install fails: without it initdb exits with
//   file ".../share/postgresql/postgres.bki" does not exist
// after appearing to start normally.
//
// Where postgres.bki sits INSIDE share/ differs by platform:
//   Windows (EDB layout) : share/postgres.bki
//   Linux                : share/postgresql/postgres.bki
// so the verification searches for it instead of assuming a path. Getting that
// wrong once made a correct copy look broken.

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const STAGE = path.join(ROOT, "postgres");
const TARGET = path.join(STAGE, "bin");

// Only the Windows package is shipped: the target is a Windows .exe.
const PACKAGES = ["@embedded-postgres/windows-x64"];

function fail(msg) {
  console.error(`\n  ${msg}\n`);
  process.exit(1);
}

// Recursively looks for a file name anywhere under dir. Returns the full path
// or null.
function findFile(dir, name) {
  if (!fs.existsSync(dir)) return null;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = findFile(full, name);
      if (hit) return hit;
    } else if (entry.name.toLowerCase() === name.toLowerCase()) {
      return full;
    }
  }
  return null;
}

function findSource() {
  const candidates = [];

  for (const name of PACKAGES) {
    try {
      const pkgJson = require.resolve(`${name}/package.json`, { paths: [ROOT] });
      candidates.push(path.join(path.dirname(pkgJson), "native", "bin"));
    } catch {
      /* not installed here; fall through to the known layouts */
    }
  }

  candidates.push(
    path.join(ROOT, "node_modules", "@embedded-postgres", "windows-x64", "native", "bin")
  );
  candidates.push(
    path.join(ROOT, "..", "..", "node_modules", "@embedded-postgres", "windows-x64", "native", "bin")
  );

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "postgres.exe"))) return dir;
  }
  return null;
}

function copyTree(fromDir, toDir, filter) {
  if (!fs.existsSync(fromDir)) return { files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
    const from = path.join(fromDir, entry.name);
    const to = path.join(toDir, entry.name);
    if (entry.isDirectory()) {
      const sub = copyTree(from, to, filter);
      files += sub.files;
      bytes += sub.bytes;
      continue;
    }
    if (filter && !filter.test(entry.name)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    files++;
    bytes += fs.statSync(to).size;
  }
  return { files, bytes };
}

function main() {
  const source = findSource();
  if (!source) {
    fail(
      "PostgreSQL binaries not found.\n\n" +
        "  Install them first, from the repository root:\n" +
        "    pnpm install --no-frozen-lockfile\n\n" +
        "  On a machine that is not Windows this step cannot work: the app ships\n" +
        "  Windows binaries and the win32-x64 package will not install there."
    );
  }

  const native = path.resolve(source, "..");

  fs.rmSync(STAGE, { recursive: true, force: true });
  fs.mkdirSync(TARGET, { recursive: true });

  const plan = [
    // Executables and any DLLs that ship beside them.
    { from: path.join(native, "bin"), to: TARGET, filter: /\.(exe|dll)$/i },
    // Shared libraries, when the package keeps them apart from bin/.
    {
      from: path.join(native, "lib"),
      to: path.join(STAGE, "lib"),
      filter: /\.(dll|so(\..*)?|dylib)$/i,
    },
    // Everything initdb and postgres read at runtime.
    { from: path.join(native, "share"), to: path.join(STAGE, "share"), filter: null },
  ];

  let files = 0;
  let bytes = 0;
  for (const step of plan) {
    const result = copyTree(step.from, step.to, step.filter);
    files += result.files;
    bytes += result.bytes;
  }

  const bkiFile = findFile(path.join(STAGE, "share"), "postgres.bki");

  const required = [
    path.join(TARGET, "postgres.exe"),
    path.join(TARGET, "initdb.exe"),
  ];
  const missing = required.filter((f) => !fs.existsSync(f));
  if (!bkiFile) missing.push(path.join(STAGE, "share", "**", "postgres.bki"));

  if (missing.length) {
    fail(
      "Bundling finished but these are missing, so the installer would fail on a\n" +
        "  real machine:\n\n" +
        missing.map((m) => "    " + path.relative(ROOT, m)).join("\n") +
        "\n\n  Source was: " + source
    );
  }

  console.log(
    `\n  Bundled PostgreSQL into ${path.relative(ROOT, STAGE)}` +
      `\n  ${files} files, ${(bytes / 1048576).toFixed(1)} MB` +
      `\n  postgres.bki      ${path.relative(ROOT, bkiFile)}` +
      `\n  Source: ${source}\n`
  );
}

main();
