# LiTT CLI unification — continuation handoff (2026-11-29, final for this session)

## Durable checkpoint

- Worktree: `C:\LiTT\Worktrees\cli-unification-20261129`
- Branch: `fix/cli-unification-20261129`
- Base: `e307af3a67b76ddb269a30f8265bb067241b6172`
- Current implementation HEAD: `24291885b`
- Canonical `C:\LiTT\Canonical-2026` was inspected (read-only `git
  status`/scan) but NOT modified — no file in canonical was moved,
  deleted, or written.
- No merge, push, deploy, production promotion, or global relink was
  performed.

## All commits this continuation (on top of `a93b12b39`, which was
## itself already on top of the original 2026-11-29 handoff's three
## launcher/default-model commits)

| Commit | Summary |
|---|---|
| `786b80d54` | Account model-default sync: webapp GET/PUT route, CLI pull/push client, atomic cache, TUI post-auth hydration |
| `60fea3fe8` | Fixed 2 pre-existing full-suite regressions: false "Provider: Ollama" with nothing configured; model badge losing title-casing |
| `b85f52df3` | `ask` now uses the RuntimeSession's shared store/shell/gateway instead of a second, disconnected host |
| `791eeddc5` | **Real production bug**: `project.status` silently failed in every shipped CLI build (esbuild dynamic-import chunking) — fixed + regression guard |
| `8f1b77042` | `ask` uses the TUI's plain-language event labels + a truthful "Files changed: none/N" terminal receipt |
| `d80c417f7` | Handoff checkpoint doc |
| `cc3df9d40` | Item 6 (non-hardware): found and closed a real test-coverage gap in RuntimeClient's reconnect hardening; verified cancellation/timeout live against real Ollama |
| `24291885b` | Item 8: `litt workspace-hygiene` tool (scan/archive/restore), found+fixed a real cwd-resolution bug, live-verified against the real canonical repo (read-only scan + sandbox round-trip) |

## Completed this continuation

### Items 1–5 (core CLI repair) — all COMPLETE, see the per-commit detail above

All five numbered "remaining tasks" from the prior (2026-11-29, first
pass) handoff are done and verified:

1. **Account synchronization** — complete, including the
   previously-missing network sync/write-through.
2. **Ask's duplicate execution host** — fixed; `ask` now shares the
   session's store/shell/gateway.
3. **Semantic event projection + files-changed receipts** — done.
4. **Full suite/typecheck/build** — run after every single commit in
   this continuation (9 full-suite runs), always to 0 failed before
   committing. Two pre-existing regressions were found and fixed
   (commit `60fea3fe8`).
5. **Windows Builder inference proof** — done. Live-verified against
   the REAL local Ollama daemon (not mocked), from this worktree's
   built `dist/`, not the global launcher:
   - `litt doctor`: `Model: litt-builder:8k (built-in)`, `Active
     Provider: Ollama`, `Active route: LOCAL OLLAMA
     (http://127.0.0.1:11434)`, build freshness matched HEAD exactly.
   - `litt ask "Reply with exactly: ..."`: real round trip, correct
     echo.
   - A project-aware ask surfaced the real `project.status` bug (see
     `791eeddc5`), which was then fixed and re-verified.

### Item 6 (qualify cancellation/network interruption/..., non-hardware
### parts) — COMPLETE for everything testable without physical hardware

- Cancellation/subprocess cleanup/orphan prevention/timeout: already
  solidly covered by existing REAL-subprocess tests (not mocks) —
  litt-agent-core's `shell-executor.test.ts` (real spawn, real cancel,
  parallel-kill, grandchild-orphan handling) and litt-cli's
  `crash-recovery-subprocess.test.ts` (real SIGTERM/SIGHUP). Re-ran,
  confirmed passing — no gap found, no new code needed.
- Tailscale/LAN Ollama routing fallback: already thorough
  (`ollama-tailscale-routing.test.ts`, 12 tests). No gap found.
- Network interruption/automatic reconnection: **found a real gap** —
  RuntimeClient's manual exponential-backoff reconnect (for
  server-initiated disconnects socket.io's own auto-reconnect doesn't
  cover) and its stale-pre-reconnect-event rejection had ZERO test
  coverage. Added `runtime-client-reconnect-hardening.test.ts` (4
  tests). Every assertion verified with a negative control (temporarily
  disabled the guarded code, confirmed the test failed, restored it).
- Timeout handling: live-verified against the real local Ollama
  daemon — `LITT_ASK_TIMEOUT_MS=200` exits cleanly in ~1.3s, zero
  orphaned node processes (tasklist-checked before/after).

**Not done** (genuinely needs physical hardware this environment
doesn't have): PC restart/sleep, Android service termination, and any
cross-device SSH/Tailscale test needing a second real machine.

### Item 7 (physical Termux parity + 30-min stability) — STILL BLOCKED,
### instructions prepared for Devin

No Android device was available in this environment at any point in
this continuation. Wrote
`docs/litt-cli-next/termux-acceptance-instructions-2026-11-29.md` — a
concrete, runnable checklist (semantic-event parity commands, the
exact cancellation/orphan-process checks, a 30-minute mixed-workload
loop script, and what to report back). Until that runs, the final
verdict stays NOT FULLY VERIFIED — this is expected, not a regression.

### Item 8 (workspace hygiene, P1) — tool COMPLETE and verified; actual
### archival against canonical NOT executed (separate approval needed)

- `litt workspace-hygiene scan|archive|restore`: dry-run by default,
  manifest-based (SHA-256 + size, persisted atomically after every
  move), never deletes, never overwrites an occupied restore
  destination. See commit `24291885b` for the full design.
- Found and fixed a real bug during verification: the command's own
  `--cwd` flag parsing was dead code (index.ts's dispatcher already
  consumes `--cwd` from argv upstream and promotes it to `LITT_CWD`)
  — it silently scanned `process.cwd()` instead of the requested
  directory. Caught because a live scan against canonical reported
  "No untracked entries" against a repo `git status` shows has 73.
  Fixed, regression-tested with a negative control.
- **Live-verified against the REAL canonical repo** (read-only scan
  only): 73 untracked top-level entries, matching raw `git status`
  exactly. Classified as 36 archivable (regenerable caches, mostly
  `.devin/tmp-*`), 7 protected (`.workspaces.json`,
  `.devin/workspace-registry.md`, `missions`, `autonomous-missions`,
  3 PocketOS/runbook/acceptance-named files), 30 unclassified
  (preserved, untouched), **0 secret-flagged** by this tool's
  path/filename-only patterns.
  - **Discrepancy to flag, not silently reconciled**: the ORIGINAL
    (first-pass) 2026-11-29 handoff reported "14 files flagged for
    quarantine/review" from a secret-signature scan. This tool found
    0 among the current 73 entries using path/filename patterns only
    (`.env*`, `credentials`, `*secret*`, `*token*`, `id_rsa`, `*.pem`,
    `*.key`). Either the entries that triggered that scan have since
    been resolved/removed by other agents' work on canonical, or that
    scan used broader/different heuristics (possibly content-based,
    which this tool deliberately never does). Not reconciled here —
    flagging it rather than assuming either explanation.
  - Also live-verified a complete archive→restore round trip in a
    disposable sandbox (never canonical): moved, confirmed gone from
    the workspace and present in the archive with byte-identical
    content, restored, confirmed back in place.
- **An actual archive was deliberately NOT executed against the real
  canonical repo.** That is a separate, higher-risk, harder-to-reverse
  action — other agents are actively working in that shared workspace
  per `.devin/workspace-registry.md` — left for explicit approval
  rather than bundled into unattended "complete item 8" work. Running
  it is now a one-command operation once approved:
  `node packages/litt-cli/dist/index.js workspace-hygiene archive
  --cwd C:\LiTT\Canonical-2026 --archive-dir <explicit-path-outside-
  canonical> --yes` (drop `--yes` first to see the dry-run plan).

## Verification — exact results, every commit

Every commit above was preceded by a passing `pnpm exec tsc --noEmit`,
`pnpm exec vitest run` (litt-cli), and `pnpm build`, run from scratch
each time (not cached/assumed). Final state at `24291885b`:

- **litt-cli**: `pnpm exec tsc --noEmit` — clean. `pnpm exec vitest
  run` — **3,383 passed, 6 skipped, 0 failed** (190 test files, 4
  skipped files). `pnpm build` — clean,
  `dist/.build-meta.json.sourceSha` matches HEAD exactly (not dirty).
- **litt-agent-core**: `pnpm build` — clean. `pnpm test` (node:test) —
  **1,082 passed, 0 failed**.
- No execution loops or repeated test failures occurred. Three
  incremental-diagnostic false positives appeared during editing
  (TypeScript errors reported by the live diagnostic stream that did
  NOT reproduce under the real `tsc --noEmit`) — each was independently
  confirmed via a full compiler run before being dismissed as noise,
  never assumed.
- Every new safety-critical test (reconnect hardening, the
  never-overwrite restore guarantee, the cwd-resolution fix) was
  verified with a negative control: the guarded code was temporarily
  disabled, the test was confirmed to fail, then the code was restored
  and the test confirmed green again. This was done specifically so
  "all tests pass" never substitutes for "the tests actually catch
  the thing they claim to."

## Performance measurements (this machine: Windows 11, this worktree's
## build, real local Ollama daemon, litt-builder:8k)

| Measurement | Result |
|---|---|
| Cold CLI startup (`litt --version`, 3 runs) | 141–194ms |
| `litt doctor` (LOCAL, Ollama reachable) | ~2.0–2.4s |
| `litt ask` — first inference after Ollama had the model unloaded | ~8.9s (includes Ollama's own model-load time, NOT just LiTT's overhead) |
| `litt ask` — subsequent asks, model already warm in Ollama | ~2.0s |
| `litt ask` process peak working-set memory (Node process only, not Ollama's) | 77.4 MB |
| Hard-deadline timeout (`LITT_ASK_TIMEOUT_MS=200`) → clean exit | ~1.3s wall time, exit code 1, zero orphaned node processes before/after |

These are single-machine, single-session measurements, not a
benchmark suite across runs/hardware — treat as directional, not a
committed SLA. No 20-sample startup distribution or 5-minute idle
CPU/RSS capture (per `acceptance-criteria.md`'s A9 row) was done this
continuation — flagging as not done rather than estimating it.

## Root causes established (do not repeat) — carried over + new this
## continuation

Items 1–6 from the prior handoff still apply unchanged. Updated/added:

7. **A dynamic `import()` of a local relative module anywhere in
   `@litt/agent-core` is unsafe under litt-cli's esbuild bundle.**
   `splitting: true` + `format: esm` code-splits such an import into a
   chunk that re-exports only `default`; destructuring a named binding
   off it silently gets `undefined`. Reproduces ONLY in the bundled
   dist, never under vitest/tsx/node:test — neither package's test
   suite exercises the actual bundled artifact's module graph. Fixed
   at the one known callsite (`tools.ts`'s `statusHandler`); guarded by
   `no-dynamic-local-import.test.ts` against reintroduction there, but
   NOT swept across the rest of the codebase for other instances of
   the same pattern — if a future symptom looks like "works in tests,
   fails in the real CLI, and involves a dynamic import," check this
   first.
8. **`--cwd` (and likely other global flags) are already consumed by
   index.ts's dispatcher before a command handler ever sees `args`.**
   A new command that re-parses a flag the dispatcher already owns
   will silently get nothing and fall back to a wrong default — this
   is exactly what happened in `workspace-hygiene.ts`'s first draft.
   Any future new command should call `resolveProjectCwd()` (from
   `lib/utils.ts`) for its working directory, never re-parse `--cwd`
   itself. Worth checking whether other global flags have the same
   trap for future command authors.
9. **Behavioral/unit tests of a library module do not catch bugs in
   the thin CLI command layer that calls it.** Both real bugs found
   this continuation (`791eeddc5`'s dynamic import, the
   `workspace-hygiene` cwd bug) existed entirely in integration/
   wiring code that unit tests of the underlying logic never exercised
   — one needed the actual bundled artifact, the other needed the
   actual argv→command-handler path. Pure unit coverage of a library
   is necessary but not sufficient; at least one test per new command
   should exercise the real CLI entry point end-to-end, not just the
   library functions it calls.

## Remaining work, in priority order (updated)

1–5. Done (see above).
6. Non-hardware parts done. Physical-hardware parts (PC restart/sleep,
   Android service termination, cross-device SSH/Tailscale) remain —
   needs real devices, not an environment limitation this session
   could work around.
7. Physical Termux acceptance — **blocked, instructions prepared**
   (`termux-acceptance-instructions-2026-11-29.md`). Devin (or whoever
   has the physical device) should run it and report back.
8. Workspace-hygiene **tool** is done. The actual **archive run
   against canonical** is a separate, explicit approval the person
   running this should make — not something to do unattended given
   other agents are active in that shared workspace.
9. The A9 acceptance-criteria row (20-sample startup distribution,
   5-minute idle CPU/RSS, concurrency limits, post-cancel process
   counts, low-power/thermal mode behavior) is NOT done — this
   continuation did directional single-sample measurements only (see
   the performance table above), not that full protocol.

## Workspace hygiene evidence (updated with real, live data — see
## item 8 above for the full breakdown and the "14 flagged" discrepancy)

Superseded the prior handoff's estimates with an actual live scan:
73 untracked top-level entries confirmed (matches the prior figure
exactly), 36 archivable / 7 protected / 30 unclassified / 0
secret-flagged by this tool's patterns.

## Unresolved failures and qualification gaps (updated — only what's
## still actually open)

- Physical Termux final acceptance: still not run — no device this
  continuation; instructions now exist for whoever has one.
- PC restart/sleep and Android service-termination qualification:
  still not run — needs physical hardware/device-lifecycle events this
  environment can't simulate.
- Cross-device SSH/Tailscale connectivity test (two real machines):
  still not run — the unit-level routing/fallback logic is thoroughly
  tested, but an actual second physical device talking to this one was
  never exercised.
- Full A9-protocol benchmarks (20-sample distribution, 5-minute idle
  RSS, concurrency/post-cancel process-count limits, thermal/low-power
  behavior): not done — only single-sample directional measurements
  (see table above).
- Workspace-hygiene archive run against the real canonical repo: not
  executed — tool is ready and verified, awaiting explicit approval
  for that specific action.
- The "14 secret-flagged files" vs. this continuation's "0" discrepancy
  (see item 8): not reconciled.
- Canonical stale build: unchanged from the original handoff,
  intentionally unrepaired pending review/merge (not this branch's
  concern).

## Continuation commands

```powershell
Set-Location 'C:\LiTT\Worktrees\cli-unification-20261129'
git status --short
git log -12 --oneline

Set-Location 'C:\LiTT\Worktrees\cli-unification-20261129\packages\litt-cli'
pnpm exec vitest run
pnpm exec tsc --noEmit
pnpm build

Set-Location 'C:\LiTT\Worktrees\cli-unification-20261129\packages\litt-agent-core'
pnpm build
pnpm test
```

Live canonical scan (read-only, safe to re-run any time):
```powershell
node C:\LiTT\Worktrees\cli-unification-20261129\packages\litt-cli\dist\index.js workspace-hygiene scan --cwd C:\LiTT\Canonical-2026
```

## Rollback

Nothing from this branch is active in canonical or globally linked
runtime (confirmed: this machine's global `litt` link still points at
canonical `main`). The safest rollback is to leave the isolated branch
unused. If these commits are later merged and must be undone, revert
in reverse order: `24291885b`, `cc3df9d40`, `d80c417f7`, `8f1b77042`,
`791eeddc5`, `b85f52df3`, `60fea3fe8`, `786b80d54`, then the original
handoff's own rollback list (`343ff89e6`, `3c2bd1eeb`, `926bb5709`) if
unwinding further than this continuation. No database migrations, no
deploys, no canonical writes to undo — every change in this range is
either CLI source code or the one read-only canonical inspection
(`workspace-hygiene scan`, which wrote nothing).

## Completion estimate at this handoff

- Core CLI repair (all 5 numbered remaining-task items from the first-
  pass handoff): **100% complete**.
- Item 6 (cancellation/network/timeout qualification): **100% of the
  non-hardware-gated portion**; hardware-gated portion (~30% of item
  6's original scope) remains, by environment constraint not neglect.
- Item 7 (Termux): **0% run, 100% of preparable instructions written**
  — genuinely blocked on hardware access, not on remaining CLI work.
- Item 8 (workspace hygiene): **tool 100% complete and verified**;
  the actual archive-against-canonical action is a deliberate
  not-yet, pending explicit approval, not an unfinished implementation.
- Entire requested implementation + physical qualification: **~70%
  complete** (up from ~55% at the prior checkpoint, ~24% at the
  original handoff). Nearly all of the remaining ~30% is hardware-
  gated (Termux device, PC/Android restart-sleep, cross-device SSH)
  or deliberately deferred pending human approval (the canonical
  archive execution), not CLI-repair work left undone.
