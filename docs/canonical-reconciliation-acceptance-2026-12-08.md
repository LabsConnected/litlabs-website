# Canonical reconciliation — acceptance report (2026-12-08)

> Phase 1 record. The consolidated, final release acceptance (including the
> Android, Studio and Brain Bridge results and the rollback procedure) is
> `docs/canonical-release-acceptance-2026-12-08.md`.

**Candidate:** branch `integration/canonical-reconcile-20261208`
(worktree `C:\LiTT\Worktrees\canonical-reconcile-20261208`)
**Base:** refreshed `origin/main` @ `8e796b5cc` (fetched 2026-12-08; includes #1247, #1244, #1249)
**Status: QUALIFIED AS A CANDIDATE — NOT PROMOTED, NOT PUSHED.**

The canonical working directory `C:\LiTT\Canonical-2026` was **not modified** during
integration: it still sits at `6e92dcec8` on `agent/cli-qualification-record-20261207`
with a clean tracked tree. All reconciliation work happened in the isolated worktree.

---

## 1. Preservation (before any integration)

| What | How | Reference |
|---|---|---|
| Stabilization commit | annotated tag `stabilization/6e92dcec8-20261208` | `6e92dcec8`, tag object `92e315d16` |
| Pre-stabilization worktree | `git stash create` snapshot | commit `7a42b903a`, patch `C:\LiTT\Diagnostics\preserve-20261208\worktree.patch` |
| Untracked artifacts | archived **separately**, never staged | `C:\LiTT\Diagnostics\untracked-20261208\untracked-canonical-6e92dcec8.tgz` (47 entries, 91 842 bytes) + `paths.txt` |
| Diagnostic evidence | left in place | `C:\LiTT\Diagnostics\` (logs, reps JSON, merges, trial) |

The untracked archive covers `.devin/**`, `artifacts/**`, `.workspaces.json`,
`src/retry.ts`, storage/UX docs, and the one-off probes — nothing was deleted,
moved or committed from the canonical tree.

## 2. What was integrated, and in what order

| # | Merge | Head | Result |
|---|---|---|---|
| 1 | `agent/cli-android-usability-20261207` | `e0d788189` | `747796f75` — clean; brings the Android keyboard/frame work and, as ancestors, `agent/cli-consolidated-20261207` (`49a0df731`), `agent/cli-intelligence-20261207` (`2031b6e3c`) and `agent/cli-remediation-u8-20261207` (`c65d0a07f`) |
| 2 | `agent/cli-qualification-record-20261207` | `6e92dcec8` | `027580a34` — one conflicted file (`cockpit.ts`) |
| 3 | `agent/brain-bridge-20261206` | `4e1ee5f85` | `6eef6c10d` — four conflicted files |

Ancestry was verified rather than assumed: `cli-android-usability` contains
`cli-consolidated`, `cli-intelligence` and `cli-remediation-u8`;
`cli-presentation-polish` → `cli-fusion-branding` → `cli-candidate` →
`cli-qualification-record` is a single chain, so merging the two heads covers
them all. No qualified CLI work was merged twice.

### Conflict resolutions (evidence-based)

| File | Conflict | Resolution |
|---|---|---|
| `packages/litt-cli/src/commands/cockpit.ts` | terminal ownership: always-alt-screen + mouse-except-mobile vs opt-in alt screen, no mouse | Native scrollback remains the default; `LITT_ALT_SCREEN=1` restores the old buffer; mouse reporting only when that buffer is on **and** `shouldEnableMouseTracking()` allows it (mobile still excluded); disable sequences still written to clear leaked modes; `cockpitRenderOptions()` kept for phone repaint smoothing |
| `packages/litt-cli/src/commands/ask.ts` (3 hunks) | comment wording (which fixture the live Android P0 used) | incoming side |
| `packages/litt-cli/src/lib/direct-ops.ts` | comment wording | incoming side |
| `packages/litt-cli/src/__tests__/ask-sequential-steps.test.ts` | same assertion, different fixture | incoming side |
| `scripts/install-termux.sh` | duplicate models install/build block | incoming (empty) side — one install/build per package; `bash -n` clean |

## 3. Superseded implementation resolved by evidence (not merged)

`acceptance/studio-final-dev` was **excluded** from the candidate. Evidence:

- branch tip `0cd501cab` dated **2026-10-30**; `origin/main` has **703** commits
  touching `src/` after that tip, **228** of them under `src/app/(app)/studio`;
- a trial merge (`tmp/studio-trial`, aborted, branch deleted) produced **30
  conflicted files across 239 changed paths**, including `StudioShell.tsx`,
  `CommandStudio.tsx`, `CodeWorkspace.tsx`, `VisualCanvasBuilder.tsx`,
  `page.tsx` and `checkpoints/restore/route.ts`;
- `origin/main` already ships the same capabilities under newer architecture:
  `terminal-server/terminal-socket-route.ts` + `preview/proxy*.ts` with
  `preview-proxy.test.ts`, `terminal-socket-route.test.ts`,
  `preview-proxy-parity.test.ts`, and its own `checkpoints/restore` route.

Two branch-only components remain genuinely absent from main —
`RevisionHistoryPanel` and `StudioExportButton` — but they are tied to that
stale canvas lineage and cannot be qualified without a dedicated Studio pass
(services + e2e). They are recorded here as **not integrated**, not silently
dropped. Studio work that *is* qualified is included by basing on refreshed
`origin/main`, which carries the merged Studio PRs through 2026-12-07.

## 4. Owner-approved routing decision (verified in code, not re-implemented)

| Decision | Where it already holds |
|---|---|
| Default agent execution = `litt-builder:8k` | `packages/litt-cli/src/lib/model-default.ts:25` — `BUILT_IN_DEFAULT_MODEL = "ollama:litt-builder:8k"` |
| Coder models experimental until independently qualified | measured on the same task: `litt-coder:8k` **3/10**, `litt-coder:16k` **1–2/10** (honest failures); `litt-builder:8k` **10/10** |
| 4K models restricted to lightweight tasks | `local-model-resolution.ts:582` skips any model whose `contextWindow < neededTokens`, so a 4k model is never selected for an agent lane; `litt-tools:4k` stays the mission default and is answered through the reasoning-channel fallback |
| No new model downloads / no paid inference | every run used installed Ollama tags with `LITT_LOCAL_ONLY=1` |

## 5. Checks on the candidate

| Check | Result |
|---|---|
| `packages/litt-models` build | exit 0 |
| `packages/litt-agent-core` build (`tsc`) | exit 0 |
| `packages/litt-cli` build (`tsc && bundle`) | exit 0, `sourceSha: 6eef6c10` |
| `litt-agent-core` suite | **1289 / 1289 pass**, 0 fail (`cand-core-suite.log`) |
| `litt-cli` suite (`vitest run`) | **3917 pass, 6 skipped, 0 fail** (222 files, 165.3 s) (`cand-cli-suite2.log`) |
| Model-lane repetitions, `litt-builder:8k` | **10/10 PASS**, median 57.5 s, rounds `2,2,2,2,2,2,2,3,2,2` (`reps-candidate.log`) |

One transient failure was observed on the first full CLI run
(`local-interactive-cockpit.test.tsx` — composer echo of `ok thanks` within 3 s)
while the core suite was running concurrently. That file passes **9/9 in
isolation** (`cand-cockpit-test.log`) and the full suite passes on rerun with
nothing else running. Recorded as a load-induced flake, not a code regression;
the test is timing-sensitive by design (3 s PTY echo window).

## 6. Android cockpit qualification

Guard condition first: `litt-health` on the phone reported **battery 35 %, 38.0 °C,
CHARGING** — below the 40 °C thermal limit that blocked the previous phase.
Nothing was bypassed or disabled.

Installed runtime on the phone: `litt 0.1.1`, build `sourceSha 82afb6d79`, built
2026-12-04 (`~/litt-canonical` at `894c526b1`). That is a **main-based dev build,
not this candidate**, and it was **not replaced**: the read-only qualification
harness (`termux-qualify.sh`) was staged to `~/termux-qualify-candidate.sh` and
run against the installed runtime. Results and the group/assertion breakdown are
recorded in §7.

PC-backed inference over Tailscale is confirmed independently: `litt-health`
reports `PC ollama (tailscale) reachable` and `PC ssh :2222 reachable`, with the
route order `tailscale,lan`.

## 7. Android harness result

`packages/litt-cli/scripts/termux-qualify.sh` was staged to the phone as
`~/termux-qualify-candidate.sh` and run twice — once from `$HOME`, once from
`~/litt-canonical` with `ssh -tt`. Logs:
`C:\LiTT\Diagnostics\termux-candidate-qualify.log` and `…qualify2.log`.

| Group | Result |
|---|---|
| 1 environment | PASS (2) |
| 2 build provenance | **FAIL** — build SHA `e9fcfee5 fresh`, but the harness reads HEAD from `$HOME`, which is not a git checkout, so it reports "candidate identity unproven" |
| 3 doctor capabilities | PASS (9) |
| 4 authentication | PASS (2) |
| 5 route inference | PASS — **PC-backed inference over Tailscale**: `Provider: Ollama`, `litt-coder:8k`, 30.3 s cold / **5.7 s warm** |
| 6 deterministic calculator | PASS (2) — 1.2 s / 0.7 s, files unchanged |
| 7 file reading | PASS (2) — deterministic, no model call |
| 8 isolated editing | PASS (4) — append/insert/replace correct, unrelated file byte-identical |
| 9 command execution | PASS — real stdout `TERMUX_RUN_OK` |
| 10 cancellation | PASS (3) — SIGINT exit 130 in ~1.5 s (previous 10 s), no surviving children, files byte-identical |
| 11 persistent history | PASS — session persisted and listed |
| 12 cockpit rendering (40 cols) | PASS (2) |
| 13 interactive input and resize | **FAIL** — the cockpit printed *"LiTT cockpit requires an interactive terminal (TTY)"* and exited; the harness feeds stdin through a FIFO under `script`, so `process.stdin.isTTY` is false. Identical in both runs, with and without `ssh -tt`. |

What this means, plainly:

- **PC inference through Tailscale from the phone is qualified** — that is the
  Android↔PC path the directive asked for, measured on the device.
- **The interactive cockpit's keyboard/resize path is NOT qualified by
  automation.** The failure is a harness/TTY-plumbing limit reached before the
  product code runs (the app refuses non-TTY stdin by design), not evidence of
  a working or broken keyboard. It is recorded as **UNPROVEN**, never as a pass.
- The installed phone runtime is `e9fcfee5` — an ancestor of this candidate,
  **not** the candidate. Deploying the candidate to the phone would replace a
  runtime, which this phase forbids, so it was not done.
- Human device evidence (keyboard hide/show, long-press selection, both
  orientations) remains unavailable and is still required for a full Android
  PASS.

Thermal guard: satisfied at 38.0 °C (limit 40 °C), reported by `litt-health`
before the run. Nothing was bypassed.

## 8. What this candidate is NOT

- Not pushed, not merged, not promoted; `origin/main` is untouched.
- Not a replacement of the qualified stable runtime at `/c/nvm4w/nodejs/litt`,
  and not a replacement of the phone's installed runtime.
- No production deploy, no migration, no paid inference, no new dependency
  (`pnpm install --frozen-lockfile` only, store reuse, 0 downloads).
- No change to LiTT Nexus V5; no destructive git operation anywhere.
- Studio's Oct-30 acceptance branch is not integrated (§3).
