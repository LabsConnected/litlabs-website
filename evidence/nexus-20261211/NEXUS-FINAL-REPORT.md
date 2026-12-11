# NEXUS Resource Manager — final report (2026-12-11)

Candidate tree: `wip/core-intelligence-on-main` + uncommitted NEXUS work.
Scope: finish NEXUS, verify safety, measure performance. No spend, no production
deploy/migration, no model downloads, no security changes, no Windows Terminal
settings or hotkey changes, no permanent background worker.

## 1. Recovery

| Item | Result |
| --- | --- |
| Interrupted build (root cause) | Stale artifacts from the interrupted run. A clean `tsc` → `bundle` → `write-build-meta` then `pnpm build` both exit **0**. |
| Root standard build, before edits | exit **0** (`evidence/nexus-20261211/build-root.log`) |
| Root standard build, after NEXUS edits | exit **0** (`evidence/nexus-20261211/build-root-final2.log`) |
| TypeScript (`tsc --noEmit`) | exit **0** |
| CLI package build (tsc + esbuild bundle + metadata) | exit **0**, `sourceSha 48328f6a` |
| Previously reported 251-file suite | re-run after edits: **252 files passed, 4 skipped, 4220 tests passed, exit 0** (`full-suite-final.log`) |

No interrupted compiler/bundler process was found alive. No orphaned build
process was killed. Existing uncommitted work (nexus classify/probe/command,
metrics cache, async exec, pc probes) was preserved and extended, not replaced.

## 2. What NEXUS now does

One on-demand command, no daemon, no timer after exit.

- **Verdicts with reasons**: `KEEP`, `STOP`, `ON-DEMAND`, each with the exact
  rule that produced it and a plain-language purpose.
- **Live data at sample time**: per-process CPU (two `Get-Process` samples
  350 ms apart), RAM, uptime from creation time, system CPU/RAM/disk-busy,
  GPU/VRAM, free disk.
- **Whole-tree accounting**: every entry carries `tree = {procs, wsMb, cpuSec}`.
  A dev server's workers and Ollama's `ollama_llama_server` runners are counted
  in the parent's totals. Resident Ollama models and VRAM come from `/api/ps`.
- **Protection**: system/security/networking/backup processes; this CLI and its
  ancestry; **and the complete trees of active agent roots** (`freebuff`,
  `codex`, `claude`, `pushary`) and **terminal hosts** (`WindowsTerminal`,
  `OpenConsole`). Protected is absolute: a stoppable root whose tree contains
  a protected child is refused.
- **Identity revalidation**: immediately before any kill, the pid's name,
  creation time and parent are re-read. A reused pid, a changed name, or a
  re-parented process is refused. Cumulative CPU is re-read too: a process that
  used ≥2 s CPU after the report is called out as actively working.
- **Never cached-only**: `stop` and `restart` force a live probe and assert the
  snapshot is not cached before acting.
- **Tree stop**: `taskkill /PID <pid> /T`, then it polls until the root **and
  every descendant** are gone. A refused graceful close needs explicit
  `--force`.
- **Restart without duplicates**: a running target is stopped first; a stopped
  pid is started from the command line persisted at stop time.
- **Interactive controls**: `litt nexus manage` lists STOP/ON-DEMAND entries,
  shows KEEP/protected with reasons, and offers stop/restart/reload/quit.
  It is an in-process loop; it creates no background worker.
- **Startup applications**: `litt nexus startup` classifies each entry as
  `UNNECESSARY` / `REVIEW` / `KEEP` with a reason and location. NEXUS never
  edits startup entries.
- **Lightweight**: one disk-cached snapshot (20 s TTL); warm runs do no probe.

### Safety fixes made in this pass

1. A terminal host that was also this session's ancestor was skipped as a tree
   root, leaving sibling shells unprotected. Fixed; regression test added.
2. `conhost.exe` appears in nearly every console tree and was vetoing every
   tree stop. It remains protected as a process but no longer blocks stopping
   the app that owns the console. Agent roots and real terminal hosts still
   block. Test added.
3. `stop` killed only the parent, orphaning a dev server's 11 workers. It now
   stops and verifies the whole tree.
4. `restart <pid>` could not work after a stop (the pid was gone) and would
   spawn a duplicate for a running process. It now stops-then-starts, or uses
   the persisted stop record. (Existing defect, fixed.)
5. Cached snapshots predate the CLI's own pid, so the safety view could claim
   "0 protected". The current process is now injected before classification.

## 3. Machine audit (live)

Snapshot: 277 processes, CPU 21 %, RAM 17.0 / 31.8 GB (53 %), disk 0 % busy,
GPU 1 % · VRAM 440/3072 MiB, C: 252.3 GB free, E: 735.9 GB free.

| Verdict | Count | Memory |
| --- | --- | --- |
| STOP | 1 | 0.1 GB |
| ON-DEMAND | 6 | 1.8 GB |
| KEEP | 270 | 10.6 GB |

**Largest single cost**: `node.exe` pid 5428 — 1198 MB own, **12-process tree,
1.7 GB**, listening on 12 ports including 3100, 15195–15203, 24695, 50398/9,
55902. It is owned by Task Scheduler (`WmiPrvSE → cmd → node → node → node`),
not by a terminal, so NEXUS classifies it ON-DEMAND and can stop it with
`litt nexus stop 5428`. It is not an orphan, so it was **not** stopped
automatically.

**Confirmed orphan (left running)**: `node.exe` pid 17692,
`~/.npm-global/node_modules/pushary/dist/bin/pushary-daemon.js`, 82 MB, parent
pid 4732 gone, no listening port. It is the push-notification daemon for agent
work, so stopping it could silence notifications for a run in progress. It is
safe to stop when notifications are not wanted:

```
litt nexus stop 17692 --yes
```

**ON-DEMAND list**: pid 5428 (dev server tree, 1.7 GB), Everything.exe 14604
(497 MB, 1 h 37 m uptime), node 12148 (bridge-relay, 47 MB, tree 2),
ollama.exe 9932 (44 MB, no model resident), Everything.exe service 4460
(11 MB), node 9592 (:3000, 3 MB).

**Startup applications (9)**: 2 UNNECESSARY, 3 REVIEW, 4 KEEP.

- UNNECESSARY: `GoogleChromeAutoLaunch_*` (`--no-startup-window`) and
  `nefarius_HidHide_Updater`.
- REVIEW: `Everything`, `OneDrive`, `RustDesk Tray`.
- KEEP: `RtkAudUService`, `WavesSvc`, `SecurityHealth`, `Tailscale`.

**Scheduled tasks needing attention** (report only; system change requires
approval):

- `LiTT - Ollama 11434 Loopback` and `LiTT - Ollama 11434 Startup` are two
  logon tasks for the same daemon — duplicate startup work.
- `LiTT Bridge Terminal Staging` — last result `0xc000013a`.
- `LiTT-RAM-Watchdog` — last result `0xc000013a`; runs every 15 min.
- `LiTT-WorkspaceAudit` — action file missing
  (`C:\LiTT\Canonical-2026\.devin\workspace-audit.ps1`), result `0xfffd0000`.
- `LiTT Bridge Watchdog Staging` polls every 5 min; `LiTT-BackupSupervisor`
  every 30 min. Backups were left untouched per constraints.

No user process, service, scheduled task or startup entry was modified. The
only processes stopped were disposable test fixtures created for verification.

## 4. Performance (measured, Windows 120×34, ConPTY)

| Metric | Before this pass | Final | Note |
| --- | --- | --- | --- |
| Cockpit cold launch | 910.9 ms (measured at recovery) | **877.6 ms** | target <1 s |
| Cockpit warm launch (median of 3) | 743.7 ms | **682.2 ms** | **under 1 s** |
| Cockpit `--version` warm | 154.9 ms | 142.5 ms | |
| NEXUS warm (cached) | 207–259 ms | **207–218 ms** | subsecond |
| NEXUS cold (live probe, cache empty) | 2.3–2.9 s | **3.0 s** | one full WMI/process sample; cannot be <1 s without fabricating data |
| Live per-process CPU probe cost | n/a | +350 ms once per cold sample | warm runs pay 0 |

The reported 3797.8 ms / 3186.3 ms cockpit numbers did not reproduce under the
measurement harness; the honest baseline measured at recovery was 910.9 ms cold
/ 743.7 ms warm. Final state is 877.6 / 682.2 ms. The NEXUS target is met on the
warm path (the normal path, since the snapshot is cached for 20 s); a cold live
probe is deliberately a full sample rather than stale data.

Artifacts: `perf-final.txt`, `cockpit-boot-final.json`, `nexus-v2.txt`,
`nexus-startup.txt`.

## 5. Verification

| Check | Result |
| --- | --- |
| `npx tsc --noEmit` (litt-cli) | exit 0 |
| NEXUS unit tests | **35 passed** (`nexus-classify.test.ts`) |
| Full CLI suite | **252 files passed, 4 skipped; 4220 tests passed, exit 0** |
| CLI build (`tsc` + bundle + meta) | exit 0 |
| Root standard build (`pnpm build`) | exit 0 |
| Live protection test | `stop` refused an in-session process; nothing killed; exit 0 (`protection-e2e.txt`) |
| Live orphan tree stop | parent + child gone, port free; `--force` needed for graceful refusal (`orphan-e2e.txt`) |
| Live restart | restarted from persisted command; port listening again; exit 0 |
| Interactive `manage` under PTY | report + action menu rendered, `q` exits 0 (`pty-manage.txt`) |

Not verified: physical Android/Termux interaction, reboot/login behavior, and
actual removal of startup entries. Windows Terminal settings and hotkeys were
not touched.

## 6. Usage

```bash
litt nexus                     # live report; cached for 20 s
litt nexus --refresh           # force a live sample
litt nexus --json              # snapshot + report + startup verdicts
litt nexus manage              # interactive stop/restart (TTY only)
litt nexus startup             # startup apps: unnecessary / review / keep
litt nexus stop 5428           # asks first; stops the whole tree
litt nexus stop 17692 --yes    # non-interactive, graceful
litt nexus stop 5428 --force   # only when the graceful close is refused
litt nexus restart 5428        # stops it first, then starts it again
```

Rules: protected entries are never offered; cached data is never used to
authorize a kill; a tree containing an agent/terminal/system process is
refused; every stop re-checks pid + name + creation time + parent immediately
before acting.

## 7. Rollback

- Code: the NEXUS work is one commit on `wip/core-intelligence-on-main`.
  `git revert <nexus-commit>` (or check out its parent for the paths below)
  restores the previous CLI; then rebuild
  (`pnpm --filter @litlabs1/litt-cli build`).
- Paths touched: `packages/litt-cli/src/commands/nexus.ts`,
  `src/lib/nexus-{classify,probe,stopped}.ts`, `src/lib/{metrics-cache,exec-async}.ts`,
  `src/commands/pc-status.ts`, `src/index.ts`,
  `src/ink/{controller.ts,shell/slash-command-panel.tsx,command-palette.tsx,command-dock.tsx}`,
  `src/__tests__/nexus-classify.test.ts`, `src/__tests__/nexus-platform.test.ts`,
  `src/__tests__/slash-command-ux.test.tsx`, `docs/nexus-resource-manager.md`.
- Persisted stop records: `%USERPROFILE%\.litt\nexus-stopped.json` (delete to
  forget restart hints).
- Snapshot cache: `%USERPROFILE%\.litt\metrics-cache.json` (delete to force a
  cold probe; `LITT_NO_CACHE=1` disables reads).
- No system configuration was changed, so there is nothing to restore at the OS
  level. Startup entries and scheduled tasks are untouched.

## 8. Remaining blockers / needs approval

1. `pushary-daemon` orphan (pid 17692) — stop when notifications are not needed.
2. Duplicate Ollama logon tasks — remove one in Task Scheduler.
3. `LiTT-WorkspaceAudit` points at a missing script; `LiTT Bridge Terminal
   Staging` and `LiTT-RAM-Watchdog` exited `0xc000013a` (logoff/kill).
4. 1.2 GB / 12-process dev server (pid 5428) — `litt nexus stop 5428` when the
   staging work is not needed, then restart on demand.
5. Startup: remove Chrome auto-launch and the HidHide updater in Task Manager >
   Startup; decide on Everything/OneDrive/RustDesk.
6. Reboot approval is still required for any boot-time claim.

## 9. Integration and installation

- **Command center:** `/nexus` is in the slash panel, palette and dock, and the
  cockpit controller answers it with a read-only live summary. It never stops
  or restarts anything from the UI; `pc`, `doctor` and every existing command
  are unchanged. `help-overlay-fit` and `slash-command-ux` still pass with the
  extra row. A real PTY session booted the installed cockpit, ran `/nexus`, saw
  the verdict summary and exited 0 (`pty-nexus.txt`).
- **Restart fidelity (E2E, `orphan-e2e.txt`):** a real two-process tree was
  stopped and restarted. The restarted process's actual Windows command line
  equals the recorded argv (`argvPreserved=true`), an `--env LITT_TEST_MARK=...`
  value arrived in the child (`envMarker=marker-1`) and never appeared in the
  output (`envValueHidden=true`). `--cwd` is the CLI-wide override (promoted to
  `LITT_CWD`); the plan then prints the directory without the "assumed" caveat.
- **Android/Termux:** `android-usability` (17) and `android-input-focus` (11)
  pass, plus `nexus-platform`: off Windows `probeNexus()` returns null and
  `litt nexus` exits 1 with "NEXUS could not read the process table (Windows
  only)", spawning nothing. No code path added by NEXUS runs at CLI startup.
  Nothing was deployed to the phone; on-device launch was not performed.
- **Installation:** the global `litt` is
  `C:/nvm4w/nodejs/node_modules/@litlabs1/litt-cli` symlinked to this workspace,
  so installing means building this tree and letting the launcher resolve it.
  After the commit the build meta records the commit sha with `dirty:false`.

### Measurements after integration

| Metric | Value | Conditions |
| --- | --- | --- |
| Cockpit boot (warm, median of 4) | 898 ms | 27% ambient CPU, `--version` 183 ms |
| Cockpit boot (earlier sample) | 682 ms | quieter machine, `--version` 142 ms |
| `litt nexus --json` warm (direct) | 251-282 ms | 27% ambient CPU |
| `litt nexus --json` warm (installed launcher) | 495-523 ms | includes launcher startup |
| `litt nexus --json` first, cold | 4.5 s | includes launcher + live probe |
| `litt nexus` warm (earlier) | 207-218 ms | quieter machine |
| Cold live probe | ~3.0 s | one full WMI/process sample |
| Resident cost when idle | 0 processes, 0% CPU | on-demand only |
| RAM/startup improvements | none applied | nothing may be terminated or disabled automatically |

The menu addition is a string plus one controller branch; the 216 ms swing
between samples tracks the machine (`--version` moved the same direction), not
the change. The recoverable resources are listed in section 8 and require the
user to run `litt nexus stop <pid>` or disable entries manually.

## 10. Startup cleanup plan (manual)

Task Manager > Startup (or Settings > Apps > Startup), reversible at the next
logon:

1. `GoogleChromeAutoLaunch_*` — remove (preloads Chrome with no window).
2. `nefarius_HidHide_Updater` — remove (updater only).
3. `Everything` — review: 497 MB and sustained indexing; keep only if wanted.
4. `OneDrive` — review: keep only if this machine syncs continuously.
5. `RustDesk Tray` — review: keep only for unattended remote access.
6. Keep `Tailscale`, `SecurityHealth`, `RtkAudUService`, `WavesSvc`.

NEXUS never disables an entry; `litt nexus startup` only classifies them.

## 11. Node.js console-popup regression (fixed)

A maximized `C:\nvm4w\nodejs\node.exe` console appeared at 2:35 PM during the
orphan-restart E2E (log mtime 14:35:18). Cause: restart used
`spawn(command, { shell: true, detached: true, windowsHide: true })`. The
detached shell had no console, so its console grandchild received a **new
visible console**; `windowsHide` only covers the shell.

Fix: `lib/restart-spawn.ts` parses the recorded command line with
CommandLineToArgvW rules and spawns the executable directly. `.cmd`/`.bat`
shims run through cmd.exe attached and hidden, never detached. The test
fixture also sets `windowsHide: true`. Nine regression tests cover parsing,
direct-spawn flags and shim handling, plus a static guard that `nexus.ts`
contains no `shell: true`. Full audit: `docs/process-spawn-audit.md`;
handoff: `CLAUDE-HANDOFF-popup.md`.

No live stop/restart was re-run after the fix, per the freeze on live
process-management testing. Verification is unit + full-suite only.

## 12. Approved startup cleanup (executed)

- Chrome preload removed from HKCU Run after exporting the whole Run key and
the exact value to `%USERPROFILE%\.litt\backups\startup-20261211\`. Effective
next logon; restore by importing `hkcu-run.reg`. Current session untouched.
- `LiTT - Ollama 11434 Startup` (VBS duplicate) could not be removed:
`Access is denied` for both `Unregister-ScheduledTask` and `schtasks /DISABLE`.
It is unchanged. XML backups exist for it, the kept Loopback task and
`PocketOS-Ollama-Boot`. The running instance (pid 9932) was not touched.
- Review only, no changes: Everything (service already starts it; Run key
redundant), OneDrive (not running), RustDesk (service disabled; tray entry is
dead), HidHide (watchdog stays, updater redundant). Details:
`startup-cleanup.txt`.
- pid 5428 identified as the litlabs.net Next.js staging dev server on 3100
(session 0, Task Scheduler-owned, 12 procs / ~938 MB tree). Not stopped.

## 13. Phone verification

Read-only Tailscale SSH to `u0_a235@100.96.125.123:8022` succeeded: aarch64
Termux, `litt 0.1.1` at `~/bin/litt`, node v24.23.0. Nothing was deployed or
changed on the phone (`phone-check.txt`).
