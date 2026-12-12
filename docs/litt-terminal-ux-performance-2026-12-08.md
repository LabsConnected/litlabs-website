# LiTT — Terminal UX, Performance and Infrastructure Qualification

Date: 2026-12-08 (EST) · Repo: `C:\LiTT\Canonical-2026` @ `72263d728` · Branch: `agent/cli-qualification-record-20261207`

Constraints honored: no cleanup, no deletions, no installs, no paid providers, no model downloads,
no production deploy/migration, no shared-service restarts, no reset/force-push, no change to the
installed runtime at `C:\nvm4w\nodejs\litt`. The only build artifact written is the canonical
`packages/litt-cli/dist` used for the PTY tests.

## 1. Infrastructure stabilization

| Item | Result | Evidence |
| --- | --- | --- |
| 33 encrypted archives recoverable | **PASS** | `C:\LiTT\Diagnostics\final-archive-verify-20261208-rerun.log` ends `ARCHIVES=33 FAILURES=0`; earlier full run: 33/33 SHA-256, decrypt, internal checksums, source tar; 27/27 git bundles (6 source-only by design) |
| Duplicate dashboard rendering | **FIXED** | Root cause: PS7 profile dot-sourced legacy `LiTTTools\command-center.ps1` and called `Show-LiTTMaster` at startup, printing an older board and overriding `health`/`agents`. The file is still loaded for its shortcuts; its startup call is gone and the unified functions are re-asserted after it. `health` and `agents` now print exactly **1** heading in PS7 (was 2) |
| One dashboard renderer | **PASS** | Both profiles call `litt-supervisor\litt-snapshot.ps1` once; `profile.ps1` is a non-rendering shim |
| Compact purple/mint/cyan layout | **PRESERVED** | `litt-snapshot.ps1` colors unchanged (Magenta/Cyan/Green); 15/15 layout self-tests at 40/80/120 cols and 12/24/40 rows |
| Snapshot clock skew | **FIXED** | Age compares UTC epochs (`generatedAtEpochMs`); +240 min now prints `clock skew: 240m ahead` + `STALE`, never `HEALTHY` |
| Windows/Android clocks | **PASS** | Both reported `2026-12-08T04:37:30Z`, `America/Detroit`; skew was parsing, not drift |
| `health` returns no output | **NOT REPRODUCIBLE / PASS** | Fresh `powershell.exe` and `pwsh` both print the board; PS5 1 heading, PS7 1 heading after the fix |
| Resources + models + device health in one board | **PASS** | Single snapshot: CPU/RAM/disk, Ollama version/installed/loaded/queue, agents/devices, launcher grid |
| All shortcuts preserved | **PASS** | `health`, `agents`, `storage-status`, `sync-status`, `security-status`, `backup-status`, `system-report`, `Show-LiTTMaster`, `phone` all resolve in PS7; `lc` still PS5-only (pre-existing) |
| Android dashboard parity | **CODE COMPLETE, OUTPUT VERIFIED** | `~/bin/litt-health` prints `LiTT · COMMAND CENTER (Android)` / `THINK. BUILD.` plus `storage free 8.3G /data · 8.3G shared`; backup `litt-health.bak-20261208-parity`. Ollama daemon is on-demand (`down`) on the phone by design, so the queue line is not reached |
| Startup lightweight | **PASS (cached)** | Cached render 101–116 ms; full profile with process start ~650–710 ms; launcher probing cached during `-Refresh` (~750 ms saved) |

## 2. Terminal interaction (native ownership)

Change in `packages/litt-cli/src/commands/cockpit.ts` (uncommitted): the cockpit no longer enters
the alternate screen and no longer enables mouse reporting by default; bracketed paste stays on.
`LITT_ALT_SCREEN=1` restores the previous behavior exactly.

Direct PTY evidence (ConPTY, 5 s each, fresh `dist/index.js`):

```
default: {"alt":false,"mouse":false,"paste":true,"lines":322}
legacy:  {"alt":true, "mouse":true, "paste":true,"lines":351}
MODE_CHECK_PASS
```

- `scripts/tui-interactive-proof.mjs` (real PTY, scroll + composer + cancellation flow): **exit 0**.
  The captured screen includes `↑ older messages · Ctrl+End latest`, confirming in-app history
  navigation still works with native scrollback on.
- `pnpm typecheck`: exit 0. Focused tests (`terminal-teardown`, `mouse-input`,
  `local-interactive-cockpit`): **60/60 passed**.
- Not machine-verifiable and therefore **not claimed**: human drag-select, Ctrl+Shift+C/V,
  wheel gestures in Windows Terminal, Termux touch selection, and history surviving a restart.

## 3. Inference benchmarks (same model, same prompt)

Model `litt-opencode:8k`, 97-char prompt, `temperature 0`, `num_predict 160`, streaming,
`/api/chat` direct vs `litt ask --json` with `LITT_MODEL` pinned.

| Run | TTFT | Total | Gen tok/s | Prompt tok/s | Load | GPU max / avg | VRAM |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Direct, cold | 5,810 ms | 13,723 ms | 9.8 | 29.0 | 4,485 ms | 100% / 23.8% | 2,014 / 3,072 MiB |
| Direct, warm | **138 ms** | 8,268 ms | 9.6 | 249.2 | 7 ms | (same sampling window) | (same) |
| Direct, warm (repeat) | 1,130 ms | 8,532 ms | 10.5 | 34.9 | 4 ms | 100% / 23.8% | 2,014 / 3,072 MiB |
| LiTT `ask`, cold | n/a (wall) | 16,267 ms | — | — | — | — | — |
| LiTT `ask`, warm | n/a (wall) | **9,989 ms** | — | — | — | — | — |

- Warm framework overhead: **+1,721 ms (~21%)** over the direct call, end to end.
- Node process cost during a 22.2 s benchmark: **0.046 s user + 0.077 s sys** — inference time is
  in Ollama, not in the CLI process.
- GPU is not saturated on average (24%); the 3 GB card holds a 2.0 GB model, so mixed CPU/GPU
  execution is expected and matches the observed ~10 tok/s.
- Caveat: `litt ask` is a full routing/agent turn, and its output length varied between runs, so
  this isolates *end-to-end* overhead, not pure decode overhead.

## 4. Repository audit (read-only)

- **63** commits ahead of `origin/main`, all authored by Larry B; none pushed. Listed only —
  no rebase, reset, or discard.
- **36** dirty/untracked entries preserved, including this round's cockpit edit, the benchmark
  script, and the storage report.

## 5. Not completed in this round

1. Ink `<Static>` for finalized content, memoized message components, bounded history rendering and
   measured render-frequency profiling are **not implemented**.
2. Duplicate tool-call elimination and the "successful inspection must continue" orchestration fix
   are **not verified**; the deterministic-utility <500 ms target was not benchmarked.
3. The professional chronological activity stream was **not redesigned** this round.
4. CPU/RSS sampling of the terminal renderer itself (beyond the PTY mode check) was not captured.
5. Android interactive cockpit was not driven: autostart remains intentionally disabled by the
   existing `~/.litt-no-autostart` marker, which was not overridden.
6. No commit was created; the change is in the working tree for review.

## 6. Reproduction

```powershell
# modes
node /tmp/pty-modes.mjs
# scroll/composer proof
cd packages/litt-cli; node scripts/tui-interactive-proof.mjs
# inference
cd packages/litt-cli; node scripts/bench-inference.mjs litt-opencode:8k 2
# dashboard
pwsh -Command health
```
