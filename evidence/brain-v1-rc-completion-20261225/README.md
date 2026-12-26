# LiTT Brain V1 — Final Completion RC (Freebuff / Buffy) — 2026-12-25

**Branch:** `fix/brain-v1-rc-20261225`
**Worktree:** `C:\Users\litbi\workspace\brain-v1-rc-20261225`
**Recovery checkpoint preserved:** `23a8c2e6526e3523dafdd9b7f9a6254ffad5be96`
**Code commit for this pass:** `64ea2807ae58adc5882b53de635d82ede74570f4` (parent is the checkpoint)
**Muse integrated RC base:** `ff62d8b086bf0fc8d62e014aa7a99de01c309c82`
**Latest RC pass:** phase-2 legacy tenant isolation + P0-4 fixes (see below). Evidence: `rc-final-broad.log` (56 files / 659 tests), `rc-final-tsc.txt` (exit 0), `pg-isolated-final.log` (199 PASS / 0 FAIL).
**Status:** local RC only — not pushed, not merged, not deployed, no production database touched, no paid provider used.

## Lineage

- `ff62d8b` is an ancestor of HEAD.
- Freebuff's `08e135799` is present through rebased commit `793b4a6c4` (empty tree diff on all 27 files, matching patch ID `22122096e7e227ff889f7776af58e5d3e36cf040`).
- Checkpoint commit `23a8c2e6526e3523dafdd9b7f9a6254ffad5be96` was not amended or rebased. `64ea2807` sits directly on top of it; the final evidence commit sits on top of `64ea2807`.

## Completed in this pass

### 1. Final-text claim verification — wired into both V1 and V2 paths
- New `src/lib/brain/final-claim-check.ts`:
  - `loadFinalClaimEvidence(ownerId, projectId, subject)` reads the project's `release_state` knowledge rows and derives conservative `EvidenceRecord`s (deployed only when the record says so; built otherwise; no record proves nothing).
  - `applyFinalClaimCheck(text, evidence)` uses `checkStatusClaims` and appends a short `Evidence check (stored records):` note for contradicted or unverified status claims. Supported claims, ordinary prose, and empty evidence leave the text unchanged. It is idempotent and caps at 4 corrections.
- `src/app/api/studio/conversations/[conversationId]/messages/route.ts`:
  - Added one shared fail-soft helper `applyFinalClaims` (evidence cached per turn).
  - **V2 path:** runs on `assistantText` after media append and before `updateMessageStatus` and the `done` event; the appended suffix is also streamed as a `text` event so the live bubble matches the persisted message.
  - **V1 path:** runs on `v1FinalContent` after media append and before sources/persistence; keeps `assistantText` identical to the persisted record and streams the appended suffix.
- Tests: new `src/lib/brain/__tests__/final-claim-check.test.ts` (6 tests: contradiction, supported/prose/empty, unverified, idempotency, evidence loader fail-soft, source wiring check on both finalize sites).

### 2. DB-level tenant read isolation for the Brain tables
- New migration `supabase/migrations/20261225150000_brain_v1_read_isolation.sql` (written, **not applied to production**):
  - Actor-scoped `SECURITY DEFINER` read RPCs: `brain_list_tasks(p_actor, p_project_id, p_limit)` and `brain_list_live_checks(p_actor, p_capability, p_target, p_limit)`. Each rejects a blank actor with `42501`, sets `app.current_user_id`, and filters `owner_id = p_actor` in SQL. Execute is granted to `service_role` only.
  - Direct `SELECT` on `brain_tasks` and `brain_live_checks` is revoked from `PUBLIC`, `anon`, `authenticated`, and `service_role`. A stray direct read fails closed with `permission denied` instead of returning all tenants.
  - `brain_tenant_guard_audit` is append-only for `service_role` (INSERT only; SELECT/UPDATE/DELETE revoked).
- App stores (`src/lib/brain/brain-tasks.ts`, `src/lib/brain/live-check-store.ts`):
  - `listBrainTasks` prefers `brain_list_tasks`.
  - `queryLatestLiveCheck` prefers `brain_list_live_checks`.
  - Both keep the owner-filter defense-in-depth (`filterOwnedRows`), audit tenant denials, and fall back to direct owner-filtered reads only when the RPC is missing (pre-migration DBs).
- **Proven in isolated PostgreSQL 16** (WSL Ubuntu temp cluster, socket port 55432, DB `brain_rc`, no production):
  - `service_role` direct `SELECT` on `brain_tasks`, `brain_live_checks`, and `brain_tenant_guard_audit` → denied (`permission denied`).
  - `brain_list_tasks('user_a','proj_1')` → 2 rows, 0 rows owned by another user; `brain_list_tasks('user_b','proj_1')` → 1 row, 0 rows owned by `user_a`.
  - `brain_list_live_checks('user_a', 'weather.forecast', 'Spring Lake, MI')` → 1 own row; `user_b` → 0 rows.
  - Blank actor denied; `anon` and `authenticated` cannot execute either read RPC.
  - Existing write trigger, RPC wrappers, message invariant, audit access, migration idempotency, and `pg_dump`→`pg_restore` recovery (including restored read RPC scoping and direct-SELECT denial) all pass: **81 PASS / 0 FAIL**.
- **Scope note (not overclaimed):** this closes the read gap on the new Brain tables. Existing pre-Brain tenant tables (`memories`, `project_knowledge`, `studio_conversations`, `studio_conversation_messages`) still use app-layer `owner_id` filters until all their read and write paths move to transaction-scoped RPCs (phase 2, separate approval + writer audit).

### 3. VoiceOrbPanelProps TypeScript error fixed
- `src/app/(app)/studio/components/VoiceOrbPanel.tsx`: removed the stale `voicePreset` / `onSelectVoicePreset` props, the unused `VOICE_PRESETS` import, and the in-orb preset switcher. The panel now takes only `onHide` / `onClose`, matching its existing caller contract and the existing CommandComposer test ("passes only onHide/onClose to VoiceOrbPanel; presets live in settings"). Preset switching remains in the settings sheet.
- Root `pnpm exec tsc --noEmit` now exits **0** with no errors (the previous `VoiceOrbPanelProps` error at `CommandComposer.tsx(1185,10)` is gone).

### 4. Android verified via Termux / SSH / Tailscale
- `adb devices` is still empty; Android verification used the existing `litt-phone` SSH config (`100.96.125.123:8022`, user `u0_a235`, key `litt_phone`, Tailscale device `celero3-5g-2` active).
- Remote device: `Linux ... aarch64 Android`, Termux Node `v24.23.0`, existing installed `litt 0.1.1` runs.
- Fresh RC CLI build (`sourceSha 64ea2807ae58adc5882b53de635d82ede74570f4`) was copied to `~/tmp/brain-v1-rc-64ea2807` via tar over SSH and ran on the phone:
  - `node index.js --version` → `litt 0.1.1`
  - `node index.js version` → `LiTT CLI v0.1.1`, `Node v24.23.0 · android arm64`
  - `LITT_BRAIN_CONTEXT=1 node index.js --version` → `litt 0.1.1`
  - `node index.js --help` → 84 lines, header and commands present.
- No live `ask`/LLM call was made on Android (no paid provider; avoids touching production/auth state). The installed stable CLI was not modified.

### 5. Free-only provider routing and uncertainty
- No paid provider was called in this pass. No Brave key is configured (`braveConfigured:false`); NWS and Open-Meteo geocoding were used for live weather.
- Live re-check: Spring Lake, MI city+region → NWS `Spring Lake, MI` at 43.07696, -86.197 (`America/Detroit`), fresh `generatedAt 2026-12-25T21:03:26Z`, `stale:false`, 3 periods; ZIP `49456` → Ferrysburg, MI (shared ZIP); NWS point check `GRN`/`GRR`, `MIZ056`; region-filtered geocode picks Michigan while unfiltered picks North Carolina first.
- Keyless web search (`via: bing`) for Spring Lake store hours returns only generic Best Buy homepage/locator pages — **exact local store hours are not verified**. Per the requirement, this is reported as uncertainty, not as a store-hours answer.

### 6. Regression and isolated DB tests (repeated after changes)
| Check | Result | Log |
|---|---|---|
| Targeted 3-file run: final-claim-check, rc-integration, CommandComposer | **95 passed** (3 files) | `rc-tests-5.log` |
| Broad Brain / security / memory / voice / planner / tool-executor suite | **559 passed**, 47 files, exit 0 | `rc-suite-broad.log` |
| CLI suite (continuity, brain-context client, account/model sync, ask exec, controller routing, canonical runtime path) | **57 passed**, 6 files, exit 0 | `rc-cli-suite.log` |
| Root TypeScript (`pnpm exec tsc --noEmit`) | **exit 0** (no diagnostics) | `rc-root-tsc.txt` |
| CLI build (`pnpm --filter @litlabs1/litt-cli build`) | exit 0, `sourceSha 64ea2807` | `rc-cli-build.log` |
| Isolated PostgreSQL 16 migrations 120→130→140→150, idempotent re-apply, RLS/privileges/triggers/write+read RPCs/audit/message invariant/pg_dump→pg_restore | **81 PASS / 0 FAIL** | `pg-isolated-test.log` |
| Live weather/location/search (free providers) | clean; exact store hours not verified | `live-brain-check.json` |
| Android Termux SSH over Tailscale runtime proof | pass (fresh RC bundle runs on arm64 Android) | `android-proof.log` |

## Final RC pass — legacy table tenant isolation + P0-4 negation fixes (2026-12-25)

- **Phase-2 DB tenant isolation:** new migration `supabase/migrations/20261225160000_legacy_tenant_isolation.sql` adds 27 actor-scoped `SECURITY DEFINER` RPCs for `memories`, `project_knowledge`, `studio_conversations` and `studio_conversation_messages`; revokes ALL direct table privileges from `PUBLIC`, `anon`, `authenticated` and `service_role`; grants RPC execute only to `service_role`; attaches `trg_brain_tenant_owner` to all four tables; and replaces `try_increment_conversation_revision` so it sets the actor scope. Direct table access fails closed with `permission denied`.
- **RPC-first app wiring with fail-closed fallback:** new `src/lib/brain/legacy-tenant-store.ts`. Memory, knowledge and conversation services, project message counts, `/api/memory`, `/api/memory/search`, conversation route writes and `scripts/litt-doctor.ts` prefer the actor-scoped RPCs. Direct fallback runs only when the client has no `rpc()` or PostgREST reports a genuinely missing function (`PGRST202`, `42883`, "Could not find the function"). Authorization/tenant errors (`42501`, `28000`, `PGRST301/302`, permission/tenant messages) never fall through and fail closed. Direct fallback reads and writes keep `owner_id` filters.
- **P0-4 negation fixes:** deterministic compose now strips clause-local negation before testing for a build ask, so "We don't have a website yet. Can you build one?" composes while pure negations do not. `isTextOnlyEditRequest` now checks an explicit no-image instruction before build shape, so "Build a website ... don't generate any photos" withholds image tools. Tests: `negation-regression-matrix.test.ts`, `deterministic-compose.test.ts`, `agent-loop-v2.text-only-edit.test.ts`.
- **Verification (executed on this machine):**
  - `pnpm exec vitest run` on the 47-file broad RC list plus 9 affected files (56 files total): **659 passed / 0 failed** (`rc-final-broad.log`).
  - Root `pnpm exec tsc --noEmit`: **exit 0** (`rc-final-tsc.txt`).
  - Isolated PostgreSQL 16 (WSL temp cluster, no production): **199 PASS / 0 FAIL** (`pg-isolated-final.log`). Covers migration `160000` apply/re-apply, revoked table privileges for all API roles, direct read/write denial, RPC cross-tenant read/write denial, blank-actor and anon/authenticated denials, memory scope/query/superseded filters, knowledge category/verification/superseded filters, conversation/message counts, message parent owner/project invariants, revision RPC, and `pg_dump`→`pg_restore` recovery.
  - Unit tests in `src/lib/brain/__tests__/legacy-tenant-store.test.ts` cover missing-RPC fallback, authorization fail-closed, actor/scope argument passing, and `KnowledgeService`/`updateConversationFields` behavior (14 tests).
- **Not done:** no push, merge, deployment, production migration, or paid provider call.

## Still open / not claimed
1. ~~Existing pre-Brain tables ... phase 2~~ — closed in the final RC pass above (migration `20261225160000`); production application still needs approval.
2. Migration `20261225150000` and the earlier Brain migrations are written and isolated-DB-proven, but **not applied to production**. Pre-apply production checks (grants, legacy message owner/project scan, backup/PITR restore) need production access and Larry's approval.
3. Feature gates remain off by default (`LITT_BRAIN_V1_STUDIO_BLOCK`, `LITT_BRAIN_V1_AUTO_INDEX`, `LITT_BRAIN_CONTEXT`, `LITT_BRAIN_V1_LIVE_CHECKS`); enable one at a time with live proof after Larry's approval.
4. Exact live store hours remain unverified without a free Brave key (monthly-cap decision by Larry) or a browser-fetch path; uncertainty must be reported.
5. No push, merge, deployment, or production migration was done.

## Reproduce

```bash
cd C:/Users/litbi/workspace/brain-v1-rc-20261225
pnpm exec vitest run src/lib/brain/__tests__/final-claim-check.test.ts src/lib/brain/__tests__/rc-integration.test.ts 'src/app/(app)/studio/components/CommandComposer.test.tsx'
pnpm exec vitest run <47-file broad list from rc-suite-broad.log>
pnpm exec tsc --noEmit
cd packages/litt-cli && pnpm exec vitest run src/__tests__/conversation-continuity.test.ts src/__tests__/brain-context-client.test.ts src/__tests__/account-model-sync.test.ts src/__tests__/ask-exec-mode.test.ts src/__tests__/controller-intent-routing.test.ts src/__tests__/canonical-runtime-path.test.ts
pnpm --filter @litlabs1/litt-cli build
timeout 180 wsl.exe -d Ubuntu -- bash -s < C:/Users/litbi/workspace/wsl-pg-test.sh
node C:/Users/litbi/workspace/live-brain-check.mjs
# Android: copy packages/litt-cli/dist via tar over ssh and run node index.js version
```
