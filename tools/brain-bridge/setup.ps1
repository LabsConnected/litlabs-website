# Brain Bridge - consolidated setup (owner-run)
#
#   powershell -ExecutionPolicy Bypass -File tools\brain-bridge\setup.ps1
#       -> preflight + Cloudflare dry run. Changes nothing.
#
#   powershell -ExecutionPolicy Bypass -File tools\brain-bridge\setup.ps1 -Diagnose
#       -> permission + sanitized Cloudflare error-code report (no writes).
#
#   powershell -ExecutionPolicy Bypass -File tools\brain-bridge\setup.ps1 -Apply -AcceptFreeTier
#       -> reuses litt-brain, verifies permissions, creates Access before DNS,
#         installs the proxy task, and leaves the tunnel connector stopped.
#
#   powershell -ExecutionPolicy Bypass -File tools\brain-bridge\setup.ps1 -Rollback
#       -> stops/removes the scheduled task and deletes C:\ProgramData\LiTT\brain-bridge.
#
# Requires CLOUDFLARE_API_TOKEN with EDIT (not Read) on: Zone:DNS,
# Access: Apps and Policies, Access: Service Tokens (Zero Trust Free plan).
# CLOUDFLARE_ACCOUNT_ID is forwarded explicitly: -AccountId, then the
# environment, then the account id recorded in provision-state.json.
# Tunnel creation uses the existing cloudflared cert.pem.

[CmdletBinding()]
param(
  [switch]$Apply,
  [switch]$AcceptFreeTier,
  [switch]$SkipAccess,
  [switch]$Rollback,
  [switch]$Diagnose,
  [string]$TeamDomain = "master-lit.cloudflareaccess.com",
  [string]$Aud,
  [string]$Hostname = "brain.litlabs.net",
  [string]$RepoRoot = "C:\LiTT\Canonical-2026",
  [string]$BridgeHome = "C:\ProgramData\LiTT\brain-bridge",
  [string]$AccountId = $env:CLOUDFLARE_ACCOUNT_ID
)

$ErrorActionPreference = "Stop"
$env:BRAIN_BRIDGE_HOME = $BridgeHome
$doctor = Join-Path $RepoRoot "tools/brain-bridge/doctor.mjs"
$provision = Join-Path $RepoRoot "tools/brain-bridge/cloudflare/provision.mjs"
$install = Join-Path $RepoRoot "tools/brain-bridge/install-brain-bridge.ps1"

# Forward the account id explicitly. Without it the provisioner falls back to
# "first account the token can see", which is ambiguous and may address the
# wrong account. Prefer -AccountId, then the environment, then resume state.
if (-not $AccountId) {
  $stateFile = Join-Path $BridgeHome "provision-state.json"
  if (Test-Path $stateFile) {
    try { $AccountId = (Get-Content $stateFile -Raw | ConvertFrom-Json).accountId } catch { $AccountId = $null }
  }
}
if ($AccountId) { $env:CLOUDFLARE_ACCOUNT_ID = $AccountId }
$accountArgs = @()
if ($AccountId) { $accountArgs = @("--account", $AccountId) }

if ($Rollback) {
  & node $doctor --rollback --yes
  exit $LASTEXITCODE
}

Write-Host "`n=== 1/5 Preflight ===" -ForegroundColor Cyan
& node $doctor
$preflight = $LASTEXITCODE
if ($preflight -eq 1) {
  Write-Host "Preflight has real failures (not pending installs). Fix them before applying." -ForegroundColor Yellow
}

Write-Host "`n=== 2/5 Cloudflare diagnostics ===" -ForegroundColor Cyan
if ($Diagnose) {
  & node $provision --diagnose --hostname $Hostname @accountArgs
  exit $LASTEXITCODE
}

Write-Host "`n=== 3/5 Cloudflare plan ===" -ForegroundColor Cyan
if (-not $Apply) {
  & node $provision --hostname $Hostname @accountArgs
  Write-Host "`nDry run only. Re-run with -Apply -AcceptFreeTier to provision." -ForegroundColor Yellow
  exit 0
}

if (-not $AcceptFreeTier) {
  throw "-Apply requires -AcceptFreeTier (Zero Trust Free plan, no paid add-on)."
}
& node $provision --apply --accept-free-tier --hostname $Hostname @accountArgs
$provisionExit = $LASTEXITCODE
if ($provisionExit -eq 2) {
  Write-Host "`nProvisioning is blocked on Cloudflare permissions (see the exact permission + error code above)." -ForegroundColor Yellow
  Write-Host "No DNS record was created and the tunnel connector was NOT started, so the hostname is not public." -ForegroundColor Yellow
  Write-Host "Partial state is stored in $BridgeHome\provision-state.json; re-run after fixing the token to resume." -ForegroundColor Yellow
  exit 2
}
if ($provisionExit -ne 0) { throw "provisioning failed (exit $provisionExit)" }

Write-Host "`n=== 4/5 Install proxy task ===" -ForegroundColor Cyan
$audFile = Join-Path $BridgeHome "cloudflare\access.json"
if (-not $Aud -and (Test-Path $audFile)) {
  $Aud = (Get-Content $audFile -Raw | ConvertFrom-Json).aud
}
if (-not $Aud) {
  Write-Host "Access AUD not found - the Access application is not provisioned yet." -ForegroundColor Yellow
  Write-Host "The proxy task is intentionally not installed, and the tunnel connector stays stopped." -ForegroundColor Yellow
  exit 2
}

& $install -TeamDomain $TeamDomain -Aud $Aud -RepoRoot $RepoRoot -BridgeHome $BridgeHome

Write-Host "`n=== 5/5 Post-install verification ===" -ForegroundColor Cyan
& node $doctor

Write-Host "`nTunnel connector is NOT started automatically. After reviewing the verified Access policy, start it with:" -ForegroundColor Cyan
Write-Host ('  cloudflared tunnel --config ' + [char]34 + $BridgeHome + '\cloudflared\config.yml' + [char]34 + ' run litt-brain') -ForegroundColor Cyan
Write-Host "After the connector is up, re-run: node tools\brain-bridge\doctor.mjs --strict" -ForegroundColor Cyan
exit $LASTEXITCODE
