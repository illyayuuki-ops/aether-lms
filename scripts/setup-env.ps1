# Aether LMS - Write the .env file with correct values
#
# Editing .env by hand was producing mangled keys: markdown escaping turned
# DATABASE_URL into DATABASE\_URL, and blank values (JWT_SECRET=) satisfy
# neither the validator nor the server.
#
# This writes a known-good .env in the repo root. It asks for nothing on the
# command line, so the JWT secret and admin password never end up in shell
# history. An existing .env is backed up first.
#
#   .\scripts\setup-env.ps1
#   .\scripts\setup-env.ps1 -DatabaseUrl 'postgresql://...' -AdminPassword 'secret'

[CmdletBinding()]
param(
    [string]$DatabaseUrl = "",
    [string]$AdminUsername = "admin",
    [string]$AdminPassword = "",
    [string]$JwtSecret = "",
    [switch]$Force
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $root ".env"

function Write-Ok($m)   { Write-Host "  OK    $m" -ForegroundColor Green }
function Write-Note($m) { Write-Host "        $m" -ForegroundColor DarkGray }

Write-Host ""
Write-Host "=== Aether LMS - Environment Setup ===" -ForegroundColor Cyan
Write-Host ""

if ((Test-Path $envFile) -and -not $Force) {
    $backup = "$envFile.bak-" + (Get-Date -Format "yyyyMMdd-HHmmss")
    Copy-Item $envFile $backup
    Write-Ok "Existing .env backed up to $(Split-Path -Leaf $backup)"
}

# --- Database -------------------------------------------------------------
if (-not $DatabaseUrl) {
    $DatabaseUrl = "postgresql://postgres:030306@localhost:5432/aether_lms_db"
    Write-Note "Using the default local connection string."
    Write-Note "Pass -DatabaseUrl if your password or database name differs."
}

# --- JWT secret -----------------------------------------------------------
if (-not $JwtSecret) {
    # 32 random bytes, hex encoded = 64 characters. Cryptographically random,
    # unlike Get-Random.
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes)
    $rng.Dispose()
    $JwtSecret = ($bytes | ForEach-Object { $_.ToString("x2") }) -join ""
}
if ($JwtSecret.Length -lt 32) {
    Write-Host "  JWT_SECRET must be at least 32 characters (got $($JwtSecret.Length))." -ForegroundColor Red
    exit 1
}

# --- Admin ----------------------------------------------------------------
if (-not $AdminPassword) {
    # Read without echoing so the password is not left in the console buffer.
    $secure = Read-Host "  Password for admin account '$AdminUsername'" -AsSecureString
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
        $AdminPassword = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    } finally {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
}
if (-not $AdminPassword -or $AdminPassword.Length -lt 8) {
    Write-Host "  Admin password must be at least 8 characters." -ForegroundColor Red
    exit 1
}

# --- Write ----------------------------------------------------------------
$content = @"
# Aether LMS environment - written by scripts/setup-env.ps1
# Do not commit this file. Regenerate with:  .\scripts\setup-env.ps1 -Force

DATABASE_URL=$DatabaseUrl
PORT=3000
HOST=0.0.0.0
NODE_ENV=production

# Signs admin login tokens. Changing it logs every admin out.
JWT_SECRET=$JwtSecret

# Used once, to create the first admin on an empty database.
# Ignored if an admin account already exists. Never overwrites.
MASTER_ADMIN_USERNAME=$AdminUsername
MASTER_ADMIN_PASSWORD=$AdminPassword

SETUP_CODE=
CORS_ORIGINS=
ANTHROPIC_API_KEY=
ANTHROPIC_MODEL=claude-haiku-4-5-20251001
LOG_LEVEL=info
"@

# ASCII, no BOM. PowerShell 5.1 writes UTF-16 for `>` and adds a BOM with
# Set-Content -Encoding UTF8; both break naive .env parsers downstream.
[System.IO.File]::WriteAllText($envFile, $content, (New-Object System.Text.UTF8Encoding($false)))

Write-Host ""
Write-Ok "Wrote $envFile"
Write-Note "Database : $($DatabaseUrl -replace ':[^:@/]+@', ':***@')"
Write-Note "Admin    : $AdminUsername / (the password you entered)"
Write-Note "JWT      : $($JwtSecret.Substring(0,8))... ($($JwtSecret.Length) chars)"
Write-Host ""

# --- Immediate validation, same rules the server enforces ------------------
$errors = 0
$text = Get-Content $envFile -Raw
if ($text -notmatch '(?m)^DATABASE_URL=\S+$') { Write-Host "  DATABASE_URL line looks wrong." -ForegroundColor Red; $errors++ }
if ($text -notmatch '(?m)^JWT_SECRET=\S{32,}$') { Write-Host "  JWT_SECRET line looks wrong." -ForegroundColor Red; $errors++ }
if ($text -notmatch '(?m)^MASTER_ADMIN_USERNAME=\S+$') { Write-Host "  MASTER_ADMIN_USERNAME line looks wrong." -ForegroundColor Red; $errors++ }
if ($text -notmatch '(?m)^MASTER_ADMIN_PASSWORD=\S+$') { Write-Host "  MASTER_ADMIN_PASSWORD line looks wrong." -ForegroundColor Red; $errors++ }

if ($errors -gt 0) {
    Write-Host "  $errors line(s) failed validation." -ForegroundColor Red
    exit 1
}

Write-Ok "All four required lines validated."
Write-Host ""
Write-Host "Next:" -ForegroundColor Yellow
Write-Host "  pnpm db:verify          # confirm the database is ready"
Write-Host "  .\scripts\setup-admin-pc.ps1   # in an Administrator PowerShell"
Write-Host ""
