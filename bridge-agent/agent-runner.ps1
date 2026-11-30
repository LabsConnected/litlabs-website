# LiTT Bridge Agent runner - invoked by the "LiTT Bridge Agent" scheduled
# task. Reads %USERPROFILE%\.litt-bridge\config.json and execs the agent.
# No secrets are passed on the command line.

$ErrorActionPreference = "Stop"
$BridgeDir = Join-Path $env:USERPROFILE ".litt-bridge"
$ConfigPath = Join-Path $BridgeDir "config.json"

if (-not (Test-Path $ConfigPath)) {
  Write-Error "Bridge config not found at $ConfigPath - run install.ps1 first."
  exit 1
}

$cfg = Get-Content $ConfigPath -Raw | ConvertFrom-Json
$RepoRoot = $cfg.repoRoot
if (-not $RepoRoot -or -not (Test-Path (Join-Path $RepoRoot "terminal-server\bridge-agent.ts"))) {
  Write-Error "repoRoot in config.json is invalid: $RepoRoot"
  exit 1
}

Set-Location $RepoRoot
# Staging funnel workaround: on hosts where local TLS/WS is broken by a
# network filter, the funnel hostname must resolve to public ingress IPs.
# dns-pin-funnel.cjs rewrites dns.lookup() for that host only.
if ($cfg.relayUrl -match 'litreeceo\.tail04f279\.ts\.net') {
  $pin = Join-Path $RepoRoot "bridge-agent\dns-pin-funnel.cjs"
  if (Test-Path $pin) {
    $env:NODE_OPTIONS = "--require `"$pin`""
  }
}
# pairingCode may live in config.json only until the device is claimed;
# it is never echoed to logs.
& pnpm exec tsx terminal-server/bridge-agent.ts --config $ConfigPath
exit $LASTEXITCODE
