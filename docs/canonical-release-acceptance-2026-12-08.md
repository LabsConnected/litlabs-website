# Canonical release acceptance — 2026-12-08

**One report for the whole reconciliation: what shipped in the candidate, what was
verified, what is still unproven, and how to undo all of it.**

| | |
|---|---|
| Candidate branch | `integration/canonical-reconcile-20261208` |
| Candidate tip | `c4f7a6740` (+ this documentation commit) |
| Worktree | `C:\LiTT\Worktrees\canonical-reconcile-20261208` |
| Base | refreshed `origin/main` @ `8e796b5cc` (fetched 2026-12-08) |
| Preserved stabilization | tag `stabilization/6e92dcec8-20261208` → `6e92dcec8` |
| Canonical worktree | `C:\LiTT\Canonical-2026` @ `6e92dcec8`, clean tracked tree |

**Status: QUALIFIED AS A CANDIDATE — NOT MERGED, NOT PUSHED, NOT DEPLOYED.**

One gate is genuinely open and cannot be closed by automation: **physical
keyboard/touch evidence recorded on this exact build** (§6). Everything else
below is measured, and every claim names the file or log it comes from.

---

## 1. Repository and preservation state

The canonical working directory was not modified at any point in this phase:

```bash
git -C /c/LiTT/Canonical-2026 rev-parse HEAD      # 6e92dcec827e5cfed3b615d3240ef43ffa626d9d
git -C /c/LiTT/Canonical-2026 status --porcelain  # no tracked changes
git -C /c/LiTT/Canonical-2026 rev-parse origin/agent/cli-qualification-record-20261207
                                                  # 2 commits ahead, unpushed
```

Nothing was pushed, merged, deployed or migrated. `origin/main` is still
`8e796b5cc`. No `--force`, no `reset --hard`, no branch deletion, no worktree
`--force` removal anywhere in this phase.

Preserved before any integration (phase 1, still in place):

| What | Reference |
|---|---|
| Stabilization commit | annotated tag `stabilization/6e92dcec8-20261208` (`92e315d16`) |
| Pre-stabilization worktree | `7a42b903a` + `Diagnostics\preserve-20261208\worktree.patch` |
| Untracked artifacts | `Diagnostics\untracked-20261208\untracked-canonical-6e92dcec8.tgz` (47 entries) |

## 2. What the candidate contains

Merged in this order, chosen by ancestry rather than by name:

| # | Merge | Head | Result |
|---|---|---|---|
| 1 | `agent/cli-android-usability-20261207` | `e0d788189` | `747796f75` — also carries `cli-consolidated`, `cli-intelligence`, `cli-remediation-u8` as ancestors |
| 2 | `agent/cli-qualification-record-20261207` | `6e92dcec8` | `027580a34` |
| 3 | `agent/brain-bridge-20261206` | `4e1ee5f85` | `6eef6c10d` |
| 4 | phase-1 documentation | — | `44b65b525` |
| 5 | phase-2 repairs (§3) | — | `c4f7a6740` |

Plus refreshed `origin/main` (`8e796b5cc`), which carries the qualified Studio
work merged through 2026-12-07.

## 3. Defects found in this phase and fixed

Each one was blocking a truthful qualification, not cosmetic.

| # | Defect | How it was found | Fix |
|---|---|---|---|
| 1 | Repo-root `tsc --noEmit` failed: `Property 'NODE_ENV' is missing in type '{}'` at `packages/litt-cli/src/lib/mcp/client.ts:100` | CI mirror step `tsc-noemit` exit 2 | `const cleaned = {} as NodeJS.ProcessEnv` — `{}` is a valid empty env; NODE_ENV is only "required" because Next.js declares it in `ProcessEnv` and the root program compiles this Node-only file with those ambient types. Same loop, same behaviour. |
| 2 | Termux harness group 13 could never pass: the cockpit exited with *"requires an interactive terminal (TTY)"* | Phone run against the candidate | The harness ran `"$LITT_BIN" &` inside the PTY script — a **backgrounded** job gets `/dev/null` on stdin under bash, so stdin was not a TTY even though `script` really had allocated one. The binary now stays in the foreground (`exec`) and a watcher subshell performs the keyboard-style resize. |
| 3 | Group 13 was also unverifiable off-checkout (`git rev-parse` on `$HOME`) | Phone run | `LITT_EXPECT_SHA` lets the harness qualify a side-by-side build without sitting in its checkout; the comparison is still doctor-vs-declared, never a relaxed check. |
| 4 | Group 14 passed on **stale evidence**: it accepted a manual record naming build `58f35b03` while testing `44b65b52` | Reading the record before trusting the 14/14 | Group 14 now requires the evidence to name the build under test, and SKIPs otherwise with the build it found. It caught itself immediately: run 5 reported `SKIP … names build 58f35b03, not … 44b65b52`. |
| 5 | Lane map drift (`QUICK`) in three mirrors, and a unit test probing the host's real bridge port | `tools/brain-bridge/qualify.mjs` unit step: 120/122 | Mirrors (`lanes.json`, `n8n/workflows/10-agent-dispatch.json`, `brain-bridge-lanes.ts`, README) follow the CLI's measured fast lane (`litt-opencode:8k`, commit `1bf842377`, newer than the lane sync); the provision test injects its own local-edge answer (`401`) instead of depending on whatever listens on 11435. |
| 6 | Summary line hardcoded `12/12` while the harness runs 14 groups | Reading the harness | Now reports `$GROUP_PASSED/$GROUPS_TOTAL`. |

## 4. Full local CI qualification

Mirror of the blocking steps in `.github/workflows/build.yml`, one log per step
under `C:\LiTT\Diagnostics\ci-local-20261208\`.

| Step | Exit | Notes |
|---|---|---|
| `@litt/models` build | 0 | |
| `@litt/agent-core` build | 0 | |
| `@litlabs1/litt-cli` build | 0 | `sourceSha 44b65b52`, then rebuilt at `c4f7a6740` |
| `litt-cli` suite | 0 | **3917 passed, 6 skipped, 0 failed** (222 files, 172 s) |
| `npx tsc --noEmit` | 2 → **0** | failed before fix #1, clean afterwards on the final tree |
| `pnpm lint` | 0 | 0 errors, 1169 pre-existing warnings |
| `terminal-server` build | 0 | |
| `terminal-server` suite | 1 → **0** | one Windows `EBUSY` teardown on a temp dir under parallel load; file passes 48/48 alone and the suite passes 1038/1038 on rerun (62 s) |
| J2b hue gate | 0 | |
| `litt-shell` typecheck / test / build | 0 / 0 / 0 | |
| root `pnpm test` | 1 | **11 952 passed, 124 skipped**; 4 suites could not start: 3 need Docker/PostgreSQL (daemon not running on this host), 1 (`preview-static-token-browser`) hit a 10 s hook timeout under load and passes 8/8 alone in 15.5 s |
| production `pnpm build` | 0 | 193 s |
| secret scan | 0 | same nine patterns and excludes as CI; no hits |

Two failures are resource-bound, not code: both were reproduced green in
isolation and are recorded as load flakes with their logs, not as passes.

## 5. Re-verification on the committed tree (`c4f7a6740`)

| Check | Result |
|---|---|
| `litt-cli` build | 0 |
| `litt-cli` suite | 3917 pass / 6 skip / 0 fail |
| `tsc --noEmit` | 0 |
| `pnpm lint` | 0 errors |
| `RevisionHistoryPanel.test.tsx` | 8/8 |
| bridge-related suites (`brain-bridge-capability`, runtime-context, command-bridge) | 35/35 |

## 6. Android qualification

The installed phone runtime was **not** replaced. The candidate was run
side-by-side from `~/litt-candidate-run-20261208/` (bundle + one symlink to the
phone's existing `yoga-layout`; nothing installed). Installed `litt` remains
`0.1.1` at `~/bin/litt`; Nexus V5 untouched. Thermal guard held throughout:
battery 38–39 °C, limit 40 °C, checked before and after.

Run 5 — evidence `termux-qualify-evidence-20261208T081457Z.txt`, archived to
`C:\LiTT\Diagnostics\android-20261208\`:

| Group | Result |
|---|---|
| 1 environment | PASS (2) |
| 2 build provenance | PASS (2) — build SHA `44b65b52` matched the declared candidate SHA (`LITT_EXPECT_SHA`) |
| 3 doctor capabilities | PASS (9) |
| 4 authentication | PASS (2) |
| 5 route inference | PASS — **PC inference over Tailscale** (`TAILSCALE OLLAMA http://100.107.123.73:11434`), 33.9 s |
| 6 deterministic calculator | PASS (2) |
| 7 file reading | PASS (2) — deterministic, no model call |
| 8 isolated editing | PASS (4) — append/insert/replace correct, unrelated file byte-identical |
| 9 command execution | PASS — real stdout |
| 10 cancellation | PASS (3) — SIGINT stopped the run in one half-second, exit 130, no surviving children, files byte-identical |
| 11 persistent history | PASS (1) — session persisted and listed |
| 12 cockpit at 40 columns | PASS (2) |
| 13 interactive input + resize | PASS (7) — keys reached the composer, PTY resized 40×24 → 32×16 mid-run, typing still worked afterwards, native scrollback preserved (no alternate-screen switch), no crash |
| 14 keyboard + touch (manual) | **SKIP — UNPROVEN for this build** |

**13/14 groups, 38 assertions passed, 0 failed, 1 skipped.**

Group 14 is the one honest gap: the only manual record on the device was
observed on build `58f35b03` (2026-12-07), so it says nothing about this
candidate. `adb` wireless debugging is disabled on the phone, so touch events
cannot be injected from here.

**To close it** (owner, on the phone):

```bash
~/litt-candidate-run-20261208/litt-candidate        # the candidate cockpit
```

then record the seven cycles in `~/litt-android-manual-evidence.md` with a
`Build: c4f7a6740` line and re-run:

```bash
LITT_BIN=$HOME/litt-candidate-run-20261208/litt-candidate \
LITT_EXPECT_SHA=c4f7a6740 bash ~/termux-qualify-candidate.sh
```

Keyboard hide/show ×3, focus after cancel, focus after a completed response,
touch selection, paste, portrait, landscape.

## 7. Model routing

| Task class | Model | Where it is decided | Evidence |
|---|---|---|---|
| Default / agent execution (CHAT, BUILD) | `litt-builder:8k` | `packages/litt-cli/src/lib/model-default.ts:25` | PC doctor: `Model: litt-builder:8k (built-in)`; 10/10 repetitions, median 57.5 s |
| Mission / tool-execution lane | `litt-tools:4k` | `local-model-resolution.ts:103`, only when installed and context fits | commented estimates at `local-model-resolution.ts:391` |
| Fast lane (casual chat, read synthesis) | `litt-opencode:8k` → `hermes-fast:8k` → `fast:2k` → `fast` → `tools:4k` | `local-model-resolution.ts:402` | measured preference from `1bf842377` |
| Any lane needing more context than 4K | 4K models are skipped entirely | `selectContextFitModel`, `local-model-resolution.ts:587` (`contextWindow < neededTokens → continue`) | unit-tested |
| Coder models | experimental, in no default chain | — | `litt-coder:8k` 3/10, `litt-coder:16k` 1–2/10 on the same task |

The CLI labels the selection source truthfully in `doctor` — `(built-in)` vs
`(environment)` — which is how the following was caught:

> **Finding:** the phone's `~/.config/litt/ollama-routing.sh:28` exports
> `LITT_MODEL="ollama:litt-coder:8k"` in PC mode, so Android inference ran on an
> experimental coder model (`Model: litt-coder:8k (environment)`) rather than the
> qualified default. This is correct precedence — an explicit environment pin
> wins — but it contradicts the owner routing decision. Not changed here:
> preserved configurations are the owner's call. Fix is one line in that file
> (`litt-builder:8k`) or `unset LITT_MODEL`.

## 8. Studio reconciliation audit

The Oct-30 `acceptance/studio-final-dev` branch is **not** merged; refreshed
`origin/main` already ships newer architecture for the same capabilities.

| Branch-only item | Verdict | Evidence |
|---|---|---|
| `StudioExportButton` | **superseded, not ported** | main wires the shared `src/app/(app)/studio/lib/export-project.ts#downloadProjectExport` into `CommandStudioHeader` (`header-export-project`), `StudioPreviewPanel` and `StudioProjectFiles`; main's `export` route has its own route test |
| `RevisionHistoryPanel` (+ test) | **genuinely missing, ported** | main only shows the latest run's before/after pair (`RunChangesPanel` + `useRunCheckpoints`); the full checkpoint list with preview-before-restore and post-restore undo existed nowhere on main, while all three routes it needs (`/checkpoints`, `/checkpoints/diff`, `/checkpoints/restore`) already exist there |
| `canvas/RevisionHistory` | not applicable | canvas lineage absent from main; no mount point |

The port is additive: new component, new `"history"` member of `InspectorTab`,
one tab entry, one content branch. No existing Studio code was rewritten, so
newer behaviour cannot regress through it. `RevisionHistoryPanel.test.tsx`
passes 8/8; the root typecheck and lint cover the new files.

## 9. Brain Bridge end-to-end (real PC inference)

`tools/brain-bridge/qualify.mjs` — **PASS** (exit 0), evidence
`artifacts/brain-bridge/qualification-2026-12-08T08-16-25-337Z.json`.

| Stage | Result |
|---|---|
| Unit suite (15 files) | **122/122** |
| Live proof through both auth layers | **18/18** — real `litt-builder:8k` answer in 16.7 s, streaming NDJSON, replay rejection, model allowlist, mutation endpoints 404, path traversal, 413 oversize, single-flight queueing, client cancellation, coexistence with direct local inference |
| `doctor` | owner-gated (tunnel, scheduled task, credentials, Access policy still pending provisioning) |
| `cloudflare --verify-only` | owner-gated (no Access application for `brain.litlabs.net`) |

> **Environment finding (owner action):** `127.0.0.1:11435` — the port the
> hardened bridge must own — is held by `ollama.exe` (PID 14624), which answers
> `GET /api/tags` with **200 and no credentials**. Two consequences: the bridge
> cannot bind its own port (`EADDRINUSE`), and anything pointed at 11435 reaches
> Ollama without the proxy's two auth layers. The live proof therefore ran on
> `PROOF_PORT=11436`. Nothing was stopped or reconfigured; that instance is part
> of the existing qualified host setup and is the owner's to retire.

## 10. Open gates before promotion

1. **Physical Android keyboard/touch evidence for `c4f7a6740`** (§6). Automation
   cannot produce it; `adb` is disabled on the device.
2. **Phone `LITT_MODEL` pin** to `litt-coder:8k` (§7) — contradicts the routing
   decision until changed.
3. **`ollama.exe` on 11435** (§9) — frees the bridge port and removes an
   unauthenticated local path.
4. Cloudflare Access provisioning for the bridge (owner-gated, not required for
   promotion of the CLI/Studio candidate).
5. Promotion itself: merge `c4f7a6740` into the canonical branch and push —
   only after the owner approves.

## 11. Rollback

Everything is local and reversible; no step needs `--force` or `reset --hard`.
Full detail, including the untracked archive and the pre-stabilization stash,
is in `docs/canonical-reconciliation-rollback-2026-12-08.md`.

```bash
# (a) Discard the candidate entirely — never promoted
cd /c/LiTT/Canonical-2026
git worktree remove "C:/LiTT/Worktrees/canonical-reconcile-20261208"
git branch -D integration/canonical-reconcile-20261208

# (b) Keep the candidate, undo this phase only
cd /c/LiTT/Worktrees/canonical-reconcile-20261208
git revert c4f7a6740          # phase-2 repairs (CI fix, harness, Studio port, lane sync)

# (c) Undo a phase-1 merge (newest first, verify after each)
git revert -m 1 6eef6c10d     # brain-bridge
git revert -m 1 027580a34     # stabilization head
git revert -m 1 747796f75     # android-usability + ancestors

# (d) Canonical branch pointer, if a later phase ever promotes it
git branch -f agent/cli-qualification-record-20261207 6e92dcec8   # local only
```

Phone side-by-side artifacts (safe to delete; they are not an installation):

```bash
ssh litt-phone 'rm -rf ~/litt-candidate-run-20261208 ~/termux-qualify-candidate.sh'
```

Verify after any rollback: canonical HEAD `6e92dcec8`, clean tracked tree,
`origin/main` still `8e796b5cc`, tag `stabilization/6e92dcec8-20261208` present,
PC runtime `/c/nvm4w/nodejs/litt` and the phone's `~/bin/litt` untouched.

**Must not be done:** any `push --force`, `reset --hard`, deletion of the
`agent/cli-*` or `agent/brain-bridge-20261206` branches, overwriting
`/c/nvm4w/nodejs/litt` or the phone runtime, or touching LiTT Nexus V5.

## 12. Evidence index

| Item | Location |
|---|---|
| CI mirror per-step logs | `C:\LiTT\Diagnostics\ci-local-20261208\` |
| Final re-checks | `Diagnostics\final-checks.txt`, `final-*.log` |
| Android run 5 + captures | `Diagnostics\android-20261208\` |
| Brain Bridge qualification | `<worktree>\artifacts\brain-bridge\qualification-2026-12-08T08-16-25-337Z.json`, `Diagnostics\brain-bridge-qualify2.log`, `Diagnostics\bridge-live-proof.log` |
| Model repetitions | `Diagnostics\reps-candidate.log` (10/10, median 57 458 ms) |
| Phase-1 acceptance | `docs/canonical-reconciliation-acceptance-2026-12-08.md` |
| Rollback (detailed) | `docs/canonical-reconciliation-rollback-2026-12-08.md` |
