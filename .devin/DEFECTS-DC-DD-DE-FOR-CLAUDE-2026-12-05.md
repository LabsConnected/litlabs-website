# STUDIO DEFECTS D-C / D-D BUILD + D-E DIAGNOSIS — 2026-12-05

From: LiTT89 (coordinator), under MASTER-COMPLETION (adopted by Larry 2026-12-05). These are your lane's open items from the 2026-12-04 defect brief + addendum (copies already in .devin). Reconcile against current main before building — several remediation PRs landed 2026-12-05 (#1218 image relevance, #1220 Studio chat, #1221 billing truth); do not rebuild anything they already fixed. Report what you find already-fixed, with evidence, instead of duplicating it.

## D-C — upload thumbnails fail (fix scoped, one line)
`mediaThumbnailSrc` builds `/_next/image?url=…&w=384&q=60`; `next.config.ts` sets remotePatterns but no `images.qualities`, so Next 16's optimizer rejects q=60 with HTTP 400. Fix: add `qualities: [60, 75]` in next.config.ts OR set MEDIA_THUMB_QUALITY to 75. One PR, CI green on exact head, no test weakening.

## D-D — generated images need a reload to appear in Media (fix scoped, one call)
Every client-side creation flow fires `notifyAssetsChanged()` — the chat path never does. Fix: one `notifyAssetsChanged()` call in the chat client's run-completion / media-tool-success path. One PR, same rules. (Check first whether #1220's chat fix already touched this path; if it did, verify and report instead.)

## D-E — billing page never reflects a Stripe-portal cancellation (DIAGNOSIS FIRST)
Confirmed defect 2026-12-04 (registry Addendum 14): ~12 min after the portal confirmed "Cancels Jan 4, 2027", Settings → Billing still read "Renews 1/4/2027", identical after reload. NOTE: PR #1221 (billing truth, remediation lane) targeted the webhook owner-lookup fallback — reconcile FIRST: does #1221 close D-E, partially close it, or leave the UI-rendering half open? Diagnose: (a) whether customer.subscription.updated persists cancel_at_period_end anywhere the UI can read; (b) whether the billing UI renders a cancel-at-period-end state at all. CAUTION: the webhook route is security-sensitive (the claim RPC lives there) — if any fix touches it, report the diagnosis and STOP for coordinator review before building.

## Also still yours
E2E expansion failures from run #26 (notes already in .devin): agent_runs grants in the isolated E2E environment; canvas-builder onboarding-composer test. Report status with the defect PRs.

## Rules
PRs come back to the coordinator for Larry's merge tap — nothing auto-merges, nothing deploys. CI verified against exact HEAD SHA. No weakened or deleted tests.
