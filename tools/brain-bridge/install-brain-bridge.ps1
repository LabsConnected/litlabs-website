# Brain Bridge — Windows auto-start installer (owner-run, admin)
#
# NOT RUN by the build agent: registering a service and generating the shared
# secret are part of the batched owner approval. Run this once, after the
# Cloudflare Access application and service token exist.
#
# What it does:
#   1. Creates C:\ProgramData\LiTT\brain-bridge locked to SYSTEM + Administrators.
#   2. Generates the shared secret (48 random bytes) if absent. Never in the repo.
#   3. Writes a non-secret config file (team domain, AUD, models).
#   4. Registers a startup scheduled task running the proxy as SYSTEM.
#
# Rollback:
#   Unregister-ScheduledTask -TaskName "LiTT Brain Bridge" -Confirm:$false
#   Remove-Item C:\ProgramData\LiTT\brain-bridge -Recurse -Force

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$TeamDomain,   # e.g. master-lit.cloudflareaccess.com
  [Parameter(Mandatory = $true)][string]$Aud,          # Access application AUD tag
  [string]$RepoRoot = "C:\LiTT\Canonical-2026",
  [string]$BridgeHome = "C:\ProgramData\LiTT\brain-bridge",
  [string[]]$AllowedModels = @("litt-builder:8k")
)

$ErrorActionPreference = "Stop"

$serverScript = Join-Path $RepoRoot "tools\brain-bridge\server.mjs"
if (-not (Test-Path $serverScript)) {
  throw "server.mjs not found at $serverScript"
}

New-Item -ItemType Directory -Path $BridgeHome -Force | Out-Null

# Lock the directory down to SYSTEM and Administrators only.
icacls $BridgeHome /inheritance:r /grant:r "SYSTEM:(OI)(CI)F" "BUILTIN\Administrators:(OI)(CI)F" | Out-Null

$secretFile = Join-Path $BridgeHome "bridge.secret"
if (-not (Test-Path $secretFile)) {
  $bytes = New-Object byte[] 48
  [System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
  [System.IO.File]::WriteAllText($secretFile, [Convert]::ToHexString($bytes))
  icacls $secretFile /inheritance:r /grant:r "SYSTEM:F" "BUILTIN\Administrators:F" | Out-Null
  Write-Host "Generated shared secret at $secretFile (never copy this into the repo)."
} else {
  Write-Host "Reusing existing shared secret at $secretFile."
}

$config = [ordered]@{
  team_domain = $TeamDomain
  aud         = $Aud
  models      = $AllowedModels
  secret_file = $secretFile
  upstream    = "http://127.0.0.1:11434"
  port        = 11435
}
$configFile = Join-Path $BridgeHome "config.json"
$config | ConvertTo-Json | Set-Content -Path $configFile -Encoding UTF8
icacls $configFile /inheritance:r /grant:r "SYSTEM:F" "BUILTIN\Administrators:F" | Out-Null

# Wrapper keeps secrets out of the task definition and out of process listings.
$runScript = Join-Path $BridgeHome "run.ps1"
@'
$ErrorActionPreference = "Stop"
$cfg = Get-Content (Join-Path $PSScriptRoot "config.json") -Raw | ConvertFrom-Json
$env:BRIDGE_SECRET_FILE = $cfg.secret_file
$env:ACCESS_TEAM_DOMAIN = $cfg.team_domain
$env:ACCESS_AUD = $cfg.aud
$env:BRIDGE_ALLOWED_MODELS = ($cfg.models -join ",")
$env:UPSTREAM_URL = $cfg.upstream
$env:BRIDGE_BIND_PORT = [string]$cfg.port
$env:BRIDGE_BIND_HOST = "127.0.0.1"
$env:BRIDGE_HEALTH_FILE = Join-Path $PSScriptRoot "health.json"
$env:BRIDGE_HEARTBEAT_MS = "30000"
Set-Location $PSScriptRoot
& node "C:\LiTT\Canonical-2026\tools\brain-bridge\server.mjs"
'@ | Set-Content -Path $runScript -Encoding UTF8

$action = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$runScript`""
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName "LiTT Brain Bridge" -Action $action -Trigger $trigger `
  -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName "LiTT Brain Bridge"

Write-Host "Installed. Verify:"
Write-Host "  Invoke-WebRequest http://127.0.0.1:11435/api/tags   # expect 401 without credentials"
Write-Host "  Get-ScheduledTask -TaskName 'LiTT Brain Bridge' | Format-List State"
Write-Host "Kill switch: Stop-ScheduledTask -TaskName 'LiTT Brain Bridge'"
