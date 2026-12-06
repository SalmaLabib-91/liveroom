<#
  One-time setup for LiveRoom on this PC. Run it once:

      powershell -ExecutionPolicy Bypass -File .\setup.ps1

  It will:
    1. check that Node.js is installed
    2. create the host password (saved in data\host-password.txt) if there is none
    3. open TCP port 3000 in the Windows firewall (needs an Administrator PowerShell; skipped otherwise)
    4. register a Scheduled Task so LiveRoom starts automatically when you sign in and restarts if it crashes
    5. start LiveRoom now and print the links and the password

  Undo everything with:  powershell -ExecutionPolicy Bypass -File .\setup.ps1 -Remove
#>
param(
  [int]$Port = 3000,
  [switch]$Remove,
  [switch]$NoStart
)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$taskName = 'LiveRoom'
$ruleName = "LiveRoom (TCP $Port)"
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if ($Remove) {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  if ($isAdmin) { Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'server\.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  Write-Host 'LiveRoom autostart and firewall rule removed, server stopped. Your data folder was kept.'
  return
}

# 1. Node.js
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = "$env:ProgramFiles\nodejs\node.exe" }
if (-not (Test-Path $node)) { throw 'Node.js not found. Install it first:  winget install OpenJS.NodeJS.LTS' }
Write-Host "Node.js: $node ($(& $node -v))"

# 2. Host password
$dataDir = Join-Path $root 'data'
New-Item -ItemType Directory -Force $dataDir | Out-Null
$pwFile = Join-Path $dataDir 'host-password.txt'
if (-not (Test-Path $pwFile)) {
  $bytes = New-Object byte[] 9
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $pw = [Convert]::ToBase64String($bytes).Replace('+', 'a').Replace('/', 'b')
  Set-Content -Path $pwFile -Value $pw -Encoding ascii
  Write-Host 'Created a new host password.'
}
$password = (Get-Content $pwFile -Raw).Trim()

# 3. Firewall
if ($isAdmin) {
  if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow -Profile Domain, Private | Out-Null
    Write-Host "Firewall: opened TCP $Port for Domain and Private networks."
  } else { Write-Host 'Firewall rule already exists.' }
} else {
  Write-Host "Firewall: SKIPPED (not Administrator). Coworkers cannot connect until you re-run this in an Administrator PowerShell."
}

# 4. Auto-start at sign-in, restart on failure
$cmd = "cd /d `"$root`" && `"$node`" server.js >> `"$dataDir\server.log`" 2>&1"
$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c $cmd" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 99 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description 'LiveRoom audience interaction server' -Force | Out-Null
Write-Host "Autostart: Scheduled Task '$taskName' registered (starts when $env:USERNAME signs in)."

# 5. Start now
if (-not $NoStart) {
  $running = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'server\.js' }
  if (-not $running) { Start-ScheduledTask -TaskName $taskName; Start-Sleep -Seconds 3 }
}

$ip = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notmatch '^(127|169\.254)\.' -and $_.PrefixOrigin -ne 'WellKnown' } | Select-Object -First 1).IPAddress
Write-Host ''
Write-Host '=============================================='
Write-Host ' LiveRoom is set up'
Write-Host "  Host console : http://localhost:$Port/host"
Write-Host "  Participants : http://$($ip):$Port   (share this)"
Write-Host "  Host password: $password"
Write-Host "  Log file     : $dataDir\server.log"
Write-Host '=============================================='
