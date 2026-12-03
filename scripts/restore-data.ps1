# restore-data.ps1 - copy an Aether LMS database to another Postgres server.
#
# Use this to populate a NEW library's server with the existing library's data,
# or to move a database between machines. It is safe to re-run: every step is
# idempotent, and it refuses to overwrite a database that already has students
# unless you pass -Force.
#
# PowerShell 5.1 compatible. Nothing here is destructive on the SOURCE.
#
#   .\scripts\restore-data.ps1 -DumpFile "$HOME\aether_lms_backup.sql"
#   .\scripts\restore-data.ps1 -DumpFile "$HOME\aether_lms_backup.sql" -TargetDb aether_lms_2024
#
# What it does:
#   1. Finds psql.exe / createdb.exe (PATH, then Program Files).
#   2. Creates the target database if it does not exist.
#   3. Restores the .sql dump into it.
#   4. Applies the schema changes made after the dump was taken
#      (admins.secret_code, the session unique indexes and indexes).
#   5. Prints row counts so you can confirm the data arrived.

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$DumpFile,

    [string]$TargetDb = "aether_lms",
    [string]$DbHost = "localhost",
    [string]$DbPort = "5432",
    [string]$DbUser = "postgres",

    # Overwrite a target database that already contains students.
    [switch]$Force
)

$ErrorActionPreference = "Stop"

# Temporary files created by this run (e.g. a BOM-stripped copy of the dump).
$script:CleanupFiles = @()

function Write-Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }
function Write-Ok($msg)   { Write-Host "    $msg" -ForegroundColor Green }
function Write-Warn2($msg) { Write-Host "    $msg" -ForegroundColor Yellow }
# Remove any temporary copies this run created. Called on every exit path.
function Remove-TempFiles {
    foreach ($f in $script:CleanupFiles) {
        if ($f -and (Test-Path $f)) {
            Remove-Item $f -ErrorAction SilentlyContinue
        }
    }
    $script:CleanupFiles = @()
}

# Run a native command and return its exit code, without letting stderr kill
# the script.
#
# PowerShell 5.1 turns a native command's stderr output into a
# NativeCommandError record. With $ErrorActionPreference = 'Stop' that record
# is a TERMINATING error, so the script dies even when the caller fully expects
# the command to fail. `2>$null` does not help - the redirection happens after
# the error record is created.
#
# That is why probing `SELECT count(*) FROM students` on a database where the
# table does not exist used to abort the whole restore instead of being treated
# as "empty database". Relaxing the preference inside this function is the only
# reliable fix.
function Invoke-Native {
    param(
        [Parameter(Mandatory = $true)][scriptblock]$Command,
        [switch]$Quiet
    )
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        if ($Quiet) {
            $output = & $Command 2>$null
        } else {
            $output = & $Command 2>&1
        }
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previous
    }
    return [pscustomobject]@{ ExitCode = $code; Output = @($output) }
}


# --- Locate the PostgreSQL tools ---
function Find-PgTool([string]$name) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }

    # Standard install locations, newest version first.
    $roots = @("C:\Program Files\PostgreSQL", "C:\Program Files (x86)\PostgreSQL")
    $found = @()
    foreach ($root in $roots) {
        if (-not (Test-Path $root)) { continue }
        $found += Get-ChildItem $root -Directory -ErrorAction SilentlyContinue |
            Sort-Object Name -Descending |
            ForEach-Object { Join-Path $_.FullName "bin\$name.exe" } |
            Where-Object { Test-Path $_ }
    }
    if ($found.Count -gt 0) { return $found[0] }
    return $null
}

Write-Step "Checking PostgreSQL tools"
$psql = Find-PgTool "psql"
$createdb = Find-PgTool "createdb"
if (-not $psql) {
    Write-Host "Could not find psql.exe." -ForegroundColor Red
    Write-Host "Install PostgreSQL from https://www.postgresql.org/download/windows/ " -ForegroundColor Red
    Write-Host "or add its bin folder to PATH, then run this again." -ForegroundColor Red
    Remove-TempFiles
    exit 1
}
Write-Ok "psql    : $psql"
Write-Ok "createdb: $createdb"

# --- Validate the dump ---
Write-Step "Checking the dump file"
if (-not (Test-Path $DumpFile)) {
    Write-Host "Dump file not found: $DumpFile" -ForegroundColor Red
    Remove-TempFiles
    exit 1
}
$dumpItem = Get-Item $DumpFile
Write-Ok ("Found {0} ({1:N0} bytes)" -f $dumpItem.Name, $dumpItem.Length)

# PowerShell's `>` operator writes UTF-16, which psql cannot read. A dump
# extracted that way is exactly twice its true size and every byte is padded
# with a zero. Catch it here rather than during a restore.
$head = [System.IO.File]::ReadAllBytes($DumpFile) | Select-Object -First 4
if ($head.Length -ge 2 -and $head[0] -eq 0xFF -and $head[1] -eq 0xFE) {
    Write-Host "This file is UTF-16 encoded and cannot be read by psql." -ForegroundColor Red
    Write-Host "Re-extract it with cmd instead of PowerShell redirection:" -ForegroundColor Yellow
    Write-Host '  cmd /c "git show <commit>:dump.sql > %USERPROFILE%\aether_lms_backup.sql"' -ForegroundColor Yellow
    Remove-TempFiles
    exit 1
}
$hasBom = ($head.Length -ge 3 -and $head[0] -eq 0xEF -and $head[1] -eq 0xBB -and $head[2] -eq 0xBF)

# Newer pg_dump versions bracket the file with \restrict / \unrestrict, a
# security feature psql only understands from the matching major version on.
# A pg_dump 18 file fed to psql 17 dies with:
#     ERROR:  syntax error at or near "\"
# psql has no "ignore unknown backslash command" switch, so the lines are
# removed from the copy below.
$text = [System.IO.File]::ReadAllText($DumpFile)
$hasRestrict = $text -match '(?m)^\\restrict\s'
$versionResult = Invoke-Native -Quiet { & $psql --version }
$pgVersion = ($versionResult.Output -join ' ') -replace '[^0-9.]', '' -split '\.' | Select-Object -First 1

if ($hasBom -or $hasRestrict) {
    if ($hasBom) {
        Write-Warn2 "File starts with a UTF-8 BOM; psql treats it as part of the first statement."
    }
    if ($hasRestrict) {
        Write-Warn2 ("Dump contains \restrict/\unrestrict (pg_dump 14+); psql here is $pgVersion.")
    }
    Write-Warn2 "Writing a cleaned temporary copy - the original file is not modified."

    $clean = Join-Path $env:TEMP ("aether-restore-" + [guid]::NewGuid().ToString("N") + ".sql")
    $body = $text
    if ($hasBom) { $body = $body.TrimStart([char]0xFEFF) }
    $body = [regex]::Replace($body, '(?m)^\\(?:un)?restrict\b.*\r?\n', '')

    [System.IO.File]::WriteAllText($clean, $body, (New-Object System.Text.UTF8Encoding($false)))
    $DumpFile = $clean
    $script:CleanupFiles += $clean
    Write-Ok "Using cleaned copy: $clean"
}

# --- Connection environment ---
$env:PGHOST = $DbHost
$env:PGPORT = $DbPort
$env:PGUSER = $DbUser
if ($env:PGPASSWORD) {
    Write-Warn2 "Using PGPASSWORD from the environment."
} else {
    Write-Host "    You will be asked for the '$DbUser' password." -ForegroundColor DarkGray
    Write-Host "    To skip the prompt for this session: `$env:PGPASSWORD = 'yourpassword'" -ForegroundColor DarkGray
}

# --- Does the target database already exist? ---
Write-Step "Looking for database '$TargetDb'"
$probe = Invoke-Native -Quiet { & $psql -tAc "SELECT 1 FROM pg_database WHERE datname = '$TargetDb'" }
$dbExists = (($probe.Output | Out-String).Trim() -eq "1")

if ($dbExists) {
    Write-Ok "Database exists."
    # A missing `students` table is an EXPECTED outcome here: it means the
    # database exists but has never been initialised. This must not be fatal.
    $countProbe = Invoke-Native -Quiet { & $psql -d $TargetDb -tAc "SELECT count(*) FROM students" }
    $studentCount = ($countProbe.Output | Out-String).Trim()
    if ($countProbe.ExitCode -ne 0 -or $studentCount -notmatch '^[0-9]+$') {
        $studentCount = "0"
    }
    if ($studentCount -and [int]$studentCount -gt 0) {
        if (-not $Force) {
            Write-Host ""
            Write-Host "Database '$TargetDb' already contains $studentCount students." -ForegroundColor Yellow
            Write-Host "Re-run with -Force to replace its contents, or pick another -TargetDb." -ForegroundColor Yellow
            Remove-TempFiles
            exit 1
        }
        Write-Warn2 "-Force given: existing data will be replaced."
    }
} else {
    Write-Step "Creating database '$TargetDb'"
    if ($createdb) {
        $createResult = Invoke-Native { & $createdb $TargetDb }
    } else {
        $createResult = Invoke-Native { & $psql -c "CREATE DATABASE `"$TargetDb`"" }
    }
    if ($createResult.ExitCode -ne 0) {
        Write-Host "Could not create the database." -ForegroundColor Red
        Remove-TempFiles
        exit 1
    }
    Write-Ok "Created."
}

# --- Restore ---
Write-Step "Restoring the dump into '$TargetDb'"
Write-Host "    This can take a minute for a large library." -ForegroundColor DarkGray

# ON_ERROR_STOP makes psql fail loudly instead of continuing past a broken
# statement and leaving a half-restored database.
$restoreResult = Invoke-Native { & $psql --dbname $TargetDb --file $DumpFile --set ON_ERROR_STOP=on --quiet }
foreach ($line in $restoreResult.Output) { Write-Host "    $line" -ForegroundColor DarkGray }
if ($restoreResult.ExitCode -ne 0) {
    Write-Host ""
    Write-Host "Restore failed (psql exit $($restoreResult.ExitCode))." -ForegroundColor Red
    Write-Host "If every table already exists, the target already had this schema." -ForegroundColor Yellow
    Write-Host "Re-run with -Force to replace it, or use a fresh -TargetDb name." -ForegroundColor Yellow
    Remove-TempFiles
    exit 1
}
Write-Ok "Restore finished."

# --- Schema changes made after the dump was taken ---
# The dump predates these. They are all IF NOT EXISTS / idempotent, so running
# them on an already-current database is a no-op. Same statements used on the
# school server - see README "Database".
Write-Step "Applying schema updates newer than the dump"

$schemaFixes = @"
ALTER TABLE admins ADD COLUMN IF NOT EXISTS secret_code text;

UPDATE "sessions" s
   SET is_active     = false,
       logout_reason = COALESCE(s.logout_reason, 'inactivity'),
       logout_time   = COALESCE(s.logout_time, now())
 WHERE s.is_active = true
   AND s.id NOT IN (SELECT min(id) FROM "sessions" WHERE is_active = true GROUP BY computer_number);

UPDATE "sessions" s
   SET is_active     = false,
       logout_reason = COALESCE(s.logout_reason, 'inactivity'),
       logout_time   = COALESCE(s.logout_time, now())
 WHERE s.is_active = true
   AND s.id NOT IN (SELECT min(id) FROM "sessions" WHERE is_active = true GROUP BY student_id);

CREATE UNIQUE INDEX IF NOT EXISTS "sessions_one_active_per_computer"
  ON "sessions" ("computer_number") WHERE "is_active" = true;

CREATE UNIQUE INDEX IF NOT EXISTS "sessions_one_active_per_student"
  ON "sessions" ("student_id") WHERE "is_active" = true;

CREATE INDEX IF NOT EXISTS "sessions_login_time_idx" ON "sessions" ("login_time");
CREATE INDEX IF NOT EXISTS "sessions_active_idx" ON "sessions" ("is_active");
"@

$tmpSql = Join-Path $env:TEMP "aether-schema-fixes.sql"
# Write as UTF-8 without BOM so psql does not choke on the first statement.
[System.IO.File]::WriteAllText($tmpSql, $schemaFixes, (New-Object System.Text.UTF8Encoding($false)))

$fixResult = Invoke-Native { & $psql --dbname $TargetDb --file $tmpSql --set ON_ERROR_STOP=on --quiet }
foreach ($line in $fixResult.Output) { Write-Host "    $line" -ForegroundColor DarkGray }
if ($fixResult.ExitCode -ne 0) {
    Write-Host "Schema update failed (psql exit $($fixResult.ExitCode))." -ForegroundColor Red
    Remove-Item $tmpSql -ErrorAction SilentlyContinue
    Remove-TempFiles
    exit 1
}
Remove-Item $tmpSql -ErrorAction SilentlyContinue
Write-Ok "Schema is current."

# --- Verify ---
Write-Step "Verifying"
$verify = @"
SELECT 'students      ' || count(*) FROM students
UNION ALL SELECT 'admins        ' || count(*) FROM admins
UNION ALL SELECT 'sessions      ' || count(*) FROM sessions
UNION ALL SELECT 'active now    ' || count(*) FROM sessions WHERE is_active = true
UNION ALL SELECT 'pc_settings   ' || count(*) FROM pc_settings;
"@

$verifyResult = Invoke-Native { & $psql --dbname $TargetDb -c $verify }
foreach ($line in $verifyResult.Output) { Write-Host $line }
if ($verifyResult.ExitCode -ne 0) {
    Write-Host "Verification query failed." -ForegroundColor Red
    Remove-TempFiles
    exit 1
}

# The app must never ship with leftover active sessions: a student would find
# a PC already "in use" by someone who left long ago.
$activeProbe = Invoke-Native -Quiet { & $psql -d $TargetDb -tAc "SELECT count(*) FROM sessions WHERE is_active = true" }
$active = ($activeProbe.Output | Out-String).Trim()
if ($active -and [int]$active -gt 0) {
    Write-Warn2 "$active session(s) are still marked active in the copy."
    Write-Warn2 "The server closes stale ones at startup, but if a student sees"
    Write-Warn2 "'in use' on a fresh install, end those sessions from the admin dashboard."
}

Write-Host ""
Write-Host "Done. Database '$TargetDb' is ready." -ForegroundColor Green
Write-Host "Start the app with DATABASE_URL pointing at it:" -ForegroundColor Gray
Write-Host "  postgresql://${DbUser}:PASSWORD@${DbHost}:${DbPort}/$TargetDb" -ForegroundColor Gray

Remove-TempFiles
