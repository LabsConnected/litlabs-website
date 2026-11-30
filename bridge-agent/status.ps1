<#
.SYNOPSIS
  Show LiTT Bridge Agent status: task state + agent connection state.

.DESCRIPTION
  Reads .litt-bridge-status.json (written by the agent - state only,
  no credentials) and the scheduled-task state. "connected" means the
  outbound relay session is live; check Studio for the authoritative
  online flag.
#>
$ErrorActionPreference = "SilentlyContinue"
$BridgeDir = Join-Path $env:USERPROFILE ".litt-bridge"
$StatusPath = Join-Path $BridgeDir "keys\.litt-bridge-status.json"
$TaskName = "LiTT Bridge Agent"

$task = Get-ScheduledTask -TaskName $TaskName
if (-not $task) {
  Write-Host "LiTT Bridge Agent is NOT installed."
  exit 1
}

$status = Get-Content $StatusPath -Raw | ConvertFrom-Json
$age = if ($status.ts) { [int]((Get-Date) - [datetime]$status.ts).TotalSeconds } else { $null }

Write-Host "Task      : $($task.State)"
Write-Host "Device    : $($status.deviceName)"
Write-Host "Fingerprint: $($status.fingerprint)"
Write-Host "State     : $($status.state)  (last update $age s ago)"

if ($status.state -eq "connected" -and $null -ne $age -and $age -lt 90) {
  Write-Host "=> ONLINE (heartbeat fresh)"
} elseif ($status.state -eq "disabled") {
  Write-Host "=> DISABLED - set enabled=true in config.json to allow startup"
} elseif ($status.state -eq "revoked") {
  Write-Host "=> REVOKED - device was revoked in Studio; re-pair to re-enable"
} elseif ($status.state -eq "reconnecting") {
  Write-Host "=> OFFLINE / reconnecting (attempt $($status.attempt))"
} else {
  Write-Host "=> UNKNOWN - agent may not be running"
}
