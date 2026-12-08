"use strict";
// Copies the bundled PostgreSQL binaries into the app's resources folder so
// electron-builder ships them.
//
// Run before a SERVER build only. The student installer has no database, so
// this would add 110 MB to every student PC for nothing.
//
//   node scripts/bundle-postgres.js
//
// Output: artifacts/kiosk-electron/postgres/bin/{postgres.exe,initdb.exe,...}
// which package.json already lists as an extraResource.

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const TARGET = path.join(ROOT, "postgres", "bin");

// Windows binaries are the only ones we ship; the target is a Windows .exe.
const PACKAGES = [
  "@embedded-postgres/windows-x64",
];

function findSource() {
  const candidates = [];

  // 1. Resolve the package, then read its native/bin directory.
  for (const name of PACKAGES) {
    try {
      const pkgJson = require.resolve(`${name}/package.json`, { paths: [ROOT] });
      candidates.push(path.join(path.dirname(pkgJson), "native", "bin"));
    } catch { /* not installed */ }
  }

  // 2. Well-known pnpm / npm layouts.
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

function main() {
  const source = findSource();
  if (!source) {
    console.error(
      "\n  PostgreSQL binaries not found.\n\n" +
        "  Install them first, from the repository root:\n" +
        "    pnpm install --no-frozen-lockfile\n\n" +
        "  If you are on a machine that is not Windows, this step cannot work:\n" +
        "  the app ships Windows binaries and the Windows package will not\n" +
        "  install here at all.\n"
    );
    process.exit(1);
  }

  fs.rmSync(path.join(ROOT, "postgres"), { recursive: true, force: true });
  fs.mkdirSync(TARGET, { recursive: true });

  // Three parts, all required:
  //
  //   bin/   postgres.exe and initdb.exe
  //   lib/   the DLLs those executables load
  //   share/ initdb's boot files (postgres.bki and friends) and the catalog
  //          scripts postgres needs to serve a query
  //
  // share/ is the one that is easy to leave out and impossible to notice until
  // a real install fails: without it initdb exits with
  //   file ".../share/postgresql/postgres.bki" does not exist
  // after appearing to start normally.
  const NATIVE = path.resolve(source, "..");
  const plan = [
    { from: path.join(NATIVE, "bin"), to: TARGET, only: /\.(exe|dll)$/i },
    { from: path.join(NATIVE, "lib"), to: path.join(ROOT, "postgres", "lib"), only: /\.(dll|so(\..*)?|dylib)$/i },
    { from: path.join(NATIVE, "share"), to: path.join(ROOT, "postgres", "share"), only: null },
  ];

  let copied = 0;
  let bytes = 0;

  function copyTree(fromDir, toDir, only) {
    if (!fs.existsSync(fromDir)) return;
    for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
      const from = path.join(fromDir, entry.name);
      const to = path.join(toDir, entry.name);
      if (entry.isDirectory()) {
        copyTree(from, to, only);
        continue;
      }
      if (only && !only.test(entry.name)) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      copied++;
      bytes += fs.statSync(from).size;
    }
  }

  for (const step of plan) copyTree(step.from, step.to, step.only);

  const required = [
    path.join(ROOT, "postgres", "bin", "postgres.exe"),
    path.join(ROOT, "postgres", "bin", "initdb.exe"),
    path.join(ROOT, "postgres", "share", "postgresql", "postgres.bki"),
  ];
  const missing = required.filter((f) => !fs.existsSync(f));
  if (missing.length) {
    console.error(
      "\n  Bundling finished but these are missing - the installer would fail on a real machine:\n" +
        missing.map((m) => "    " + path.relative(ROOT, m)).join("\n") +
        "\n\n  Source was: " + source + "\n"
    );
    process.exit(1);
  }

  console.log(
    `\n  Bundled PostgreSQL into ${path.relative(ROOT, path.join(ROOT, "postgres"))}` +
      `\n  ${copied} files, ${(bytes / 1048576).toFixed(1)} MB` +
      `\n  Source: ${source}\n`
  );
}

main();
