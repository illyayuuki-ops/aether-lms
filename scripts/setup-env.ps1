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
function Read-AdminPassword {
    # Read without echoing so the password is not left in the console buffer.
    $secure = Read-Host "  Password for admin account '$AdminUsername'" -AsSecureString
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
        return [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    } finally {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
}

# State the rule before asking, not after. Re-ask instead of exiting: a typo
# should not send the operator back to the start of the script.
Write-Host ""
Write-Host "  Choose a password for the admin account." -ForegroundColor White
Write-Host "  Rules: at least 8 characters. 12+ is recommended." -ForegroundColor DarkGray
Write-Host "  Only used if the database has no admin account yet." -ForegroundColor DarkGray
Write-Host ""

if (-not $AdminPassword) {
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        $typed = Read-AdminPassword
        if ($typed -and $typed.Length -ge 8) {
            $AdminPassword = $typed
            break
        }
        $got = if ($typed) { $typed.Length } else { 0 }
        if ($attempt -lt 3) {
            Write-Host "  That was $got character(s); 8 or more are required. Try again." -ForegroundColor Yellow
            Write-Host ""
        }
    }
}

if (-not $AdminPassword -or $AdminPassword.Length -lt 8) {
    $got = if ($AdminPassword) { $AdminPassword.Length } else { 0 }
    Write-Host ""
    Write-Host "  No password of 8+ characters was entered (after 3 attempts)." -ForegroundColor Red
    Write-Host "  Nothing was written; your existing .env is unchanged." -ForegroundColor Yellow
    Write-Host ""
    Write-Host "  Re-run and type a longer password:" -ForegroundColor Yellow
    Write-Host "    pnpm env:setup" -ForegroundColor Yellow
    Write-Host ""
    Write-Host "  Or pass one directly:" -ForegroundColor Yellow
    Write-Host "    .\scripts\setup-env.ps1 -AdminPassword 'your-8-plus-char-password'" -ForegroundColor Yellow
    Write-Host ""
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

# ASCII, no BOM, CRLF line endings.
#
# - PowerShell 5.1 writes UTF-16 for `>` and adds a BOM for
#   Set-Content -Encoding UTF8; both break naive .env parsers.
# - CRLF because this file is hand-edited in Notepad on Windows, and a lone LF
#   shows up as one long unbroken line. The loaders split on either ending.
$normalized = ($content -replace "`r`n", "`n") -replace "`n", "`r`n"
[System.IO.File]::WriteAllText($envFile, $normalized, (New-Object System.Text.UTF8Encoding($false)))

Write-Host ""
Write-Ok "Wrote $envFile"
Write-Note "Database : $($DatabaseUrl -replace ':[^:@/]+@', ':***@')"
Write-Note "Admin    : $AdminUsername / (the password you entered)"
Write-Note "JWT      : $($JwtSecret.Substring(0,8))... ($($JwtSecret.Length) chars)"
Write-Host ""

# --- Immediate validation, same rules the server enforces ------------------
#
# The file is stored with CRLF line endings (the Windows convention, and what
# makes it readable in Notepad). In .NET regex, `$` matches only before a
# trailing \n, NOT before \r\n, and `\s` does include \r - so a naive
# '(?m)^KEY=\S+$' check rejects every single line of a file written with CRLF.
# That is what made this report "4 line(s) failed" against a file it had just
# written correctly.
#
# Match against \r?$ and treat \r as a separator rather than ordinary
# whitespace.
$errors = 0
$text = Get-Content $envFile -Raw
if ($text -notmatch '(?m)^DATABASE_URL=[^\r\n]+\r?$') { Write-Host "  DATABASE_URL line looks wrong." -ForegroundColor Red; $errors++ }
if ($text -notmatch '(?m)^JWT_SECRET=[^\r\n]{32,}\r?$') { Write-Host "  JWT_SECRET line looks wrong (needs 32+ characters)." -ForegroundColor Red; $errors++ }
if ($text -notmatch '(?m)^MASTER_ADMIN_USERNAME=[^\r\n]+\r?$') { Write-Host "  MASTER_ADMIN_USERNAME line looks wrong." -ForegroundColor Red; $errors++ }
if ($text -notmatch '(?m)^MASTER_ADMIN_PASSWORD=[^\r\n]+\r?$') { Write-Host "  MASTER_ADMIN_PASSWORD line looks wrong." -ForegroundColor Red; $errors++ }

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
