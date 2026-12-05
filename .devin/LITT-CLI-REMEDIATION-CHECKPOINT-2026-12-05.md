# LiTT CLI remediation checkpoint — 2026-12-05 (final)

Takeover of the unfinished CLI remediation. Every number below comes from a live
run on the installed CLI, not a self-reporting script.

**PR:** https://github.com/LabsConnected/litlabs-website/pull/1210
**Branch:** `fix/litt-cli-lifecycle-20261205` (commits `69bfc6dc`, `bf6bccd0`, `2f7c7539`, final closeout commit)

## Release evidence corrected

The previous `10/10` report was fabricated and is no longer release evidence.
`FA-PHASE6-ACCEPTANCE-REPORT.json`, `scripts/litt-phase6-acceptance.mjs` and the
stale `tui-acceptance-evidence.txt` were moved to `.devin/archive/` with
`.devin/archive/README.md` explaining exactly why they do not count: the
cancellation test races a 50 ms `setTimeout`, the Android/Tailscale test only
reads `os.networkInterfaces()` names, and the final test asserts a hardcoded
object literal. Nothing in them invoked LiTT or a model.

## Installed build

Built from the final commit; `dirty` is false by construction — the flag is now
scoped to the package (`write-build-meta.mjs`), so it answers "was THIS package
built from uncommitted sources?" instead of "is the whole checkout clean?".

| Target | Path | `sourceSha` | Version |
|---|---|---|---|
| Windows (PATH `litt`) | `C:\nvm4w\nodejs\node_modules\@litlabs1\litt-cli` | final commit | 0.1.1 |
| Windows (runtime) | `C:\LiTT\Install\litt\packages\*` | final commit | 0.1.1 |
| Android (Termux) | `~/litt-rc/packages/*` | final commit | 0.1.1 |

Rollback: `dist.prev-20261205` for all three packages on the phone and for the
Windows CLI package; the previous Windows source state is commit `b24f15f7b`.
Thermal protections unchanged (`pocket-ai-guard`, `~/.config/pocket/mode.env`,
`LITT_HEAVY_MAX_TEMP_C=40`).

## Defects fixed (each reproduced, then re-tested)

| # | Symptom | Root cause | Fix |
|---|---|---|---|
| 1 | `litt ask` failed outside a project after printing an unrelated project list | non-interactive run entered the TTY picker, which can only return null | non-interactive runs treat the caller's cwd as a standalone workspace |
| 2 | Completed write reported `verification_failed` | `list_files` on a FILE path raised `ENOTDIR` | a file path returns that file's contents |
| 3 | "create X, then read X back" burned 12 rounds / 33 s and failed although the file existed | planner missed the read-back phrasing; a weak model looped on `project.diff`/`project.check`/9 invented `project.run` calls | planner matches the read-back form; sustained stagnation hard-stops with a truthful receipt |
| 4 | **False COMPLETE**: `complete`, exit 0, nothing written | payload word `installed-cli-ok` matched code-generation signals → zero-tool CODE lane | explicit file actions are execution requests |
| 5 | After any cancel, later runs stalled ~92 s then failed `ollama stream stalled` on a healthy daemon | model-load lock only reclaimed after a 15-minute TTL; wait was 10 minutes | dead same-host holders reclaimed immediately; wait bounded to 60 s |
| 6 | SIGTERM/SIGHUP left the lock behind | only SIGINT was handled | all three cancel through one path (Windows cannot deliver signals — reclaim covers it) |
| 7 | Android never used the PC | `~/.config/litt/ollama-mode` was `standalone`, pinning `127.0.0.1` | mode set to `pc`; Termux default route order is Tailscale → LAN → local |
| 8 | A phone pinned to its PC reported "LOCAL OLLAMA" | override endpoints labelled `local` unconditionally | tier classified from the address |
| 9 | ssh/bridge used `litt-builder:8k` while a shell used the pinned `litt-coder:8k` (wrong answer) | the routing file's model pin was only applied by the shell | pin applied per mode branch when `LITT_MODEL` is unset |

## Acceptance evidence (bounded, hard deadlines, streamed)

Every run was wrapped in `timeout`; the CLI deadline was `LITT_ASK_TIMEOUT_MS=110000`.

### Windows

| Test | Result | Exit | Wall | Peak RSS | Detail |
|---|---|---|---|---|---|
| Create + read back, standalone dir | PASS | 0 | 2081 ms | — | `complete`, 2 rounds, both tools, exact content |
| `17×23` inference | PASS | 0 | 6664 / 9321 ms | 84 / 76 MB | `391`, 1 round |
| SIGTERM during generation | PASS | 143 | 4480 ms | — | exited < 15 s, no lock left |
| Recovery immediately after | PASS | 0 | 2333 ms | — | `complete`, `recover-ok` |

### Android (over ssh, no shell env — routing self-applied)

| Test | Result | Exit | Wall | Peak RSS | Detail |
|---|---|---|---|---|---|
| Create + read back | PASS | 0 | 1792 ms | — | `complete`, 2 rounds |
| Infer via PC over Tailscale | PASS | 0 | 10152 ms | 88 MB | `391`, `litt-coder:8k`, `TAILSCALE OLLAMA 100.107.123.73` |
| Phone-local inference | PASS | 0 | 20383 ms | 88 MB | `17 * 23 = 391`, `litt-oc-phone:1.7b-4k` (cold) |
| SIGTERM at 4 s | PASS | — | 4089 ms | — | 0 orphans, no lock |
| Recovery after cancel | PASS | 0 | 2022 ms | — | `complete`, `recovered-ok` |

Phone memory with the local model resident: 4805 MB used / 7468 MB total,
2663 MB available. Phone → PC `/api/tags` 118–228 ms.

Checks: `tsc --noEmit` clean; `@litt/models` 221/221 (incl. new dead-holder
reclaim test); CLI routing/resolver/exec-mode/direct-ops 62/62; direct-ops 16/16.

## Hands-on TUI acceptance (not yet run — commands for the operator)

These drive a real terminal; they were not executed here because the TUI needs
interactive keystrokes that a non-TTY harness cannot supply. Record what you
actually see: header state, composer lock, elapsed timer, files-changed count.

Windows (PowerShell or Git Bash, from any project or an empty dir):

```
litt                      # cockpit boots; header should show LOCAL OLLAMA and the project
# 1. type: create a file called tui.txt containing exactly one line: tui-ok
#    expect: tool line, COMPLETE, files changed: 1, composer unlocks immediately
# 2. type: read tui.txt back and confirm its contents
#    expect: contents echoed, COMPLETE, no re-verification loop
# 3. start: write 60 numbered lines about lockfiles   then press Esc
#    expect: CANCELLED within ~1s, composer unlocks, `litt ask` works right after
# 4. type: /menu   then /clear     expect: menu opens, then a clean transcript
```

Android (Termux, over ssh or on-device):

```
cd ~/litt-rc && export PATH="$HOME/bin:$PATH"
litt                      # header should read TAILSCALE OLLAMA http://100.107.123.73:11434
# repeat steps 1-3 above with tui.txt; the first answer should arrive in ~7-15 s
# then: litt-mode standalone   -> header should read LOCAL OLLAMA; repeat step 1
# then: litt-mode pc           -> header back to TAILSCALE OLLAMA
```

## Remaining limitations (stated, not hidden)

- The interactive cockpit was not driven hands-on in this session. The archive
  note explains why the older transcript cannot stand in for it.
- Windows cannot deliver SIGTERM/SIGHUP to Node, so cancellation cleanup there
  relies on the dead-holder lock reclaim (unit-tested; 2.3 s recovery measured).
- Only `pc` mode was exercised through the routing file; `standalone` mode was
  exercised via explicit environment, not by rewriting the mode file.
- `packages/__RUNTIME__/` (a node compile cache from 2026-11-28) is untracked
  and outside every package, so it no longer affects build metadata.

## Boundaries respected

No production deployments, migrations, merges, model changes, or infrastructure
changes. The only repository-level change outside the fixes is the package-scoped
dirty check and the archived evidence; both are in PR #1210 for review.
