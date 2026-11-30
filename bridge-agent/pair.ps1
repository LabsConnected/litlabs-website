<#
.SYNOPSIS
  Pair this PC with LiTT Studio using a short-lived pairing code.

.DESCRIPTION
  Writes the code into config.json (never on a command line), clears any
  stale status, and restarts the agent task. The agent claims the code
  on its next connect; Studio registers the device as transport=relay.

.EXAMPLE
  .\pair.ps1 -Code ABCD2345
#>
param(
  [Parameter(Mandatory = $true)][ValidatePattern('^[A-Za-z0-9]{4,64}$')][string]$Code
)

$ErrorActionPreference = "Stop"
$BridgeDir = Join-Path $env:USERPROFILE ".litt-bridge"
$ConfigPath = Join-Path $BridgeDir "config.json"
if (-not (Test-Path $ConfigPath)) { throw "Not installed - run install.ps1 first." }

$cfg = Get-Content $ConfigPath -Raw | ConvertFrom-Json
$cfg.pairingCode = $Code
$cfg | ConvertTo-Json | Set-Content $ConfigPath -Encoding UTF8

if ($cfg.enabled -eq $false) {
  Write-Warning "Agent is disabled (enabled=false in config.json). The task will start but the agent exits without connecting - set enabled=true and restart the task to finish pairing."
}

$TaskName = "LiTT Bridge Agent"
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
  Start-ScheduledTask -TaskName $TaskName
}

Write-Host "Pairing code submitted. Watch LiTT Studio - the device appears once the agent connects."
Write-Host "Codes expire after ~10 minutes; request a fresh one in Studio if this fails."
