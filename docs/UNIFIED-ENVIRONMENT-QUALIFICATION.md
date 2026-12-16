# Unified Environment Qualification

Status: **NOT QUALIFIED.** No surface is called stable without execution
evidence recorded in `docs/CAPABILITY-RELEASE-LEDGER.md`.

Rule (Larry, 2026-12-15): stop adding features until Local, Mobile, and
Cloud behave consistently. No production deployment, database mutation,
paid service, project deletion, or public Ollama exposure without Larry's
explicit approval.

## 1. Production deployment approval gate — FIRST, still open

Root cause: Railway `@litlabs/litt-shell` (www) is GitHub-connected to
`main` with autodeploy enabled. **Merge = deploy.** Evidence: PR #1267
merged 2026-12-15 23:50 UTC (`2195ac2f`); live health moved from
`64afd489` to `2195ac2f` by 2026-12-16 00:05 UTC with no separate deploy
approval. Earlier the same mechanism moved live past approved `4015ca0d`.

Gate procedure (browser, Railway — cannot be done from repo code):

1. Railway project `litlabs-website` → production → service
   `@litlabs/litt-shell` → Settings → Source / GitHub autodeploy → **Disable**.
   (Railway docs: "Controlling GitHub Autodeploys" — Disable stops deploys
   on new commits; manual deploy is Command Palette → Deploy Latest Commit.)
2. Verify the toggle reads disabled and record date/time + screenshot in
   the ledger. Until verified, the gate is **BLOCKED**, not assumed.
3. Every production deploy after that: Larry approves the exact SHA →
   manual deploy of that SHA → health endpoint confirms that SHA →
   Larry phone proof → ledger entry. No approval, no deploy.
4. Optional hardening after autodeploy is off: enable **Wait for CI** so a
   manual deploy still cannot ship a red commit, and require PR review on
   `main`. Neither replaces step 1.

Until step 2 is verified: **no merges to `main` at all.** Branch + PR + CI
only. Open held PRs: #1269 (BYOK Stage 2/3), #1271
lane), #1271 (phone model changer / clean start), plus this qualification
PR.

## 2. Preserve uncommitted work

Local Canonical (`C:\LiTT\Canonical-2026`, branch
`dev/litt-remaining-20261215`, head `2942790f`, uncommitted changes per
2026-12-15 gap map) is under the permanent cleanup hold: nothing deletes,
moves, stashes, or commits it without Larry's exact approval. Preservation
= read-only inventory (branch, head, dirty file list, diff stat, untracked)
recorded in the ledger, then a Larry-approved patch/bundle copy. See
ledger for the current inventory state.

## 3. One authoritative release SHA

| Surface | SHA | State |
| --- | --- | --- |
| GitHub `main` | `3d4918f874afd3a588a220e91a57d144a4538159` | candidate base (PR #1270 merged 2026-12-16 00:19 UTC, again without a deploy gate) |
| Live www health | `2195ac2f` (2026-12-16 00:05 UTC) | auto-deployed, unapproved |
| Local Canonical | `2942790f` + uncommitted | not in main |
| PR #1269 head | `6ba3d4fb` | held |
| PR #1271 head | `390fdcca` | held |

Authoritative release SHA does not exist yet. It is created only when:
held PRs are integrated in dependency order on one branch, CI is green on
that exact head, Larry approves that exact SHA, and local + Android +
cloud all report it. Until then `2195ac2f` is the frozen base and nothing
merges.

## 4. Audit summary (config / auth / DB / AI / dependencies)

Verdict: **FAIL — not parity.** Full matrix in the ledger. Root causes:

- Three code versions (local dirty ≠ main ≠ previously live).
- BYOK code merged ahead of prerequisites: migrations
  `20261215160000` + `20261215170000` in main, **not applied** to
  production; `BYOK_CREDENTIAL_ENCRYPTION_KEY` presence in Railway
  unverified; `.env.example` missing BYOK/Mistral/Cloudflare names.
- Clerk TEST (local) vs Clerk production (live): identities, projects,
  and OWNER resolution do not travel. Local proof ≠ production proof.
- AI routing: main free chain is Gemini → OpenRouter-free → Groq;
  Mistral/Cloudflare env names exist in Railway but are **not** in
  `src/lib/llm.ts` `INCLUDED_FALLBACK_CHAIN`, so they are not Studio
  failover. PR #1270 reorders Groq-first + simple-chat fast lane; merged, live proof owed.
- Ollama: PC/Tailscale only, no production route, no Railway env names.
  PR #1269 pairing design is sound (hashed one-time code + device token,
  outbound relay, no URL column, LOCAL ONLY fails plainly) but unmerged,
  migration unapplied, local-agent client not shipped.
- Dependencies: only www + n8n online on Railway; terminal-server slept
  (health `terminal=degraded` 404). Terminal-dependent surfaces cannot
  work until Larry approves waking it or they are plainly disabled.
- Paid/OWNER gates in code are correct: default-deny paid, OWNER
  free-only, customer keys never charge Larry. Unproven live.

## 5. Mobile composer + model selector

Owned by PR #1271 (visible phone model changer, plain free-lane failures,
clean project start). Qualification does not duplicate it; acceptance is
Larry's phone proof after an approved deploy: selector reachable in the
"Ask LiTT anything" composer, model/mode change sticks, simple chat
answers or names the failed lane.

## 6. Free failover + Ollama pairing qualification

- Failover proof required live, in order: Gemini 429/bad-response →
  Groq answers; Groq limited → next free lane answers; all free lanes
  down → plain named-lane error, work preserved, no paid fallback.
  Mocked tests are labeled mocked and never count as live proof.
- Ollama: PR #1269 design + local-agent client + pairing Larry's PC +
  LOCAL ONLY online/offline/revoke proof. Ollama is never exposed
  publicly; no Railway env may point at the PC directly.

## 7. Automated parity + acceptance

- `src/lib/qualification/parity.ts` — fail-closed rules (release SHA,
  deployment gate, env names, migration drift, health waivers).
- `scripts/qualification-parity.ts` — read-only evidence CLI. Example:
  `EXPECTED_SHA=<sha> AUTODEPLOY_STATE=disabled ALLOWED_DEGRADED=terminal pnpm tsx scripts/qualification-parity.ts`
  Exit 1 on FAIL or BLOCKED. Evidence contains names/SHAs/statuses only.
- `tests/playwright/qualification-parity.spec.ts` — same acceptance spec
  for PC, Android viewport, and Cloud via `PLAYWRIGHT_BASE_URL` +
  `QUALIFICATION_EXPECTED_SHA`. Missing SHA fails closed.
- Customer journey acceptance (OWNER + normal customer, production Clerk):
  Sign up → Describe → Generate → Preview → Edit → Save → Publish with
  approval, mobile layout, isolation, persistence, plain errors.

## 8. Ledger

`docs/CAPABILITY-RELEASE-LEDGER.md` is the one authoritative capability
and release ledger. Every PASS needs execution evidence (command, SHA,
date, result). BLOCKED/FAIL stay visible; nothing is upgraded on intent.

## 9. Qualification integration candidate (2026-12-15)

One integration branch combines, first built on `main`/`live`
`3d4918f874afd3a588a220e91a57d144a4538159`, then updated from `main`
`9645fecf15c203a71ca634069bea630a02cb583e` after PR #1273 merged
(Railway autodeploy disabled and verified, so that merge did not
deploy; live remains `3d4918f8` until an approved manual deploy):

- PR #1273 Clerk canonical www proxy — head `d27bcfed`, now in `main`
  via merge `9645fecf`; identical files, no conflict on update
- PR #1271 visible phone model changer, plain free-lane failures, clean
  project start — head `8e57d6dd`
- PR #1272 qualification gate, parity checks, Create grid / FREE ONLY
  mockup — head `effe83d1`
- PR #1269 BYOK Stage 2 revocation/status + Stage 3 secure Ollama
  pairing relay — head `6ba3d4fb` (based on `2195ac2f`; its modified
  files are byte-identical on current main, so no drift)

Overlap resolution: `CommandComposer.tsx` keeps the visible
`FREE ONLY` + model chip (PR #1272 form, one tap opens the selector);
`CommandStudio.tsx` unions both wirings (composer chip, mobile sheet
model row, Create-grid prompt + Plugins routes). Clean start, plain
named free lanes, OWNER free-only, and no silent paid fallback are
preserved. Ollama is never exposed publicly; the local agent dials out.

This branch is **not** merged, deployed, or migrated. Exact-head CI on
the integration PR is the candidate evidence; live/phone proof is still
owed after any approved deploy.

### Approval steps (exact, in order)

1. Larry approves the exact integration head SHA named in the PR.
2. Confirm env names only (values via secure entry, never chat):
   `NEXT_PUBLIC_CLERK_PROXY_URL` **absent** in Railway production;
   `BYOK_CREDENTIAL_ENCRYPTION_KEY` present before BYOK live use.
3. Larry separately approves DB migrations, in order, with backup:
   `20261215160000` and `20261215170000` (already in main, unapplied),
   then `20261215200000_byok_stage2_revocation_ollama_pairing.sql`
   (this branch). No migration runs from this PR alone.
4. Merge the integration PR only on Larry's word; autodeploy stays off.
5. Manual deploy of www only, of that exact SHA; health must report it.
6. Larry phone proof: OWNER Google sign-in + persistence, visible
   FREE ONLY model chip + selector change sticks, clean start (old
   projects preserved in picker, none deleted), simple chat answers or
   names the free lanes tried, Create grid, normal-customer journey.
7. Update the ledger with that evidence before anything is called PASS.

### Rollback notes

- Before merge: close the PR / delete the branch; main and live are
  untouched, nothing to roll back.
- After an approved deploy: redeploy previous live SHA `3d4918f8`
  (www only, manual); Clerk proxy, selector, Create grid, and BYOK
  Stage 2/3 code revert with it.
- Migrations, if ever applied: `20261215200000` rollback drops
  `user_ollama_relay_jobs` then `user_ollama_devices`; its credential
  columns are additive and stay in place. Stage 1 tables stay unless
  Larry separately approves their removal. No project or data deletion
  is part of rollback.
