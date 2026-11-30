# LiTT Bridge Agent — Windows installation

Connects this PC to hosted LiTT Studio through the outbound-only cloud
relay. No inbound router ports, no public IP, works behind NAT/CGNAT.

## Requirements

- Windows 10/11, Node.js 18+ and pnpm on PATH
- A LiTT repo checkout containing `terminal-server/bridge-agent.ts`
  (this directory's parent)
- A running LiTT terminal-server (`terminalUrl`, default :4001)

## Install

```powershell
cd <repo>\bridge-agent
.\install.ps1 -RelayUrl wss://bridge.example.com -TerminalUrl http://127.0.0.1:4001
```

This creates `%USERPROFILE%\.litt-bridge\` (config.json + keys\) and a
"LiTT Bridge Agent" scheduled task that starts at logon and restarts on
failure. The agent reconnects automatically with bounded exponential
backoff and jitter, and runs silently in the background for installed
(config-file) launches.

## Pair

1. In LiTT Studio → Devices, create a relay pairing code.
2. `.\pair.ps1 -Code <CODE>` — writes the code to config.json (never on
   a command line) and restarts the agent.
3. The device appears in Studio as `transport=relay` once claimed.

## Status

`.\status.ps1` — task state + agent state (`connecting`, `connected`,
`reconnecting`, `disabled`, `revoked`) from `.litt-bridge-status.json`
heartbeats. The Studio device list shows the authoritative online flag.

## Lifecycle controls

Installed launches read `%USERPROFILE%\.litt-bridge\config.json`.

- **Status:** `.\status.ps1` (or read
  `%USERPROFILE%\.litt-bridge\keys\.litt-bridge-status.json`).
- **Temporary disable (keeps task + keys):** set `"enabled": false` in
  `config.json`, then `Stop-ScheduledTask -TaskName "LiTT Bridge Agent"`.
  The agent records `state:"disabled"` and exits without dialing out.
  Re-enable with `"enabled": true` and `Start-ScheduledTask`.
- **Task-level disable:** `Disable-ScheduledTask -TaskName "LiTT Bridge Agent"`
  / `Enable-ScheduledTask` (may require elevation). `uninstall.ps1`
  removes the task entirely.
- **Manual run for debugging:** `pnpm exec tsx terminal-server/bridge-agent.ts --config %USERPROFILE%\.litt-bridge\config.json --verbose`
  from the repo root (verbose re-enables logs for config launches).
- **Recovery:** if status stays `reconnecting`, verify the relay
  (`GET <relay>/health`), `terminalUrl` (`http://127.0.0.1:4001`), and
  `repoRoot`. The agent backs off exponentially to a 5-minute cap with
  jitter; `revoked` requires re-pairing in Studio.
- **Rollback:** revert the bridge-agent/relay commits or reinstall the
  previous package; relay rollback is covered in
  `bridge-relay/STAGING-DEPLOYMENT.md` §8. Do not delete
  `%USERPROFILE%\.litt-bridge\keys` unless the device is revoked.

## Uninstall / revoke

- `.\uninstall.ps1` — removes the task, preserves keys/config.
- `.\uninstall.ps1 -RemoveData` — also deletes `%USERPROFILE%\.litt-bridge`.
- **Revocation is server-side**: remove the device in LiTT Studio; the
  relay drops the live connection and refuses reconnects. Uninstalling
  locally alone does not revoke.

## Security notes

- Device identity is an Ed25519 keypair in `keys\.litt-device-key.json`
  (user-profile ACL). Never commit or share it.
- The pairing code is single-use, ~10-minute TTL, and only proves
  *intent* — the agent still proves key possession to the relay.
- config.json contains no secrets; logs print only the public
  fingerprint.
- All file/exec authorization stays inside the terminal-server —
  unchanged by the relay.
