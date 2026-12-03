# Aether LMS - Apply tracked SQL migrations
#
# Runs every lib/db/drizzle/*.sql exactly once, in order, and records what it
# applied in a table called `aether_migrations`. Safe to re-run: applied files
# are skipped.
#
# Why not `pnpm db:migrate`? Drizzle's migrator insists on owning the
# __drizzle_migrations bookkeeping. On a database that already has Aether's
# tables but no Drizzle history (which is exactly the situation after
# restore-data.ps1 or an old manual setup), it either replays CREATE TABLE and
# fails, or needs the journal patched by hand. This runner has no such
# assumption and works on both fresh and pre-existing databases.
#
# Every migration in the folder is written to be idempotent
# (IF NOT EXISTS / COALESCE), so a partially applied file is recoverable.
#
#   .\scripts\apply-migrations.ps1
#   .\scripts\apply-migrations.ps1 -DatabaseUrl 'postgresql://...'
#   .\scripts\apply-migrations.ps1 -DryRun

[CmdletBinding()]
param(
    [string]$DatabaseUrl = $env:DATABASE_URL,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Write-Step($m) { Write-Host "`n[$m]" -ForegroundColor White }
function Write-Ok($m)   { Write-Host "  -> $m" -ForegroundColor Green }
function Write-Skip($m) { Write-Host "  -> $m" -ForegroundColor Gray }
function Write-Fail($m) { Write-Host "  -> $m" -ForegroundColor Red }

if (-not $DatabaseUrl) {
    Write-Fail "No DATABASE_URL given."
    Write-Host "  `$env:DATABASE_URL = 'postgresql://postgres:PASSWORD@localhost:5432/aether_lms_db'" -ForegroundColor Yellow
    Write-Host "  .\scripts\apply-migrations.ps1" -ForegroundColor Yellow
    exit 1
}
$env:DATABASE_URL = $DatabaseUrl

$migrationsDir = Join-Path $root "lib\db\drizzle"
if (-not (Test-Path $migrationsDir)) {
    Write-Fail "Migrations folder not found: $migrationsDir"
    exit 1
}

$files = Get-ChildItem $migrationsDir -Filter "*.sql" | Sort-Object Name
if ($files.Count -eq 0) {
    Write-Fail "No .sql files in $migrationsDir"
    exit 1
}

Write-Host ""
Write-Host "=== Aether LMS - Apply Migrations ===" -ForegroundColor Cyan
Write-Host "Database : $($DatabaseUrl -replace ':[^:@/]+@', ':***@')"
Write-Host "Folder   : $migrationsDir"
Write-Host "Files    : $($files.Count)"
if ($DryRun) { Write-Host "Mode     : DRY RUN (nothing will be written)" -ForegroundColor Yellow }

# --- Runner: one Node process, transactional per file ---
$runner = @'
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";

// `pg` lives in lib/db, not at the workspace root, and pnpm does not hoist it.
// Resolve it from there explicitly so the working directory does not matter.
const localRequire = createRequire(join(process.argv[2], "package.json"));
let pg;
try {
  pg = localRequire("pg");
} catch (err) {
  console.log("cannot load the 'pg' package from " + process.argv[2] + " (" + err.code + ")");
  console.log("run `pnpm install` from the repo root first.");
  process.exit(2);
}

const dryRun = process.argv[3] === "dry";
const files = process.argv.slice(4);
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

await client.query(`
  CREATE TABLE IF NOT EXISTS aether_migrations (
    filename    text PRIMARY KEY,
    applied_at  timestamptz NOT NULL DEFAULT now()
  )
`);

const done = new Set(
  (await client.query("SELECT filename FROM aether_migrations")).rows.map(r => r.filename)
);

let applied = 0, skipped = 0, failed = 0;

for (const file of files) {
  const name = basename(file);
  if (done.has(name)) {
    console.log(`SKIP    ${name}`);
    skipped++;
    continue;
  }
  if (dryRun) {
    console.log(`WOULD   ${name}`);
    continue;
  }

  const sql = readFileSync(file, "utf8");
  try {
    await client.query("BEGIN");
    await client.query(sql);
    await client.query("INSERT INTO aether_migrations (filename) VALUES ($1)", [name]);
    await client.query("COMMIT");
    console.log(`APPLIED ${name}`);
    applied++;
  } catch (err) {
    await client.query("ROLLBACK");
    console.log(`FAILED  ${name}`);
    console.log(`        ${err.message}`);
    failed++;
    break; // stop at the first failure; later files may depend on this one
  }
}

// --- Report the resulting shape so the operator can confirm ---
const cols = await client.query(
  "SELECT column_name FROM information_schema.columns " +
  "WHERE table_name = 'admins' ORDER BY ordinal_position"
);
console.log("");
console.log("admins columns: " + cols.rows.map(r => r.column_name).join(", "));

const idx = await client.query(
  "SELECT indexname FROM pg_indexes WHERE tablename = 'sessions' AND indexname LIKE 'sessions_%' ORDER BY 1"
);
console.log("sessions indexes: " + idx.rows.map(r => r.indexname).join(", "));

const counts = {};
for (const t of ["students", "admins", "sessions", "pc_settings"]) {
  try {
    const q = await client.query(`SELECT count(*)::int AS n FROM "${t}"`);
    counts[t] = q.rows[0].n;
  } catch { counts[t] = "missing"; }
}
console.log("row counts: " + JSON.stringify(counts));

await client.end();
process.exit(failed > 0 ? 1 : 0);
'@

$tmpRunner = Join-Path $env:TEMP "aether-migrate.mjs"
[System.IO.File]::WriteAllText($tmpRunner, $runner, (New-Object System.Text.UTF8Encoding($false)))

$mode = if ($DryRun) { "dry" } else { "apply" }
# Force an array: with a single migration this is a scalar, and splatting a
# scalar would pass one character per argument.
$paths = @($files | ForEach-Object { $_.FullName })

$dbDir = Join-Path $root "lib\db"
if (-not (Test-Path (Join-Path $dbDir "package.json"))) {
    Write-Fail "lib/db is missing - run 'pnpm install' from the repo root first."
    Remove-Item $tmpRunner -ErrorAction SilentlyContinue
    exit 1
}

Push-Location $root
try {
    & node $tmpRunner $dbDir $mode @paths
    $code = $LASTEXITCODE
} finally {
    Pop-Location
    Remove-Item $tmpRunner -ErrorAction SilentlyContinue
}

Write-Host ""
if ($code -eq 0) {
    if ($DryRun) {
        Write-Ok "Dry run complete - nothing was changed."
    } else {
        Write-Ok "Migrations are up to date."
    }
    exit 0
}

Write-Fail "A migration failed. Nothing after it was applied."
Write-Host "The failed file was rolled back; earlier files stayed applied." -ForegroundColor Yellow
Write-Host "Fix the statement, then re-run this script - applied files are skipped." -ForegroundColor Yellow
exit $code
