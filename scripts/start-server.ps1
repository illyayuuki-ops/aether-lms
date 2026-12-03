# Aether LMS - Start the server on the ADMIN PC
# This runs the API + website. All kiosk PCs connect to this machine.
#
# Configuration comes from the .env file in the REPO ROOT - the same file
# `pnpm --dir artifacts/api-server start` loads via --env-file-if-exists.
# There is deliberately NO hardcoded DATABASE_URL fallback: a wrong default
# silently points the app at whatever database happens to exist under that
# name, which on a shared dev machine is often a different project entirely.

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Write-Err($msg) { Write-Host $msg -ForegroundColor Red }

# --- Load .env from the repo root ---
$envFile = Join-Path $root ".env"
if (Test-Path $envFile) {
    Get-Content $envFile | ForEach-Object {
        $line = $_.TrimStart([char]0xFEFF)
        if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
            $name = $matches[1].Trim()
            $value = $matches[2].Trim().Trim('"').Trim("'")
            if ($value) {
                [System.Environment]::SetEnvironmentVariable($name, $value, "Process")
            }
        }
    }
    Write-Host "Loaded $envFile"
} else {
    Write-Host "No .env found at $envFile" -ForegroundColor Yellow
    Write-Host "Create one from .env.example before starting the server." -ForegroundColor Yellow
}

# --- Validate configuration ---
if (-not $env:DATABASE_URL) {
    Write-Err ""
    Write-Err "DATABASE_URL is not set."
    Write-Err ""
    Write-Err "Add it to $envFile, for example:"
    Write-Err "  DATABASE_URL=postgresql://postgres:PASSWORD@localhost:5432/aether_lms_db"
    Write-Err ""
    Write-Err "Refusing to start with a guessed database name."
    exit 1
}

if (-not $env:JWT_SECRET -or $env:JWT_SECRET.Length -lt 32) {
    Write-Err ""
    Write-Err "JWT_SECRET is missing or shorter than 32 characters."
    Write-Err "Generate one with:"
    Write-Err "  [Convert]::ToHexString((1..32 | ForEach-Object { Get-Random -Max 256 })).ToLower()"
    Write-Err ""
    exit 1
}

# NODE_ENV defaults to production; the app requires MASTER_ADMIN_* in that mode.
if (-not $env:NODE_ENV) { $env:NODE_ENV = "production" }
if (-not $env:PORT)     { $env:PORT = "3000" }
if (-not $env:HOST)     { $env:HOST = "0.0.0.0" }

# seedMasterAdmin() in the API throws in production when MASTER_ADMIN_* is
# absent, and start() then exits 1. Failing here instead means the operator
# gets a specific, actionable message rather than a stack trace 3 seconds into
# a Task Scheduler run with no visible console.
if ($env:NODE_ENV -eq "production") {
    if (-not $env:MASTER_ADMIN_USERNAME -or -not $env:MASTER_ADMIN_PASSWORD) {
        Write-Err ""
        Write-Err "NODE_ENV is production, so MASTER_ADMIN_USERNAME and"
        Write-Err "MASTER_ADMIN_PASSWORD must both be set in $envFile."
        Write-Err ""
        Write-Err "These create the first admin account on a database that has none."
        Write-Err "If an admin already exists they are ignored and never overwritten."
        Write-Err ""
        exit 1
    }
}

# --- Banner (password masked) ---
$maskedUrl = $env:DATABASE_URL -replace ':[^:@/]+@', ':***@'
Write-Host ""
Write-Host "=== Aether LMS Server ===" -ForegroundColor Cyan
Write-Host "Database : $maskedUrl"
Write-Host "Mode     : $env:NODE_ENV"
Write-Host "Listening: http://0.0.0.0:$env:PORT  (all network PCs can connect)"
Write-Host ""
Write-Host "Librarian panel: http://localhost:$env:PORT/admin/login"
Write-Host ""
Write-Host "Press Ctrl+C to stop"
Write-Host ""

# --- Build if the bundle is missing ---
$distIndex = Join-Path $root "artifacts\api-server\dist\index.mjs"
if (-not (Test-Path $distIndex)) {
    Write-Host "Server bundle missing - building first..." -ForegroundColor Yellow
    pnpm run build:server
    if (-not (Test-Path $distIndex)) {
        Write-Err "Build did not produce $distIndex"
        exit 1
    }
}

# --- Start ---
# --env-file-if-exists keeps the Node process itself consistent with the
# values loaded above, even when this script is launched by Task Scheduler.
node --env-file-if-exists="$envFile" --enable-source-maps "$distIndex"
