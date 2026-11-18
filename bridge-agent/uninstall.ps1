<#
.SYNOPSIS
  Uninstall the LiTT Bridge Agent.

.DESCRIPTION
  Stops and removes the scheduled task. By default config + device keys
  are PRESERVED so a reinstall keeps the same device identity - revoke
  the device in LiTT Studio first if you want it gone permanently.
  -RemoveData deletes %USERPROFILE%\.litt-bridge entirely (keys included).

  NOTE: uninstalling does NOT revoke the device server-side. To revoke,
  remove the device in LiTT Studio (Devices) - revocation is enforced at
  the relay on the next connect attempt.
#>
param([switch]$RemoveData)

$ErrorActionPreference = "Stop"
$TaskName = "LiTT Bridge Agent"
$BridgeDir = Join-Path $env:USERPROFILE ".litt-bridge"

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host "Scheduled task '$TaskName' removed."
} else {
  Write-Host "No scheduled task found."
}

if ($RemoveData) {
  if (Test-Path $BridgeDir) {
    Remove-Item $BridgeDir -Recurse -Force
    Write-Host "Removed $BridgeDir (config + device keys)."
  }
} else {
  Write-Host "Config and device keys preserved at $BridgeDir."
  Write-Host "To revoke this device permanently, remove it in LiTT Studio first."
}
