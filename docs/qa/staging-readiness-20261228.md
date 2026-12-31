# Staging Readiness Report — 2026-12-28

## Verdict

**Staging is not ready for broad user rollout.** Core project ownership, project lifecycle, Files, Static Preview, the Board UI, and the phone layout pass on staging. Physical Android real-device checks pass on the phone's Chromium, and the narrow-width Deploy layout defect is fixed on staging. Chat AI replies now pass on staging build `fa6a55457` through the free Cloudflare Workers AI lane; Shared Brain injection is still disabled because `LITT_BRAIN_KEY` is unset, and terminal execution is disabled. Ten migrations remain unapplied by design.

No production changes, deployments, merges, or paid-service activations were made.

## Latest update — Deploy-panel polish and AI credentials (2026-12-28)

### Deploy-panel polish (after Muse mobile verification)

Commit `6190a63ccbe53a955bfb7dbee8c907466243ceba` was pushed and deployed to staging only (workflow run `52338733070`, completed successfully). Staging `/api/health` reported `ok` with build `6190a63c` during desktop and mobile verification.

Changes in the polish commit:

- Project Health scroll area now has inset padding and horizontal clipping protection (`p-3 md:p-4`).
- Publish To choices stack in one column below the `sm` breakpoint instead of sitting in cramped two-column rows.
- Health action controls and icons use `shrink-0`/nowrap so they stay inside the panel.
- Deploy surface uses `justify-start` with `my-auto` on the inner content block, and mobile surface padding is reduced (`p-4 md:p-8`). This makes tall Deploy content scroll from the top instead of rendering above the scroll viewport; when there is free space, `my-auto` still centers the content.

Desktop verification (fresh staging session, 2560×1440 viewport so the board-positioned Deploy panel is on-screen):

- Deploy panel rendered fully inside the viewport: `436×260` at left `2031`, right `2467`; no horizontal document overflow (`scrollWidth 2560 = innerWidth 2560`).
- Deploy surface computed `justify-content:flex-start`, padding `28px`, `scrollTop 0`; the Deploy heading and Publish To section now start at the top of the surface (previously the top was clipped above the scroll viewport).
- The default desktop panel surface is shorter than its full content (`clientHeight 136`, `scrollHeight 403`), so the lower part of the Publish buttons requires scrolling inside the surface; the top no longer renders off-canvas within the panel. Project Health scroll area has `14px` padding and `420` px-tall cards stay inside the panel (`runAllInsidePanel:true`, `refreshInsidePanel:true`).
- Desktop screenshots: `.tmp/staging-qual-20261228/deploy-polish-after-desktop-page.png`, `deploy-polish-after-desktop-panel.png`, `deploy-polish-after-desktop-lint.png`.
- Note: at 1440 px desktop width the board places the Deploy panel at `x≈2031` (pre-existing board placement); the 2560 px viewport was used to capture the panel visibly without changing board behavior.

Mobile verification (fresh touch/mobile contexts at 360, 390, and 430 px):

| Width | Panel | Health wrapper padding | Health card width | Publish options | Lint gap | Horizontal overflow |
| --- | --- | --- | --- | --- | --- | --- |
| 360 px | `340.5×570` | `9.75px` | `319px` | `312.5px` wide, stacked | `4.9px` | none |
| 390 px | `370.5×570` | `9.75px` | `349px` | `342.5px` wide, stacked | `4.9px` | none |
| 430 px | `410.5×570` | `9.75px` | `364px` | `364px` wide, stacked | `4.9px` | none |

- At all three widths, health content stays horizontally inside its wrapper, Run all and Refresh controls stay inside the panel, Publish To is stacked and inside the Deploy surface, and there is no horizontal page overflow.
- Mobile screenshots: `.tmp/staging-qual-20261228/deploy-polish-after-mobile-{360,390,430}-top.png` and `...-lint.png`.
- Raw metrics: `.tmp/staging-qual-20261228/deploy-polish-after-audit-results.json`; audit script `deploy_polish_after_audit.mjs`.
- Focused regression tests from the polish commit: 3 files / 41 tests passed (`BoardPanelBindings.test.tsx`, `StudioDeploySurface.test.tsx`, `StudioHealthPanel.test.tsx`).

### AI credentials

Validated against staging env on 2026-12-28 (no values printed):

| Lane | Probe result |
| --- | --- |
| Groq | `401 Invalid API Key` |
| Gemini / Google | `401 API key not valid` |
| OpenRouter key | `200` valid key; configured free model `google/gemma-4-31b-it:free` returns upstream `429` |
| OpenRouter other free slugs | Mostly `404`/`429`; `nvidia/nemotron-3.5-lightning:free` returned `200` but streamed reasoning-only with empty `content` at a 120-token budget, so it is unsuitable as the default simple-chat lane |
| Cloudflare token verify | `200 active` |
| Cloudflare Workers AI | `200` for buffered and streaming calls on `@cf/meta/llama-3.3-70b-instruct-fp8-fast` and `@cf/mistralai/mistral-small-3.1-24b-instruct`; `@cf/meta/llama-3.1-8b-instruct` is deprecated (`410`) |

Finding: V2 already had Cloudflare Workers AI as a free managed provider, but V1 `src/lib/llm.ts` did not include it, so valid Cloudflare credentials were unused by simple chat and V1 chat while the other free keys failed.

Fix committed on the feature branch (staging only): `fa6a554577b5f94afb61acf3c5783328ee135fae` — add `cloudflare` to the V1 `LLMProvider` union, cost class, default models, generate/stream dispatch, and health payload; append Cloudflare as a free fallback before Ollama when `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_AI_API_TOKEN` are configured, excluding pinned/vision/transcription/BYOK chains. No paid lane was added.

- Local checks: `pnpm exec vitest run src/lib/llm.test.ts` — 22/22 passed (including new Cloudflare failover/generate tests); `pnpm exec tsc --noEmit` — exit 0.
- Staging deploy workflow run `52340669355` completed `success` for `fa6a554577b5f94afb61acf3c5783328ee135fae` (staging only); live staging proof is recorded in the deployment resolution subsection above.

### Staging deployment SHA resolution and functional chat qualification (after fix)

- Staging is serving `fa6a554577b5f94afb61acf3c5783328ee135fae`: `/api/health` returns `status: ok` with `build.detail: fa6a554577b5f94afb61acf3c5783328ee135fae`.
- Railway deployment `6bcc5bdf-0204-4d00-a8d1-5055a389755a` has status `SUCCESS` (service `@litlabs/litt-shell`, staging environment). Railway build logs show `pnpm build:webpack`, image push (`26.97s`), and `Healthcheck succeeded`. The deployment started at 16:49:52 UTC. The workflow log shows polls 1–22 returning the previous build `6190a63c` and poll 23 at 16:56:39 UTC returning `fa6a55457`, followed by `STAGING_DEPLOY_VERIFIED`. Workflow run `52340669355` concluded `success`.
- Cause of the earlier SHA mismatch: the staging build took about 6 minutes 40 seconds. Earlier checks landed during the build and correctly saw the previous build `6190a63c`. The workflow deployed to the requested staging service and commit; no stale-service or wrong-commit fault was found.
- Live staging chat qualification (`step3.mjs`, saved to `step3-results.json`): 13/13 passed. Simple chat returned a completed reply; the general chat turn completed with `provider: cloudflare`; assistant messages persisted as `completed`; cleanup succeeded. Railway deploy logs show `message:simple_chat ... provider="cloudflare"` and `message:sent ... provider="cloudflare"`.
- Buffered and streaming Studio qualification (`verify_studio_cloudflare.mjs`, saved to `studio-cloudflare-results.json`): 7/7 passed. Streaming SSE returned 9 text chunks and a `done` event with `provider: cloudflare`; the buffered Studio regenerate call returned HTTP `200`, `provider: cloudflare`, `model: @cf/meta/llama-3.3-70b-instruct-fp8-fast`, `latencyMs: 5155`, and a completed persisted reply. Railway logs show `message:regenerated ... provider="cloudflare"`. Test conversation and project were deleted (`200`).
- Free-tier and billing guard: Cloudflare API (`/accounts/{id}/observability/usage/limit`) reports `plan: free` (no Workers Paid or Enterprise plan). Workers AI free allocation is 10,000 Neurons per day, reset at 00:00 UTC; default text generation rate limit is 300 requests per minute. On Workers Free, usage above the daily allocation fails with an error rather than billing. Today's usage at 17:12 UTC was 9 inferences and `170.37` Neurons (about 1.7% of the daily free allocation). Llama 3.3 70B FP8 Fast unit pricing is $0.293/M input tokens and $2.253/M output tokens (26,668 / 204,805 Neurons per million tokens).
- Paid fallback guard in V1 `src/lib/llm.ts`: free lanes filter out `litt_paid` providers unless the server-derived `allowLittPaidProviders` is true. The simple-chat fast lane sets `allowLittPaidProviders: false`; the main messages lane derives it from server-side entitlements. Free chain order is Groq → Gemini → OpenRouter free → Cloudflare → local Ollama. Both live chat tests used Cloudflare; no paid provider was called. `OPENAI_API_KEY` exists in the staging env for entitled premium use, not as a free-lane fallback.

### Shared Brain integration

- Staging env still has no `LITT_BRAIN_KEY`; the webhook call to `https://n8n-production-313dbc71.up.railway.app/webhook/litt-brain-reader` is gated by `X-LiTT-Brain-Key` and fails safe to no Shared Brain context with `brain_context_unavailable reason="key_unset"`. Live chat logs on 2026-12-28 still show `reason="key_unset"`.
- No direct messaging channel to Freebuff Master exists in this repo or the available tools. The coordination request is recorded in `docs/qa/freebuff-master-brain-handoff-20261228.md`: confirm the Shared Brain webhook key owner, provide staging-only `LITT_BRAIN_KEY`, confirm the n8n reader workflow is active, and confirm whether `LITT_BRAIN_V1_STUDIO_BLOCK` should be enabled. Do not commit the key; configure it in the staging host and re-test `/api/brain/context` plus Studio logs.
- Exact Windows path for Freebuff Master: `C:\LiTT\Worktrees\studio-port-shell-20261227\docs\qa\freebuff-master-brain-handoff-20261228.md`.

## Staging identity and checkpoint

| Item | Verified value |
| --- | --- |
| Worktree checkpoint | `checkpoint-studio-connectivity-remediation-20261228` at `8eb3f3b22` |
| Local branch | `agent/studio-port-shell-20261226-rebase` (pushed; includes Deploy polish and AI fix/docs commits) |
| Staging web | `https://litlabslitt-shell-staging.up.railway.app` — commit `fa6a55457` |
| Staging terminal | `https://terminal-server-staging.up.railway.app` — commit `8eb3f3b2` |
| Staging database | `txsalzljvglbrnldikco.supabase.co` |
| Production database | `rokbfvuoqildggnhappy.supabase.co` (separate project; not touched) |
| Staging physical backup | `2026-12-28 07:54:37 UTC` — **COMPLETED** |
| Applied migration | Only `20261217120000_project_files_content.sql` (adds `project_files.content` and `content_encoding`) |
| Worktree before report | Clean; HEAD matched the checkpoint tag |

Backup and schema evidence is in `.tmp/staging-backup-20261228/` (ignored). It includes the pre-apply `project_files` record, post-apply full public-schema snapshot (186 tables, 613 constraints, 737 indexes, 560 policies, 42 triggers, 127 functions), ACL snapshot, and migration list.

Live staging health at `2026-12-28 17:12 UTC`:

- Web `/api/health`: `ok`; build `fa6a554577b5f94afb61acf3c5783328ee135fae`; database `supabase-sky-candle authoritative`; storage `Supabase Storage`.
- Terminal `/health`: `readiness: ready`; execution `disabled`; mode `none`; Docker `false`; sandbox provider `e2b`; sandbox state `failed`; active sessions `0`.

## Method

Live checks used:

- Playwright storage states created by `auth.setup` for two approved staging Clerk test users (`user-a.json`, `user-b.json`).
- Clerk-minted session JWTs for direct API checks.
- Staging-only test projects, all deleted after checks.
- Scripts and raw results in `.tmp/staging-qual-20261228/` (ignored): `step12-results.json`, `step3-results.json`, `board-tools-results.json`, `mobile-results.json`, `physical-android-results.json`, plus screenshots.

User A: `user_3MfTQVmSDrWZ4QVqaehwWxI49M0`. User B: `user_3MfTQSijUo9Dx8gtN2gNHd2saSS`.

## 1–2. Authentication, ownership, and project lifecycle

**Result: PASS — 28/28 checks.**

| Area | Result |
| --- | --- |
| Anonymous access | `/api/studio-projects`, project reads/creation, `/api/brain/context`, and project files return `401`. |
| Authenticated owner | Lists projects (`200`), creates blank-static project (`201`), reads it (`200`), sees it in own list. |
| Ownership isolation | User B gets `404` for user A's project read, rename, delete, files read/write, preview, and Brain context; user B's project list excludes user A's project. |
| Save and reopen | User A writes `index.html` (`200`), reads back identical content, lists it, renames the project, and reopens with the saved name and file content. |
| Static Preview | Runtime status `ready`, source `www-static`; preview URL serves saved HTML with `200 text/html` and the expected marker. |
| Delete | Owner delete returns `200`; subsequent read returns `404`; project disappears from the list. |
| Cleanup | Test project deleted. |

The live Studio UI also opened the saved project, listed its files, and rendered the saved HTML in the Preview iframe.

## 3. Chat and Shared Brain

**Result: PARTIAL — 11/13 checks passed; AI replies are blocked.**

Passing:

- `GET /api/brain/context?projectId=...` returns `200` with the expected payload shape: `project, nextTasks, parkedTasks, evidence, decisions, releaseState, openItems, projectFacts, generatedAt`.
- Conversation creation (`201`), listing, and message persistence work.
- User B gets `404` for user A's conversation and cannot see it in the project conversation list.
- Messages persist and remain readable after the turn.
- Brain context still returns `200` after chat sends.

Blocked:

| Provider lane | Observed failure |
| --- | --- |
| Groq | `401 Invalid API Key` |
| Gemini | `401` API key not valid / `ACCESS_TOKEN_TYPE_UNSUPPORTED` |
| OpenRouter free | `429` provider temporarily rate-limited upstream |

Observed behaviour:

- Simple chat `hello` returns `200` SSE, but the assistant message finishes with status `failed` and a provider-error text reply.
- General turn `Tell me one short fun fact about the ocean.` returns SSE `error`: `All LLM streaming providers failed...`.
- Staging logs show `message:simple_chat_failed` and `brain_context_unavailable reason="key_unset"`.
- Staging web env has no `LITT_BRAIN_KEY` and no `LITT_BRAIN_V1_STUDIO_BLOCK`; n8n Shared Brain injection is disabled.

No paid lane was used and no security or provider check was bypassed. The pending memory migration `20261225120000` may also be needed for `recallMemories` (`superseded_by` filter); it was not applied.

## 4. Board tools

**Result: PASS for UI/open checks — 11/11 checks.** The Board is chat-only on landing by design; the tool rail opens through an explicit Workspace sidebar summon (or the phone pull-up). `?tool=preview` alone readies the panel but does not reveal the Board on a returning load.

| Tool | Actual staging result |
| --- | --- |
| Preview | Opens live static iframe; iframe served saved `index.html` marker and paragraph (`Preview ready`). |
| Images | Opens the Asset Lake panel with Images/Video/Music tabs, composer, and `No images yet`; no error. Image generation was not triggered. |
| Files | Lists `index.html` and `style.css`; opens `index.html` in the editor with saved HTML content. UI Save was not exercised. |
| Code | Opens Code workspace with explorer and editor; renders `index.html` content. UI save/Save status was not exercised. |
| Browser | Opens proxied view for `https://example.com` through `/api/studio/browser/proxy`; iframe loaded example.com text; no block. |
| Terminal | Opens and fails closed: `Terminal unavailable (feature disabled)`, not connected, no start button. |
| Deploy | Opens deploy surface with publish readiness (`Workspace is ready`, target `LiTT Hosting`), two target options, and deploy control visible. **No deploy was triggered.** |

Not exercised during Board checks: actual image generation, saving edits from the Files/Code UI, running terminal commands, and any deployment.

## 5. Desktop and phone usability

**Desktop (1440×900):** Live Studio UI used for all checks above: project listing, Board rail with seven tools, Preview, Images, Files, Code, Browser, Terminal, Deploy, and returning to chat. Desktop checks passed.

**Phone layout (390×844, touch emulation): PASS — 10/10 checks.**

- Chat landing shows project picker, composer, menu, and `Board` pull-up tab; no horizontal page overflow (`scrollWidth 390 = innerWidth 390`).
- Pull-up opens the Board sheet with handle, `Back to chat`, all seven tool buttons, and no horizontal page overflow.
- Preview shows saved project content in the iframe.
- Files lists `index.html` and opens the editor with saved content.
- The tool strip scrolls to reach and open Deploy without error (no deploy triggered).
- `Back to chat` restores the composer and pull-up tab.
- Screenshots: `.tmp/staging-qual-20261228/phone-chat.png`, `phone-board-preview.png`, `phone-chat-return.png`.

Observation: for an unstyled HTML project with no background style, the Preview canvas shows the dark Studio background through the document, so default black text appears low-contrast (seen in `phone-board-preview.png`). Projects that set a background or template style are unaffected. This is a visual polish issue to verify/fix before presenting blank projects.

**Physical Android: PASS for 15/15 functional checks after the Deploy layout fix.**

- Device: Celero3 5G+, Android 14. Access: Tailscale SSH to Termux (`u0_a235@100.96.125.123:8022`) using the existing `~/.ssh/litt_phone` key. No SSH keys or security settings were changed.
- Real phone browser: Chromium 159.0.8154.58 running in Termux on the phone, driven over Chrome DevTools Protocol with a 390×844 mobile viewport, Android user agent, touch enabled, and real CDP touch events.
- Passed: authenticated Studio loads the saved project; chat landing shows composer, project picker, menu, and Board pull-up tab; no horizontal overflow; touch opens the Board sheet with handle, Back to chat, and all seven tools; Preview renders saved HTML/CSS in the iframe; Images opens the Asset Lake panel; Files lists both files and opens `index.html` in the editor; Code opens explorer/editor; Browser proxies `https://example.com`; Terminal opens and fails closed; Deploy opens with controls, keeps health checks contained above the deploy controls, and triggers no deploy; Back to chat restores composer and pull-up tab.
- Evidence: `.tmp/staging-qual-20261228/physical-android-results.json` and screenshots `android-real-chat.png`, `android-real-preview.png`, `android-real-files.png`, `android-real-terminal.png`, `android-real-deploy.png`.

**Phone Deploy layout fix — verified on staging build `40e2477f9`:**

- Cause: the Deploy panel capped Project Health at 40% height with visible overflow, so its long check list drew through the deploy controls on narrow screens.
- Fix (commit `40e2477f9`, commit already pushed to the feature branch; no merge or production deploy): the Project Health block now scrolls inside its 40% area (`overflow-y:auto`), and the Deploy surface starts at the top below the `md` breakpoint (`justify-start md:justify-center`).
- Real-phone checks at 360, 390, and 430 px: the health block reports `overflow-y:auto`, its content scrolls, the Deploy surface starts below it, and the Publish target stays inside the Deploy surface. No horizontal overflow was present.
- Before screenshots: `.tmp/staging-qual-20261228/deploy-before-360.png`, `deploy-before-390.png`, `deploy-before-430.png`; full-panel crops `deploy-panel-before-360.png`, `deploy-panel-before-390.png`, `deploy-panel-before-430.png`.
- After screenshots: `.tmp/staging-qual-20261228/deploy-after-360.png`, `deploy-after-390.png`, `deploy-after-430.png`; full-panel crops `deploy-panel-after-360.png`, `deploy-panel-after-390.png`, `deploy-panel-after-430.png`.
- Raw results: `.tmp/staging-qual-20261228/deploy-before-results.json`, `deploy-after-results.json`.
- Local regression tests: 31/31 passed in the BoardPanelBindings and StudioDeploySurface suites. Desktop CSS keeps `justify-content:center` at `md` and above.

**Limit:** Termux could not capture the screen or inject touches into the separate Android Chrome app (`screencap` exited 1; `input` lacked `INJECT_EVENTS`). The results above are from Chromium 159 on the physical phone, not the Android Chrome app. Owner manual verification in Android Chrome is pending.

## 6. Secure, free hosted terminal execution

**Decision: keep E2B disabled.** No hosted terminal execution was enabled.

Current enforcement from `terminal-server/isolation-policy.ts` and `sandbox/*`:

- Host shells are allowed only in a trusted local environment: `NODE_ENV=development|test`, no hosting markers, two explicit local opt-ins, and a loopback bind with no proxy/tunnel headers.
- Production-like/Railway hosting fails closed unconditionally. Docker mode does not override it; there is no override variable.
- Sandbox execution is a separate dimension. It opens only with a real provider plus a fresh, fully green canary, and for the routed `workspace.exec` surface also requires routing-enabled environment and owner allowlist.
- Only two providers exist in code: E2B and `DisabledSandboxProvider`; no other hosted vendor is integrated.

Staging health now: `terminal.execution=disabled`, `mode=none`, `isolation=unsafe`, `docker=false`, `sandbox.execution=disabled`, `provider=e2b`, `state=failed` (last canary `2026-12-28T15:31:39Z`).

Zero-cost hosted options checked on 2026-12-28:

| Option | Free offer | Fit / limitation |
| --- | --- | --- |
| E2B Hobby | $0/month, $100 one-time usage credits; 10 concurrent, 1-hour max session, 8 vCPU / 8 GiB; no card to start (some accounts require a one-time $5 verification card) | Closest path: provider code already exists. Still needs a valid key/template and a fresh green canary. Credits are finite; no paid plan should be activated. |
| Daytona Starter | $0/month plus free compute credits (sources differ on card requirement) | Not integrated. Needs a new provider adapter and canary verification. |
| Modal Starter | $0/month plus recurring monthly compute credit | Not integrated. Needs a new provider adapter and canary verification. |
| Vercel Sandbox Hobby | Monthly allowance (about 5 CPU-hours, 420 GB-hours memory, 5,000 creations; 45-minute sessions) | Not integrated. Needs a new provider adapter and canary verification. |
| Cloudflare Sandboxes | Requires Workers Paid plan | Excluded: not free. |
| Local operator shell / Android Termux | Operator's own machine/device | Not a tenant-isolated hosted service; suitable only for owner-operated local use. |

Recommendation: no zero-cost hosted terminal can be switched on today without (a) valid provider credentials, (b) a green isolation canary, (c) for non-E2B vendors, a new provider implementation, and (d) explicit owner approval. Keep E2B disabled until those are approved and proven. Do not treat local/Termux as a staging tenant terminal.

## 7. Remaining migrations review and recommendation

Ten pending migrations were reviewed from SQL. **None were applied.**

| Migration | Change | Risk / note |
| --- | --- | --- |
| `20261203000000_message_sources.sql` | Add nullable `sources jsonb` to messages | Low; additive. |
| `20261215160000_user_provider_preferences.sql` | New service-role-only provider preferences table | Low/medium; new table. |
| `20261215170000_user_provider_credentials.sql` | New encrypted credential vault and audit tables, service-role only | Medium; security-sensitive secrets storage. |
| `20261216180000_user_last_active_context.sql` | Additive columns on `user_active_project` | Low. |
| `20261225120000_memory_decision_supersede.sql` | Additive memory columns/indexes (`superseded_by`) | Low/medium; likely needed for memory recall filter. |
| `20261225130000_brain_v1_tenant_isolation.sql` | Guard functions, Brain RPC wrappers, audit table, owner guards on `brain_tasks`/`brain_live_checks`, parent-owner trigger on messages | High; header says written only, requires explicit approval and backup. |
| `20261225140000_brain_tasks_and_live_checks.sql` | Create `brain_tasks` and `brain_live_checks` with RLS, privileges, triggers | Medium/high; review dependency order with `20261225130000`. |
| `20261225150000_brain_v1_read_isolation.sql` | Read RPCs; revokes direct SELECT on Brain tables; append-only audit | High; changes read access model. |
| `20261225160000_legacy_tenant_isolation.sql` | Actor-scoped RPCs for memories, project knowledge, conversations, messages; revokes all direct table privileges from `service_role`; tenant and immutable-field triggers | Highest risk; needs writer audit before apply. |
| `20261226170000_brain_prod_schema_drift_repair.sql` | Idempotent drift repair re-adding `sources`, agent-mode columns, memory columns, earlier DDL | Medium; review overlap/order with earlier migrations. |

Recommendation:

1. Do not run a blanket `db push`.
2. Take a fresh physical backup immediately before any apply, even though the 07:54 UTC backup exists.
3. Apply additive low-risk migrations individually only after explicit approval.
4. Defer the tenant-isolation group (`20261225130000`–`20261225160000`) until the writer audit is complete, especially direct `service_role` reads/writes that `20261225160000` would revoke. Apply in reviewed dependency order and test on staging with an approved backup/rollback plan.
5. Treat production apply as a separate, unapproved change.

## Blockers and approvals needed

| Blocker | What is needed |
| --- | --- |
| Chat replies | PASS on staging build `fa6a55457` through Cloudflare Workers AI: simple chat, general chat (streaming), and buffered Studio regenerate all completed with `provider: cloudflare`; Cloudflare account is Workers Free, and usage was 170.37 / 10,000 Neurons at 17:12 UTC. No paid fallback was used. Groq/Gemini keys remain invalid and OpenRouter free remains rate-limited; keep no paid lane enabled. |
| Shared Brain injection disabled | `LITT_BRAIN_KEY` (and any required Brain v1 flag) configured for staging; confirm n8n endpoint and active reader workflow with Freebuff Master. Handoff document Windows path for Freebuff Master: `C:\LiTT\Worktrees\studio-port-shell-20261227\docs\qa\freebuff-master-brain-handoff-20261228.md`. No direct agent-to-agent channel was available. |
| Memory recall | Review and approve/apply `20261225120000` (and related Brain migrations) with backup. |
| Terminal execution | Keep E2B disabled. To qualify, provide valid E2B credentials/template, get a fresh green canary, and confirm owner allowlist with approval. Any non-E2B hosted provider needs integration first. |
| Phone Deploy manual Chrome check | Mobile Deploy overlap fix is on staging at `6190a63cc` (polish pass verified at 360/390/430 px and desktop); owner manual check in Android Chrome is pending. |
| Android Chrome app UI | Termux cannot capture or inject input into the separate Android Chrome app; use adb or a manual check if that specific app UI must be verified. |
| Tenant isolation migrations | Writer audit + explicit approval + fresh backup before applying `20261225130000`–`20261225160000`; no direct privilege revokes without proof. |
| Production / merge / deployment | Explicit approval required; none performed in this qualification. |

## Evidence index

All under ignored `.tmp/staging-qual-20261228/` unless noted:

- `step12-results.json` — auth/ownership and project lifecycle (28/28).
- `step3-results.json` — Chat/Shared Brain (11/13).
- `board-tools-results.json` — seven Board tools (11/11).
- `board-desktop.png` — desktop Board with tools.
- `mobile-results.json` — phone layout (10/10).
- `phone-chat.png`, `phone-board-preview.png`, `phone-chat-return.png` — emulated phone screenshots.
- `physical-android-results.json` — real-phone Chromium checks (14/14).
- `android-real-chat.png`, `android-real-preview.png`, `android-real-files.png`, `android-real-terminal.png`, `android-real-deploy.png` — real-phone screenshots.
- `android-deploy-isolated.png`, `android-deploy-panel.png`, `android-real-before-deploy.png` — real-phone Deploy overlap reference before the fix.
- `deploy-before-{360,390,430}.png`, `deploy-panel-before-{360,390,430}.png`, `deploy-after-{360,390,430}.png`, `deploy-panel-after-{360,390,430}.png` — before/after phone-width screenshots.
- `deploy-before-results.json`, `deploy-after-results.json` — width measurements.
- `deploy-polish-after-audit-results.json`, `deploy_polish_after_audit.mjs`, `deploy-polish-after-desktop-{page,panel,lint}.png`, `deploy-polish-after-mobile-{360,390,430}-{top,lint}.png` — post-polish staging desktop/mobile evidence.
- `validate-ai-creds-results.json`, `probe-free-lanes-results.json`, `probe_free_lanes.mjs` — AI credential probes (no secret values).
- `step3-results.json`, `step3-results.before-cloudflare.json` — chat/Shared Brain qualification before and after the Cloudflare fix.
- `verify_studio_cloudflare.mjs`, `studio-cloudflare-results.json` — buffered + streaming Studio qualification via Cloudflare Workers AI.
- `cloudflare-plan-usage.json` — Cloudflare Workers Free plan and daily Neuron usage check.
- `.tmp/staging-backup-20261228/` — DB backup/schema/migration evidence.
- `tests/playwright/.clerk/user-a.json`, `user-b.json` — staging auth storage states; treat as sensitive and do not commit.

No production database was read or written, and no merge, deploy, or paid-service activation was performed.
