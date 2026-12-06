# Brain Bridge — consolidated setup (owner-run)
#
#   powershell -ExecutionPolicy Bypass -File tools\brain-bridge\setup.ps1
#       → preflight + Cloudflare dry run. Changes nothing.
#
#   powershell -ExecutionPolicy Bypass -File tools\brain-bridge\setup.ps1 -Apply -AcceptFreeTier
#       → provisions missing Cloudflare objects, installs the proxy task, re-runs the doctor.
#
#   powershell -ExecutionPolicy Bypass -File tools\brain-bridge\setup.ps1 -Rollback
#       → stops/removes the scheduled task and deletes C:\ProgramData\LiTT\brain-bridge.
#
# Requires CLOUDFLARE_API_TOKEN with: Zone:DNS:Edit, Account:Cloudflare Tunnel:Edit,
# Access: Apps and Policies:Edit, Access: Service Tokens:Edit (Zero Trust Free plan).

[CmdletBinding()]
param(
  [switch]$Apply,
  [switch]$AcceptFreeTier,
  [switch]$SkipAccess,
  [switch]$Rollback,
  [string]$TeamDomain = "master-lit.cloudflareaccess.com",
  [string]$Aud,
  [string]$Hostname = "brain.litlabs.net",
  [string]$RepoRoot = "C:\LiTT\Canonical-2026",
  [string]$BridgeHome = "C:\ProgramData\LiTT\brain-bridge"
)

$ErrorActionPreference = "Stop"
$env:BRAIN_BRIDGE_HOME = $BridgeHome
$doctor = Join-Path $RepoRoot "tools\brain-bridge\doctor.mjs"
$provision = Join-Path $RepoRoot "tools\brain-bridge\cloudflare\provision.mjs"
$install = Join-Path $RepoRoot "tools\brain-bridge\install-brain-bridge.ps1"

if ($Rollback) {
  & node $doctor --rollback --yes
  exit $LASTEXITCODE
}

Write-Host "`n=== 1/4 Preflight ===" -ForegroundColor Cyan
& node $doctor
$preflight = $LASTEXITCODE
if ($preflight -eq 1) {
  Write-Host "Preflight has failures. Fix them before applying." -ForegroundColor Yellow
}

Write-Host "`n=== 2/4 Cloudflare plan ===" -ForegroundColor Cyan
if (-not $Apply) {
  & node $provision --hostname $Hostname
  Write-Host "`nDry run only. Re-run with -Apply -AcceptFreeTier to provision." -ForegroundColor Yellow
  exit 0
}

if (-not $AcceptFreeTier) {
  throw "-Apply requires -AcceptFreeTier (Zero Trust Free plan, no paid add-on)."
}
& node $provision --apply --accept-free-tier --hostname $Hostname
$provisionExit = $LASTEXITCODE
if ($provisionExit -eq 2) {
  Write-Host "Cloudflare provisioning is blocked on owner authorization (see actions above)." -ForegroundColor Yellow
  exit 2
}
if ($provisionExit -ne 0) { throw "provisioning failed (exit $provisionExit)" }

Write-Host "`n=== 3/4 Install proxy task ===" -ForegroundColor Cyan
$audFile = Join-Path $BridgeHome "cloudflare\access.json"
if (-not $Aud -and (Test-Path $audFile)) {
  $Aud = (Get-Content $audFile -Raw | ConvertFrom-Json).aud
}
if (-not $Aud) { throw "Access AUD not found. Pass -Aud <tag> or let the provisioner create the Access app." }

& $install -TeamDomain $TeamDomain -Aud $Aud -RepoRoot $RepoRoot -BridgeHome $BridgeHome

Write-Host "`n=== 4/4 Post-install verification ===" -ForegroundColor Cyan
& node $doctor
exit $LASTEXITCODE
