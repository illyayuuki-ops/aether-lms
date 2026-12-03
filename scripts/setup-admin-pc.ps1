# Aether LMS - One-shot admin PC setup
#
# MUST be run from an Administrator PowerShell. Without elevation, step 2
# (scheduled task) and step 4 (service startup type) fail with "Access is
# denied" - the script used to print "-> Task registered." anyway, which made
# a half-configured machine look successful.
#
# Safe to re-run (idempotent).

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Write-Step($msg)  { Write-Host "`n[$msg]" -ForegroundColor White }
function Write-Ok($msg)    { Write-Host "  -> $msg" -ForegroundColor Green }
function Write-Skip($msg)  { Write-Host "  -> $msg" -ForegroundColor Gray }
function Write-Fail($msg)  { Write-Host "  -> $msg" -ForegroundColor Red }

Write-Host ""
Write-Host "=== Aether LMS - Admin PC Setup ===" -ForegroundColor Cyan

# --- 0. Require elevation ---
$principal = New-Object Security.Principal.WindowsPrincipal(
    [Security.Principal.WindowsIdentity]::GetCurrent()
)
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host ""
    Write-Host "This script needs Administrator rights (scheduled task + service config)." -ForegroundColor Red
    Write-Host "Close this window, right-click PowerShell, choose 'Run as administrator'," -ForegroundColor Yellow
    Write-Host "then run:" -ForegroundColor Yellow
    Write-Host "  cd `"$root`"" -ForegroundColor Yellow
    Write-Host "  .\scripts\setup-admin-pc.ps1" -ForegroundColor Yellow
    Write-Host ""
    exit 1
}
Write-Ok "Running as Administrator."

# --- 0b. Configuration must exist before anything is built or started ---
$envFile = Join-Path $root ".env"
if (-not (Test-Path $envFile)) {
    Write-Host ""
    Write-Host "No .env file found in the repo root." -ForegroundColor Red
    Write-Host ""
    Write-Host "Create it first. The server refuses to start without DATABASE_URL" -ForegroundColor Yellow
    Write-Host "and JWT_SECRET, because a guessed database name on a shared machine" -ForegroundColor Yellow
    Write-Host "will point the app at the wrong project." -ForegroundColor Yellow
    Write-Host ""
    Write-Host "  copy .env.example .env" -ForegroundColor Yellow
    Write-Host "  notepad .env" -ForegroundColor Yellow
    Write-Host ""
    exit 1
}

# Parse .env into name/value pairs rather than regex-matching the whole text.
#
# Two traps avoided here:
#   - `\s` matches newlines, so '(?m)^\s*KEY\s*=\s*\S+' happily matches a
#     BLANK "KEY=" and then satisfies itself with the next line's first token.
#     A blank DATABASE_URL= therefore validated as present.
#   - '...$' does not match before a CRLF, so an anchored check rejects every
#     line of a file with Windows line endings.
$envLines = Get-Content $envFile
if ($envLines -is [string]) { $envLines = @($envLines) }
$envValues = @{}
foreach ($line in $envLines) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
        $envValues[$matches[1]] = $matches[2].Trim().Trim('"').Trim("'")
    }
}
$dbUrlValue = if ($envValues.ContainsKey('DATABASE_URL')) { $envValues['DATABASE_URL'] } else { '' }
$jwtValue   = if ($envValues.ContainsKey('JWT_SECRET'))   { $envValues['JWT_SECRET'] }   else { '' }

if (-not $dbUrlValue) {
    Write-Host "  .env has no DATABASE_URL - edit $envFile first." -ForegroundColor Red
    exit 1
}
if ($jwtValue.Length -lt 32) {
    Write-Host ""
    Write-Host "  .env has no JWT_SECRET of 32+ characters." -ForegroundColor Red
    Write-Host ""
    Write-Host "  This signs admin login tokens. Generate one and paste it into .env:" -ForegroundColor Yellow
    Write-Host ""
    Write-Host "    [Convert]::ToHexString((1..32 | ForEach-Object { Get-Random -Max 256 })).ToLower()" -ForegroundColor Yellow
    Write-Host ""
    Write-Host "  Then set the line:  JWT_SECRET=<the 64 characters>" -ForegroundColor Yellow
    Write-Host ""
    exit 1
}

# The API runs with NODE_ENV=production (start-server.ps1 forces it when unset),
# and seedMasterAdmin() throws in that mode when these are absent. Catch it here
# rather than as a stack trace inside a hidden Task Scheduler window.
$nodeEnv = if ($envValues.ContainsKey('NODE_ENV') -and $envValues['NODE_ENV']) { $envValues['NODE_ENV'] } else { "production" }
if ($nodeEnv -eq "production") {
    $hasUser = $envValues.ContainsKey('MASTER_ADMIN_USERNAME') -and $envValues['MASTER_ADMIN_USERNAME']
    $hasPass = $envValues.ContainsKey('MASTER_ADMIN_PASSWORD') -and $envValues['MASTER_ADMIN_PASSWORD']
    if (-not $hasUser -or -not $hasPass) {
        Write-Host ""
        Write-Host "  .env runs in production but is missing the first-admin credentials." -ForegroundColor Red
        Write-Host ""
        Write-Host "  Add both:" -ForegroundColor Yellow
        Write-Host "    MASTER_ADMIN_USERNAME=admin" -ForegroundColor Yellow
        Write-Host "    MASTER_ADMIN_PASSWORD=<a password of 8+ characters>" -ForegroundColor Yellow
        Write-Host ""
        Write-Host "  These are used once, to create the first admin on an empty database." -ForegroundColor Gray
        Write-Host "  If an admin already exists they are ignored, never overwritten." -ForegroundColor Gray
        Write-Host ""
        exit 1
    }
}

Write-Ok ".env looks configured."

# --- 1. Install deps + build (web -> copy-public -> api). Skips kiosk .exe. -
Write-Step "1/5  Installing dependencies and building server"
pnpm install --no-frozen-lockfile
if ($LASTEXITCODE -ne 0) { Write-Fail "pnpm install failed."; exit 1 }
pnpm run build:server
if ($LASTEXITCODE -ne 0) { Write-Fail "build:server failed."; exit 1 }
Write-Ok "Server built."

# --- 2. Scheduled task: auto-start server on boot (as SYSTEM) ---
Write-Step "2/5  Registering boot auto-start task"
$taskName    = "Aether LMS Server"
$startScript = Join-Path $root "scripts\start-server.ps1"

$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing) {
    Write-Skip "Task already exists, skipping."
} else {
    $action = New-ScheduledTaskAction -Execute "powershell.exe" `
        -Argument "-ExecutionPolicy Bypass -WindowStyle Hidden -File `"$startScript`""
    $trigger   = New-ScheduledTaskTrigger -AtStartup
    $taskUser  = New-ScheduledTaskPrincipal -UserId "SYSTEM" -RunLevel Highest
    $settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

    # No try/catch blanket: if this fails the machine is NOT set up, and the
    # summary below would otherwise claim success.
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger `
        -Principal $taskUser -Settings $settings | Out-Null
    if ($LASTEXITCODE -ne 0) { Write-Fail "Register-ScheduledTask failed."; exit 1 }
    Write-Ok "Task registered."
}

# --- 3. Firewall: allow inbound port 3000 ---
Write-Step "3/5  Opening firewall port 3000"
$ruleName = "Aether LMS Server (port 3000)"
$fwRule = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
if ($fwRule) {
    Write-Skip "Firewall rule already exists, skipping."
} else {
    New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow `
        -Protocol TCP -LocalPort 3000 -Profile Any | Out-Null
    if ($LASTEXITCODE -ne 0) { Write-Fail "New-NetFirewallRule failed."; exit 1 }
    Write-Ok "Firewall rule added."
}

# --- 4. PostgreSQL: set to start automatically (auto-detect service name) ---
Write-Step "4/5  Ensuring PostgreSQL auto-starts"
$pg = Get-Service -Name "*postgres*" -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $pg) {
    Write-Fail "No PostgreSQL service found. Install it, then re-run this script."
    exit 1
}
$pgName = $pg.Name
$pgStatus = (Get-Service -Name $pgName).Status
if ($pgStatus -ne "Running") {
    Start-Service -Name $pgName
    Write-Ok "$pgName started."
}
$startType = (Get-Service -Name $pgName).StartType
if ($startType -ne "Automatic") {
    Set-Service -Name $pgName -StartupType Automatic
    Write-Ok "$pgName set to Automatic."
} else {
    Write-Skip "$pgName already Automatic."
}

# --- 5. Start the server task and verify port 3000 ---
Write-Step "5/5  Starting server and verifying"
Start-ScheduledTask -TaskName $taskName
Write-Host "  waiting for the server to come up..." -ForegroundColor DarkGray

$ok = $false
for ($i = 0; $i -lt 12; $i++) {
    Start-Sleep -Seconds 2
    $test = Test-NetConnection -ComputerName localhost -Port 3000 -WarningAction SilentlyContinue
    if ($test.TcpTestSucceeded) { $ok = $true; break }
}

# --- Summary ---
Write-Host ""
Write-Host "=== Setup Summary ===" -ForegroundColor Cyan
$ip = (Get-NetIPAddress -AddressFamily IPv4 |
    Where-Object { $_.InterfaceAlias -notlike "*Loopback*" -and $_.IPAddress -notlike "169.254.*" -and $_.IPAddress -ne "127.0.0.1" } |
    Select-Object -First 1).IPAddress

Write-Host "  Admin PC IP : $ip"
Write-Host "  Server URL  : http://$ip`:3000"
Write-Host "  Admin panel : http://localhost:3000/admin/login"
Write-Host "  Port 3000   : $ok"
Write-Host ""

if ($ok) {
    Write-Host "Server is running. Use http://$ip`:3000 as the server address on student PCs." -ForegroundColor Green
    exit 0
}

Write-Fail "Server did NOT respond on port 3000."
Write-Host "Check the task log:" -ForegroundColor Yellow
Write-Host "  Get-ScheduledTaskInfo -TaskName `"$taskName`"" -ForegroundColor Yellow
Write-Host "Or run the server in the foreground to see the error:" -ForegroundColor Yellow
Write-Host "  .\scripts\start-server.ps1" -ForegroundColor Yellow
exit 1
