# pocket pc — remote host control (PC side + Termux client)

Date: 2026-11-28. Runtime preserved: `14f69726` (branch
`qualification/successor-20261128`, worktree `C:\LiTT\pocket-rc-successor`).
This change is additive: new files only, no edits to `litt-cli`,
`litt-pc-ai`, `pocket-ai`, runtime resolution, or model pins.

## Components

| Piece | Location | Role |
|---|---|---|
| `pocket-pc` | `tools/pocket-os/` → `~/bin` on Termux | Client: wake/status/connect/desktop/doctor/recover/lock/power. Bash, LF endings. |
| `pocket-pc-agent.ps1` | repo copy + deployed `C:\Users\litbi\LiTTTools\pocket-pc-agent.ps1` | PC-side one-shot agent invoked over SSH (`health`, `doctor`, `recover`, `lock`, `desktop-info`, `power`). |
| `install-autostart.ps1` | `tools/pocket-os/` | Elevated installer for the pre-logon Ollama task (already run once; idempotent). |
| `PocketOS-Ollama-Boot` | scheduled task on PC | AtStartup, S4U (no stored password), retries every 5 min for 1 h, calls the existing loopback-guarded Ollama starter. |

Install on the phone: re-run `tools/pocket-os/install.sh` (now also installs
`pocket-pc`). `pocket pc <cmd>` works if the `pocket` dispatcher forwards
`pc`; `pocket-pc <cmd>` always works.

## Commands

```
pocket pc wake [--relay <ssh-target>] [--wait SEC]
pocket pc status | connect | desktop | doctor
pocket pc recover [ollama|wsl|tailscale|ssh|all]
pocket pc lock
pocket pc restart|sleep|shutdown --yes
```

- `wake` sends bounded magic packets (default 3 bursts, 2 s apart) to the
  LAN directed broadcast + limited broadcast, then polls SSH every 5 s up
  to `--wait` (default 150 s). Reports `offline | waking | reachable |
  service-ready`; success is only claimed on SSH evidence. With
  `--relay`/`WAKE_RELAY`, the packet is sent by an always-on device on the
  PC's L2 segment via SSH — required for wake when the phone is off-LAN
  (Tailscale cannot carry L2 broadcast).
- `status` = one SSH round trip running `pocket-pc-agent.ps1 health`.
- `doctor` = full checklist (network, tailscale, sshd:2222, ollama API +
  no-LAN-bind + firewall block, GPU, WSL, runtime SHA, workspace mapping,
  backup task health).
- `recover` restarts only the named component and re-verifies; `all` runs
  each. Ollama recovery reuses `start-ollama-11434-loopback.ps1`.
- `lock` calls `LockWorkStation` in the interactive session.
- `restart|sleep|shutdown` are refused without `--yes`; the agent maps
  them to `shutdown.exe /r|/s /t 5` and `powrprof SetSuspendState` (S3;
  hibernation is disabled so it cannot hibernate).
- `desktop` reads edition/RDP/RustDesk over SSH and prints the correct
  connect path (see Phase 4 findings).

Config: `~/.config/pocket/pc-target` (KEY=VALUE; all keys optional, see
script header). Audit: JSONL at `~/.local/state/pocket-pc/audit.log`.

## Phase 1 findings (measured 2026-11-28)

- **Host**: Acer Nitro AN515-54 (Nitro 5), Insyde BIOS, Windows 11 Home
  10.0.26300, GTX 1050 3 GB (driver 582.66), WSL2 Ubuntu default.
- **Sleep states**: S3 only. S1/S2/S0 unsupported; hibernate disabled →
  S4 and hybrid sleep unavailable until hibernation is enabled.
- **NICs**: Realtek Gaming GbE RTL8111 (`Ethernet 2`,
  98-28-A6-48-CB-BA, 192.168.0.112/24, gw 192.168.0.1) — Wake on Magic
  Packet + pattern match + `S5WakeOnLan` enabled, "allow turn off" on.
  Intel Wireless-AC 9560 (`Wi-Fi`, currently disconnected) — WoL magic
  packet enabled, WoWLAN offloads (ARP/NS/GTK) enabled; adapter is in
  `wake_programmable`.
- **Ethernet required?** Effectively yes for reliability: WoL magic
  packets are L2 broadcast; Wi-Fi is disconnected and WoWLAN wake is
  unproven on this firmware. Ethernet path is the qualified one; WoWLAN
  remains a possible fallback, not a guarantee.
- **S3 wake**: supported by firmware (`powercfg /a`) and NIC armed for
  magic packet — physical test pending approval.
- **S5 wake**: NIC reports `S5WakeOnLan=Enabled`; BIOS S5-wake setting on
  Insyde is unverified — treat as unproven until tested.
- **Power config**: Balanced scheme; NIC wake properties already enabled
  (preserved, no changes made).

## Phase 3 findings

- sshd: Automatic/Running, port 2222, pubkey-only (`PasswordAuthentication
  no`). Available pre-logon (service).
- Tailscale: Automatic/Running, tailnet-only `serve` map (11434→ollama,
  443→3001, 4443→3000, 8443→3101). No Funnel.
- WslService: Automatic/Running.
- Ollama: NOT a service — spawned by interactive-logon tasks
  (`LiTT - Ollama 11434 Startup/Loopback`) as user `litbi`. **Gap fixed**:
  `PocketOS-Ollama-Boot` AtStartup S4U task now starts the same guarded
  loopback launcher before sign-in. WSL-distro autostart pre-logon is
  unsupported on this build; Windows Ollama fallback covers :11434.
- LiTT inference bridge (`litt-pc-ai`) is on-demand over SSH — nothing to
  autostart; GPU (CUDA), models, workspace map, runtime isolation
  untouched.

## Phase 4 findings — remote desktop

- Windows 11 **Home** → no RDP host (`TermService` Manual/Stopped,
  `fDenyTSConnections` n/a). Native RDP is not available without an
  edition upgrade.
- **RustDesk 1.5.3 is installed** → `pocket pc desktop` reports it as the
  path: `rustdesk --connect <id>` or direct-IP over Tailscale
  (`rustdesk --connect 100.107.123.73` after enabling Direct IP Access).
  RustDesk can unlock the lock screen with the account password; Windows
  Hello/PIN protections are preserved (no credential storage anywhere).
- No automatic logon was enabled or proposed.

## Phase 6 notes

- SSH multiplexing (`ControlMaster`/`ControlPersist=120`) reused from
  litt-pc-ai conventions — one handshake per burst, not per probe.
- No daemons added on the phone; the PC agent is one-shot per call.
- `wake` polling is bounded (`--wait`, 5 s interval, max 3 bursts).
- Management surface stays tailnet+key-only: sshd:2222 pubkey,
  Tailscale ACLs, Ollama loopback + `LiTT Block Ollama LAN 11434` firewall
  rule (verified by doctor).
- Audit log on phone; PC-side evidence via scheduled-task logs and
  `LiTTTools\ollama-11434-loopback.log`.

## Rollback

- Code: `git revert` the commit adding `tools/pocket-os/pocket-pc`,
  `pocket-pc-agent.ps1`, `install-autostart.ps1` (+ `install.sh` one-line
  change); delete deployed `C:\Users\litbi\LiTTTools\pocket-pc-agent.ps1`.
- Task: `Unregister-ScheduledTask -TaskName PocketOS-Ollama-Boot`
  (elevated). Existing logon tasks are untouched, so Ollama behavior
  reverts exactly to pre-change.
- Runtime `14f69726` untouched — no package/dist files modified.

## Phase 7 qualification status

| Test | Status |
|---|---|
| doctor/health/desktop-info over agent | PASS (run locally on PC) |
| bash syntax (`bash -n`) | PASS |
| `PocketOS-Ollama-Boot` task run | PASS (result 0, correct no-op) |
| Locked-desktop operation | PENDING — needs phone-side `pocket-pc` + locked session |
| Wake from S3 | PENDING — needs approval for sleep test |
| Cold boot / pre-logon Ollama | PENDING — needs approved reboot |
| RustDesk auth over Tailscale | PENDING — needs phone client |
| Network interruption / service kill / phone reboot / workload resume | PENDING — phone-side runs |

GO/NO-GO: **CONDITIONAL GO** for software path — implementation complete
and locally verified; physical qualification (sleep/wake, reboot,
locked-desktop, RustDesk) is blocked on explicit approval per the task's
own gate.
