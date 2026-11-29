# LiTT CLI unification — continuation handoff (2026-11-29, updated)

## Durable checkpoint

- Worktree: `C:\LiTT\Worktrees\cli-unification-20261129`
- Branch: `fix/cli-unification-20261129`
- Base: `e307af3a67b76ddb269a30f8265bb067241b6172`
- Prior checkpoint (start of this continuation): `a93b12b39`
- Current implementation HEAD: `8f1b77042`
- Canonical `C:\LiTT\Canonical-2026` was inspected but not modified.
- No merge, push, deploy, production promotion, or global relink was performed.

## Commits added this continuation (on top of `a93b12b39`)

- `786b80d54` — `feat(cli): account model-default sync (GET/PUT, atomic cache, TUI hydration)`
- `60fea3fe8` — `fix(cli): repair two full-suite regressions from the shared-default change`
- `b85f52df3` — `fix(cli): ask uses the RuntimeSession's shared store/shell/gateway`
- `791eeddc5` — `fix(agent-core): project.status silently failed in every shipped CLI build`
- `8f1b77042` — `feat(cli): ask uses the TUI's event projection + truthful files-changed receipt`

## Completed this continuation

### 1. Account synchronization (remaining task 1 — COMPLETE)

- `src/app/api/settings/model-default/route.ts` (new, in the Next.js
  webapp, NOT litt-cli): bearer-authenticated GET/PUT that reads/merges
  into the existing `user_preferences.agent_settings` JSONB blob under a
  `modelDefault` key — no new migration, no new auth bypass, and (unlike
  the sibling `/api/settings/agents` route) a true read-modify-write
  merge so it never clobbers other `agent_settings` keys Studio's UI
  owns. 7 tests in `route.test.ts`.
- `packages/litt-cli/src/lib/account-model-sync.ts` (new): pull/push
  client using the CLI's existing Clerk access token (same bearer
  pattern as `/api/settings/agents`), atomic cache writes, non-throwing
  `signed_out`/`offline`/`http_error`/`auth_expired` reasons.
- `model-default.ts`: `loadAccountModelDefaultCache` gained an optional
  `expectedAccountId` param (refuses a foreign-account cache); gained
  `saveAccountModelDefaultCache`/`clearAccountModelDefaultCache` (atomic
  temp+rename write; clears instead of caching a hollow "account" entry
  when the account truly has no synced override).
- `cockpit-store.ts`: after auth resolves, pulls the account default and
  re-resolves it into TUI state, gated by an `explicitModelSelectionRef`
  so a user's own `/model` choice (or a one-run `LITT_MODEL` override)
  is never clobbered by a slower account pull landing after mount.
- Tests: 18 new CLI-side + 7 webapp-side, all passing.

**Still not implemented**: nothing — remaining task 1 is fully done,
including the "no silent model switching" invariant.

### Full-suite regression repair (remaining task 4, partial)

Running the full suite for the first time since `343ff89e6` (per the
prior handoff's own warning) surfaced two pre-existing regressions,
reproduced identically on `a93b12b39` before any of this session's work:

- `startup-status.ts`: `resolveEffectiveProvider()` treated ANY
  `"ollama:"`-prefixed `selectedModel` as proof Ollama is configured.
  Since `resolveModelDefault()` always has an answer now (falling to
  the built-in `litt-builder:8k` default), doctor reported
  `Provider: Ollama` even with no Ollama endpoint at all. Fixed: the
  built-in fallback no longer counts as evidence of a live route.
- `header.tsx`: the model badge ran `shortModelName()` over the FULL
  `"model [source]"` string. `shortModelName()` treats any input
  containing a space as pre-formatted and passes it through unchanged —
  and `"[source]"` always adds that space — so title-casing silently
  stopped working once the source annotation shipped. Fixed:
  `shortModelName()` now runs on the bare model id first.

Full suite after these two fixes: 3,353 passed, 6 skipped, 0 failed (up
from 3,351 passed, 2 failed).

### 2. Ask's duplicate execution host (remaining task 2 — COMPLETE)

`ask.ts` created a `RuntimeSession` and then built its OWN
`RuntimeStore`/`ShellExecutor`/`CommandExecutor`/`ExecutionGateway` —
completely ignoring the session it was handed. Fixed:

- `runtime-session.ts` gained `createGateway(tools, onApprovalRequired)`
  — builds a gateway sharing the session's shell/executor/store but with
  a caller-supplied tool registry/approval callback. `getGateway()`
  (the TUI's cached default-tools singleton) is untouched.
- `ask.ts` now pulls `store`/`shell` from `sess.getStore()`/
  `sess.getShell()` and builds its gateway via `sess.createGateway(...)`
  instead of constructing a second, disconnected host. A `litt ask`
  invoked against an existing session (a future TUI `/ask`) will now
  share that session's cancellation, mission persistence, and event bus.
- New `ask-shared-execution-host.test.ts` spies on the session's own
  accessors to prove this (behavior-only tests would pass even with two
  disconnected hosts).

### 3. Semantic event projection + files-changed receipt (remaining task 3 — COMPLETE)

- `ask.ts`'s `agent_tool_call` live-step line now uses `toolLabel()`
  from `tool-labels.ts` — the TUI's own plain-language mapping
  ("Checking git status" instead of raw `"project.status"`) — raw toolId
  kept alongside for grep/test compatibility. `agent_tool_result`'s
  message/status rendering deliberately left unchanged (reformatting it
  would have broken existing literal-message assertions the handoff
  didn't ask to change).
- New terminal receipt: a git-porcelain baseline is captured before
  `runAgentLoop` and compared via the existing `computeMissionDelta()`
  after (same pattern as the TUI's `controller.ts` mission tracking).
  Prints `Files changed: none` or `Files changed: N (a, b, ...)` in the
  human-readable summary, and a `filesChanged` array in `--json`/
  `--jsonl` output — both previously absent. Pre-existing dirty files
  are never attributed to the ask.

### Real bug found and fixed during physical inference qualification (remaining task 5, partial)

Ran `litt ask`/`litt doctor` directly against this worktree's built
`dist/` (NOT the global launcher), no model override, against the real
local Ollama daemon (verified installed and running:
`litt-builder:8k` present). Confirmed:

- `litt doctor`: `Model: litt-builder:8k (built-in)`, `Active Provider:
  Ollama`, `Active route: LOCAL OLLAMA (http://127.0.0.1:11434)`, build
  freshness matches worktree HEAD.
- `litt ask "Reply with exactly: ..."`: real round-trip through
  `litt-builder:8k` via the real Ollama daemon, correct echo, 8.5s.
- A project-aware ask surfaced a REAL production bug:
  `project.status` tool calls failed in every shipped CLI build with
  `Tool execution error: projectStatus is not a function`.
  `packages/litt-agent-core/src/tools.ts`'s `statusHandler` used a
  dynamic `await import("./project.js")` while every sibling function
  from the same file is a static import; litt-cli's esbuild bundle
  (`splitting: true`, `format: esm`) code-splits a dynamically-imported
  local module into a chunk that only re-exports `default`, not named
  bindings — so destructuring `projectStatus` off it silently resolved
  to `undefined`. This reproduces ONLY in the bundled dist, never under
  vitest/tsx, which is why neither package's test suite caught it.
  Fixed: switched to a static import (matching every sibling function).
  Added `no-dynamic-local-import.test.ts` as a static-analysis guard
  against reintroducing a dynamic import of a local module in that file.
  Re-verified end-to-end: `litt ask "Run project.status and tell me the
  branch name"` now completes normally.

**Still not done for task 5**: a from-scratch, non-global worktree build
WITHOUT any prior global install present on the test machine (this
machine already has a global `litt` link from `main`) — i.e. proving
first-run behavior on a machine with zero prior LiTT install. Not
attempted; flag if that distinction matters.

## Verification after each commit (all re-run from scratch at each step)

- `pnpm exec tsc --noEmit`: clean after every commit.
- `pnpm exec vitest run` (packages/litt-cli): 3,360 passed, 6 skipped,
  0 failed (final state).
- `pnpm build` (packages/litt-cli): clean, `dist/.build-meta.json`
  `sourceSha` matches HEAD exactly (not dirty) at each checkpoint.
- `packages/litt-agent-core`: `pnpm build` clean; `pnpm test`: 1,082
  passed (node:test), 0 failed.
- Live Ollama inference (`LITT_RUN_LIVE_OLLAMA`-style manual run, not the
  gated vitest live test): confirmed working end-to-end, see above.

## Root causes established (do not repeat) — carried over + new

1–6 from the prior handoff still apply (launcher shims, ask's
independent model resolution, ask's duplicate host — now fixed, startup/
doctor guessing — now fixed for the Ollama-evidence case, local-lane
preference ordering, PocketOS port-narrowly caveat).

7. **A dynamic `import()` of a local relative module anywhere in
   `@litt/agent-core` is unsafe under litt-cli's esbuild bundle.**
   `splitting: true` + `format: esm` code-splits such an import into a
   chunk that re-exports only `default`; any code destructuring a named
   binding off it gets `undefined` silently. Static imports are
   unaffected. This class of bug reproduces ONLY in the bundled dist —
   neither package's vitest/node:test suite exercises the actual
   bundled artifact's module graph. If a future bundled-artifact test
   doesn't exist, consider adding one (see "Remaining gaps" below).

## Remaining implementation, in priority order (updated)

1. ~~Account synchronization~~ — DONE.
2. ~~Ask's duplicate execution host~~ — DONE.
3. ~~Semantic event projection + files-changed receipt~~ — DONE.
4. Full suite/typecheck/build — done after EVERY commit in this
   continuation; the two regressions found are repaired. No further
   full-suite gap known.
5. Windows Builder inference proof — DONE (see above), with one caveat
   noted (zero-prior-install first-run not separately tested).
6. **Qualify cancellation/subprocess cleanup, network interruption/
   reconnection, PC restart/sleep, and Android service termination.**
   NOT attempted this continuation. Cancellation/subprocess cleanup and
   network-interruption behavior CAN be tested on this Windows machine
   without physical Android hardware (fake-server patterns already
   exist in `local-interactive-cockpit.test.tsx`); PC restart/sleep and
   Android service termination genuinely need physical/manual steps.
7. **Physical Termux semantic-event parity + 30-minute stability.**
   BLOCKED — no Android device available in this environment. Until
   this runs, the final verdict cannot be FULLY VERIFIED (matches the
   prior handoff's own statement; still true).
8. **Workspace-hygiene tool and archive flow (P1).** NOT attempted this
   continuation — explicitly lower priority than core CLI work per the
   original task, and the core CLI items (1–5) consumed this session.
   The canonical 73 untracked entries remain untouched; same safety
   rules as the prior handoff (no `git clean`, atomic manifest-based
   archive, `Move-Item -LiteralPath`, explicit archive dir outside
   canonical).

## Workspace hygiene evidence

Unchanged from the prior handoff — not re-inspected this continuation
(item 8 not started). See the original handoff's "Workspace hygiene
evidence already gathered" section; it still holds.

## Unresolved failures and qualification gaps (updated)

- Account network sync/write-through: **now implemented** (task 1 done).
- Ask's duplicate execution host: **now fixed** (task 2 done).
- Unified semantic event renderer + files-changed receipts: **now
  implemented** (task 3 done).
- Full post-change suite/build: **done repeatedly this continuation**,
  clean at HEAD.
- Actual builder inference from the new worktree: **done, verified live**
  against real Ollama, plus one real bug found and fixed along the way.
- Physical Windows final acceptance: partially done (doctor/ask/build
  freshness all verified); a true zero-prior-install first-run was not
  separately tested.
- Physical Termux final acceptance: **still not run** — no device.
- Cancellation/subprocess/network-interruption/PC-sleep/Android-service
  qualification: **still not run** this continuation.
- Benchmarks (startup/first-token latency/resource usage), recovery
  matrix, memory/orphan scan, 30-minute stability, rollback/config
  restoration: **still not run**.
- Canonical stale build: unchanged, intentionally unrepaired pending
  review/merge (not this branch's concern).
- Canonical untracked artifacts: unchanged, intentionally preserved.
- Workspace hygiene tool (P1): **not started**.

## Continuation commands

```powershell
Set-Location 'C:\LiTT\Worktrees\cli-unification-20261129'
git status --short
git log -8 --oneline

Set-Location 'C:\LiTT\Worktrees\cli-unification-20261129\packages\litt-cli'
pnpm exec vitest run
pnpm exec tsc --noEmit
pnpm build

Set-Location 'C:\LiTT\Worktrees\cli-unification-20261129\packages\litt-agent-core'
pnpm build
pnpm test
```

Then resume at remaining task 6 (the non-hardware-blocked parts),
8 (workspace hygiene), or close out 6/7's hardware-blocked parts when a
device is available.

## Rollback

Nothing from this branch is active in canonical or globally linked
runtime (confirmed: this machine's global `litt` link still points at
canonical `main`, not this worktree). The safest rollback is to leave
the isolated branch unused. If these commits are later merged and must
be undone, use reviewed `git revert` commits in reverse order:
`8f1b77042`, `791eeddc5`, `b85f52df3`, `60fea3fe8`, `786b80d54`, then
the prior handoff's own rollback list (`343ff89e6`, `3c2bd1eeb`,
`926bb5709`) if unwinding further than this continuation.

## Completion estimate at this handoff

- Entire requested implementation + physical qualification: **~55%
  complete** (up from 24%). The remaining ~45% is almost entirely
  hardware-gated (Termux device, physical restart/sleep/Android-service
  testing) or P1 (workspace hygiene), not CLI-repair work.
- Core CLI repair (launcher/default-resolution/ask-runtime/events/
  account-sync): **100% complete** (up from 43%) — all five numbered
  remaining-task items from the prior handoff are done and verified.

These percentages count finished, tested requirements only. Inspection
and design findings are not counted as implementation completion.
