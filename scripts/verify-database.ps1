# Aether LMS - Verify the database is ready for the API
#
# Read-only. Connects with DATABASE_URL, checks that the four tables exist,
# reports row counts, and shows the admins table columns so you can confirm
# `secret_code` is present (admin login selects every column).
#
#   .\scripts\verify-database.ps1
#   .\scripts\verify-database.ps1 -DatabaseUrl 'postgresql://...'

[CmdletBinding()]
param(
    [string]$DatabaseUrl = $env:DATABASE_URL
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Write-Ok($m)   { Write-Host "  OK    $m" -ForegroundColor Green }
function Write-Bad($m)  { Write-Host "  FAIL  $m" -ForegroundColor Red }
function Write-Note($m) { Write-Host "        $m" -ForegroundColor DarkGray }

# Fall back to .env in the repo root, same as the server does.
if (-not $DatabaseUrl) {
    $envFile = Join-Path $root ".env"
    if (Test-Path $envFile) {
        foreach ($line in Get-Content $envFile) {
            if ($line -match '^\s*DATABASE_URL\s*=\s*(\S+)\s*$') {
                $DatabaseUrl = $matches[1].Trim('"').Trim("'")
                break
            }
        }
    }
}

if (-not $DatabaseUrl) {
    Write-Bad "No DATABASE_URL - set it in .env or pass -DatabaseUrl."
    exit 1
}
$env:DATABASE_URL = $DatabaseUrl

Write-Host ""
Write-Host "=== Aether LMS - Database Check ===" -ForegroundColor Cyan
Write-Host "Database: $($DatabaseUrl -replace ':[^:@/]+@', ':***@')"
Write-Host ""

$check = @'
import pg from "pg";

const EXPECTED = ["students", "admins", "sessions", "pc_settings"];
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });

try {
  await client.connect();
} catch (err) {
  console.log(JSON.stringify({ error: "connect: " + err.message }));
  process.exit(2);
}

const t = await client.query(
  "SELECT table_name FROM information_schema.tables " +
  "WHERE table_schema = 'public' AND table_type = 'BASE TABLE'"
);
const present = new Set(t.rows.map(r => r.table_name));

const counts = {};
for (const name of EXPECTED) {
  if (!present.has(name)) { counts[name] = null; continue; }
  try {
    const q = await client.query(`SELECT count(*)::int AS n FROM "${name}"`);
    counts[name] = q.rows[0].n;
  } catch { counts[name] = "error"; }
}

const cols = await client.query(
  "SELECT column_name FROM information_schema.columns " +
  "WHERE table_name = 'admins' ORDER BY ordinal_position"
);

const idx = await client.query(
  "SELECT indexname FROM pg_indexes " +
  "WHERE tablename = 'sessions' AND indexname LIKE 'sessions_%'"
);

const foreign = [...present].filter(n => !EXPECTED.includes(n));

console.log(JSON.stringify({
  counts,
  adminsColumns: cols.rows.map(r => r.column_name),
  sessionIndexes: idx.rows.map(r => r.indexname),
  foreignTables: foreign,
}));

await client.end();
'@

$tmp = Join-Path $env:TEMP ("aether-verify-" + [guid]::NewGuid().ToString("N") + ".mjs")
[System.IO.File]::WriteAllText($tmp, $check, (New-Object System.Text.UTF8Encoding($false)))

$dbDir = Join-Path $root "lib\db"
Push-Location $dbDir
try {
    $raw = & node $tmp 2>&1
    $code = $LASTEXITCODE
} finally {
    Pop-Location
    Remove-Item $tmp -ErrorAction SilentlyContinue
}

$json = ($raw | Where-Object { $_ -match '^\{' } | Select-Object -Last 1)
if (-not $json) {
    Write-Bad "Could not reach the database."
    $raw | ForEach-Object { Write-Note $_ }
    exit 1
}

$d = $json | ConvertFrom-Json
if ($d.error) {
    Write-Bad $d.error
    exit 1
}

$problems = 0
$expected = @("students", "admins", "sessions", "pc_settings")

foreach ($name in $expected) {
    $n = $d.counts.$name
    if ($null -eq $n) {
        Write-Bad "table '$name' is missing"
        $problems++
    } else {
        Write-Ok ("{0,-12} {1,6} rows" -f $name, $n)
    }
}

if ($d.foreignTables.Count -gt 0) {
    Write-Host ""
    Write-Bad "unrelated tables present: $($d.foreignTables -join ', ')"
    Write-Note "This database is probably not dedicated to Aether LMS."
    $problems++
}

Write-Host ""
$hasSecret = $d.adminsColumns -contains "secret_code"
if ($hasSecret) {
    Write-Ok "admins.secret_code present (admin login selects all columns)"
} else {
    Write-Bad "admins.secret_code is MISSING - admin login will fail"
    Write-Note "Fix with:  pnpm db:apply"
    $problems++
}

if ($d.sessionIndexes.Count -ge 2) {
    Write-Ok "session indexes: $($d.sessionIndexes -join ', ')"
} else {
    Write-Bad "session unique indexes missing - duplicate logins possible"
    Write-Note "Fix with:  pnpm db:apply"
    $problems++
}

if ($null -ne $d.counts.students -and $d.counts.students -eq 0) {
    Write-Host ""
    Write-Bad "students table is empty"
    Write-Note "Restore your data: scripts\restore-data.ps1 -DumpFile <dump.sql>"
    $problems++
}

if ($null -ne $d.counts.admins -and $d.counts.admins -eq 0) {
    Write-Host ""
    Write-Bad "no admin account exists - you cannot log in yet"
    Write-Note "Set MASTER_ADMIN_USERNAME and MASTER_ADMIN_PASSWORD in .env,"
    Write-Note "then start the server once to create it."
    $problems++
}

Write-Host ""
if ($problems -eq 0) {
    Write-Host "Database looks ready." -ForegroundColor Green
    exit 0
}
Write-Host "$problems problem(s) found - see above." -ForegroundColor Red
exit 1
