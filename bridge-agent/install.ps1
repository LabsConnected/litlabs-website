<#
.SYNOPSIS
  Install the LiTT Bridge Agent as a per-user auto-start service.

.DESCRIPTION
  Creates %USERPROFILE%\.litt-bridge\ with config.json + keys\, then
  registers a Scheduled Task that runs the outbound bridge agent at
  logon. The agent dials OUT to the relay - no inbound router ports.

  Pairing is a separate step: after install, run pair.ps1 with the
  short-lived code shown in LiTT Studio. The code is written to
  config.json (user-profile ACL'd), never passed on a command line.

.EXAMPLE
  .\install.ps1 -RelayUrl wss://bridge.example.com -TerminalUrl http://127.0.0.1:4001
#>
param(
  [Parameter(Mandatory = $true)][string]$RelayUrl,
  [string]$TerminalUrl = "http://127.0.0.1:4001",
  [string]$DeviceName = $env:COMPUTERNAME,
  [string]$RepoRoot = ""
)

$ErrorActionPreference = "Stop"
if (-not $RepoRoot) {
  $RepoRoot = Split-Path -Parent $PSScriptRoot
}

# Preflight: Node 18+ and pnpm must be available (agent runs via tsx).
$nodeVersion = (node --version 2>$null) -replace '^v',''
if (-not $nodeVersion) { throw "Node.js not found on PATH (need v18+)." }
if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) { throw "pnpm not found on PATH." }
if (-not (Test-Path (Join-Path $RepoRoot "terminal-server\bridge-agent.ts"))) {
  throw "bridge-agent.ts not found under repoRoot=$RepoRoot"
}

$BridgeDir = Join-Path $env:USERPROFILE ".litt-bridge"
$KeyRoot   = Join-Path $BridgeDir "keys"
New-Item -ItemType Directory -Force -Path $KeyRoot | Out-Null

$ConfigPath = Join-Path $BridgeDir "config.json"
$config = [ordered]@{
  repoRoot      = $RepoRoot
  relayUrl      = $RelayUrl
  terminalUrl   = $TerminalUrl
  deviceName    = $DeviceName
  keyRoot       = $KeyRoot
  pairingCode   = $null   # set by pair.ps1
  enabled       = $true   # set false to keep the task installed but not dialing out
}
$config | ConvertTo-Json | Set-Content $ConfigPath -Encoding UTF8

$TaskName = "LiTT Bridge Agent"
$Runner   = Join-Path $PSScriptRoot "agent-runner.ps1"
$action   = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Runner`""
$trigger  = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
  -Settings $settings -Force | Out-Null

Write-Host "LiTT Bridge Agent installed."
Write-Host "  Config : $ConfigPath"
Write-Host "  Keys   : $KeyRoot"
Write-Host "  Task   : $TaskName (starts at logon, auto-restarts)"
Write-Host ""
Write-Host "Next: pair this PC in LiTT Studio, then run:"
Write-Host "  .\pair.ps1 -Code <PAIRING-CODE>"
