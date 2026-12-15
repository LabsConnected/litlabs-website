# Canonical release acceptance — 2026-12-08 (final)

**One report for the whole reconciliation: what shipped in the candidate, what was
verified, what is still unproven, and how to undo all of it.**

| | |
|---|---|
| Candidate branch | `integration/canonical-reconcile-20261208` |
| Candidate code tip | `5dddc3b80` — **frozen** as tag `candidate-5dddc3b80-20261208` |
| Candidate documentation tip | this commit (docs only on top of `5dddc3b80`) |
| Worktree | `C:\LiTT\Worktrees\canonical-reconcile-20261208` |
| Base | refreshed `origin/main` @ `8e796b5cc` (fetched 2026-12-08) |
| Preserved stabilization | tag `stabilization/6e92dcec8-20261208` → `6e92dcec8` |
| Canonical worktree | `C:\LiTT\Canonical-2026` @ `6e92dcec8`, clean tracked tree |

**Status: GO — all gates passed, and PROMOTED.** The candidate was merged to `main`
through PR #1253 as **`05231e762`** (2026-12-08T10:11:51Z); verified byte-identical to
this tree, with no deployment, migration or runtime installation. See
`docs/promotion-record-05231e762-2026-12-08.md` and
`docs/runtime-install-plan-05231e762-2026-12-08.md`.

The state described below is the qualification snapshot taken **before** promotion
("not merged, not pushed, not deployed" was true at that time).

Full CI is green on the frozen tree (§4), provenance is pinned (§13), and the physical
Android keyboard/touch gate is closed by owner-confirmed evidence recorded against
this exact build (§6). The only remaining items are owner-gated: the Cloudflare
Access application for the remote n8n path (§13), and promotion itself.

---

## 1. Repository and preservation state

The canonical working directory was not modified. During this phase a path-resolution
mistake wrote three tracked files into the canonical worktree; they were restored with
`git checkout --` in the same session and the tree was re-verified:

```bash
git -C /c/LiTT/Canonical-2026 rev-parse HEAD      # 6e92dcec827e5cfed3b615d3240ef43ffa626d9d
git -C /c/LiTT/Canonical-2026 status --porcelain | grep -v '^??'   # no output
```

Nothing was pushed, merged, deployed or migrated. `origin/main` is still
`8e796b5cc`. No `--force`, no `reset --hard`, no branch deletion, no worktree
`--force` removal anywhere in this phase. Nexus V5 and the installed runtimes were
not touched.

Preserved before any integration (phase 1, still in place):

| What | Reference |
|---|---|
| Stabilization commit | annotated tag `stabilization/6e92dcec8-20261208` (`92e315d16`) |
| Pre-stabilization worktree | `7a42b903a` + `Diagnostics\preserve-20261208\worktree.patch` |
| Untracked artifacts | `Diagnostics\untracked-20261208\untracked-canonical-6e92dcec8.tgz` (47 entries) |

## 2. What the candidate contains

| # | Merge / commit | Head | Result |
|---|---|---|---|
| 1 | `agent/cli-android-usability-20261207` | `e0d788189` | `747796f75` — also carries `cli-consolidated`, `cli-intelligence`, `cli-remediation-u8` as ancestors |
| 2 | `agent/cli-qualification-record-20261207` | `6e92dcec8` | `027580a34` |
| 3 | `agent/brain-bridge-20261206` | `4e1ee5f85` | `6eef6c10d` |
| 4 | phase-1 documentation | — | `44b65b525` |
| 5 | phase-2 repairs | — | `c4f7a6740` |
| 6 | phase-2 documentation | — | `7912ac1dc` |
| 7 | phase-3 repairs (§3, items 7–9) | — | `5dddc3b80` |

Plus refreshed `origin/main` (`8e796b5cc`), which carries the qualified Studio work
merged through 2026-12-07.

## 3. Defects found and fixed

Each one blocked a truthful qualification, not cosmetic.

| # | Defect | How it was found | Fix |
|---|---|---|---|
| 1 | Repo-root `tsc --noEmit` failed: `Property 'NODE_ENV' is missing in type '{}'` at `packages/litt-cli/src/lib/mcp/client.ts:100` | CI mirror step `tsc-noemit` exit 2 | `const cleaned = {} as NodeJS.ProcessEnv` — same loop, same behaviour |
| 2 | Termux harness group 13 could never pass: the cockpit exited with *"requires an interactive terminal (TTY)"* | Phone run | Backgrounded jobs get `/dev/null` on stdin under bash; the binary now stays in the PTY foreground and a watcher subshell performs the keyboard-style resize |
| 3 | Group 13 unverifiable off-checkout | Phone run | `LITT_EXPECT_SHA` compares doctor-vs-declared; never a relaxed check |
| 4 | Group 14 passed on **stale evidence** (build `58f35b03` accepted while testing another build) | Reading the record before trusting 14/14 | Evidence must name the build under test, otherwise SKIP |
| 5 | Lane map drift (`QUICK`) in three mirrors; a unit test probed the host's real bridge port | `qualify.mjs` unit step | Mirrors follow the measured fast lane (`litt-opencode:8k`); the provision test injects its own `401` |
| 6 | Summary line hardcoded `12/12` | Reading the harness | Reports `$GROUP_PASSED/$GROUPS_TOTAL` |
| 7 | `terminal-server` `preview-manager.test.ts` failed on `EBUSY: rmdir …\preview-reuse-*` under parallel load | Local CI mirror | The Windows temp-dir teardown raced the preview child it had just stopped. `afterEach` now retries `rmSync` on `EBUSY`/`EPERM`/`ENOTEMPTY` (20 × 50 ms) before surfacing a real failure |
| 8 | `tests/preview-static-token-browser.test.ts` failed with `Hook timed out in 10000ms` | Local CI mirror | The failing hook was the **`afterAll`**, which had no timeout argument and therefore inherited Vitest's 10 s default while closing Chromium and the fixture server. It now has an explicit 30 s bound |
| 9 | The phone's PC-mode routing pinned `litt-coder:8k` (experimental) as the *default* | `doctor` reported `Model: litt-coder:8k (environment)` | PC-mode default is `ollama:litt-builder:8k`, expressed as a default (`: "${LITT_MODEL:=…}"`) so an explicit coding-model pin still wins |

## 4. Local CI qualification

Mirror of the blocking steps in `.github/workflows/build.yml`. The final run was made
against the frozen tree (`fd449044e`, docs-only on top of `5dddc3b80`); one log per
step under `C:\LiTT\Diagnostics\ci-final-20261208\`, and **every step exited 0**.
The earlier phase-2 logs remain under `ci-local-20261208\`.

| Step | Exit | Notes |
|---|---|---|
| `@litt/models` build | 0 | |
| `@litt/agent-core` build | 0 | |
| `@litlabs1/litt-cli` build | 0 | rebuilt at `5dddc3b8` (`dist/.build-meta.json`) |
| `litt-cli` suite | 0 | **3917 passed, 6 skipped, 0 failed** (222 files) |
| `npx tsc --noEmit` | 0 | clean on `c4f7a6740` and again on `5dddc3b80` |
| `pnpm lint` | 0 | 0 errors, 1169 pre-existing warnings |
| `terminal-server` build | 0 | |
| `terminal-server` suite | 0 | **1038/1038** on rerun |
| J2b hue gate | 0 | |
| `litt-shell` typecheck / test / build | 0 / 0 / 0 | |
| root `pnpm test` | 0 | **11 987 passed, 89 skipped, 0 failed** (588 s) — the 35 Docker/Postgres tests now execute instead of skipping |
| production `pnpm build` | 0 | 72 s |
| secret scan | 0 | same nine patterns and excludes as CI; no hits |

### Docker / PostgreSQL suites (previously blocked)

Docker Desktop was started locally (engine 29.5.3); the pre-installed `postgres:17`
image was used. Nothing was pulled, no database was migrated, and no container was
left behind.

| Suite | Tests | Result |
|---|---|---|
| `tests/action-runtime-sql.integration.test.ts` | 24 | PASS |
| `tests/global-litt-schema.integration.test.ts` | 3 | PASS |
| `tests/studio-projects-idempotency.integration.test.ts` | 8 | PASS |
| `tests/project-check-runs-sql.integration.test.ts` (throwaway Postgres via `ACC09_TEST_DATABASE_URL`) | 5 | PASS |

**40/40.** A container was created for the ACC-09 suite and removed immediately
afterwards; `docker ps -a` is empty.

Suites still gated by an explicit connection string (`tests/billing/billing-rpc-*`,
`tests/premium-agents-phase2.integration.test.ts`) remain skipped by design: they
require a Supabase-shaped database or real paid inference, both out of scope here.

### The two flakes, root-caused

| Flake | Cause | Fix | Evidence |
|---|---|---|---|
| `preview-manager.test.ts` — `EBUSY: rmdir` | Windows keeps the temp directory locked while the just-stopped preview child still holds handles | Bounded retry in `afterEach` | 48/48 in isolation and on rerun |
| `preview-static-token-browser.test.ts` — `Hook timed out in 10000ms` | `afterAll` had no timeout, so closing Chromium inherited the 10 s default | Explicit `30000` ms bound on `afterAll` | 8/8 in isolation (12.6 s total) |

## 5. Re-verification on the final tree

| Check | Result |
|---|---|
| Full CI mirror on the frozen tree | all 14 steps + secret scan exit 0 (`ci-final-20261208\summary.txt`) |
| `npx tsc --noEmit` at `5dddc3b80` | 0 |
| `preview-manager.test.ts` | 48/48 |
| `preview-static-token-browser.test.ts` | 8/8 |
| routing default / explicit override / standalone | `litt-builder:8k` / `litt-coder:16k` preserved / `litt-oc-phone:1.7b-4k` |
| `RevisionHistoryPanel.test.tsx` | 8/8 (unchanged since `c4f7a6740`) |
| bridge-related suites | 35/35 (unchanged since `c4f7a6740`) |

The documentation commit that carries this file changes no code: `git diff --stat
5dddc3b80..HEAD` lists only documentation files.

## 6. Android qualification

The installed phone runtime was **not** replaced. The candidate runs side-by-side
from `~/litt-candidate-run-20261208/` (bundled `dist/` + a bash wrapper + one symlink
to the phone's existing `yoga-layout`; nothing installed). Installed `litt` remains
`0.1.1` at `~/bin/litt`; Nexus V5 untouched.

**Build under test: `5dddc3b8`** (`dist/.build-meta.json`, verified by the harness).
Two runs are archived under `C:\LiTT\Diagnostics\android-20261208\`:

| Run | Result | Evidence |
|---|---|---|
| Before the physical tests | 13/14, 38 passed, 0 failed, 1 skipped | `termux-qualify-evidence-20261208T090226Z.txt` |
| **Final, with owner-confirmed device evidence** | **14/14, 48 passed, 0 failed, 0 skipped** | `termux-qualify-evidence-20261208T094314Z.txt` |

| Group | Result |
|---|---|
| 1 environment | PASS |
| 2 build provenance | PASS — `Build SHA: 5dddc3b8`, matches the declared candidate |
| 3 doctor capabilities | PASS |
| 4 authentication | PASS |
| 5 route inference | PASS — PC inference over Tailscale |
| 6 deterministic calculator | PASS |
| 7 file reading | PASS — deterministic, no model call |
| 8 isolated editing | PASS |
| 9 command execution | PASS — real stdout |
| 10 cancellation | PASS |
| 11 persistent history | PASS |
| 12 cockpit at 40 columns | PASS |
| 13 interactive input + resize | PASS (7) — keys reached the composer, PTY 40×24 → 32×16, input still worked, native scrollback preserved, no crash |
| 14 keyboard + touch (manual) | **PASS (10)** — owner-confirmed on this build |

**14/14 groups, 48 assertions passed, 0 failed, 0 skipped — QUALIFIED on this device.**

Group 14 was closed with a **separate, build-pinned record** for `5dddc3b8`
(`~/litt-android-manual-evidence-5dddc3b8.md`, archived as
`C:\LiTT\Diagnostics\android-20261208\litt-android-manual-evidence-5dddc3b8.md`). The
2026-12-07 record for build `58f35b03` remains in
`~/litt-android-manual-evidence.md` untouched, and applies only to that build. The
harness verified `manual evidence was recorded against this build (5dddc3b8)` and that
the record contains no `FAIL`/`TODO`/`SKIP` entries.

### Connection outage during the phase (resolved)

Between 08:56Z and 08:59Z SSH to the phone stalled at banner exchange while TCP
still accepted. Cause: the device was at load average **16–18** because Devin's
recovery/backup gate (`litt-backup run gitsnap` → `git pack-objects`, two jobs) was
packing repositories. Nothing was killed and no transfer was interrupted; a retry
loop reconnected as soon as the pack finished. Thermal health immediately after:
**35–36 °C, charging, 78 %** (limit 40 °C) — verified before the run and after it.

### Group 14 — what only a human can do

On the phone, run:

```bash
~/litt-candidate-run-20261208/litt-candidate
```

Then record each cycle in `~/litt-android-manual-evidence.md`, starting with these
two lines (the harness parses both):

```text
Build: 5dddc3b8
Device: <phone model>, Termux, node v24.23.0
```

Required entries, each ending in `: PASS`:

```text
Keyboard hide/show cycles: PASS
Focus after cancellation: PASS
Focus after completed response: PASS
Touch selection: PASS
Paste: PASS
Portrait: PASS
Landscape: PASS
```

Then re-run the harness:

```bash
LITT_BIN=$HOME/litt-candidate-run-20261208/litt-candidate \
LITT_EXPECT_SHA=5dddc3b8 bash ~/termux-qualify-candidate.sh
```

Physical steps, in order:

1. **Keyboard hide/show ×3** — open the composer, tap the input so the soft keyboard
   appears, dismiss it with the back gesture, tap again. Repeat three times; the
   composer must stay focused or re-focus on tap and no duplicate prompt bar appears.
2. **Focus after cancellation** — start a request, press `Ctrl+C`; the composer must
   accept typing immediately afterwards.
3. **Focus after a completed response** — let a short prompt finish; type again
   without tapping twice.
4. **Touch selection** — long-press a line of output, drag the selection handles, copy.
5. **Paste** — paste that text into the composer.
6. **Portrait** — rotate to portrait in the cockpit; layout must reflow without
   clipping the composer.
7. **Landscape** — rotate to landscape; same check, then rotate back.

Only after that run reports **14/14 with 0 skipped** is the Android gate closed.

## 7. Model routing

| Task class | Model | Where it is decided |
|---|---|---|
| Default / agent execution (CHAT, BUILD) | `litt-builder:8k` | `packages/litt-cli/src/lib/model-default.ts:25` |
| Mission / tool-execution lane | `litt-tools:4k` | `local-model-resolution.ts:103`, only when installed and context fits |
| Fast lane (casual chat, read synthesis) | `litt-opencode:8k` → `hermes-fast:8k` → `fast:2k` → `fast` → `tools:4k` | `local-model-resolution.ts:402` |
| Any lane needing more than 4K context | 4K models skipped | `selectContextFitModel`, `local-model-resolution.ts:587` |
| Coder models | experimental, opt-in only | — |

**Fixed on the phone** (was the one routing contradiction):

| Item | Value |
|---|---|
| File | `~/.config/litt/ollama-routing.sh` |
| Backup | `~/.config/litt/ollama-routing.sh.bak-20261208T090123Z` |
| PC-mode default | `ollama:litt-builder:8k` (was `ollama:litt-coder:8k`) |
| Explicit override | preserved — `LITT_MODEL=ollama:litt-coder:16k` survives sourcing |
| Standalone default | unchanged (`ollama:litt-oc-phone:1.7b-4k`) |
| Source of truth | `tools/pocket-os/config/litt/ollama-routing.sh` (diffed against the phone before install: only the model-default blocks differed) |

## 8. Studio reconciliation audit

The Oct-30 `acceptance/studio-final-dev` branch is **not** merged; refreshed
`origin/main` already ships newer architecture for the same capabilities.

| Branch-only item | Verdict | Evidence |
|---|---|---|
| `StudioExportButton` | **superseded, not ported** | main wires `downloadProjectExport` into `CommandStudioHeader`, `StudioPreviewPanel` and `StudioProjectFiles` |
| `RevisionHistoryPanel` (+ test) | **genuinely missing, ported** | main only shows the latest run's before/after pair; the full checkpoint list with preview-before-restore existed nowhere, while all three routes it needs already exist |
| `canvas/RevisionHistory` | not applicable | no mount point on main |

The port is additive: new component, new `"history"` member of `InspectorTab`, one
tab entry, one content branch. `RevisionHistoryPanel.test.tsx` passes 8/8.

## 9. Brain Bridge end-to-end (real PC inference, real port)

`tools/brain-bridge/qualify.mjs` — **PASS** (exit 0), evidence
`artifacts/brain-bridge/qualification-2026-12-08T08-53-17-742Z.json`.

| Stage | Result |
|---|---|
| Unit suite (15 files) | PASS (exit 0) |
| Live proof through both auth layers | **18/18** — real `litt-builder:8k`, streaming NDJSON, replay rejection, model allowlist, mutation endpoints 404, path traversal, 413 oversize, single-flight queueing, client cancellation, coexistence with direct local inference |
| `doctor` | **READY (exit 0)** — was previously blocked by the port conflict |
| `cloudflare --verify-only` | owner-gated (no Access application for `brain.litlabs.net`) |

### Port 11435 conflict — resolved

`127.0.0.1:11435` was held by a **stray duplicate** Ollama server, launched by hand as

```text
cmd /c "set OLLAMA_HOST=127.0.0.1:11435&& ...\ollama.exe serve"   (PID 14624)
```

It was not a service (no Windows service entry, no supervisor), and it answered
`GET /api/tags` with **200 and no credentials** — an unauthenticated local path on the
port the hardened bridge must own. That one process was stopped. The real Ollama
instance (PID 16052, `OLLAMA_HOST=127.0.0.1:11434`) was never touched and still
answers `200`.

Exposure after the change:

| Listener | Scope | Note |
|---|---|---|
| `127.0.0.1:11434` | loopback | Ollama, unchanged |
| `100.107.123.73:11434` | Tailscale (`tailscaled`) | the phone's inference route; tailnet-only, not public |
| `127.0.0.1:11435` | loopback, only while the bridge runs | bridge refuses non-loopback bind (`loadConfig`) and fails closed without its two auth layers |

The bridge proof now runs on its real port; `doctor` reports READY because the port
belongs to the bridge, and nothing answers there when the bridge is stopped.

## 10. Gates before promotion

1. ~~Physical Android keyboard/touch evidence for `5dddc3b8`~~ — **CLOSED** (§6).
2. Cloudflare Access provisioning for the bridge (owner-gated; not required for
   promotion of the CLI/Studio candidate).
3. Promotion itself: merge `5dddc3b80` into the canonical branch and push — only
   after the owner approves.

## 11. Rollback

Everything is local and reversible; no step needs `--force` or `reset --hard`. Full
detail is in `docs/canonical-reconciliation-rollback-2026-12-08.md`.

```bash
# (a) Discard the candidate entirely — never promoted
cd /c/LiTT/Canonical-2026
git worktree remove "C:/LiTT/Worktrees/canonical-reconcile-20261208"
git branch -D integration/canonical-reconcile-20261208

# (b) Keep the candidate, undo this phase only (newest first)
cd /c/LiTT/Worktrees/canonical-reconcile-20261208
git revert <this-docs-commit>
git revert 5dddc3b80
git revert 7912ac1dc
git revert c4f7a6740

# (c) Undo a phase-1 merge
git revert -m 1 6eef6c10d
git revert -m 1 027580a34
git revert -m 1 747796f75

# (d) Canonical branch pointer, if a later phase ever promotes it
git branch -f agent/cli-qualification-record-20261207 6e92dcec8   # local only
```

Phone side-by-side artifacts (safe to delete; they are not an installation):

```bash
ssh litt-phone 'rm -rf ~/litt-candidate-run-20261208 ~/termux-qualify-candidate.sh ~/run-final-qualify.sh'
```

## 12. Evidence index

| Claim | Artifact |
|---|---|
| Local CI steps | `C:\LiTT\Diagnostics\ci-local-20261208\*.log` |
| CLI build at final SHA | `C:\LiTT\Diagnostics\cli-build-5dddc3b80.log` |
| Android run at `5dddc3b8` | `C:\LiTT\Diagnostics\android-20261208\termux-qualify-evidence-20261208T090226Z.txt{,.doctor,.interactive,.cockpit,.paths,.whoami}` |
| Android run log | `C:\LiTT\Diagnostics\android-20261208\qualify-5dddc3b80.log` |
| SSH outage / recovery | `C:\LiTT\Diagnostics\android-20261208\ssh-recover.log` |
| **Final Android run (14/14)** | `C:\LiTT\Diagnostics\android-20261208\termux-qualify-evidence-20261208T094314Z.txt{,.doctor,.interactive,.cockpit,.paths,.whoami}` |
| Final Android run log | `C:\LiTT\Diagnostics\android-20261208\qualify-final-5dddc3b8.log` |
| Owner-confirmed physical record | `C:\LiTT\Diagnostics\android-20261208\litt-android-manual-evidence-5dddc3b8.md` |
| Earlier Android runs (`44b65b52`, `5dddc3b8` pre-physical) | `…\termux-qualify-evidence-20261208T081457Z.txt*`, `…T090226Z.txt*` |
| Brain Bridge | `artifacts/brain-bridge/qualification-2026-12-08T08-53-17-742Z.json` |
| Bridge pre-fix run | `artifacts/brain-bridge/qualification-2026-12-08T08-16-25-337Z.json` |
| Repetition evidence | `C:\LiTT\Diagnostics\reps-candidate.log` (10/10, median 57 458 ms) |
| Freeze manifest | `C:\LiTT\Diagnostics\freeze-manifest-5dddc3b80.txt` |
| Final full CI | `C:\LiTT\Diagnostics\ci-final-20261208\` (`summary.txt`, one log per step) |

## 13. Freeze, provenance, and GO/NO-GO

### Frozen reference

| Item | Value |
|---|---|
| Frozen code SHA | `5dddc3b809af4cea135e5a16838fd74394e3d73e` |
| Annotated tag | `candidate-5dddc3b80-20261208` |
| Commit tree | `a6bcd6a9eb7f01d8b30f3c98946c5f75e6a41739` |
| Documentation tip | the commit carrying this file (docs only) |
| Source delta from the frozen SHA | none — `git diff --stat 5dddc3b80..HEAD -- ':!docs' ':!.devin'` is empty |
| `origin/main` at freeze | `8e796b5cc…` (84 commits ahead); now `05231e762` after promotion |
| Canonical worktree | `6e92dcec8…`, tracked tree clean |
| Manifest | `C:\LiTT\Diagnostics\freeze-manifest-5dddc3b80.txt` |

### Provenance: the documentation commit changes no code

The CLI was built at the frozen SHA and again at the documentation tip. The bundled
entry is **byte-identical** across both builds:

```text
dist/index.js sha256  51388dddddec108506bbc8e4a80f51d4c10bce834f02f543b0de9db2b11c8c0a
                      (identical before and after the docs-only commit)
```

Only the stamped `sourceSha` inside `dist/.build-meta.json` differs, because the build
step records `git rev-parse HEAD`. The phone's bundle remains stamped `5dddc3b8`.
`git fsck` exits 0; its dangling blobs predate this phase (tag/branch history).

### Suites deliberately not run

| Suite | Gate | Why it was not run | How to run when authorized |
|---|---|---|---|
| `tests/billing/billing-rpc-privileges.test.ts` | `SUPABASE_DB_URL` / `DATABASE_URL` | Needs a Supabase-shaped database: `service_role` with `BYPASSRLS`, `auth.uid()`, and the SECURITY DEFINER RPCs. A plain `postgres:17` cannot represent those privileges, so a green result there would be misleading. | Point the variable at a disposable Supabase stack (or staging replica) and run `pnpm exec vitest run tests/billing/billing-rpc-privileges.test.ts`. |
| `tests/billing/billing-rpc-concurrency.test.ts` | same | Same requirement — it races separate connections against the same RPCs. | Same as above. |
| `tests/billing/billing-reconciliation-refund.test.ts` | same | Same requirement — refund idempotency depends on the real RPCs and constraints. | Same as above. |
| `tests/premium-agents-phase2.integration.test.ts` | `INTEGRATION_TEST=1` | Requires **real paid inference**; excluded by the no-paid-services constraint. | `INTEGRATION_TEST=1 pnpm exec vitest run tests/premium-agents-phase2.integration.test.ts` with provider keys, only if paid calls are approved. |
| `tests/growth-engine-smoke.test.ts` | excluded in `vitest.config.ts`; `test:integration` | Needs live Supabase **and** OpenRouter (paid). | `pnpm test:integration` with real credentials. |
| `tests/terminal-server-smoke.test.ts` | excluded in `vitest.config.ts` | Needs a built terminal server plus the platform-specific `node-pty` binary; it is a prepared-environment smoke test. | Build the terminal server, then run the file directly. |
| `tests/preview-static-browser.test.ts` | excluded in `vitest.config.ts` | Separate real-Chromium fixture; the token-scoped variant (`preview-static-token-browser.test.ts`) **does** run in-suite and passes 8/8. | `pnpm exec vitest run tests/preview-static-browser.test.ts`. |

These are skips by design, not failures: the root suite reports them as skipped
(89 total), never as failed.

### Cloudflare Access — outstanding, owner-gated

`node tools/brain-bridge/cloudflare/provision.mjs --verify-only` reports exactly one
blocking item:

```text
fail  access_app: no Access application for brain.litlabs.net
      - Create the Access application for brain.litlabs.net
```

| Piece | State |
|---|---|
| Dedicated `litt-brain` tunnel + ingress to `127.0.0.1:11435` | provisioned |
| Local security proxy (two auth layers, loopback-only, fail-closed) | implemented and proven (18/18) |
| Access application for `brain.litlabs.net` | **missing** |
| Access service token + policy, and the matching credentials in n8n | **missing** |

This does not block promotion of the CLI/Studio candidate; it blocks only the remote
n8n → bridge path, which stays closed until the Access application exists.

### Non-interference with Devin's recovery operations

No phone process was stopped, signalled or reconfigured at any point in this phase.
The 08:56Z–08:59Z SSH stall was **waited out** while `litt-backup run gitsnap` packed
repositories at load 16–18; the harness was then delayed until the pack finished
(`C:\LiTT\Diagnostics\android-20261208\ssh-recover.log`). The phone's backup scheduler
is still supervising (`litt-backup-sched supervise`, `litt-backup health`), and the
device read 29 °C at the last check. The only process stopped anywhere in this phase
was the PC-side duplicate `ollama serve` squatting on port 11435 (§9).

### GO / NO-GO

**GO.** Every technical gate is met; promotion waits only on owner authorization:

| Condition | State |
|---|---|
| Full CI on the frozen tree | **met** — 14 steps + secret scan, all exit 0 |
| Root suite | **met** — 11 987 passed, 89 skipped, 0 failed |
| Docker/Postgres suites | **met** — 40/40 |
| Brain Bridge on its real port | **met** — 18/18, doctor READY |
| Routing default corrected, overrides preserved | **met** |
| Provenance frozen and reproducible | **met** |
| **Physical Android keyboard/touch evidence for `5dddc3b8`** | **MET** — 14/14, 0 skipped, owner-confirmed and build-bound |
| Owner authorization to merge/push | **GRANTED** — merged as `05231e762` via PR #1253 |

The candidate is **GO**, promoted, and verified. Runtime installation and production
release remain separate, unauthorized actions (`docs/runtime-install-plan-05231e762-2026-12-08.md`).
