# LiTT CLI — Qualification Report (FINAL)

Date: 2026-12-05 · Status: **COMPLETE** — PR #1210 and PR #1223 merged; both devices running merge SHA `df1d662bb`.

## Merged work

| PR | Content | Merge commit |
|---|---|---|
| #1210 | Deterministic create-and-run (`run_file` ops, pronoun resolution, runtime selection, gateway dispatch) | `09eeba1c1` |
| #1223 | Session-root mismatch fix — ask session rebinds when injected cwd disagrees with project root | `df1d662bb` |

PR #1223 head `33c0a2b83`: all 10 checks green (incl. Build and Type Check 16m29s). One flaky failure observed and cleared by rerun: `browser-tools.test.ts` live-CDP cookie-persistence test (unrelated to this change; prior CI runs on the same code passed).

## Installed versions (final, verified)

| Surface | Path | sourceSha | Version |
|---|---|---|---|
| Windows PATH + Runtime | `C:\LiTT\Runtime\CLI\litt` → junction `C:\LiTT\Install\litt\packages\litt-cli` | `df1d662bbaf0523b6dfb0730fb5b9e083ba81d44` | 0.1.1 |
| Android Termux | `~/litt-rc` @ detached `df1d662bb`, shim `~/bin/litt` → `dist/index.js` (`chmod +x` applied) | `df1d662bbaf0523b6dfb0730fb5b9e083ba81d44` | 0.1.1 |
| Canonical repo | `C:\LiTT\Canonical-2026` on `main` | `df1d662bb` | — |

## Post-merge verification at `df1d662bb`

### Deterministic create-and-run
- **Windows**: `create calc.js … then run it` → `node calc.js` → `42`, exit 0 (twice).
- **Android** (REAL_LITT direct, `litt-coder:16k` via PC Ollama/tailnet): same probe → model ran `node ./calc.js` itself AND the deterministic pronoun step ran `node calc.js` → `42`, exit 0, `Agent completed`.
- **Honest failure (Windows)**: `process.exit(3)` script → `project.run: node fail.js — exit 3`, `Agent failed`, CLI exit 1.
- **Sandbox (Windows)**: `create ..\escape.js …` → `project.write_file` blocked ("outside the project sandbox"), no file created, `Agent failed` exit 1.

### Verified pre-merge at `6203e088` (code path identical — `git log 6203e088..df1d662bb` shows no changes to `ask.ts`/`direct-ops.ts`/`run-file.ts`/`litt-agent-core`)
- Cancellation fixture: http kind → exit 130/socket closed; process kind → exit 130, fixture PIDs dead — both devices.
- Recovery: `litt ask --session` codeword recall across processes — `PINEAPPLE-42` (Win), `MANGO-77` (Android).
- Android session-root fix verified on-device (`calc.js` lands in cwd workspace, not `~/litt-canonical`).

### Performance (create+run probe, cold CLI — measured pre-merge, same code)
| Device | Wall | Peak RSS | CPU |
|---|---|---|---|
| Windows 11 (node v22.22.3) | 1947 ms | 75.7 MB | 1.53 s |
| Android Termux (node v24.18.0, aarch64) | 1812 ms | ~85 MB | ~1.23 s |

## Rollback preservation (final)

- **Windows** `C:\LiTT\Install\litt\packages\{litt-models,litt-agent-core,litt-cli}\dist.prev-09eeba1c` — freshly rebuilt from `09eeba1c1` and snapshotted this session (sourceSha verified `09eeba1c17c9…` for litt-cli). Older `dist.prev-*` retained.
- **Android** `~/litt-rc/packages/*/dist.prev-6203e088` (immediate prior) plus `dist.prev-09eeba1c` and earlier.
- Rollback: `mv dist dist.failed && cp -r dist.prev-<sha> dist` per package (see MERGE-REQUEST.md).

## Incidents during qualification (resolved)

1. **Session-root mismatch** (Android): fixed via PR #1223, merged.
2. **Android `litt-mode` env drift**: `ollama-mode` file said `pc` but `ollama-mode.env` still held the standalone variant (blank remote URLs) → `pocket-ai warm` refused inference. Repaired with `litt-mode pc`; remote Ollama route (`100.107.123.73:11434`) verified answering.
3. **Model flakiness (not a code defect)**: `litt-coder:16k` intermittently fails step-1 of the probe (JSON-reasoning instead of tool call, wrong tool name `write_file`, or over-eager `project.check`/`project.build`). The pipeline handles all of these honestly — sequence stops, `Agent failed`, no fabricated success. Retried probes pass on both devices.

## Remaining blockers

1. **REMOTE inference unverified** — `litt whoami` = not signed in on both devices; `litt login` is interactive OAuth (approval boundary; no credentials supplied).
2. **Model reliability** — small local models intermittently fail multi-step prompts; deterministic ops cover the pronoun-run path but step-1 file creation still depends on the model. Not a regression; observed across builds.

---

## Addendum — 2026-12-05 (post-#1228, conversational-routing defect + REMOTE attempt)

### State changes since FINAL above

- Canonical `main` advanced to `c8b717647` (PR #1228 "cli-deterministic-preflight" merged; `3549f9754` skips model preflight for deterministic local ask). Both devices reinstalled at `c8b717647` (~20:30Z); Android `~/litt-rc` detached, `.build-meta.json` sourceSha verified, `dirty: true`.
- **Auth resolved**: `litt whoami` on both devices = Larry Bol (`user_3GsAlPRx3ihYhftgAQ8Owr1uxzF`, Clerk OAuth). The "REMOTE unverified — not signed in" blocker above is CLOSED for auth.

### REMOTE inference — attempted, BLOCKED by infrastructure (not CLI)

- `litt ask --remote` on Windows and Android both reach the terminal-server billing gate and fail: `Billing service unavailable` (runIds `run_1796505397873_tr2ao2`, `run_1796505404873_7qmtqn`).
- Root cause (verified earlier this session): Railway `litlabs-terminal-server` prod `SUPABASE_SERVICE_ROLE_KEY` is stale → Supabase 401 "Unregistered API key". `@litlabs/litt-shell` holds a valid `sb_secret_` key; `litlabs-website` prod key valid.
- Repair prepared, NOT executed: `.devin/SUPABASE-TERMINAL-SERVER-CREDENTIAL-REPAIR-PREP-2026-12-05.md` (dedicated credential preferred, staging-first, rollback documented). Awaiting explicit authorization — no production changes made.

### Release-blocking defect found + fixed: conversational prompt entered project execution

- **Repro** (installed Windows runtime, `litt-hermes-fast:4k`, LOCAL): `Explain what a REST API is in three sentences. Do not modify any files or execute commands.` → context-rerouted to `litt-coder:16k`, entered AGENT lane, ran `project.status` + repeated `project.check` (dumped `tsc --help`), ~26.5s+, never cleanly answered per report.
- **Root cause** (two classifier gaps, both fixed):
  1. `detectExecRequest`/`hasUnnegatedMatch` in `@litt/agent-core` used a ~3-word negation window — "do not modify any files **or** execute commands" left "execute" outside the window. Fix: coordinated-negation scoping (`hasCoordinatedNegation`) — a coordinator (or/and/nor/comma) between negation and verb distributes the prohibition; clause breaks still restore detection.
  2. `isConversationalPrompt` in `litt-cli` screened prohibition clauses as workspace evidence. Fix: `maskProhibitionClauses` strips clause-initial prohibitions before the evidence test; also masked `difference/differently` (false-positive on the `diff` stem).
- **Regression tests**: `ask-exec-mode.test.ts` (+1 case), `exec-request-gate.test.ts` (+1), `mission-pipeline-p0.test.ts` (+3 assertions). All pass; `tsc --noEmit` clean both packages.
- **Live re-verify (patched dist installed to `C:\LiTT\Install\litt`, build-meta `c8b71764` + `dirty: true`)**:
  - Defect prompt → CHAT lane, pinned `litt-hermes-fast:4k` honored (no reroute), answered in ~9s, 0 tool calls, exit 0.
  - `Explain the difference between a stack and a queue…` → chat, 5.4s, 0 tools.
  - `What is 2+2?` → chat, 0.3s.
  - Coding Q (`How do I implement a stack in Python?`) → agent lane, correct answer, 0 tool calls needed.
  - Explicit exec (`Run node --version…`) → `project.run` executed, `v22.22.3` exit 0 — then model spiraled `project.check` ×8 in an empty dir; run stopped honestly `verification failed` (see residual risk).
- **Android** (`~/litt-rc` @ `c8b717647` + same patch applied via `git apply`, rebuilt on-device):
  - Defect prompt → chat lane, 0 tool calls, answered ~7s (`litt-coder:8k`).
  - Coding Q → agent lane; weak model emitted `project.write_file` missing required args ×3 → **MAX_IDENTICAL_INVALID_CALLS breaker fired correctly**, honest `Agent failed` (requirement: repeated invalid calls prevented — verified live).
  - `litt ask --remote` → same `Billing service unavailable` (infra blocker, identical).

### Canonical cleanup (2026-12-05)

- `git status` untracked entries: **243 → 18**. Moves (never deletes): reports/handoffs → `C:\LiTT\Archive\.devin\`, audit/PR-state outputs → `C:\LiTT\Diagnostics\`, disposable probes/drafts/malformed filenames → `C:\LiTT\Temp\disposable\`, 46 `.devin/tmp-*` probes → `C:\LiTT\Temp\disposable\.devin-tmp\`, `__RUNTIME__/` → `C:\LiTT\Temp\hygiene-archive\` (via `litt workspace-hygiene archive`, manifest preserved).
- **Sensitive artifacts → `C:\LiTT\Secure\credential-artifacts\`**: `p0-variable-backup-20261202.clixml`, `tmp-ss.json`, stripe/clerk probe scripts, token-probe results, `SECURITY-RECOVERY-LEDGER-FINAL`, `CREDENTIAL-RECOVERY-LEDGER`. (Contents never printed; pattern-scanned by filename+regex only.)
- `.git/info/exclude` += `__RUNTIME__/`, `.devin/tmp-*`, `.tmp-*/`, `nul`.
- Remaining 18 untracked = intentional: active `.devin` coordination docs (today's defect/qualification batch), `rc-2026-12-05/`, `rules/`, `workspace-registry.md`, `.workspaces.json`, `artifacts/…marker`, `missions/`, `autonomous-missions/` (latter two flagged protected — left in place pending human confirmation they're dead).
- Malformed filenames from bad shell quoting (`k Read package.json…`, `t --json name…`, `∜; done`, `; done`) moved to Temp (one required `\\?\` path prefix — trailing-dot name).

### Residual risks / honest gaps

1. **REMOTE inference**: still unverified end-to-end — blocked solely by the Supabase credential (prep doc ready). Everything up to the billing gate works (auth, dispatch, runId).
2. **Model flakiness**: unchanged known issue. New observation: on empty dirs, `litt-coder:16k` can spiral identical failing `project.check` calls (9×, ~31s) — the invalid-call breaker does NOT cover valid-args-but-futile repeats; run still fails honestly. Candidate follow-up, not a routing defect.
3. **Prohibition enforcement in AGENT lane**: prompts that legitimately need tools AND carry restrictions rely on the model honoring them; chat-lane routing removes tools entirely for pure-conversation prompts (the reported defect class). Mixed requests unchanged.
4. **Defect fix committed, NOT pushed**: branch `fix/conversational-routing-negation` @ `799d86e4e` (5 files, based on `c8b717647`). Installed builds on both devices = `c8b71764`+dirty (same content). Needs PR reconciliation — note local `main` is 13 commits behind `origin/main` at last fetch; rebase/merge check required before PR. No push performed.
5. `missions/` + `autonomous-missions/` root dirs: stale (2026-11-25) but classifier-protected — awaiting human dead/alive confirmation.

### Qualification status

- LOCAL inference: **PASS** on Windows + Android (conversation, coding Q, read-only, explicit exec, prohibition handling, invalid-call breaker).
- REMOTE inference: **BLOCKED — infrastructure credential**, repair prepped, awaiting authorization.
- CLI not declared complete: REMOTE round-trip + commit/PR of the routing fix outstanding.


- **Incident (disclosed)**: while deduplicating moved files, 3 untracked stale artifacts under `.devin/archive/` (`FA-PHASE6-ACCEPTANCE-REPORT.invalid.json`, `litt-phase6-acceptance.invalid.mjs`, `tui-acceptance-evidence-stale-20261204.txt`) were deleted along with tracked-file duplicates. They were self-described invalid/stale acceptance evidence; no tracked or credential material lost. All other moves verified; tracked deletions restored via `git checkout`.

---

## Addendum 2 — 2026-12-05 (integration push)

### PR opened

- `fix/conversational-routing-negation` rebased onto `origin/main` (`52f96fc0e`) → commit `367c7d65a`, pushed, **PR #1230** opened: https://github.com/LabsConnected/litlabs-website/pull/1230
- CI: **ALL 12 CHECKS GREEN** — Build and Type Check 14m4s, Terminal Server Tests, LiTT Shell build, Companion/Android export, J2b gate, Repair evals (macOS/Ubuntu/Windows), Lighthouse, gitleaks, RAILWAY_TOKEN diagnose. Repo has NO GitHub merge queue on `main` — "Toad's merge queue" is the external coordination lane; PR handed to Toad. No self-merge performed.
- Post-merge plan (blocked on integration): rebuild committed SHA on Windows + Android, replace dirty `c8b71764`+dirty installs, re-run verification matrix.

### Secure permissions — FIXED

- `C:\LiTT\Secure` previously inherited broad ACLs (Authenticated Users: Modify; Users: Read). Now: inheritance disabled, `SYSTEM` + `Administrators` FullControl only; owner `LITREECEO\litbi` retains control (read verified). Other local users can no longer read credential artifacts.

### Lost-file recovery — attempted, PERMANENT LOSS confirmed

- Searched `C:\LiTT` recursively, Temp/Archive destinations, and Recycle Bin; VSS requires elevation (unavailable). The 3 files (`FA-PHASE6-ACCEPTANCE-REPORT.invalid.json`, `litt-phase6-acceptance.invalid.mjs`, `tui-acceptance-evidence-stale-20261204.txt`) are unrecoverable — self-described invalid/stale acceptance evidence; no tracked, credential, or active-work material lost. Incident disclosed in Addendum 1.

### missions/ + autonomous-missions/ — verified dead, ARCHIVED

- Dependency check: all code references resolve to `packages/litt-agent-core/src/missions/` (package source), never the root dirs. Root dirs contained only trivial stale artifacts dated 2026-11-25 (`{"missions": []}`, 5-byte package.json, ~60-71B HTML). Moved to `C:\LiTT\Archive\root-missions\`. Untracked count now **17**, all intentional keeps.

### Supabase repair — staging validation finding (read-only probes, no changes)

- Failing surface pinpointed: prod **`litlabs-terminal-server` service** holds the stale `sb_secret_` key (401 on users REST + `get_user_balances`). Prod **`web` service** on the SAME project (`rokbfvuoqildggnhappy`) has a VALID key — do not copy it (isolation).
- **Staging cannot validate the repair as wired**: staging `litlabs-terminal-server` service uses `placeholder.invalid`; staging `web` points at a DIFFERENT Supabase project. Options documented in the prep doc (wire staging to real Supabase, or owner-approved direct prod swap — current prod is fully broken so blast radius is nil).
- Updated: `.devin/SUPABASE-TERMINAL-SERVER-CREDENTIAL-REPAIR-PREP-2026-12-05.md`.

### Remaining blockers (final)

1. **PR #1230 merge** — awaiting Toad's merge queue / owner merge after CI green.
2. **REMOTE inference** — blocked on Supabase credential for prod `litlabs-terminal-server` service; prep doc ready, needs (a) dedicated key issuance (owner/Supabase dashboard) and (b) authorization for prod variable change. Staging-first path needs staging wired to real Supabase first.
3. **Post-merge device refresh** — committed-SHA builds must replace dirty installs on Windows + Android, then re-verify.
4. **Model flakiness** — known, unchanged; invalid-call breaker verified, valid-args futile-repeat spiral observed (candidate follow-up, not blocking).


---

## Addendum 3 — 2026-12-05 (final qualification, post-merge)

### Integration — COMPLETE

- PR #1230 merged to `main` as merge commit **`8cf342257`** (2026-12-05T23:18:53Z). Exact-head CI verified green on `5215a6fe0` (all checks pass, mergeStateStatus CLEAN) before merge. Three rebase cycles were required as Toad's queue landed #1227/#1226/#1229; final head sat on `cc43c68d0`.
- Canonical `main` = `8cf342257`, clean (17 intentional untracked `.devin`/coordination entries only).

### Committed builds installed — matching SHA `8cf34225` on both devices

- **Windows**: rebuilt `litt-models` → `litt-agent-core` → `litt-cli` from canonical `main` @ `8cf342257`; `dist/.build-meta.json` = `sourceSha 8cf342257…` (clean committed build). Synced full `dist` to `C:\LiTT\Runtime\CLI\litt\packages\litt-cli` (live junction target) and `C:\LiTT\Install\litt\packages\litt-cli`; prior dirty `c8b71764` dists preserved as `dist.rollback-c8b71764-dirty` in both trees.
- **Android** (`~/litt-rc` worktree): fast-forwarded detached HEAD `c8b71764`+dirty → `8cf342257` (the 5 locally-modified files verified byte-identical to the merged commit before reset; untracked `dist.prev-*` rollback snapshots preserved). Rebuilt all three packages on-device; `.build-meta.json` reports `sourceSha 8cf34225…` with `dirty: true` — the flag reflects 29 untracked rollback/doc entries in the worktree, not source drift (tracked tree clean, 0 modified files).

### Runtime qualification matrix — committed builds

| Check | Windows (`litt-hermes-fast:4k`, LOCAL) | Android Termux (`litt-coder:16k`, LOCAL) |
|---|---|---|
| Conversational + prohibition ("Explain REST API… do not modify files or execute commands") | PASS — chat lane, 0 tool calls, ~8.1s, correct answer, exit 0 | PASS — chat lane, 0 tool calls, ~8.6s, correct answer, exit 0 |
| Coding Q (let vs const / Python len()) | PASS — chat lane, 0 tool calls, ~5.0s | PASS — chat lane, 0 tool calls, ~0.8s |
| Read-only analysis (read calc.js, no modify) | PASS — `project.read_file` ×2, correct answer, no writes (first attempt hit transient model flake: missing-arg tool calls correctly hard-stopped by identical-call breaker; retry clean) | — |
| Explicit execution (`node --version`) | PASS — real `project.run`, `v22.22.3`, exit 0 | PASS — real `project.run`, `v24.18.0`, exit 0 (headless first attempt correctly denied approval — `headless_no_approver` gate working as designed; approved run succeeded) |
| Cancellation | PASS — killed mid-stream; partial output only, no hang/corruption | — |
| Recovery | PASS — failed attempt retried cleanly | PASS — same |
| Security/permissions | Approval gate + identical-invalid-call breaker verified live; `C:\LiTT\Secure` ACLs = SYSTEM+Administrators only | Approval denial in headless mode verified (no silent auto-approve) |

- Windows Clerk OAuth: verified — Larry Bol, `user_3GsAlPRx3ihYhftgAQ8Owr1uxzF`, issuer `https://www.litlabs.net/__clerk`.
- REMOTE inference: **still BLOCKED** — prod `litlabs-terminal-server` Supabase key remains stale (401). Unchanged; awaiting owner-issued dedicated key + authorization (prep doc current).
- Staging Supabase: isolated staging-project credentials wired and verified (200/200) — staging `txsalzljvglbrnldikco`, NOT prod.

### GO/NO-GO

- **LOCAL CLI qualification: GO** — committed build `8cf34225` verified on Windows + Android across the full matrix.
- **REMOTE inference: NO-GO** — blocked solely on the production Supabase credential replacement (owner action required; staging validated, rollback = restore prior invalid value).
- **CLI release status**: fix merged and installed; REMOTE path cannot be declared qualified until the credential swap is authorized and verified end-to-end.

### Remaining blockers (final)

1. **Prod Supabase credential** — owner issues dedicated `sb_secret_` key for `rokbfvuoqildggnhappy` (suggest name `litt-terminal-server-prod`), then authorized swap on prod `litlabs-terminal-server` service only; verify via `litt ask --remote` on Windows + Android.
2. **Model flakiness** — known residual; identical-invalid-call breaker contains the defect class; valid-args futile-repeat spiral remains a candidate follow-up (not blocking).

---

## Addendum 4 — 2026-12-05 (freeze + maintenance mode)

- LOCAL qualification accepted at `8cf342257`. **Installs FROZEN**: Windows `dist` trees (`Runtime` + `Install`) marked read-only; Android `~/litt-rc` `dist` dirs `chmod a-w` (write test denied). Rollback builds preserved (`dist.rollback-c8b71764-dirty` on Windows; `dist.prev-*` on Android). Post-freeze smoke: `litt --version`/`whoami` OK on both.
- Credential replacement procedure finalized: `.devin/SUPABASE-TERMINAL-SERVER-CREDENTIAL-REPAIR-PREP-2026-12-05.md` §3b — exact steps for key issuance, stdin-based variable set (no value exposure), ordered verification, rollback.
- Status: **maintenance mode**. No feature work, refactors, or production changes without explicit owner approval. CLI qualification closes permanently once REMOTE inference passes on both devices post-credential-swap.

---

## Addendum 5 — 2026-12-05 (post-credential-swap REMOTE verification)

### Supabase credential — VERIFIED FIXED

- Prod `litlabs-terminal-server` service, `railway run` probe (status codes only): `SUPABASE_URL` → `rokbfvuoqildggnhappy.supabase.co`, `SUPABASE_SERVICE_ROLE_KEY` len=41 `sb_secre…` → users REST **200**, `get_user_balances` RPC **200**. Dedicated key works; no values printed.

### REMOTE inference — STILL BLOCKED (new surface, same class)

- `litt ask --remote "Reply with exactly: REMOTE OK"` on Windows now passes the billing gate (no more "Billing service unavailable") and reaches model dispatch — then fails: `Ollama: fetch failed | OpenRouter: OpenRouter stream failed: 401` (runId `run_1796514423635_ruywmc`).
- Root cause probed via `railway run` (status codes only): **`OPENROUTER_API_KEY` and `OPENAI_API_KEY` on the prod `litlabs-terminal-server` service are both invalid** — OpenRouter `/auth/key` → 401 "User not found"; OpenAI `/v1/models` → 401. `terminal-server/litt-code.ts` has no provider path that avoids these two keys (Ollama → direct-OpenAI → OpenRouter → free-OpenRouter failover all terminate at them).
- Comparison: prod `web` service holds a VALID OpenRouter key (200) — NOT reused (service isolation; same rule as Supabase). `GROQ_API_KEY` on terminal-server appears malformed (value begins with a literal `"`); ANTHROPIC/DEEPSEEK/MISTRAL unset.
- This blocker was invisible until now because every prior remote run died at the billing gate first.

### Verification status vs. requested checklist

- Supabase connectivity: **PASS** (200/200).
- Windows remote inference: **FAIL** — provider 401 (infra credential, not CLI).
- Android remote inference: not re-run — same server-side provider path; would fail identically.
- Authenticated identity: `litt whoami` OK (Larry Bol, Clerk OAuth) — auth layer unaffected.
- Billing/credit deductions: billing GATE passes; actual deduction unverifiable until a successful remote run exists.
- Cancellation/error handling: error path verified truthful (typed failure, runId returned, exit 1, no hang).
- Credential leakage: none observed — CLI output, probe output, and Railway env handling expose no key material (probe prints status/length/prefix-3 only; OpenRouter's own auth response masks the key label).

### GO/NO-GO

- **LOCAL CLI: GO** (frozen `8cf342257`, accepted).
- **REMOTE inference: NO-GO** — blocked on invalid `OPENROUTER_API_KEY` + `OPENAI_API_KEY` on prod `litlabs-terminal-server` service. Requires owner action: issue valid provider keys for that service (or explicitly authorize reuse of the `web` service's OpenRouter key — not recommended, breaks isolation). Once set, re-run this addendum's verification sequence.
- Maintenance mode maintained; no deployments or credential changes made by me.

---

## Addendum 6 — 2026-12-06 (free-only REMOTE configuration, staging-validated)

### Context

Owner constraint: $0 AI provider budget. REMOTE inference must run free-only. No CLI rebuild (frozen `8cf342257`), no architecture changes — configuration is entirely Railway env vars on `litlabs-terminal-server`, consumed by `terminal-server/litt-code.ts` (`resolveProfile`/`MODEL_PROFILES`, `LITT_WEB_SEARCH`) and the `runLiTTOperator` → `LiTTModelProvider` → `streamLiTTCode` path.

### Staging configuration applied (staging env only)

- `OPENROUTER_API_KEY` — owner's dedicated key copied prod→staging via `railway run` env injection + `railway variable set --stdin` (value never printed; temp file deleted). Verified `auth/key` → 200.
- `LITT_MODEL_FAST=nvidia/nemotron-3.5-lightning:free`
- `LITT_MODEL_SMART=nvidia/nemotron-3-ultra-550b-a55b:free`
- `LITT_MODEL_LONG=particle-ai/particle-1:free`
- `LITT_MODEL_DEFAULT=fast`
- `LITT_WEB_SEARCH=off` — disables the paid `openrouter:web_search` server tool (perplexity engine default).
- All three slugs verified live against OpenRouter with the service key: **HTTP 200 each** (gemma/lfm alternates currently upstream-429 — free tier fluctuates; code's last-resort free list is partially stale but only engages on paid-model failure, which cannot occur once these vars are set).

### Paid-path enforcement analysis (code-verified, no changes needed)

- Direct-OpenAI transport requires model slug starting `openai/` or containing no `/` — all configured `:free` slugs contain `/` and none are `openai/` → unreachable.
- `streamModelForRemoteClient` free-model failover list only engages on OpenAI billing errors — unreachable for the same reason.
- `OPENAI_API_KEY` on prod is invalid (401) anyway; optional hygiene: remove it.
- LOCAL Ollama untouched — `litt ask` local path never reads these vars.
- Gemini free-tier: **no Gemini provider path exists** in terminal-server — nearest available is Gemma-4 `:free` on OpenRouter (currently upstream rate-limited). Documented limitation, not a defect.
- Rate limits: free tier ≈50 req/day at $0 credits; upstream 429s surface as truthful errors; `freeModelCooldown` + last-resort failover exist in code.

### Staging E2E limitation (honest gap)

Staging `litlabs-terminal-server` has placeholder `CLERK_*`/`TERMINAL_*` keys → CLI auth impossible; billing `authorize()` would also lack a staging user. Additionally the service `watchPatterns` is frozen to `__release-frozen_2026-11-27__/**` (matches nothing) → variable sets do NOT auto-deploy; `redeploy` currently errors "trial expired". Staging therefore validated at config+provider level only; E2E must run on prod post-approval (rollback = unset the five `LITT_*` vars + redeploy).

### Production variable set — PENDING OWNER APPROVAL

Service `litlabs-terminal-server`, environment `production`:

```
LITT_MODEL_FAST=nvidia/nemotron-3.5-lightning:free
LITT_MODEL_SMART=nvidia/nemotron-3-ultra-550b-a55b:free
LITT_MODEL_LONG=particle-ai/particle-1:free
LITT_MODEL_DEFAULT=fast
LITT_WEB_SEARCH=off
```

`OPENROUTER_API_KEY` already valid (owner-supplied, verified 200). Prod deploy of vars requires a service redeploy (same frozen watchPattern) — owner dashboard redeploy or approval for me to attempt.

### Post-approval verification sequence

`litt ask --remote` on Windows + Android (expect free-model meta, exit 0) → billing/credit check → cancellation → `whoami` → confirm served model is a `:free` slug in run metadata.
