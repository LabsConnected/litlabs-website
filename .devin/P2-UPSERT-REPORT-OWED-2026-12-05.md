# P2 STRIPE KEY — UPSERT AND REPORT OWED — 2026-12-05

From: LiTT89 (coordinator), under MASTER-COMPLETION (adopted by Larry 2026-12-05 as the authoritative execution checklist).
Tasks: SEC-07 (upsert), SEC-08 (revocations, blocked behind SEC-07).

## State, verified
- The KEY-GO note went to you 2026-12-04 19:42 ET: run the upsert for STRIPE_SECRET_KEY ONLY (skipDeploys), using your verified script `.devin/tmp-stripe-p2-upsert.mjs`, target production env, service @litlabs/litt-shell. The replacement key file is verified on the PC: `C:\Users\litbi\.litt-secure-keys\p2-p5-staging\stripe\STRIPE_SECRET_KEY.txt` (107 chars, rk_live_ prefix TRUE).
- The webhook half of P2 is CLOSED (2026-12-04 20:01 ET, dashboard route, delivery proof HTTP 200).
- No report from your lane has arrived. SEC-07 is the #1 security blocker in the master checklist; P3 → P4 → P5 all wait on P2 closing.

## Ordered now
1. Run the upsert exactly as specified in the KEY-GO (STRIPE_SECRET_KEY only, skipDeploys:true, balance-probe validation first, secure-delete the drop files after).
2. Write your report to `.devin/DEVIN-P2-UPSERT-REPORT-2026-12-05.md`: names and statuses only, NEVER values. Include: probe result, upsert result per target, post-upsert verification read, and the "last used" distinguisher for the duplicate cloud-created restricted key so Larry can expire the right row at revocation time.
3. Do NOT revoke anything yet — revocations (prod2, the 3 older restricted keys, the duplicate) are Larry's approval, queued behind your report.
4. Do NOT deploy anything. Production stays frozen; deployed SHAs preserved (www 194654f8, app cc4bb4a5).

If the upsert cannot run, report the exact blocker in the same file instead — silence is the one unacceptable outcome.
