"use strict";
// Stages everything a server install needs to run with no repo, no pnpm and
// no PowerShell on the machine:
//
//   postgres/{bin,lib,share}  the database engine      (bundle-postgres.js)
//   server/index.mjs          the built API
//   server/public/            the web UI the API serves
//   migrations/*.sql          the schema
//
// Run before build:server. The student installer needs none of this.

const fs = require("node:fs");
const path = require("node:path");

const APP = path.resolve(__dirname, "..");
const REPO = path.resolve(APP, "..", "..");

function copyTree(from, to) {
  if (!fs.existsSync(from)) return 0;
  fs.mkdirSync(to, { recursive: true });
  let n = 0;
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) n += copyTree(src, dst);
    else { fs.copyFileSync(src, dst); n++; }
  }
  return n;
}

function fail(msg) {
  console.error(`\n  ${msg}\n`);
  process.exit(1);
}

const apiDist = path.join(REPO, "artifacts", "api-server", "dist", "index.mjs");
const apiPublic = path.join(REPO, "artifacts", "api-server", "public");
const migrations = path.join(REPO, "lib", "db", "drizzle");

if (!fs.existsSync(apiDist)) {
  fail(
    "The API has not been built.\n\n" +
      "  From the repository root, run:\n" +
      "    pnpm run build:server\n\n" +
      "  Then re-run this script."
  );
}
if (!fs.existsSync(path.join(apiPublic, "index.html"))) {
  fail(
    "The web UI has not been built into artifacts/api-server/public.\n\n" +
      "  pnpm run build:server"
  );
}

const serverDir = path.join(APP, "server");
fs.rmSync(serverDir, { recursive: true, force: true });
fs.mkdirSync(serverDir, { recursive: true });

fs.copyFileSync(apiDist, path.join(serverDir, "index.mjs"));
const uiFiles = copyTree(apiPublic, path.join(serverDir, "public"));

const migDir = path.join(APP, "migrations");
fs.rmSync(migDir, { recursive: true, force: true });
const migFiles = copyTree(migrations, migDir);

const postgresBin = path.join(APP, "postgres", "bin", "postgres.exe");
if (!fs.existsSync(postgresBin)) {
  fail(
    "The bundled PostgreSQL is missing.\n\n" +
      "  Run this first (Windows only - the package is win32-x64):\n" +
      "    pnpm --dir artifacts/kiosk-electron run bundle:postgres\n"
  );
}

console.log(
  "\n  Staged server assets" +
    `\n  server/index.mjs      ok` +
    `\n  server/public         ${uiFiles} files` +
    `\n  migrations            ${migFiles} files` +
    `\n  postgres/bin          ok\n`
);
