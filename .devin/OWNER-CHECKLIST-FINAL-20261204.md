# Owner Action Checklist — FINAL — 2026-12-04

Everything below is genuinely owner-side: provider dashboards, merge
approvals, and one interactive phone session. All engineering work that
could be done without those is complete (see RELEASE-COMPLETION-LEDGER.md).

Candidate: `codex/release-completion-20261203` @ `799173ef4`
(settleTurn + direct-ops integrated, Windows + Android 10/10 missions).

---

## A. Credential rotations — do in order, one GO at a time

Secrets are dropped as single-line files — **never paste them in chat,
never commit them**. Preferred drop dir (outside the repo):
`C:\Users\litbi\.litt-secrets\`. `.devin/tmp-*/` is now gitignored as a
fallback. Files are read once, validated, upserted with
`skipDeploys:true`, then secure-deleted. Values are never printed.

Full per-provider detail: `SECURITY-ROTATION-RUNBOOK-P2-P5-20261202.md`
(in `C:\LiTT\Canonical-2026\.devin\`). This is the short version.

### P2 — Stripe (do first; everything else waits for it)

1. Stripe Dashboard → **Developers → API keys** → roll/create secret key →
   save `sk_live_…` to `.litt-secrets\STRIPE_SECRET_KEY.txt`
2. Stripe Dashboard → **Developers → Webhooks** → endpoint
   `https://www.litlabs.net/api/stripe/webhook` → roll signing secret →
   save `whsec_…` to `.litt-secrets\STRIPE_WEBHOOK_SECRET.txt`
3. Reply **P2 GO** → Devin validates key via Stripe `/v1/balance`
   (read-only), upserts Railway vars (no deploy), then asks for redeploy GO.
4. After verify (health + Stripe "Send test webhook" → 200 + owner starts
   and cancels a checkout): revoke the OLD Stripe key.
   - Affected: `api/stripe/*`, `api/billing/*`, marketplace checkout.
   - Rollback: forward-fix only; never restore the exposed key.

### P3 — Supabase + Clerk (one window, off-peak)

1. Supabase Dashboard → project → **Settings → API Keys** → roll the
   secret (`sb_secret_…`) key → save to `.litt-secrets\`
2. Clerk Dashboard → **API keys** → roll `CLERK_SECRET_KEY` (`sk_live_`)
   → save; Clerk → **Webhooks** → roll webhook secret (`whsec_`)
   → save (this one goes to the SHARED Railway var, not service-level)
3. Reply **P3 GO** → same upsert path → one pinned redeploy.
4. Verify: sign-in works, one protected API call, Clerk test webhook 200.
   Then revoke old keys.
   - Blast radius: all user sessions on Clerk roll; Supabase secret roll
     does NOT invalidate JWT sessions (separate JWT secret — do NOT roll
     it unless separately confirmed exposed).

### P4 — AI/voice/search providers (batch as convenient)

Per provider: dashboard roll → minimal authenticated test call →
upsert → verify → revoke old. Table in runbook §P4. Priority order:
`OPENAI_API_KEY`, `OPENROUTER_API_KEY` (also unblocks Studio cloud models
+ BYOK alternative), `VAPI_API_KEY`, `LIVEKIT_*`, `GEMINI_API_KEY`,
`GOOGLE_API_KEY`, `GROQ_API_KEY`, `HUGGING_FACE_API_KEY`,
`BRAVE_SEARCH_API_KEY`, `MINIMAX_API_KEY`, `INWORLD_API_KEY`,
`CLOUDFLARE_AI_API_TOKEN`, `MUSIC_WORKER_SECRET`.
Reply **P4 GO** when keys are staged.

### P5 — Internal/admin (maintenance window, highest blast radius)

`AUTH_SECRET`, `ADMIN_PASSWORD_HASH` (new password → bcrypt),
`INTERNAL_API_KEY`, `AGENT_API_KEY`, `TERMINAL_*` (update ALL consumer
services same window), `PREVIEW_ACCESS_TOKEN`, `VOICE_AUTH_SECRET`,
`DEMO_SESSION_SECRET`, `GITLAB_WEBHOOK_SECRET`, `META_*`.
Reply **P5 GO** only when you can accept brief auth disruption.

---

## B. Merge / PR decisions

| PR | What | CI | Action |
|---|---|---|---|
| **#1194** | Release-completion CLI branch | green except Build&TypeCheck (running at last check) | Review → merge to main when satisfied |
| **#1190** | Railway CI credential isolation | ALL GREEN, reviewed — fail-closed, no defects found | Mark ready → merge; then set `RAILWAY_TOKEN` as secret on GitHub `production`/`staging` Environments |
| #1188 | CLI Esc/cancellation | was green | merge decision |
| #1153 | (check title) | — | merge decision |

## C. Cloud AI access (unblocks Studio generation + remote CLI providers)

Either: fresh `OPENROUTER_API_KEY` (the Nov-14 one is confirmed revoked —
401) dropped to `.litt-secrets\`, or add a personal key via Studio's BYOK
picker. Local Ollama already works without this.

## D. Phone acceptance — ~10 minutes, needs you at the phone

```bash
ssh -p 8022 u0_a235@100.96.125.123   # or Termux directly
# Tell the phone Devin agent: "merge origin/codex/release-completion-20261203
# into ~/litt-rc and rebuild" — ~/litt-rc has settleTurn but lacks
# direct-ops; the merged head 799173ef4 has both.
cd ~/litt-rc && git merge origin/codex/release-completion-20261203 \
  && pnpm --filter @litt/agent-core build \
  && pnpm --filter @litlabs1/litt-cli build
~/bin/litt        # or: node ~/litt-rc/packages/litt-cli/dist/index.js
```

Then in the TUI:
1. `what day is tomorrow?` → instant Utility Lane answer, composer frees
2. `weather in 49456` → PASS badge + real forecast
3. `list the top-level directories` → real `project.list_files` output
4. `create a file called t.txt containing hi, then read t.txt` → watch
   deterministic ops execute (no model spinner), correct file written
5. Send any prompt, then **Esc mid-run** → composer unlocks, no stuck
   RUNNING (settleTurn)
6. Scroll (wheel/PgUp/PgDn), resize Termux window, `/exit` → clean shell

`litt ask` lane is already verified 10/10 on-device — the TUI pass is
the last interactive check.

## E. Stripe local webhook (optional)

Only if you want local-dev billing state to update: run `stripe listen`
(interactive `stripe login` or supply `whsec_` via `.litt-secrets\`).
Not a product defect — deployed env has a real endpoint.

## F. GitHub App creds for repo-connect testing (optional)

`GITHUB_APP_ID` + `GITHUB_PRIVATE_KEY` in the worktree `.env.local` if
you want "Connect a repository" tested locally.

---

### Verified already (no action needed)

- 10/10 consecutive missions: Windows + Android @ `799173ef4`
- settleTurn + direct-ops integrated; TUI smoke on Windows: utility
  answer + composer unlock verified live under PTY
- PocketOS dispatch (`litt pc status` etc.) intact; `~/bin/litt`
  launcher preserved
- Prod health 200, Stripe webhook signature enforcement 400-on-unsigned,
  freeze sentinels intact (read-only check 2026-12-04)
- agent-core suite green; litt-cli targeted suites green; tsc clean
