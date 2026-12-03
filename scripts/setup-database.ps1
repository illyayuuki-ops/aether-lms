# Aether LMS - Create / update the database schema in PostgreSQL
#
# Run ONCE on the admin PC (where PostgreSQL lives).
#
# Two modes:
#
#   (default)  Apply the tracked SQL migrations in lib/db/drizzle/.
#              Idempotent, non-destructive, and the only path that touches an
#              EXISTING database with real data.
#
#   -Fresh     Create the database and `drizzle-kit push` the schema, for a
#              brand-new empty database only. Refuses if any table exists.
#
# `drizzle-kit push` is never run against a database that already has tables.
# push makes the database match the schema, which includes DROPPING columns it
# does not recognise. On a shared machine where the name `aether_lms` may
# already belong to another project, that is silent data loss.

[CmdletBinding()]
param(
    [string]$DatabaseUrl = $env:DATABASE_URL,
    [switch]$Fresh
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Write-Step($m) { Write-Host "`n[$m]" -ForegroundColor White }
function Write-Ok($m)   { Write-Host "  -> $m" -ForegroundColor Green }
function Write-Warn2($m){ Write-Host "  -> $m" -ForegroundColor Yellow }
function Write-Fail($m) { Write-Host "  -> $m" -ForegroundColor Red }

Write-Host ""
Write-Host "=== Aether LMS - Database Setup ===" -ForegroundColor Cyan

# --- Connection string ---
if (-not $DatabaseUrl) {
    Write-Fail "No DATABASE_URL given."
    Write-Host ""
    Write-Host "Set it explicitly - there is deliberately no default, because a" -ForegroundColor Yellow
    Write-Host "guessed database name may belong to an unrelated project." -ForegroundColor Yellow
    Write-Host ""
    Write-Host "  `$env:DATABASE_URL = 'postgresql://postgres:PASSWORD@localhost:5432/aether_lms_db'" -ForegroundColor Yellow
    Write-Host "  .\scripts\setup-database.ps1" -ForegroundColor Yellow
    Write-Host ""
    Write-Host "Or: .\scripts\setup-database.ps1 -DatabaseUrl 'postgresql://...'" -ForegroundColor Yellow
    exit 1
}
$env:DATABASE_URL = $DatabaseUrl
$masked = $DatabaseUrl -replace ':[^:@/]+@', ':***@'
Write-Ok "Target: $masked"

# --- Inspect the existing database before changing anything ---
Write-Step "1/3  Inspecting existing schema"

$inspect = @'
import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
const t = await c.query(
  "SELECT table_name FROM information_schema.tables " +
  "WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1"
);
const names = t.rows.map(r => r.table_name);
console.log(JSON.stringify({ tables: names }));
await c.end();
'@

$tmpInspect = Join-Path $env:TEMP "aether-inspect.mjs"
[System.IO.File]::WriteAllText($tmpInspect, $inspect, (New-Object System.Text.UTF8Encoding($false)))

$dbDir = Join-Path $root "lib\db"
Push-Location $dbDir
try {
    $json = node $tmpInspect 2>&1
    if ($LASTEXITCODE -ne 0) {
        Write-Fail "Cannot connect to the database."
        Write-Host $json -ForegroundColor DarkGray
        exit 1
    }
} finally {
    Pop-Location
    Remove-Item $tmpInspect -ErrorAction SilentlyContinue
}

$tables = @()
$line = ($json | Where-Object { $_ -match '^\{' } | Select-Object -Last 1)
if ($line) { $tables = ($line | ConvertFrom-Json).tables }

$expected = @("admins", "pc_settings", "sessions", "students")
$present  = @($tables | Where-Object { $expected -contains $_ })
$foreign  = @($tables | Where-Object { $expected -notcontains $_ })

Write-Ok ("{0} table(s) found: {1}" -f $tables.Count, ($(if ($tables.Count) { $tables -join ", " } else { "none" })))

if ($foreign.Count -gt 0) {
    Write-Host ""
    Write-Fail "This database contains tables that do not belong to Aether LMS:"
    Write-Host "    $($foreign -join ', ')" -ForegroundColor Red
    Write-Host ""
    Write-Host "Refusing to touch it. Run drizzle-kit push here and it would alter" -ForegroundColor Yellow
    Write-Host "or drop columns in somebody else's schema." -ForegroundColor Yellow
    Write-Host ""
    Write-Host "Pick a dedicated database instead, e.g.:" -ForegroundColor Yellow
    Write-Host "  -DatabaseUrl 'postgresql://postgres:PASSWORD@localhost:5432/aether_lms_db'" -ForegroundColor Yellow
    exit 1
}

# --- Fresh path: empty database, push the schema ---
if ($tables.Count -eq 0) {
    if (-not $Fresh) {
        Write-Step "2/3  Empty database"
        Write-Warn2 "No tables found. Re-run with -Fresh to create the schema."
        Write-Host "    (or use scripts\restore-data.ps1 to restore an existing library)" -ForegroundColor Gray
        exit 0
    }

    Write-Step "2/3  Creating schema in the empty database"
    pnpm --dir lib/db run push
    if ($LASTEXITCODE -ne 0) { Write-Fail "drizzle-kit push failed."; exit 1 }
    Write-Ok "Schema created."

    Write-Step "3/3  Applying migration extras"
    . (Join-Path $PSScriptRoot "apply-migrations.ps1") -DatabaseUrl $DatabaseUrl
    exit $LASTEXITCODE
}

# --- Existing Aether database: apply migrations only ---
Write-Step "2/3  Existing Aether LMS database detected"
$missing = @($expected | Where-Object { $present -notcontains $_ })
if ($missing.Count -gt 0) {
    Write-Warn2 "Missing expected table(s): $($missing -join ', ')"
    Write-Warn2 "Apply the migrations below, then re-check."
}

Write-Step "3/3  Applying tracked migrations"
& (Join-Path $PSScriptRoot "apply-migrations.ps1") -DatabaseUrl $DatabaseUrl
exit $LASTEXITCODE
