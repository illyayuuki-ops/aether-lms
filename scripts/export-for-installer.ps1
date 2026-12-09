# Aether LMS - Export the live database for baking into the server installer.
#
# Run this ON THE EXISTING SERVER, then copy the produced file back to the
# build laptop and rebuild the server installer. The students, admins and PC
# mappings then arrive with the installer and are imported on first launch -
# no import step on the new PC at all.
#
#   .\scripts\export-for-installer.ps1
#   .\scripts\export-for-installer.ps1 -Database aether_lms -OutFile .\seed-data.sql
#
# Why --inserts and not the default COPY format:
#
#   The bundled PostgreSQL in the installer ships only initdb/postgres/pg_ctl -
#   no psql, no pg_restore. The import is done by the app itself through the
#   `pg` driver, and a COPY block needs its data streamed over stdin in a way
#   the simple query protocol does not offer. Plain INSERT statements are
#   ordinary SQL and run as-is.
#
# Why data only:
#
#   The schema is created by the tracked migrations on first launch. Sending it
#   again would collide. This file carries rows, nothing else.

[CmdletBinding()]
param(
    [string]$Database = "aether_lms",
    [string]$OutFile  = "$PSScriptRoot\..\seed-data.sql",
    [string]$PgHost   = "localhost",
    [string]$PgPort   = "5432",
    [string]$PgUser   = "postgres",
    # Optional. Falls back to PGPASSWORD, then to a prompt.
    [string]$PgPassword
)

$ErrorActionPreference = "Stop"

function Write-Step($m) { Write-Host "`n[$m]" -ForegroundColor White }
function Write-Ok($m)   { Write-Host "  -> $m" -ForegroundColor Green }
function Write-Warn2($m){ Write-Host "  -> $m" -ForegroundColor Yellow }
function Write-Fail($m) { Write-Host "  -> $m" -ForegroundColor Red }

Write-Host ""
Write-Host "=== Aether LMS - Export data for the installer ===" -ForegroundColor Cyan

# --- Find pg_dump -----------------------------------------------------------
Write-Step "1/4  Locating pg_dump"
$pgDump = (Get-Command pg_dump -ErrorAction SilentlyContinue).Source
if (-not $pgDump) {
    $candidates = Get-ChildItem "C:\Program Files\PostgreSQL\*\bin\pg_dump.exe" -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending
    if ($candidates) { $pgDump = $candidates[0].FullName }
}
if (-not $pgDump) {
    Write-Fail "pg_dump.exe not found."
    Write-Host ""
    Write-Host "  It ships with PostgreSQL. On this machine it is usually at" -ForegroundColor Yellow
    Write-Host "  C:\Program Files\PostgreSQL\17\bin\pg_dump.exe" -ForegroundColor Yellow
    Write-Host ""
    exit 1
}
Write-Ok $pgDump

# --- Prompt for the password once -------------------------------------------
if (-not $PgPassword) { $PgPassword = $env:PGPASSWORD }
if (-not $PgPassword) {
    Write-Step "2/4  PostgreSQL password"
    Write-Host "  For user '$PgUser' on ${PgHost}:${PgPort}" -ForegroundColor Gray
    $secure = Read-Host "  Password" -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
        $PgPassword = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
} else {
    Write-Step "2/4  Using the supplied password"
}

# pg_dump reads PGPASSWORD from the environment. Set it for this process only.
$env:PGPASSWORD = $PgPassword

# --- Verify the database has the tables we expect ---------------------------
Write-Step "3/4  Checking '$Database'"
$psql = Join-Path (Split-Path -Parent $pgDump) "psql.exe"
if (Test-Path $psql) {
    $count = & $psql -h $PgHost -p $PgPort -U $PgUser -d $Database -tAc "SELECT count(*) FROM students" 2>&1
    if ($LASTEXITCODE -ne 0) {
        Write-Fail "Could not read the students table."
        Write-Host "  $count" -ForegroundColor Red
        Write-Host ""
        Write-Host "  Check the database name and password." -ForegroundColor Yellow
        exit 1
    }
    $count = ($count | Out-String).Trim()
    Write-Ok "$count students in '$Database'"
    if ($count -eq "0") {
        Write-Warn2 "The database is empty. The installer would import nothing."
        Write-Host "  Continuing anyway - press Ctrl+C now if that is not what you want." -ForegroundColor Yellow
        Start-Sleep -Seconds 5
    }
} else {
    Write-Warn2 "psql.exe not found next to pg_dump; skipping the row count."
}

# --- Dump -------------------------------------------------------------------
Write-Step "4/4  Writing $OutFile"
$outFull = [IO.Path]::GetFullPath($OutFile)
$outDir  = Split-Path -Parent $outFull
if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }

# --data-only   : schema comes from the migrations, not from here
# --inserts     : plain INSERT statements the app can run directly
# --no-owner    : the target database has a different role ('aether', not 'postgres')
# --no-privileges: same reason
# --column-inserts: names every column, so a later migration that adds or
#                   reorders columns cannot silently shift the data
$pgDumpArgs = @(
    "--host=$PgHost", "--port=$PgPort", "--username=$PgUser",
    "--dbname=$Database",
    "--data-only", "--inserts", "--column-inserts",
    "--no-owner", "--no-privileges",
    "--table=public.students",
    "--table=public.admins",
    "--table=public.pc_settings",
    "--file=$outFull"
)

& $pgDump @pgDumpArgs
if ($LASTEXITCODE -ne 0) {
    Write-Fail "pg_dump failed with exit code $LASTEXITCODE"
    exit 1
}

# --- Report -----------------------------------------------------------------
if (-not (Test-Path $outFull)) {
    Write-Fail "pg_dump reported success but $outFull does not exist."
    exit 1
}

$size = (Get-Item $outFull).Length
$lines = (Get-Content $outFull | Measure-Object -Line).Lines
Write-Ok "$outFull"
Write-Ok ("{0:N0} bytes, {1:N0} lines" -f $size, $lines)

# A dump with no INSERT statements is the failure to watch for: pg_dump exits 0
# and writes only SET statements when the tables are empty or the name is wrong.
$inserts = (Select-String -Path $outFull -Pattern "^INSERT INTO" -AllMatches | Measure-Object).Count
if ($inserts -eq 0) {
    Write-Host ""
    Write-Fail "The file contains no INSERT statements, so there is no data to import."
    Write-Host "  Check the database name and that the tables hold rows." -ForegroundColor Yellow
    Write-Host ""
    exit 1
}
Write-Ok "$inserts INSERT statements"

Write-Host ""
Write-Host "=== Next step ===" -ForegroundColor Cyan
Write-Host "  Copy $outFull back to the build laptop, into the repository root" -ForegroundColor White
Write-Host "  as  seed-data.sql  , then rebuild the server installer there:" -ForegroundColor White
Write-Host ""
Write-Host "      pnpm run build:usb" -ForegroundColor Yellow
Write-Host ""
Write-Host "  The file is git-ignored, so it will never be committed." -ForegroundColor Gray
Write-Host ""

Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
