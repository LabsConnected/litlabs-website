# LiTT CLI — Final GO Report (candidate 457d9574b)

Date: 2026-12-06 · Author: Devin · Candidate: `457d9574b25d9e12ffb14c3433a31f4d59b0ecc7`
Branch/worktree: `agent/cli-fusion-branding-20261206` @ `C:\LiTT\Worktrees\cli-fusion-branding-20261206` (clean; dist `.build-meta.json` sourceSha = HEAD, dirty flag absent)
Android: `~/litt-rc` detached @ `457d9574b`, litt-cli dist meta verified identical SHA
Supersedes: `FINAL-QUALIFICATION-08f6b525b-2026-12-06.md` — same candidate plus one P0 fix commit.

## P0 resolution (owner runtime blocker)

**Reported:** "What's up? What can you do?" on `litt-hermes-fast:4k` → failure popup at 16.3s, no explanation.

**Root cause (verified, not guessed):** persisted session `s_mxc7ksef_hmtud7` shows the assistant turn terminated with the fabricated-execution gate message. The model's capability answer ("…type checking, running tests, building, or running executables") matched `EXEC_CLAIM_RES` — gerund capability phrasing was classified as an asserted observed execution result. The loop nudged twice, hit maxRounds, and terminated `failed`. The chat-lane terminal activity entry carried only "LiTT did not complete · 16.3s", so `v View` showed no reason.

**Fixes (commit `457d9574b`):**
1. `agent-loop.ts` — `claimsExecutionResult` now applies an epistemic scope guard: a result-vocabulary match counts only when the sentence prefix does not establish capability/permission/future context ("I can", "help you with", "such as", "how to", modals). Class fix, not a keyword patch — asserted claims still fire.
2. `controller.ts` — failed chat terminations write the loop's reason paragraph as the activity entry's `fullText`, so the failure view shows WHY.

**Red→green proof:** new tests fail on unfixed code (2 failures), pass after. Live ConPTY re-verified: detailed capabilities prompt completes in 8.7s on real Ollama, composer recovers, single response, no failure popup, Fusion branding intact.

## Acceptance matrix — final

| Item | Result | Evidence |
|---|---|---|
| Full regression | **PASS** | agent-core `node --test`: **1,214/1,214**; litt-cli vitest: **3,731 passed / 0 fail** (208 files, re-run clean — one earlier `local-interactive-cockpit` waitFor timeout under concurrent-suite load, passes in isolation and on re-run; known flake class); tsc clean both packages; builds clean |
| Windows runtime | **PASS** | ConPTY post-fix: welcome + Fusion lockup in viewport, conversational turns complete (4.3s/8.7s), composer recovers, `litt-hermes-fast:4k` + `litt-builder:8k` served by Ollama |
| Android runtime | **PASS** | Device online via Tailscale+SSH (`litt-phone`, :8022); `~/litt-rc` @ `457d9574b`; `litt ask` conversational PASS (7.4s, coder:16k); write+run mission PASS (calc.js → `42`); PTY cockpit smoke: welcome, `T H I N K . B U I L D .`, composer `Ask LiTT anything`, `litt-coder:8k · Ollama · local` all rendered |
| Authentication persistence | **PASS** | `litt whoami` signed in (Larry Bol, Clerk OAuth) on BOTH candidate dist and frozen stable install; `litt-cli-auth` keyring holds `default:tokens`+`default:user` in Windows Credential Manager — survives restart by design |
| LOCAL inference | **PASS** | Real Ollama on both platforms; model identity truthful (`Served by: Ollama \| Model: …`); `ollama ps` clean |
| Tailscale connectivity | **PASS** | PC `litreeceo` online; `celero3-5g-2` idle/online; sshd :2222, Ollama tailnet :11434 → 200, bridge :4300 → 200, Funnel → 401 fail-closed |
| Stable installation metadata | **PASS (untouched)** | Global `litt` → `C:\LiTT\Runtime\CLI` frozen @ `8cf342257`; Install tree identical; **not modified** |
| Rollback readiness | **PASS** | `dist.prev-*` ×7 + `dist.rollback-c8b71764-dirty` intact in Runtime+Install; Android `dist.prev-8cf342257` snapshotted in litt-cli AND litt-agent-core before candidate install; rollback = restore snapshot, documented |
| Fusion branding | **PASS (permanent)** | Committed on branch, `fusion-brand.test.ts` green, live-rendered on Windows ConPTY AND Android PTY |
| REMOTE cloud | **BLOCKED** (unchanged) | Owner decision stands; budget $0; no prod changes made |

## Installation plan (awaiting approval — NOT executed)

Candidate = `457d9574b` (08f6b525b + P0 fix). Diff vs stable `8cf342257`: `packages/litt-cli` + `packages/litt-agent-core/src/agent-loop.ts` (+tests) — both dists must be synced.

Windows: snapshot `dist` → `dist.prev-8cf342257` in Runtime+Install trees → unfreeze → `robocopy /MIR` worktree `litt-cli/dist` AND `litt-agent-core/dist` → verify `.build-meta.json` sourceSha = `457d9574b…` → `litt --version`/`whoami`/`ask` smoke → refreeze.

Android: already running `457d9574b` from `~/litt-rc` (verification install); rollback = `dist.prev-8cf342257` snapshots in place.

## Verdict: **GO for installation approval**

All remaining gates pass. The only caveat vs a pristine bill: Android interactive acceptance is headless-ask + PTY-render smoke (no human-driven TUI session on the new SHA), and one full-suite flake was observed once under load (green on re-run and in isolation). Recommend owner spot-check the cockpit once after install.
