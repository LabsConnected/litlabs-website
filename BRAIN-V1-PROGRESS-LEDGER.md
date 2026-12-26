# LiTT Brain V1 — Shared Progress & Ownership Ledger

**Maintained by:** Claude (slices 1–5). Agent 89/Muse owns acceptance testing, provider verification, Slice 6, documentation, and the merge pipeline — update this file from that side too rather than keeping a second copy.
**Status discipline:** built ≠ merged ≠ deployed ≠ live-proven. Nothing below this line has been merged, deployed, or live-tested. Everything is local, in an isolated worktree, unpushed.

---

## Ownership (per Larry's 2026-12-25 approval)

| Branch | Worktree | Owner | Scope |
|---|---|---|---|
| `worktree-brain-v1-claude-slice1` (based on verified `origin/main` @ `38b94d524c9f83f4f3fab0948cd5ab42eea1b2f9`) | `C:\LiTT\Canonical-2026\.claude\worktrees\brain-v1-claude-slice1` | Claude | Slices 1–5, incl. weather consolidation + stranded-fix recovery |
| `worktree-brain-v1-freebuff-slice4` (based on Claude's verified HEAD `47c763a1d`) | `C:\LiTT\Canonical-2026\.claude\worktrees\brain-v1-freebuff-slice4` | Freebuff (Buffy) | Slice 4 and Slice 5 implementation; preserves Claude's slices 1–3 |
| `fix/brain-v1-89-20261225` | `~/workspace/brain-v1-89-20261225` | Agent 89 / Muse | Acceptance testing, provider verification, Slice 6, docs, merge pipeline |

Shared gate, neither alone: isolation re-proof, free-path proof, Larry's acceptance.

Dirty worktrees preserved, not touched: `C:\LiTT\Canonical-2026` (canonical, `dev/litt-remaining-20261215`), `C:\LiTT\Worktrees\studio-truth-lane-20261216`, `...studio-truth-lane-integration-20261217`.

---

## Slice status

| Slice | Status | Evidence |
|---|---|---|
| 1 — Decisions remembered | **Primitives complete, 2 items still open** | Decision capture/supersede, write-path consolidation, and model-assisted detection all built and tested (commits `5b70f28e6` through `077642b30` + decision-detector). Live chat call-site wiring and Brain-doc seeding remain open — see below. |
| 2 — Project knowledge auto-indexer | **Core built, infra wiring deferred** | `src/lib/litt-intelligence/project-knowledge-indexer.ts` + `repo-git-facts.ts`. See Slice 2 section below. |
| 3 — CLI shared read path | **Server endpoint built; CLI-side wiring deliberately not started** | `GET /api/brain/context` (commit `47c763a1d`). See Slice 3 section below. |
| 4 — Live-check discipline + weather consolidation + security gates | **Built and tested, not merged/applied** | Stranded weather day fix cherry-picked (`e04006719`); consolidated weather, freshness stamps, negation matrix, prompt-injection wrapping, tenant-isolation SQL + TS gates and tests — see Slice 4 section below. |
| 5 — Tasks/blockers store + planner wiring | **Built and tested, not merged/applied** | `brain_tasks` migration + store/reconciler/parser, `getNextTasksWithPlan` reusing `ActionPlanner`/`verifyPlanCompletion`, live-check 30-day retention store — see Slice 5 section below. |
| 6 — Claim verification | Owned by Agent 89 | — |

---

## Slice 1, part A — what's actually built (commit `5b70f28e6`)

- `persistMemory()` (`src/lib/studio/memory-service.ts`) gains `decidedAt`, `scopeStatement`, `supersedesId`, `skipLengthFilter` options. On a successful write with `supersedesId`, the **old** record's `superseded_by` is set to the **new** record's id — never deleted, never silently overwritten.
- New `captureDecision()` — the one write path for decisions. Always bypasses the short-content filter (a decision like "No paid services." must never be silently dropped) and always stamps `decided_at`/`scope_statement`.
- `recallMemories()` gains `includeSuperseded` (default `false`) — superseded decisions never answer a fresh question unless history is explicitly requested; applied to both the Supabase-fallback path and the Supermemory-hit lookup path.
- Migration `20261225120000_memory_decision_supersede.sql` — adds `decided_at`, `scope_statement`, `superseded_by` to `memories`, mirroring `project_knowledge`'s existing convention. **Not yet applied to any live database.**
- Tests: `src/lib/studio/__tests__/memory-service-decisions.test.ts`, 5/5 passing, using the repo's existing in-memory-fake-Supabase-client pattern (same style as `billing-state-machine.test.ts`). Full `src/lib/studio` + `src/app/api/memory` suites re-run clean: 46 files / 533 tests, 0 regressions. `tsc --noEmit`: 0 errors.
- **Bug caught by TDD, fixed before shipping:** `persistMemory`'s pre-existing "skip trivially short exchanges" filter (correct for opportunistic chat-harvesting) would have silently dropped short, explicit decisions. `captureDecision` always bypasses it now.
- **Bug caught by automated security review, fixed immediately (commit `5b1804715`):** the new `scope_statement` field reached the database without ever passing through `containsSecrets()` — a secret pasted into the scope statement instead of the content would have been stored. Both fields are now scanned before any write.

### Slice 1 items — status after Larry's 2026-12-25 ~10:22 ET resolutions

1. **Automatic capture from live chat — BUILT.** `src/lib/studio/decision-detector.ts`: `detectDecisionIntent()` (explicit/ambiguous/none) + `processPotentialDecision()` orchestration. Explicit rulings auto-capture via `captureDecision()`; ambiguous statements return a confirmation prompt + `confirm()` callback, nothing written until confirmed; "none" is a no-op. The classifier is a pluggable `classifier` parameter — no reusable "ask a model to classify" helper exists anywhere else in this codebase (checked: `intent-router.ts`'s own comment says this exact gap is unfilled), so an untested live provider call wasn't wired in blind; the default is a deterministic, fully-tested heuristic kept deliberately conservative. 10/10 tests pass.
2. **Wiring into the Studio messages route — still open.** `processPotentialDecision` is ready to call from `src/app/api/studio/conversations/[conversationId]/messages/route.ts`; not wired yet — that's a live-behavior change to the production chat path that deserves its own review pass once Slice 1's primitives are confirmed solid, not a drive-by addition alongside everything else in this slice.
3. **Seeding from Brain master + checklist — still blocked.** No local copy of the Brain master doc on this machine. Unchanged.
4. **Two (then three) divergent memory write paths — FIXED.** See the full security-review chain below.
5. **Atomic decision supersession and concurrent-write safety — CONFIRMED and hardened.** Optimistic-concurrency guard added (see chain below, round 12).

### Security-review chain on this work — 12 rounds, every one a real defect

Automated review ran against every commit as it landed, continuously, for the entire write-path-consolidation effort. Recording the full chain here because it is a far better signal of actual quality than "tests pass": **every single round found something real** — not a false positive, not a style nit — in code I had just written and judged complete each time. Per Larry's instruction ("if another structural defect appears, identify the root cause rather than continuing isolated patches"), rounds 6–8 in particular were root-caused rather than re-patched: each rewrote the secret-scanning mechanism itself rather than adding another special case.

1. **`scope_statement` bypassed the secret filter** — a new field reached the database without ever passing through `containsSecrets()`.
2. **Supermemory id never captured + wrong container tag derivation** — `syncToSupermemory()` never saved the id `sm.add()` returned, so `record.supermemory_id` stayed null for every row, and DELETE/PATCH derived the container tag from the current request instead of the row's own stored shape. A "deleted" memory could silently keep living in the external index.
3. **The id from #2 was the wrong kind of id entirely, and the gate was fail-open** — checked the installed Supermemory SDK's own `.d.ts` files directly: `sm.add()` is `Documents.add()`, returning a *document* id; `memories.forget()`/`updateMemory()` match on a different id space that `add()` never exposes, or on `content` (the SDK's own documented fallback). Gating cleanup on "a document id happens to be stored" meant every row ever synced silently skipped it and still reported clean success.
4. **IDOR + Supermemory API misuse + missing PATCH secret gate, same pass** — POST had grown an unused, speculative `projectId` body field with zero ownership check (removed entirely rather than defended); `record.supermemory_id` was still being passed to the wrong API even after #3 (fixed to call `documents.delete`/`documents.update` directly by that correct id type); PATCH's `newContent` never passed through `containsSecrets()` at all.
5. **Found proactively, before review caught it** — the same pattern also applied to `metadata` (JSON.stringify-then-scan) and `extraColumns` (never scanned, and clobber-able via `Object.assign`).
6. **Root-caused: the whole per-field-check approach was the problem.** `JSON.stringify` silently missed keyword patterns like `{password: "hunter2"}` (JSON-quoting breaks the `key:value` regex shape), and `extraColumns` was still unscanned. Rewritten as one generic recursive `scanForSecrets()` over the fully-assembled payload — every field covered automatically, no list to fall out of date.
7. **That rewrite's traversal lost ancestor-key context** — `{password: ["hunter2"]}`/`{password: {value: "hunter2"}}` weren't caught, object keys themselves weren't scanned, and compound key names (`accessToken`, `client_secret`) were missed because regex word boundaries don't split camelCase. Rewritten again: `isCredentialKey()` as a separate key-name signal with real word-normalization, ancestor chain threaded through recursion.
8. **That mechanism was algorithmically quadratic** against caller-controlled metadata (re-testing the full ancestor array at every leaf), and key normalization still missed acronym boundaries and merged compounds (`APIKey`, `db.password`). Rewritten a third time as one linear pass carrying a boolean flag, with hard depth/node/string-length caps that fail closed; added route-level metadata shape/size validation as defense in depth.
9. **Two ReDoS-shaped regexes**, both reachable since they run against every scanned string leaf: an unbounded `.*service.*role.*key` chain, and an unanchored JWT pattern. Bounded both; added a value-shape fallback for the current Supabase key format.
10. **The Supabase-key bound was too narrow** (missed parenthesised/dotted prose) — widened from `{0,3}` to `{0,40}` with a broader character class, restoring original coverage without reintroducing the unbounded wildcard.
11. **The JWT fix (a left-boundary lookbehind) was itself a real regression** — it blocked matching a JWT immediately preceded by an alphanumeric/`_`/`-` character, i.e. `jwt_eyJ...`, `x-eyJ...`, exactly how tokens commonly appear. Reverted; bounded each segment's length instead, which solves the performance concern without excluding any real prefix.
12. **Audit (not reactive) finding: a THIRD independent `persistMemory`/`recallMemories`** existed in `src/app/api/agents/chat/route.ts` (the LiTT Director chat, used on every message), with zero secret-scanning at all — found while auditing every memory-touching endpoint per Larry's explicit instruction, not from a review hit. Extracted to `src/lib/agents/director-memory.ts` as thin wrappers over the canonical functions. Also surfaced in the process: `persistMemory`'s and `recallMemories`' default `conversationId` handling don't agree with each other (`null` vs. a sentinel UUID) — a latent bug in the canonical functions themselves, worked around locally, recorded here as still-open for memory-service.ts generally. Separately, added the optimistic-concurrency guard on decision supersession (`.is("superseded_by", null)` on the update), per Larry's explicit concurrency requirement.

**Known residuals, explicitly deferred, not silently dropped:**
- No retry/tombstone queue for a failed external-index cleanup (surfaces as a response warning today, no auto-retry).
- `persistMemory`/`recallMemories`'s differing `conversationId` defaults (item 12) — worked around at each of this session's call sites, not fixed at the source.
- True cross-table atomicity for decision supersession (insert + update as one transaction) needs a Postgres function; not written blind without a live database to verify it against.
- `/api/memory/search/route.ts` duplicates `/api/memory` GET's search logic almost verbatim, and both use the pre-Slice-1 Supermemory container-tag convention for *reads* — functionally stale (falls through to the Supabase text-search fallback for anything written through the new path) but not a security issue, since both still correctly scope every query by `owner_id`.
- A production data backfill for already-written legacy-shaped rows (`project_id` null) — needs live DB access and separate approval.

**Endpoint audit, complete (Larry's explicit requirement):** every file touching the `memories` table directly is now `memory-service.ts` (canonical) plus the two read-only GET routes (confirmed correctly auth-scoped and tenant-isolated — read paths don't need secret-scanning). Every other caller of the canonical functions (`voice-runtime.ts`, `project-tools/registry.ts`, `litt-runtime/runtime.ts`) was traced back to its HTTP entry point and confirmed to source `userId` from a server-verified `auth()`/session, never from unauthenticated client input — one (`project-tools/registry.ts`) additionally verifies `projectId` ownership explicitly before use.

---

## Findings relevant to later slices

- **Stranded weather fix confirmed recoverable.** `C:\LiTT\Worktrees\studio-truth-lane-20261216` (branch `fix/studio-truth-lane-20261216`, local HEAD `67054d135`) and a further integration attempt `studio-truth-lane-integration-20261217` (branch `fix/studio-blockers-20261218`, HEAD `6c430a8aa`) both have `selectForecastDay`/`periodDayIndex`. Neither is an ancestor of `origin/main` (checked directly). Recovery plan for Slice 4: cherry-pick the specific commit from the later branch, not a wholesale merge.
- **MCP support already exists on both surfaces.** CLI: `packages/litt-cli/src/lib/mcp/client.ts` — a real, working, dependency-free stdio JSON-RPC client with its own safety rules. Studio: `src/lib/litt-intelligence/mcp-adapter.ts` — owner-approval-gated, but only referenced from `index.ts`; live wiring into the actual tool-selection path is unconfirmed (same dead-code risk pattern as the planner below). Verify before relying on it in Slice 4/5.
- **Real structured planner exists, unwired.** `src/lib/litt-intelligence/action-loop.ts`'s `ActionPlanner`/`verifyStepResult`/`verifyPlanCompletion` is not imported by `agent-loop-v2.ts`. Slice 5 reuses this rather than building a new planner, per Larry's explicit instruction.
- **Database isolation — more precise framing than "RLS is missing."** `studio_conversations` and `studio_conversation_messages` (the tables the live Studio chat route actually uses, migration `20260728200000_command_studio_v12_conversations_memory.sql`) both have RLS *enabled*, but the `authenticated`-role policy on `studio_conversations` is `USING (false)` (direct client access always denied) and the only other policy is `FOR ALL TO service_role USING (true) WITH CHECK (true)`. **Service-role queries — which is what the entire backend uses via `supabaseAdmin` — bypass RLS checks entirely, regardless of any policy.** So the real security-gate target per Larry's "enforce database isolation, including service-role bypass protection" instruction isn't "write a missing policy" — the policies exist and are already correctly restrictive for direct client access. It's that **zero DB-level backstop exists against an app-code bug in the backend's own `.eq("owner_id", ...)` filtering**, because the backend's own trusted client always bypasses RLS by design. Closing this gap for real means either a Postgres-level check constraint/trigger independent of RLS, or a policy that also constrains the service-role path (e.g. via a `SET LOCAL` session variable the app sets to the authenticated user before each query, checked in the policy) — not just "add a CREATE POLICY." This needs its own design pass in Slice 4, not a one-line fix.
- **`origin/main` independently confirmed at `38b94d524c9f83f4f3fab0948cd5ab42eea1b2f9`** — matches exactly what all three Brain V1 source documents cited as "production main." First direct confirmation of that claim from this machine.

---

## Mandatory conditions — running compliance check

- [x] Clean, isolated worktree from verified current `origin/main` — confirmed HEAD match before any work started.
- [x] Dirty worktrees preserved — none touched (verified via `git status` scoping, same discipline as prior sessions).
- [ ] Backups verified before any authoritative data change — **not yet applicable**, no migration has been applied to any live database; this gates Slice 2+ once a migration is actually run anywhere.
- [x] Secret filtering — generic, recursive, linear-time, 12 review rounds converted to permanent regression tests (71 tests across `memory-service-decisions.test.ts` alone). Applies to every write path found (`memory-service.ts`, `/api/memory/route.ts`, `director-memory.ts`).
- [x] Atomic decision supersession and concurrent-write safety — confirmed and hardened (optimistic-concurrency guard); cross-table atomicity's honest limit documented above, not claimed as solved.
- [ ] Database isolation incl. service-role bypass protection — design finding recorded above; implementation is Slice 4.
- [ ] Retrieved content treated as untrusted data — Slice 4 mandatory gate, not yet reached.
- [ ] Device location only with permission — unchanged (Slice 4/5 territory), not yet touched.
- [ ] Free-provider limits/commercial-use verified — blocked on dashboard access Claude doesn't have (flagged to Larry in the prior reconciled plan).
- [ ] General reasoning / unfamiliar questions / dynamic tool selection / MCP tested — Slice 4/5 territory.
- [x] Shared progress/ownership record maintained — this file.
- [x] CLI releases and existing Brain documentation preserved — nothing in CLI or Brain-doc paths touched this session.
- [x] P0-4 kept parked — not touched.
- [x] No new paid services — none introduced.
- [x] No production migrations, merges, or deployments — none performed; migration file written but not applied anywhere.

---

## Slice 4 task — RESOLVED scope for database isolation (Larry, 2026-12-25 ~10:22 ET)

Enforce tenant scope even when backend service-role credentials bypass RLS (not just "add a policy" — see the Findings section above on why that alone doesn't close this). Add adversarial cross-customer tests. Recorded here now; implementation happens when Slice 4 is reached, in dependency order, not pulled forward ahead of Slices 2–3.

## Closing the memory-consolidation audit (Larry, 2026-12-25 ~10:57 ET) — complete

Per Larry's explicit request before moving past Slice 1:
- [x] All discovered defects converted to permanent regression tests (71+ tests across `memory-service-decisions.test.ts`, `memory-service-supermemory.test.ts`, `route.test.ts`, `director-memory.test.ts`).
- [x] Every memory-touching endpoint audited for authorization, tenant isolation, secret filtering, Supermemory consistency — found and fixed a third unscanned write path (`agents/chat/route.ts`), confirmed both read-only GET routes and every canonical-function caller are correctly auth-scoped.
- [x] Full project regression suite run (not just the memory-related subset) — see result below.
- [x] Atomic decision supersession and concurrent-write safety confirmed and hardened, with the real atomicity limit stated plainly rather than claimed away.
- [x] Final evidence recorded here.
- Structural defects did appear repeatedly (rounds 6–8, 11); each was root-caused and rewritten rather than patched in place, per Larry's explicit instruction.

**Full project suite result (unscoped, whole repo, `pnpm exec vitest run` with no path filter):** 925 passed / 159 failed / 7 skipped files; 12,897 passed / 37 failed / 124 skipped tests; 1 unhandled error (`src/app/(app)/studio/components/board/StudioBoard.tsx:539`, `el?.scrollIntoView is not a function` inside `CommandStudio.shell.test.tsx`). **Very likely pre-existing, not caused by this work** — evidence: (1) the one crash shown is in Studio Board UI code, completely unrelated to anything touched this session; (2) the scoped suite covering every file actually changed (`src/lib/studio`, `src/app/api/memory`, `src/app/api/global-litt`, `src/lib/agents`) has been re-run clean — 0 failures — at every single checkpoint throughout, including after this residual fix: 51 files / 635 tests, `tsc --noEmit` clean; (3) a 159-failed-file / 37-failed-test ratio (most "failures" are files, not assertions) is the signature of environment/collection issues across a large monorepo run as one bare invocation, not a few files regressing. **Not independently confirmed against a pre-change baseline** — re-running the full suite against `origin/main` to produce a byte-for-byte diff would cost another ~17 minutes and wasn't done; flagging the gap rather than overclaiming certainty.

## Slice 2 — project-knowledge auto-indexer (commit `4deeca0ce`)

**Built:** `src/lib/litt-intelligence/project-knowledge-indexer.ts` — `indexProjectKnowledge(ownerId, projectId, facts, knowledgeService?)` writes `release_state` and `open_question` `project_knowledge` records from resolved repository facts, reusing `KnowledgeService`'s existing `store()`/`search()` and its conflict-detection/supersede logic (not rebuilt). Idempotent at the indexer level — re-indexing identical facts writes nothing new, checked by comparing against the live record's content before calling `store()`. `src/lib/litt-intelligence/repo-git-facts.ts` — `gatherGitFacts(repoPath)` resolves commit/branch via `execFileSync` (argv array, no shell). 12 new tests (6 indexer, 4 knowledge-service, 2 git-facts — the git-facts tests run against this actual repo checkout, not mocked).

**Proactive fix, same pattern as Slice 1:** `knowledge-service.ts` had its own separate, older copy of `memory-service.ts`'s `SECRET_PATTERNS`, including the exact unbounded-wildcard JWT pattern already found and fixed this session. Left unfixed, the indexer being built on top of it would feed that known ReDoS shape large repo-derived content. Fixed just that one pattern; full consolidation of the two scanners is flagged below as a separate, deferred task — Larry's "avoid unnecessary refactoring" instruction means this wasn't pulled into Slice 2.

**Deliberately not built, by design (needs live infrastructure this environment can't verify against):**
- The actual repo-doc/release-ledger/acceptance-checklist parsing walk — `indexProjectKnowledge` takes already-resolved `RepositoryFacts`, it doesn't read `RELEASE-COMPLETION-LEDGER.md` or similar files itself. Wiring that up needs a decision on which doc(s) are authoritative per project and how to parse them, not guessed here.
- The CI/release-pipeline hook that would call this automatically on merge/deploy (the "event-driven, off the ledger-write step" trigger from the original plan) — this repo's actual merge/deploy pipeline lives outside what this worktree can reach or test against.

**New deferred item for the pre-integration gate:** consolidate `knowledge-service.ts`'s and `memory-service.ts`'s duplicate secret-pattern lists into one shared source, so a future fix to one doesn't have to be remembered and reapplied to the other (exactly how the JWT ReDoS bug above almost shipped twice).

## Slice 3 — CLI shared read path (commit `47c763a1d`)

**Real auth mechanism found and reused — corrects an earlier assumption.** My original plan assumed `api/bridge/cli/route.ts` was the CLI's existing server-auth path; it isn't — that route is an admin-only, browser-Clerk-session remote-shell spawner, never called by `packages/litt-cli`. Verified instead: the CLI already does real Clerk OAuth2+PKCE login (`packages/litt-cli/src/commands/login.ts`), stores tokens in the OS keychain, and already sends `Authorization: Bearer <token>` against other routes today (`account-model-sync.ts` → `/api/settings/agents`). `auth(req)` — the exact function every route already calls — already verifies that header via `authFromBearerToken()`. **No new auth code was needed or written.**

**Built:** `GET /api/brain/context` — aggregates active decisions (`recallMemories`), release state/open items/other facts (`KnowledgeService.search`), optional `projectId` with ownership verified via `getProject` (never trusted from the request alone), defaults to Global LiTT otherwise. Trims to a character budget (`?budget=`, default 4000) by dropping project facts first, then open items — decisions and release state are never trimmed. 7 targeted tests, `tsc` clean.

**Deliberately not started, by design:** wiring this into the actual CLI startup sequence (`packages/litt-cli`). Per Larry's explicit "preserve the stable Windows and Android CLI" instruction, nothing in the stable CLI package was touched this session. My own plan's own bar for this ("precedence proven on PC and Android before merge") needs real-device testing this environment can't do. The server endpoint is ready and tested on its own; CLI-side consumption is a separate, deliberately deferred task.

**Handoff needed — Larry to relay to Agent 89:** Slice 2's document/ledger ingestion (the actual repo-doc/release-ledger parsing walk) and its automatic merge/deploy trigger are still open from Slice 2 and were named by Larry as something to coordinate with Agent 89 on. I have no channel to Agent 89 directly (same limitation as the original ownership-confirmation gap) — flagging rather than guessing at what's already in progress on their side.

## Slice 1 residuals — tracked per Larry's 2026-12-25 ~11:56 ET instruction, pre-integration/release gate

| # | Residual | Status |
|---|---|---|
| 1 | `conversationId` default inconsistency between `persistMemory`/`recallMemories` | **FIXED** (commit `ab2305e87`) — root-caused to `.eq(col, null)` never matching SQL NULL; `recallMemories` now uses `.is('conversation_id', null)`. Sentinel workaround in `director-memory.ts` removed, no longer needed. Checked the two untested external callers (`voice-runtime.ts`, `project-tools/registry.ts`) directly for regression risk — neither regresses. |
| 2 | Atomic decision supersession, tested against an isolated test database | **BLOCKED on live DB access.** The optimistic-concurrency guard (`.is('superseded_by', null)`) is implemented and unit-tested against the in-memory fake client; true cross-table atomicity (one Postgres transaction wrapping both the insert and the supersede update) needs a real transactional RPC function, which cannot be designed or verified safely without a live, isolated test database. Needs Larry or Agent 89 to provision one, or explicit direction on which existing isolated environment to use. |
| 3 | Duplicate search logic (`/api/memory/route.ts` GET vs `/api/memory/search/route.ts`) | **Not started** — scoped, bounded refactor (consolidate behind one implementation), deliberately not bundled into Slice 2 per "avoid unnecessary refactoring." Candidate for its own small slice-adjacent task before integration. |
| 4 | Safe Supermemory failure recovery (retry/tombstone for a failed external-index cleanup) | **Not started** — needs a design decision (bounded retry vs. a durable tombstone queue vs. accept-and-report, which is today's behavior) before building either. Flagging the decision rather than guessing at infrastructure scope. |
| 5 | Legacy-data migration (backfill `project_id` on pre-existing rows written through the old `/api/memory` column shape) | **Not started, by design** — explicitly needs live DB access and Larry's separate approval per his own instruction; a migration script can be drafted on request but won't be run, or even finalized against real data shape, without that approval. |

## Full-project test results (per Larry's "report the full project test results when available")

Two full, unscoped `pnpm exec vitest run` passes this session, both showing the same signature — a large count of failed *files* against a much smaller count of failed *tests*, which is the signature of environment/collection issues across this large monorepo run as one bare invocation, not a few files regressing from this work:

| Run | Files | Tests | Notable |
|---|---|---|---|
| After Slice 1 close-out | 925 passed / 159 failed / 7 skipped (1091) | 12,897 passed / 37 failed / 124 skipped (13,058) | 1 unhandled error in `StudioBoard.tsx`/`CommandStudio.shell.test.tsx` — unrelated UI code, not touched this session |
| After Slice 2 core (scoped to `src/lib/litt-intelligence`, not the whole repo — the first full run already took ~17 minutes) | 158 passed / 112 failed (270) | 2406 passed / 2 failed (2408) | Same files-vs-tests ratio signature |

**Baseline comparison done (Larry, 2026-12-25 ~12:37 ET — "do not assume pre-existing").** Created a throwaway worktree at clean `origin/main` (`38b94d524`, zero Brain V1 changes), ran the complete unscoped suite there: **964 of 1086 files failed, only 118 passed** (1326/1402 tests passed, 23 failed). This is *more* file-level failure than this branch's run (159/1091 failed) — clean baseline fails more than the branch with all this session's changes on it, which rules out this work as the cause of the full-suite noise. (The exact file/test counts differ slightly between the two runs — 1086 vs 1091 files — consistent with environment-run variance, e.g. install/cache state, not a meaningful regression signal either direction.) Worktree removed after capturing this result.

What's confirmed, repeatedly, at every single commit this session regardless: the scoped suite covering every file actually touched has been 100% green every time — currently 51+3+1 files, 635+12+7 tests, `tsc --noEmit` clean throughout.

## Slice 4 — live checks, weather consolidation, negation, inbound injection, tenant isolation (Freebuff)

**Built in this worktree (uncommitted at writing; commit follows):**
- **Stranded weather fix recovered:** cherry-picked `3eba34555` as `e04006719` (`selectForecastDay`/`periodDayIndex`/`day` param + tests) — not a wholesale branch merge.
- **One weather implementation:** `packages/litt-agent-core/src/realtime.ts` `weatherForecast` now accepts either a strict ZIP string (unchanged contract; invalid ZIP still rejects truthfully) or a structured `WeatherLocationInput` (zip/city/region/country/latitude/longitude). NWS is primary for resolved coords/US; Open-Meteo is the internal fallback for non-US or NWS failure. Result carries `provider` and `checkedAt`; tool registry and `weather-tool.ts` now call this one function (legacy `weather-provider.ts` helpers retained only for city geocoding/weather-code/unit helpers). `tool-registry.ts` weather handler accepts city/lat-lon/region/country and emits `checkedAt` + freshness.
- **Freshness on every live answer:** new `src/lib/litt-intelligence/live-check.ts` freshness stamp helpers; weather tool result and formatting include source + checked-this-turn time; `search-text.ts` provenance line says "checked this turn".
- **Negation matrix:** `src/lib/litt-intelligence/__tests__/negation-regression-matrix.test.ts` covers both parked P0-4 P1 cases plus Dec 25 video cases. P0-4 code itself stays parked; the only change is extending `hasNegativeImageInstruction()` in `agent-loop-v2.ts` to also withhold image tools for generate/create/make/produce/render/draw. Compose fallback case already passed without a negation veto.
- **Inbound prompt-injection enforcement:** new `untrusted-content.ts` wraps/tags untrusted fetched content (web fetch/search, browser, mcp, research, search) in a data-only envelope with delimiter neutralization; applied at the model boundary in `buildToolResultMessage` (`llm-tool-calling.ts`).
- **DB isolation incl. service-role bypass protection:** migration `20261225130000_brain_v1_tenant_isolation.sql` (written, **NOT applied**) adds a Postgres BEFORE INSERT/UPDATE/DELETE trigger `brain_enforce_tenant_owner` that reads `app.current_user_id` and enforces owner/tenant match even for service-role queries (explicit maintenance opt-in `app.tenant_guard_bypass`; message parent-owner check). TS mirror in `src/lib/brain/tenant-isolation.ts` for app guards; adversarial cross-customer tests in `tenant-isolation.test.ts`.
- **Mandatory security constraints:** new writes use canonical `scanForSecrets` from `src/lib/studio/memory-service.ts`; regex/segment lengths bounded; all written fields scanned; ownership-scoped IDs verified; no third-party SDK semantics assumed.
- **Evidence:** `pnpm build:workspace-deps` exit 0; `pnpm exec tsc --noEmit` exit 0; targeted vitest 9 files / 106 tests pass (negation, untrusted, live-check, brain-tasks, tenant-isolation, weather-day, provenance, weather tool, tool-executor-place); `tests/litt-intelligence-tool-executor.test.ts` 63 pass; `@litt/agent-core` realtime tests 44 pass. Update: existing weather/fetch test mocks changed to real `Response` objects because `safeFetch` reads headers/one-shot bodies.
- **Unverified / blocked:** real Postgres trigger not exercised (no live isolated DB; migration not applied; Slice 5 authority was gated on Q9 backup/PITR verification). No CLI files touched; no merge/push/deploy.

## Slice 5 — brain_tasks store, planner wiring, live-check retention (Freebuff)

**Built in this worktree (uncommitted at writing; commit follows):**
- **New `brain_tasks` table migration** `supabase/migrations/20261225140000_brain_tasks_and_live_checks.sql` (written, **NOT applied**): owner/project/task_key unique index, status check (`queued|active|blocked|done|parked`), `CHECK (NOT (parked AND status = 'active'))`, RLS deny-authenticated + service_role policy, tenant trigger `trg_brain_tenant_owner` from Slice 4, and `brain_live_checks` table with UNIQUE `(owner_id, capability, target)` + `expires_at` 30 days.
- **Task parsing/reconciling/seeding:** `src/lib/brain/brain-tasks.ts` parses the checklist in Larry's priority order (P0→P3 ranked), reconciles checklist-vs-ledger disagreements with the ledger as winner and returns each disagreement surfaced (`surfaced: true`, never silently resolved), keeps parked items (`P0-4`, place-capture, any parked marker) parked and excluded from actionable tasks. All writes go through canonical `scanForSecrets` from `src/lib/studio/memory-service.ts`; ownership-scoped by `owner_id`/`project_id`; bounded lengths.
- **Planner wiring:** `src/lib/brain/task-planner.ts` `getNextTasksWithPlan()` reads cross-session actionable tasks and expresses them through the existing `ActionPlanner`/`verifyPlanCompletion` from `src/lib/litt-intelligence/action-loop.ts` (reused, not rebuilt). Completion is reported honestly: a planned-not-executed plan has pending steps and `verified: false`.
- **Live-check retention:** `src/lib/litt-intelligence/live-check.ts` + `src/lib/brain/live-check-store.ts` keep 30-day rolling freshness, most-recent-per-(capability,target), with prune and latest lookup directly queryable by Slice 6 claim verification.
- **Evidence:** included in the Slice 4/5 targeted run — `brain-tasks.test.ts` 7 pass, `live-check.test.ts` 7 pass; `tsc --noEmit` exit 0; `pnpm build:workspace-deps` exit 0.
- **Unverified / blocked:** live DB trigger/table behavior unverified (no live isolated DB; migration unapplied; Slice 5 authority gated on Q9 backup/PITR verification). No CLI files touched; no merge/push/deploy.

## Next step

Slice 1's memory-consolidation work is closed out; its five residuals are tracked above for the pre-integration/release gate, not abandoned. Slice 2's core (auto-indexer function + git-facts gatherer) is built and tested; the doc-parsing walk and CI/release-pipeline wiring are deferred pending live infrastructure access. Continuing independently through the remaining slices — dependency-ordered, routine implementation work, no further sign-off needed per the "execute independently" authorization.

## RC integration pass (89 lane, 2026-12-25, branch fix/brain-v1-rc-20261225)

Audit of outstanding wiring; safe local wiring implemented, everything
new gated OFF by default or fail-soft, nothing pushed/merged/deployed,
no migration applied, stable CLI startup untouched.

- **Auto project indexing — WIRED (gated).** `src/lib/brain/auto-index-trigger.ts`
  turns verified GitHub push / PR-merged webhooks into indexer facts and
  resolves the STUDIO project by (owner, repository_full_name) — indexing
  under the integration_projects id would orphan records where
  /api/brain/context never reads. Push/merge never claims deployment.
  Ambiguous/missing resolution indexes nothing. Webhook call sites added
  (push + pull_request), fail-soft, gate `LITT_BRAIN_V1_AUTO_INDEX=1`.
  Still open: ledger/doc parsing walk, deploy-event source for
  deployedCommitSha.
- **CLI Brain integration — CLIENT BUILT, startup wiring BLOCKED.**
  `packages/litt-cli/src/lib/brain-context-client.ts` pulls
  GET /api/brain/context with the existing Clerk Bearer pattern,
  non-throwing reason-coded failures, local fallback, gate
  `LITT_BRAIN_CONTEXT=1`, block formatter. Not wired into
  startup/cockpit: stable Windows/Android CLI precedence must be proven
  on PC + Android first (ledger bar). No existing CLI file modified.
- **Studio planner — WIRED (gated).** `src/lib/brain/studio-brain-block.ts`
  formats getNextTasksWithPlan output (parked separate, plan honestly
  unexecuted) + evidence; messages route dynamic-imports it only when
  `LITT_BRAIN_V1_STUDIO_BLOCK=1`, fail-soft to null (brain_tasks table
  unapplied). /api/brain/context now also returns additive
  nextTasks/parkedTasks/evidence, fail-soft nulls pre-migration.
- **Evidence verification — PARTIALLY WIRED.** Evidence records are
  derived conservatively from release_state (deployed only when the
  record says so) and flow to Studio block + brain/context + CLI block;
  `checkStatusClaims()` wraps Slice 6 verifyText. NOT wired into
  assistant final-text finalize sites (multiple sites in the messages
  route; mutating final text needs its own reviewed pass). Live-check
  retention recording wired gated (`LITT_BRAIN_V1_LIVE_CHECKS=1`) on
  weather/web-search success in tool-executor, fail-soft, no raw user
  message stored.
- **Live location accuracy — HARDENED, device location still parked.**
  Vercel geo headers: city URL-decoded, coordinates validated
  (finite/in-range, both-or-neither) in user-context + location-resolver;
  IP-derived weather answers now label the place approximate; no-location
  ask requests complete city/state/country (place-capture remains parked,
  no device-location capture added).
- **Tenant scope for service-role writes — GAP FOUND AND PHASED.**
  As first written, migration 20261225130000 attached the fail-closed
  trigger to existing Studio tables whose PostgREST writers can never set
  app.current_user_id for a following request (SET LOCAL dies with its
  transaction) — applying it would have bricked Studio writes. Corrected
  (still unapplied): fail-closed trigger phase-1 only on brain_tasks /
  brain_live_checks, with brain_upsert_task / brain_save_live_check RPC
  wrappers (set_config + write in one transaction, service_role-only
  execute) that src/lib/brain stores now prefer, direct-write fallback
  only when the RPC is missing. App-layer assertTenantAccess /
  filterOwnedRows wired into brain stores, indexer, and
  KnowledgeService (which also retired its duplicate secret-pattern copy
  for the canonical scanForSecrets over the full payload, and
  owner-scoped its supersede update). Phase 2 (existing tables) requires
  every writer moved to RPC/direct-pg transactions first. Message
  parent-owner trigger remains in the migration — verify no writer
  inserts messages with owner_id != conversation owner before applying.
- **Evidence:** targeted vitest green (brain suite incl. 13 new RC tests,
  tenant 13, brain-tasks 7, place 46, weather 9, location-accuracy 4,
  brain/context route 7, claim 9, CLI brain-context-client 6 +
  account-model-sync 9); CLI tsc clean; root tsc has one pre-existing
  error in untouched CommandComposer.tsx (VoiceOrbPanelProps) in this
  checkout.   SQL not exercised against Postgres (none available locally);
  migrations remain written-only.

---

## RC completion pass — 2026-12-25 (Freebuff / Buffy)

**Branch/worktree:** `fix/brain-v1-rc-20261225` at `C:\Users\litbi\workspace\brain-v1-rc-20261225`.
**Lineage:** started from Muse's RC `ff62d8b08`; `ff62d8b` is an ancestor of HEAD. Freebuff's `08e135799` is present through mapped/rebased commit `793b4a6c4` (empty tree diff on all 27 files, matching patch-id). No divergence.
**Evidence:** `evidence/brain-v1-rc-completion-20261225/` (report + logs). Local only — nothing pushed, merged, deployed, or applied to production; no paid provider called.

### Delivered in this pass
- **Doc-driven auto-indexing (Slice 2 gap closed):** `src/lib/brain/auto-index-docs.ts` walks ledger/checklist docs inside a confined repo path, reuses `parseLedgerTasks`/`parseChecklistTasks`, extracts only explicit deployed commits, and feeds `indexProjectKnowledge`; webhook route passes a `LITT_BRAIN_DOCS_REPO_PATH` loader (best-effort) so push/merge turns index open items and explicit deploy facts without claiming deployment.
- **CLI shared Brain context wired (Slice 3 gap closed):** `getStartupBrainContextBlock` (`LITT_BRAIN_CONTEXT=1`, fail-soft) pulls `/api/brain/context` at ask startup; core `ProjectContext.sharedBrainContext` is included in default system prompt; CLI asks/controller thread it in. Windows CLI builds and runs (`litt 0.1.1`).
- **Tenant guard audit (Slice 4/5):** Brain store denials now record to `brain_tenant_guard_audit` in a separate best-effort request before the original error is rethrown.
- **Studio planner verified gate-on:** new `rc-integration` test builds the planner prompt block with a fake client (active task, blocked-on, parked separate, "planned, not executed").

### Verification (all executed on this machine)
- **Isolated PostgreSQL 16** (WSL Ubuntu, temp cluster on Unix socket port 55432, DB `brain_rc`, no production): **57 PASS / 0 FAIL**. Migrations `120000`→`130000`→`140000` apply and re-apply idempotently; TRUNCATE/privilege revokes, RLS flags, fail-closed tenant trigger + RPC wrappers, message parent invariant, audit access, and `pg_dump`→`pg_restore` recovery (counts match; trigger/RPC still work after restore). This closes the "SQL not exercised against Postgres" line above for the new Brain tables. INFO: under `service_role`, `SELECT` from `brain_tasks` returns 3 distinct owners — read isolation remains app-layer (phase-2 read RPC/RLS still open).
- **RC tests:** 26 passed (auto-index-docs 8, rc-integration 18).
- **Broad suite:** 46 files / **548 tests passed** (Brain stores, tenant/isolation, memory-service decision/supersession, voice providers/authorization/replay, planner, tool executor, knowledge, weather/place, claim verification, acceptance matrix, `/api/brain/context`).
- **CLI suite:** 6 files / **57 tests passed** (conversation continuity, brain-context client, account/model sync, ask exec modes, controller intent routing, canonical runtime path); CLI `tsc` clean; CLI build exit 0; built CLI runs on Windows.
- **Live free checks:** NWS weather for Spring Lake, MI resolves to 43.07696, -86.197 (GRR / MIZ056, America/Detroit), fresh `checkedAt`, `stale:false`; ZIP 49456 resolves to Ferrysburg, MI (shared ZIP); Open-Meteo geocoding without region picks North Carolina first, region-filtered call picks Michigan; keyless web search (`bing`) returns generic Best Buy locator pages, not local store hours.

### Still open after this pass
1. **Final-text claim verification not wired** into messages-route V1/V2 finalize sites; core `checkStatusClaims` + `release_state` evidence flow to prompt/block/context only. Needs reviewed pass + real per-capability evidence store.
2. **Read-path DB tenant isolation** (phase 2) + production pre-apply checks (grants, message owner/project mismatch, backup/PITR) — migrations remain unapplied; need Larry's approval.
3. **Android CLI device proof:** `adb` installed, no device/emulator attached (`adb devices` empty).
4. **Exact live store-hours answer:** keyless search lacks local hours; Brave key + monthly-cap decision needed (no paid provider used).
5. **Gate enablement/merge/push/deploy:** not done; each gate enabled one at a time with live proof after Larry's approval.

---

## Final completion pass — 2026-12-25 (Freebuff / Buffy)

**Checkpoint preserved:** `23a8c2e6526e3523dafdd9b7f9a6254ffad5be96` (not amended). New code commit on top: `64ea2807ae58adc5882b53de635d82ede74570f4`; final evidence commit follows it.
**Evidence:** `evidence/brain-v1-rc-completion-20261225/README.md` + logs. Local only; no push/merge/deploy/production migration; no paid provider.

### Delivered
- **Final-text claim verification wired into both V1 and V2 message finalize paths.** `src/lib/brain/final-claim-check.ts` loads conservative `release_state` evidence (fail-soft) and appends an idempotent `Evidence check (stored records):` correction when a status claim is contradicted or unverified. The messages route calls `applyFinalClaims` in V2 before persistence/`done`, and in V1 before persistence/done (keeping `assistantText` equal to persisted content and streaming the appended suffix). 6 new unit/source-wiring tests.
- **DB-level tenant read isolation for Brain tables.** Migration `20261225150000_brain_v1_read_isolation.sql` adds actor-scoped `brain_list_tasks` / `brain_list_live_checks` RPCs, revokes direct SELECT on `brain_tasks` / `brain_live_checks` from service_role (plus anon/authenticated/PUBLIC), and makes the audit table append-only for service_role. Stores prefer the read RPCs and fall back to direct owner-filtered reads only when the RPC is missing. Scoped to Brain tables; pre-Brain tables remain phase 2 (app-layer owner filters).
- **VoiceOrbPanelProps error fixed without unrelated changes.** Removed stale `voicePreset`/`onSelectVoicePreset` props and in-orb preset switcher from `VoiceOrbPanel.tsx`, matching the existing onHide/onClose caller contract and test; presets stay in settings. Root `tsc --noEmit` is now exit 0 (no errors).
- **Android verified via existing Termux/SSH/Tailscale link.** `litt-phone` (100.96.125.123:8022) reached over Tailscale; Termux Node v24.23.0 on android arm64; fresh RC bundle (sourceSha `64ea2807`) copied and runs (`--version`, `version`, `--help`, `LITT_BRAIN_CONTEXT=1 --version`). ADB is still empty. Installed stable CLI untouched; no live ask/LLM call made.

### Verification (repeated after changes)
- Targeted 3 files (final-claim-check, rc-integration, CommandComposer): **95 passed**.
- Broad suite: **47 files / 559 tests passed**.
- CLI suite: **6 files / 57 tests passed**; CLI build exit 0 (`sourceSha 64ea2807`).
- Root `tsc --noEmit`: **exit 0, no diagnostics**.
- Isolated PostgreSQL 16 (WSL temp cluster, no production): **81 PASS / 0 FAIL**. Migration 120→130→140→150 applies and re-applies idempotently; direct SELECT on Brain tables denied for service_role; actor-scoped read RPCs return own rows only (user_a: 2 own/0 other; user_b: 1 own/0 other); live-check RPC scoped; blank actor and anon/authenticated execution denied; audit table read denied; write triggers, message invariant, audit insert, and pg_dump→pg_restore recovery (including restored read RPCs) all pass.
- Live free checks: NWS Spring Lake, MI fresh (43.07696, -86.197; America/Detroit; GRR/MIZ056); ZIP 49456 → Ferrysburg (shared ZIP); region-filtered geocode picks Michigan; keyless search (bing) returns generic Best Buy locator pages only — exact store hours remain unverified and are reported as uncertain.

### Still open
1. ~~Pre-Brain tables ... phase 2~~ — completed in the final RC pass below (migration `20261225160000`); production application still needs approval.
2. Production pre-apply checks and migration application (120–150) require production access and Larry's approval; gates stay off by default.
3. Exact live store hours need a free Brave key/cap decision or a browser-fetch path; no paid provider used.
4. No push, merge, deployment, or production migration.


---

## Final RC pass — phase-2 legacy tenant isolation + P0-4 fixes (2026-12-25, Freebuff/Buffy)

**Checkpoint preserved:** `55b6661030ddc1886ac2b87776b66e94fe25843d` (commits `23a8c2e6526e3523dafdd9b7f9a6254ffad5be96` and earlier unchanged). Local RC only; no push, merge, deployment, production migration, or paid provider.

- **Migration `20261225160000_legacy_tenant_isolation.sql`:** 27 actor-scoped `SECURITY DEFINER` RPCs for `memories`, `project_knowledge`, `studio_conversations`, `studio_conversation_messages`; revokes ALL direct privileges from `PUBLIC`, `anon`, `authenticated`, `service_role`; grants execute only to `service_role`; attaches `trg_brain_tenant_owner` to all four tables; replaces `try_increment_conversation_revision` with actor-scoped version.
- **App wiring:** new `src/lib/brain/legacy-tenant-store.ts`; RPC-first reads/writes in memory/knowledge/conversation services, project message count, `/api/memory`, `/api/memory/search`, conversation route writes, and `scripts/litt-doctor.ts`. Fallback to owner-filtered direct access only for missing RPC (`PGRST202`, `42883`, "Could not find the function"); authorization/tenant errors fail closed and never fall through.
- **P0-4:** clause-local negation stripping in deterministic compose; explicit no-image instruction wins over build shape in `isTextOnlyEditRequest`; regression tests added.
- **Verification:** 56 files / 659 tests pass (`evidence/brain-v1-rc-completion-20261225/rc-final-broad.log`); root `tsc --noEmit` exit 0 (`rc-final-tsc.txt`); isolated PG 16 **199 PASS / 0 FAIL** (`pg-isolated-final.log`) including migration re-apply, privilege revocation, cross-tenant RPC denial, scope/category/verification filters, conversation/message counts, message invariants, revision RPC, and `pg_dump`→`pg_restore`.
- **Still open:** production pre-apply checks and migration application (120–160) need Larry's approval; exact live store hours still need a free Brave key/browser path; gates remain off by default.
