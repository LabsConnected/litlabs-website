# LiTT Architectural Completion Register

Candidate branch: `agent/cli-candidate-20261207` (frozen at `e9fcfee5`) ·
Documentation branch: `agent/cli-qualification-record-20261207` ·
Base stable: `612e5330f` (untouched)
Rule: one item at a time, one verified commit per repair, no competing branches.

Status vocabulary — **pending** (not started) · **implementing** (in progress,
not yet trustworthy) · **tested** (implemented and passing automated checks, not
yet accepted as a user-visible outcome) · **accepted** (implemented, tested and
observed working end to end).

---

## P0 — correctness and truthfulness

| ID | Requirement | Status | Commit / evidence |
|----|-------------|--------|-------------------|
| P0-1 | Windows-native diagnostic capabilities | **accepted** | `651f49476` — `system.services.list`, `system.tasks.list`, `system.processes.list`, `system.network.status` through the shared registry; 6/6 integration tests against this machine |
| P0-2 | PowerShell read-only invocations recognized by the machine lane | **accepted** | `033bd60d0` — `isReadOnlyPowerShellInvocation` + verb allowlist |
| P0-3 | One behaviour across entry points (`litt ask` = cockpit) | **accepted** | `163c7e959` — ask dispatches the same machine lane; live: systeminfo + tasklist exit 0 in 4.2 s; headless mutating request still refused |
| P0-4 | No phantom tools (`project.edit_file`) | **accepted** | `497a9a8cb` — removed from planner and controller |
| P0-5 | Honest `readOnly` metadata (no parallel mutation) | **accepted** | `49733c838` — `project.run/check/test/build` no longer read-only |
| P0-6 | Accurate runtime self-awareness (repository conventions) | **accepted** | `0ee071a2a` — bounded `AGENTS.md`/`LITT.md` into every system prompt |
| P0-7 | MCP client (external tools without new built-ins) | **accepted** | `861a328e3` — stdio JSON-RPC client (`src/lib/mcp/`): initialize, paginated `tools/list`, `tools/call`, bounded timeouts, `AbortSignal` cancellation with `notifications/cancelled`, failure isolation, credential-shaped env stripped from children, non-JSON stdout ignored, stdout capped, stderr bounded tail. Tools register into the existing `ToolRegistry`, so they use the same gateway/approval/evidence path; `litt mcp list|status|call` added. Evidence: 13 tests against a real spawned fixture server (discovery, pagination, invocation, tool error, timeout 391 ms, abort, spawn failure, secret probe, degraded isolation); live `litt mcp list` → fixture/4 tools, `litt mcp call fixture echo` → `echo:live-roundtrip`; `litt ask` registers MCP tools only when configured |
| P0-8 | n8n integration | **blocked (external)** | No new router/gateway written: the Brain Bridge stays where it lives (web app `src/lib/n8n-webhook.ts` + `/api/n8n/*`, `n8n/` workflows). The CLI now reports configuration truth instead of claiming the capability: `doctor` shows `n8n bridge: configured | not configured (missing N8N_WEBHOOK_URL, LITT_N8N_BRIDGE_SECRET)` (`861a328e3`, `runtime-capabilities.ts`, tests assert presence-only with no secret values). Live locally: `not configured (missing N8N_WEBHOOK_URL, LITT_N8N_BRIDGE_SECRET)`. Activating or invoking production workflows needs `N8N_WEBHOOK_URL` + `LITT_N8N_BRIDGE_SECRET` (and n8n-side approval) — not available in this environment, and no production activation was attempted |

## P1 — architecture

| ID | Requirement | Status | Commit / evidence |
|----|-------------|--------|-------------------|
| P1-1 | One authoritative intent router | **pending** | `lib/intent.ts` regex ladder still separate from `machine-lane`, `direct-ops`, `local-fast-lane`, `resolveAskExecMode` |
| P1-3 | One canonical tool-call representation | **implementing** | native `tool_calls` still re-encoded as fenced `tool_call` text; argument-shape normalization repaired (`bfd25327c`) |

## Cross-cutting repairs found by live qualification

| Repair | Status | Commit / evidence |
|--------|--------|-------------------|
| write_file may not truncate a real file to a stub | **accepted** | `a7907d0e8` — `TRUNCATION_REFUSED`; a live run had replaced the 6,329-byte root `package.json` with `beta` |
| Local models' `inputs: []` / `[{...}]` shapes accepted | **accepted** | `bfd25327c` — 4 tests + live runs |
| Repeated *successful* call reported as "invalid call" | **accepted** | `bfd25327c` — duplicate loop now reported honestly |
| Positional argument arrays for no-arg tools and nested argv accepted | **tested** | `c4d2ba2cb` — `packages/litt-agent-core/src/__tests__/arg-normalization.test.ts` — any array → `{}` for a tool that declares no args (`project.build`), `[\"node\",[\"script.js\"]]` maps onto a declared `array` slot; a nested array in a `string` slot is still refused. Live: array-shaped rejections disappeared from real Ollama runs |
| Duplicate-call guard keyed on the normalized call | **accepted** | `c4d2ba2cb` — `recordToolOutcome` stored the RAW argument shape while the pre-dispatch check compared NORMALIZED arguments, so every normalized call looked new: one `[\"node\",\"--version\"]` positional call executed 3×. Keyed canonically now; guard harness 6/6, `qualify-agent-guards.mjs` `positional-argv-array` = 1 execution |
| One file target cannot be rewritten without bound | **accepted** | `c4d2ba2cb` — `MAX_WRITES_PER_PATH = 3`; 4th write refused pre-dispatch (`REWRITE_REFUSED`) and counted toward the repeat hard stop. Test: 6 rewrites → 3 real writes, third content stands |
| An existing file the request never named is never overwritten | **accepted** | `c4d2ba2cb` — `checkFileTargetAuthorization` — authorized only when the target is new, under `.litt/scratch/`, named in the request, already read this run, or already written this run. Test writes a 600-byte manifest from an unrelated request → file byte-identical, `UNAUTHORIZED_TARGET` |
| "then run it" / "run it again" / "run it with node" resolve to the file actually written | **accepted** | `b8db6eeb3` — `run-file.ts` pronoun clauses + `requestedRuntimeForClause`; `ask-sequential-steps` still proves the file a previous step wrote is what runs |
| "create x.js that prints exactly: TEXT, then run it" executes deterministically | **accepted** | `b8db6eeb3` — `direct-ops.ts` literal print payload → real statement + `run_file`. Live (real Ollama, Windows, 2 runs): write + `node scratch/probe.js` exit 0, stdout `QUALIFY_OK`, 713–843 ms, no model call, unrelated files untouched |
| Metadata lookups answered from the tool, not the model | **accepted** | `962c559bc` — single fully-covered reads route through the READ lane + `formatDeterministicReadAnswer`; duplicate-read stop answers from collected evidence instead of "NOT completed". Live before/after: 6.3 s + hallucinated JSON / 8.3 s + false failure → 928–1057 ms, 1 tool call, correct `repro@1.0.0`, 0 model tokens |
| `--yes` (and other flags) after the question no longer corrupt it | **accepted** | `99b937768` — flags parsed anywhere before `--` in both parsers. Before: `litt ask "append hello to notes.md" --yes` carried `--yes` into the question, defeated deterministic routing (12 s model round, approval ignored); after: 509 ms, 0 model calls. `--` still allows literal flag text |
| Append / insert-before / insert-after / replace are deterministic and verified | **accepted** | `99b937768` — `file_append`/`file_insert` ops, read → write → re-read; append must preserve every existing byte, insert must add exactly one line, missing anchor fails without writing. Live (isolated temp workspace, real Ollama available but unused): append 509 ms, insert-after 366 ms, insert-before 406 ms, replace 374 ms; `notes.md` content verified by `cat` each time |
| Multi-file edits and create→edit→read chains | **accepted** | `99b937768` (+ `agent-loop.ts` verb fix) — "create a.txt … then create b.txt …" 424 ms, both files 3 bytes; "create c.txt containing first then append second to c.txt then read c.txt" 464 ms → `first\nsecond`; before the fix the append clause was folded into the write payload (29-byte corrupted file) |
| Local model benchmark (accuracy, latency, tool use) | **tested** | `99b937768` — `scripts/bench-models.mjs`, local Ollama only, never pulls. Repeat 1, 6 installed models: `litt-opencode:8k` best overall (instruction 100 %/1205 ms, correct tool 100 %, reasoning 100 %); `litt-builder:8k` 100 %/6241 ms, tool 100 %; `litt-coder:16k` and `litt-coder:8k` instruction 100 % but tool 0 % (emit a schema blob, no tool choice); `litt-hermes-fast:4k`/`litt-tools:4k` returned empty content. Artifact under `packages/litt-cli/.litt/scratch/model-benchmark-*.json` |

## Live runtime qualification

| Test | Status | Evidence |
|------|--------|----------|
| Repository inspection | **implementing** | `project.status`/`diff`/`branch` all execute and return real data; a duplicate-read stop now answers from evidence (`962c559bc`). Compound inspect+synthesize prompts can still loop on weak local models |
| Scratch file create / read / edit | **accepted (deterministic shapes)** | create, create→run, append, insert-before/after, replace, multi-file, create→append→read all verified end to end (see rows above). Free-form model-driven edits of an existing file remain model-quality dependent |
| Script execution and verification | **accepted (deterministic) / implementing (model lane)** | deterministic create→run prints real stdout (verified `7`); the 11× rewrite loop is bounded (3 writes max, `REWRITE_REFUSED`) and the duplicate guard sees normalized repeats. Model-lane execution of a file it edited itself is still unreliable on `litt-coder:16k` |
| Cockpit approvals / editing / verification (ConPTY) | **tested** | `node scripts/qualify-runtime.mjs files` re-run after these commits: `HARNESS COMPLETE`, approval → `write_file scratch/probe.js` PASS, `Updating · 389 ms`/`417 ms`, `command_result collected` evidence for both 10- and 23-byte writes |
| MCP invocation | **accepted** | `litt mcp call fixture echo '{"text":"live-roundtrip"}'` → real child process, `echo:live-roundtrip`, exit 0 |
| Authentication persistence across transient failures | **verified (existing)** | `npx vitest run src/__tests__/auth.test.ts -t refresh` 9/9; `remote-transport.test.ts` "transient refresh failure → auth_unavailable, credential retained" — network failure during refresh is never `auth_expired`, and `CREDENTIAL_CLEARING_REASONS` excludes `auth_unavailable`, so the stored token survives |
| Provider diagnostics: configured vs active | **accepted** | `861a328e3` — `Provider keys: OpenAI, Groq, OpenRouter (active provider reported below)`; active provider resolved once by `resolveEffectiveProvider` (same resolver as the banner), with remote keys listed as configured but unused under LOCAL |
| Build provenance | **accepted** | Reproducible build from committed HEAD: `dist/.build-meta.json` sourceSha `99b93776`; `doctor` → `Build is fresh (SHA: 99b93776)`; `doctor --paths` → `Launcher state: dev` (expected divergence listed as a note, not a failure) |
| Conversation follow-ups | **pending** | not yet exercised with `--session` |
| Cancellation and recovery | **pending** | cancel path exercised only in unit tests |
| Mission PLAN and PROGRESS rendering | **pending** | plans are produced (2-step plan observed live) but the cockpit PLAN/PROGRESS probes have not been re-run |

---

## Session 2026-12-06 — intelligence and runtime remediation

Branch `agent/cli-remediation-20261206`, linked worktree
`C:/LiTT/Worktrees/cli-remediation-20261206`. Branch base was `f1a0353a3`.
Nothing was installed over the stable install and canonical main was not
touched.

### Commits (oldest → newest)

| SHA | Scope |
|-----|-------|
| `962c559bc` | Deterministic metadata answers + evidence-based answer on a duplicate-read stop (`litt ask` READ lane) |
| `861a328e3` | MCP stdio client + `litt mcp list/status/call`; doctor reports verified runtime capabilities; provider keys vs active provider |
| `f1ef3dd56` | Launcher "dev" state for linked-worktree builds; platform-aware bridge diagnostics |
| `99b937768` | Trailing `--yes`/flags no longer join the question; deterministic append/insert; append/insert action verbs in decomposition; `scripts/bench-models.mjs` |

Tests at `99b937768`: agent-core 1280 pass/0 fail; litt-cli 3848 pass,
6 skipped, 0 fail (221 files). Typecheck (`tsc --noEmit`) clean.

### Live evidence (real Ollama on 127.0.0.1:11434; isolated temp workspace)

| Scenario | Before | After |
|----------|--------|-------|
| "append hello to notes.md" (`--yes`) | 12.4 s, model round, approval denied, file unchanged | 509 ms, 0 model calls, `read → write → read` all ✓, file `seed line\nhello\n` |
| "insert IMPORTANT after the line seed in notes.md" | model round, no write | 366 ms, file `seed line\nIMPORTANT\nhello\n` |
| "in notes.md insert NOTE before the line seed" | — | 406 ms, file `NOTE\nseed line\nIMPORTANT\nhello\n` |
| "replace hello with goodbye in notes.md" | — | 374 ms, `goodbye` last, other lines intact |
| "create a.txt … then create b.txt …" | — | 424 ms, both files present (3 bytes each) |
| "create c.txt containing first then append second to c.txt then read c.txt" | 437 ms, corrupted (`first. append second to c.txt`, append dropped) | 464 ms, `first\nsecond` |
| "create sum.js that prints exactly: 7 then run it with node" | — | 491 ms, real stdout `7` |
| Metadata question ("package name and version") | 6.3 s hallucinated JSON / 8.3 s false failure | 928–1057 ms, correct `repro@1.0.0`, 0 model tokens |
| `litt doctor` provider line | "OpenAI (key set)" while LOCAL served | `Provider keys: …` + one resolved active provider |
| `litt doctor --paths` | `Launcher state: conflict`, `Build SHA … stale` | `Launcher state: dev` (expected note), `Build SHA: 99b93776 fresh` |
| `litt mcp list` / `call` | capability did not exist | fixture server, 4 tools; `echo:live-roundtrip` |
| Cockpit harness (`qualify-runtime.mjs files`) | — | `HARNESS COMPLETE`; approval, updating, command_result evidence |

### Model benchmark (local only, repeat 1, no downloads)

| Model | Instruction | Instr median | Correct tool | Parsable tool | Tool median | Reasoning |
|-------|-------------|--------------|--------------|---------------|-------------|-----------|
| `litt-opencode:8k` | 100 % | 1205 ms | 100 % | 100 % | 2579 ms | 100 % |
| `litt-builder:8k` | 100 % | 6241 ms | 100 % | 100 % | 2642 ms | 100 % |
| `litt-coder:16k` | 100 % | 4209 ms | 0 % | 0 % | 1377 ms | 100 % |
| `litt-coder:8k` | 100 % | 3817 ms | 0 % | 0 % | 1374 ms | 100 % |
| `litt-hermes-fast:4k` | 0 % | 6622 ms | 0 % | 0 % | 3363 ms | 100 % |
| `litt-tools:4k` | 0 % | 2954 ms | 0 % | 0 % | 3341 ms | 0 % |

Interpretation: `litt-opencode:8k` is the fastest *reliable* tool-calling model
measured; `litt-builder:8k` is equally accurate but ~5× slower to first answer;
the `litt-coder` builds do not emit usable tool calls in this harness (they
return a JSON-schema-looking blob naming `project-name`), which matches their
observed unreliability in live edit runs. `litt-hermes-fast:4k` and
`litt-tools:4k` returned empty content for instruction/tool probes. This is
why conversational turns are served by the fast lane but coding/edit work is
not routed to the coder builds without verification.

### Remaining failures / not verified

- **n8n activation and live invocation — blocked on external authorization**
  (`N8N_WEBHOOK_URL`, `LITT_N8N_BRIDGE_SECRET`, n8n-side approval). Contract
  and truth reporting only; nothing production was activated.
- **Android/Termux independent qualification** was not run in this session
  (no Android device attach here). The bridge/doctor diagnostics are now
  platform-aware, but that is code-level only — it is not device evidence.
- **Cockpit P1 display matrix** is partially verified: approvals, editing and
  verification evidence via the ConPTY harness. Planning/progress overlays,
  cancellation, error recovery, markdown rendering, model switching and both
  responsive layouts were not re-probed after these commits.
- **Cancellation in a live model run** was exercised only through unit/abort
  tests (MCP abort included); no interactive SIGINT run was captured.
- **Free-form model-driven edits** (no explicit append/insert/replace shape)
  remain dependent on model quality; a weak local model can still pick the
  wrong path or produce no tool call (failure is reported honestly).
- **`litt-coder:*` tool-use** is poor per the benchmark; routing does not rely
  on it for simple edits because those are deterministic now.

### Rollback

All changes are ordinary commits on the branch; nothing was deployed and the
stable install (`C:\LiTT\Install\litt`) was never modified.

```bash
cd C:/LiTT/Worktrees/cli-remediation-20261206
# revert one repair (creates a new commit, keeps history):
git revert 99b937768
git revert f1ef3dd56
git revert 861a328e3
git revert 962c559bc
# rebuild the worktree dist so provenance matches the new HEAD:
cd packages/litt-agent-core && pnpm build
cd ../litt-cli && pnpm build
# verify: node dist/index.js doctor --paths   (Build SHA must equal git rev-parse HEAD)
```

If a revert conflicts, reset the branch to the pre-session commit
`f1a0353a3` only after confirming no other work depends on these commits;
that is a destructive operation and was not performed here.

---

## Session 2026-12-06 (continued) — routing, reliability, cockpit, Termux

Candidate source SHA: **`9ae9bdeb6`** (build from this commit →
`Build SHA: 9ae9bdeb fresh`). Branch `agent/cli-remediation-20261206`.
**Status: NOT fully qualified — Windows passes, Android has not been run.**

### Model routing (benchmark-driven, no paid fallback)

`FAST_LOCAL_MODEL_PREFERENCE` now leads with `litt-opencode:8k` from the
measured results above; `litt-hermes-fast:4k` (0 % in every probe) is no
longer chosen while a working model is installed, and builder is no longer
claimed as a "fast" model. Explicit pins (`/model`, `LITT_MODEL`,
`LITT_MODEL_<MODE>`, account/prefs) are untouched; complex coding keeps the
resolved larger model; no code path selects a paid provider without a key.

Simple requests do not expand context: greetings and calculator prompts never
reach a model (349 ms / 348 ms measured), metadata reads use one tool call and
zero model tokens, and `"what package is this"` went from **17.5 s + failed
search** to **954 ms, 1 tool call, complete** (`9ae9bdeb6`).

### Coding reliability (isolated temp workspace, real Ollama available)

| Scenario | Result |
|---|---|
| `change the greeting in app.js from Hello to Hi` | 377 ms, deterministic replace, `app.js` now `return "Hi";` (before: model wrote a NEW `src/js/app.js`, exit 0, requested file unchanged — now impossible: post-run target check downgrades that claim to failed) |
| `add a second line to notes.md that says second` | 404 ms, append, `notes.md` = `first line\nsecond\n` (before: created a file named `second line to notes.md`) |
| `create one.txt … then create two.txt …` | 390 ms, both files present |
| `rename greet to sayHello in missing-file.js` | refused in 302 ms before any model call; no file created (before: invented the file + attempted a network fetch) |
| `in app.js rename the function greet to sayHello and update its call` | **FAILED honestly** in 75.7 s on `litt-coder:16k`, rc 1, no changes — free-form multi-line renames remain model-quality dependent |
| `unrelated.json` across all of the above | sha256 unchanged |
| cancellation (SIGINT at 1.5 s) | exit signal SIGINT, 1.5 s, every file byte-identical |
| unrelated-file corruption after a failed run | none observed |

### Cockpit matrix (real ConPTY / real runtime)

| State | Evidence |
|---|---|
| Approvals, editing, verification | `qualify-runtime.mjs files` → `HARNESS COMPLETE`; approval PASS, `Updating · 389/417 ms`, `command_result collected` |
| Error recovery + Esc cancel + view failure | `tui-failure-view-proof.mjs` → **13/13 PASS** (Enter dismisses FailureView, Esc mid-run cancels, `v` shows CANCELLED, recovery prompt completes) |
| Live cancellation (SIGINT, HTTP + process) | `verify-phase1-cancellation.mjs` → both modes exit **130**, 1 model request, both fixture PIDs reaped, 88 ms / 222 ms — **PASS** |
| Scroll / reading | `tui-interactive-proof.mjs` → boot, workspace header, 12 seeded missions, PgUp and repeated PgUp all PASS |
| Submission while scrolled | **FAIL** — the harness times out waiting for the post-scroll turn; reported, not claimed |
| Fast-lane answers in cockpit | `tui-acceptance-proof.mjs` → branch/project/git-clean answers PASS (651–866 ms); the full run exceeded the harness budget after the palette checks |
| Persistent history | `cockpit session persistence` tests (6) pass: multi-turn, errored turn, /clear, /exit, Ctrl+D, idle SIGINT |
| Layout / rendering | `verify-overlay-visuals.mjs`, `verify-header-visuals.mjs`, `verify-shell-visuals.mjs` exit 0 (80×24 and 118×36 grids) |
| Model switching | model-picker tests pass; not re-driven through the PTY in this session |

### MCP audit (against P0-7)

Configured → discovered → invoked are separate states. Implemented locally:
config from `~/.litt/mcp.json` + `LITT_MCP_SERVERS`, stdio initialize,
paginated `tools/list`, `tools/call`, bounded timeouts, `AbortSignal`
cancellation, failure isolation, secret-free child env, registration in both
`litt ask` and the cockpit's canonical registry, and `litt mcp list|status|call`.
Verified with a real spawned fixture server (13 tests + live invocation).
Not implemented/not possible locally: remote (HTTP/SSE) MCP transports and any
server requiring credentials; none is advertised.

### n8n (contract only; production disabled)

Single canonical contract, no duplicate router/gateway: the web app owns
`src/lib/n8n-webhook.ts` and `/api/n8n/*`. The CLI reports three separate
facts — configured (env), reachable (bounded `/healthz`, 2 s), operational
(never claimed; needs an authorized dispatch) — and never prints secrets.
Locally: `n8n bridge: not configured (missing N8N_WEBHOOK_URL,
LITT_N8N_BRIDGE_SECRET)`. **Blocker:** external authorization
(`N8N_WEBHOOK_URL`, `LITT_N8N_BRIDGE_SECRET`, n8n-side approval).

### Android / Termux

`packages/litt-cli/scripts/termux-qualify.sh` — one read-only script covering:
binary + `doctor --paths` provenance, capability reporting, auth (+ credential
file mode 600), route inference (`TERMUX_OK`), deterministic calculator (51),
file read, isolated append/insert/replace with unrelated-file sha256 integrity,
script execution (`TERMUX_RUN_OK`), SIGINT cancellation with unchanged files,
session persistence, and 40-column cockpit rendering (`script(1)` when
available, SKIP otherwise). It never installs, upgrades or writes outside a
mktemp workspace. **Not executed here — no Android device attached.** Android
qualification remains pending, so the candidate is not fully qualified.

### Installation (only after Android evidence; not performed)

```bash
# On the phone (Termux), from the candidate source SHA:
cd ~ && git clone <repo> litt-candidate && cd litt-candidate
git checkout 9ae9bdeb6
cd packages/litt-agent-core && pnpm install --frozen-lockfile && pnpm build
cd ../litt-cli && pnpm install --frozen-lockfile && pnpm build
ln -sf "$PWD/dist/index.js" "$PREFIX/bin/litt-candidate"   # do NOT replace `litt`
bash scripts/termux-qualify.sh                            # run before installing
```
The currently working Android installation is left untouched; switching the
`litt` shim is a separate, explicit step after the evidence file passes.

### Rollback

```bash
cd C:/LiTT/Worktrees/cli-remediation-20261206
git revert 9ae9bdeb6 1bf842377 0c4249709 99b937768 f1ef3dd56 861a328e3 962c559bc
cd packages/litt-agent-core && pnpm build
cd ../litt-cli && pnpm build
node dist/index.js doctor --paths   # Build SHA must equal git rev-parse HEAD
```
No production deployment, migration, model download, paid call or stable-install
change was performed in this session.

### Remaining failures (explicit)

1. **Android/Termux qualification not run** — script ready, device required.
2. **n8n operational dispatch** — external authorization required; activation
   stays disabled.
3. **Cockpit: submitting a turn while scrolled up** times out in the
   interactive harness (scroll itself passes; acceptance harness also exceeds
   its budget after palette checks).
4. **Free-form multi-line refactors** (e.g. rename a function and its call)
   still fail honestly on local models; deterministic edit shapes are covered.
5. **One flaky unit test** (`local-interactive-cockpit`, composer echo after a
   direct answer) failed once in the full run and passes 8/8 in isolation.

---

## Final candidate cycle — 2026-12-06 (superseded by the 2026-12-07 final below)

**Single candidate: tag `candidate-20261206` = this branch's HEAD.**
`git rev-parse candidate-20261206` is authoritative; earlier section headings
that name `9ae9bdeb6`/`5b07e139b` are history, not the candidate.

| Item | Result |
|---|---|
| Post-scroll submission | **PASS** — the product completed the turn; the harness asserted an output string the UI had removed. Assertion now checks HEAD's hash, and the suite passes 11/11 including "new submission returns transcript to live". |
| Rename/refactor with references | **PASS** — deterministic word-boundary rename, 2 references, 486 ms; missing symbol leaves the file byte-identical; missing file refused pre-write; unrelated files untouched. |
| Regression on candidate | core 0 failures; CLI 3863 passed / 6 skipped / 0 failed; tsc clean. |
| Provenance | rebuilt from candidate; `doctor --paths` fresh SHA matches the tag. |
| Android retrieval | tag + branch prepared; bundle written under `.litt/` (gitignored); nothing pushed or merged. |
| Android qualification | **PENDING** — one block in `docs/candidate-qualification-report.md`; script binds `LITT_BIN` and logs the binary under test. |
| Install | `litt-candidate` wrapper only; `litt`, Brain Bridge, Ollama, auth, backups untouched. |
| Rollback | delete `$PREFIX/bin/litt-candidate`; no Git history changes. |

Verification detail and the exact Android PASS/FAIL plate live in
`docs/candidate-qualification-report.md`. The candidate is **not fully
qualified** until that plate shows 12 PASS / 0 FAIL on the phone.

### Release-qualification mode (final)

- **One SHA:** tag `candidate-20261206` → this branch's HEAD. No other SHA is
  the candidate; the tag and the built `Build SHA` must agree.
- **Retrievable without merge:** branch + tag pushed to `origin` (fast-forward
  ref creation only, no merge, no force) and a verified bundle regenerated at
  the tagged commit under `.litt/` for offline Tailscale transfer.
- **No silent stable fallback:** `termux-qualify.sh` resolves only `LITT_BIN`
  or `litt-candidate`; if neither exists, or `LITT_BIN` ends in `/litt`, it
  aborts before any check. It also compares `doctor --paths`'s build SHA with
  the checkout's `HEAD` and fails on mismatch, before qualification.
- **Full-qualification bar:** 12 PASS, 0 FAIL, 0 SKIP. Any SKIP (e.g. no
  `script(1)`) prints NOT QUALIFIED and exits non-zero.
- **Cockpit completion:** model switching is now PTY-proven — `/models` lists
  installed local/cloud models, Esc closes the picker and restores the
  composer (13/13 interactive checks). Markdown rendering is covered by the
  23 markdown unit tests; no new renderer work.
- **Swap prepared, not executed:** timestamped backup of `litt` then
  `mv litt-candidate litt`; rollback restores that backup. Documented in
  `docs/candidate-qualification-report.md`.
- **Boundary:** Windows PASS at this candidate; Android was PENDING at
  `51a4b851f` and is now PASS at `e9fcfee5` (below).

---

## FINAL — Android qualification PASS — 2026-12-07 (authoritative)

**Candidate SHA: `e9fcfee560939d59298a06f587e4c59c920ca1b4`** — frozen. Tag
`candidate-20261207`, branch `agent/cli-candidate-20261207`. The candidate
source and build are frozen at this commit: no further features, commits or
rebuilds on that ref. This register and the qualification report were updated
on `agent/cli-qualification-record-20261207` (documentation only), so the
tagged candidate remains exactly the qualified artifact.

| Item | Result |
|---|---|
| Windows regression | **PASS** — agent-core 1280/1280 (0 fail, 0 skip); CLI 3868 passed, 6 skipped, 0 failed (218 files passed / 4 skipped); `tsc --noEmit` clean; build order models → agent-core → CLI |
| Windows live read | **PASS** — `read notes.md and tell me what it says` printed `seed line: cedar-4417`, no model call, fixture sha256 unchanged |
| Android qualification | **PASS on hardware** — 12/12 groups, **31 assertions passed, 0 failed, 0 skipped** |
| Android file reading | **PASS** — deterministic read surfaced the seed line; no model call |
| Android SIGINT cancellation | **PASS** — node pid signalled, exit 130, no surviving children, files byte-identical |
| Android 40-column cockpit | **PASS** — PTY measured 40 columns, composer rendered |
| Brain Bridge preservation | **PASS** — 122/122 at `agent/brain-bridge-20261206` in a separate worktree; the candidate branch contains no bridge changes |
| Promotion | **PREPARED, NOT EXECUTED** — actual launcher `~/bin/litt`, frozen source `~/litt-candidate-e9fcfee5`; procedure in `docs/candidate-qualification-report.md` |
| Rollback | **documented, not executed** — restores `~/bin/litt` from a `cp -a` backup so a symlink launcher stays a symlink; candidate directory retained |
| Stable install | untouched — no merge, deployment, migration, model download, paid call or automatic replacement |

Qualification detail and the exact promotion/rollback commands live in
`docs/candidate-qualification-report.md` at `e9fcfee5`'s documentation
branch.

### Next development focus — Brain Bridge + n8n

With CLI qualification closed, remaining development attention moves to
completing the **existing** Brain Bridge and n8n integration. No new router,
gateway or parallel implementation: the web app owns `src/lib/n8n-webhook.ts`
and `/api/n8n/*`, and the n8n workflows stay under `n8n/`.

| Workstream | State | What is needed to finish |
|---|---|---|
| Brain Bridge provisioning | **blocked (external permissions)** | The session-scoped Cloudflare token lacks `Zone:DNS:Edit` (`403/10000`) and `Access: Apps and Policies:Edit` (`403/1010`); no Access app, DNS record or connector exists yet. Nothing was provisioned. |
| n8n activation | **blocked (external authorization)** | `N8N_WEBHOOK_URL`, `LITT_N8N_BRIDGE_SECRET`, n8n-side approval and an authorized dispatch. The CLI reports configured/reachable/operational as three separate facts and never claims operational without a dispatch. |
| Contract/truth reporting | **done** | `doctor` reports n8n configuration presence without printing secrets; bridge diagnostics are platform-aware. |

No production workflow was activated, no DNS/Access change was attempted and
no credential was persisted during this cycle.
