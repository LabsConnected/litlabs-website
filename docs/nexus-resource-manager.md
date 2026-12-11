# NEXUS — resource manager

On-demand process inspection and control for the LiTT CLI. No daemon, no
background worker, no timer after the command exits. Windows is the supported
platform for sampling; every other platform exits 1 with a clear message.

## Commands

| Command | What it does |
| --- | --- |
| `litt nexus` | Live report: CPU/RAM/disk/GPU, STOP / ON-DEMAND / KEEP with reasons, tree totals, startup verdicts. Snapshot cached 20 s. |
| `litt nexus --refresh` | Bypass the cache and sample live. |
| `litt nexus --json` | Snapshot + classification + startup verdicts, machine-readable. |
| `litt nexus manage` | Interactive controls in a terminal: `[#]` stop, `[#]r` restart, `l` reload, `k` list kept, `q` quit. |
| `litt nexus startup` | Startup applications classified `UNNECESSARY` / `REVIEW` / `KEEP`, with location and reason. |
| `litt nexus stop <pid...>` | Confirmed tree stop. Graceful first; `--yes` for non-interactive. |
| `litt nexus stop <pid> --force` | Hard-kill the tree only when the graceful close was refused. |
| `litt nexus restart <pid...>` | Stops a running process first, then starts it; or starts a process stopped earlier. |
| `litt nexus restart <pid> --cwd <dir> --env KEY=VALUE` | Pin the working directory / add environment for the restart. Values are never printed or persisted. |

Restart never uses a detached shell: the recorded executable is spawned
directly, so a background restart cannot allocate a visible console. `.cmd`
and `.bat` targets run attached and hidden instead. See
`process-spawn-audit.md`.

Inside the cockpit: `/nexus` shows a read-only live summary (also in `/menu`,
`/help` and the palette). It never stops or restarts anything from inside the
UI; those stay in the terminal where confirmation and identity checks run.

## Verdicts

- **KEEP** — protected or in use. Never a stop target.
- **STOP** — confirmed nonessential and inactive: an orphaned runtime with no
  port, or the newer owner of a duplicated listener.
- **ON-DEMAND** — heavy but restorable: dev servers, model runtimes, indexers,
  Everything.

Every row states the rule that produced the verdict and the process's purpose.
`tree` is the process plus every descendant (dev-server workers, Ollama
`ollama_llama_server` runners).

## Safety contract

1. **Protection is absolute.** System, security, networking, SSH, Tailscale,
   cloudflared, backup supervisors, this CLI and its ancestry are never stop
   targets.
2. **Whole sessions are protected.** The complete trees of agent roots
   (`freebuff`, `codex`, `claude`, `pushary`) and terminal hosts
   (`WindowsTerminal`, `OpenConsole`) are KEEP. A stoppable root is refused if
   its tree contains a protected non-console process. `conhost.exe` is
   protected as a process but cannot veto its own app's tree.
3. **Identity is revalidated immediately before a kill:** pid, name, creation
   time and parent. A reused pid or re-parented process is refused.
4. **Activity is rechecked:** cumulative CPU is re-read; ≥2 s of work since the
   report is called out.
5. **Never cached-only:** stop/restart force a live probe and refuse to act on a
   cached snapshot.
6. **Tree stop is verified:** the root and every descendant must be gone.
7. **Restart never duplicates:** a running target is stopped before starting.
8. **Secrets are not displayed:** command lines are redacted at probe time and
   again at display time (`KEY=`, Bearer tokens, `?token=`). Environment values
   passed with `--env` are never printed or written to disk.

## Restart fidelity

- **Arguments:** the exact command line sampled from the process.
- **Working directory:** Windows does not expose a running process's cwd. A
  stop records that fact and restart says the directory is assumed. `--cwd` is
  the CLI-wide project override: `litt` promotes it to `LITT_CWD` and NEXUS
  uses that value, so `litt --cwd <dir> nexus restart <pid>` pins it.
- **Environment:** the restart inherits the invoking shell's environment (the
  normal supervisor behavior). `--env` adds only the named values for this
  spawn; values are memory-only.
- **Secrets:** stored command lines are redacted for common credential
  patterns; display adds a second mask.

## Startup cleanup plan (manual, reversible)

NEXUS never disables entries. Work in Task Manager → Startup (or Settings →
Apps → Startup); removals take effect at the next logon and can be re-enabled
there.

1. `GoogleChromeAutoLaunch_*` — UNNECESSARY (`--no-startup-window` preload).
2. `nefarius_HidHide_Updater` — UNNECESSARY (updater; app can check on launch).
3. `Everything` — REVIEW: ~500 MB and sustained CPU; keep only if instant
   search is worth it. The service (`Everything.exe -svc`) is separate.
4. `OneDrive` — REVIEW: keep only if this machine syncs continuously.
5. `RustDesk Tray` — REVIEW: keep only for unattended remote access.
6. Keep: `Tailscale`, `SecurityHealth`, `RtkAudUService`, `WavesSvc`.

Also check Task Scheduler for duplicate logon tasks (`LiTT - Ollama 11434
Loopback` and `... Startup` start the same daemon).

## Performance

Measured on the Acer Nitro 5 (i5-9300H, 32 GB, GTX 1050): cockpit warm launch
682 ms (cold 878 ms); `litt nexus` warm 207–218 ms; cold live probe ~3.0 s
(one full WMI/process sample). A cold probe cannot be sub-second without
showing stale data, so the cache is what makes the normal path fast.

Evidence: `evidence/nexus-20261211/` (`NEXUS-FINAL-REPORT.md`,
`perf-final.txt`, `nexus-v2.txt`, `nexus-startup.txt`, `protection-e2e.txt`,
`orphan-e2e.txt`).
