# Supabase Credential Repair — PREP ONLY (no execution authorized)

Date: 2026-12-05 · Status: PREPARED, NOT EXECUTED · Owner approval required before any change.

## Verified facts (evidence, not assumption)

- Railway project `litlabs-terminal-server` (id `69a241af-cd1b-4cf1-baff-f5a6a5a5d7d5`,
  LiTree B's Projects) has environments `staging` + `production` and services
  `web`, `litlabs-terminal-server`, `litt-voice-worker`.
- **Production `litlabs-terminal-server` SERVICE** (the one serving
  `litt ask --remote`): `SUPABASE_URL` → `rokbfvuoqildggnhappy.supabase.co`,
  `SUPABASE_SERVICE_ROLE_KEY` = stale `sb_secret_` → Supabase 401
  "Unregistered API key" on users REST AND `get_user_balances` RPC
  (probed via `railway run`, status codes only — no key material printed).
- **Production `web` SERVICE**: same Supabase project
  (`rokbfvuoqildggnhappy`), VALID `sb_secret_` key — users REST 200,
  `get_user_balances` RPC 200. This is the "other service's secret" —
  do NOT copy it (isolation requirement).
- **Staging `web` service**: valid key but points at a DIFFERENT Supabase
  project (`txsalzljvglbrnldikco`) — staging is not project-aligned with prod.
- **Staging `litlabs-terminal-server` service**: placeholder config
  (`placeholder.invalid` URL, `placehol…` key) — NOT wired to real Supabase.
  A credential swap there validates nothing end-to-end.
- `litt-voice-worker`: no Supabase env in either environment (unset).
- Symptom: every `litt ask --remote` fails at the billing gate with
  "Billing service unavailable" (reproduced live on Windows and Android,
  runIds `run_1796505397873_tr2ao2`, `run_1796505404873_7qmtqn`,
  `run_1796506154803_d5rha5` — still failing after the `web` service was
  confirmed healthy, proving the failing surface is the
  `litlabs-terminal-server` service specifically).
- `litt whoami` on both devices = Larry Bol (`user_3GsAlPRx3ihYhftgAQ8Owr1uxzF`,
  Clerk OAuth).

## Repair plan (requires explicit authorization)

### 1. Target verification (re-run before touching anything)

- Confirm `litlabs-terminal-server` prod `SUPABASE_URL` points at the SAME
  Supabase project as `@litlabs/litt-shell` and `litlabs-website`
  (compare project ref in the URL host — do not print keys).
- Confirm required scope: terminal-server needs service-role-level access
  for billing-gate reads (`get_user_balances` RPC + user lookups). A
  dedicated `sb_secret_` key scoped to this project is preferred over
  copying litt-shell's key (service-specific isolation; rotation of one
  service must not break the other).

### 2. Credential issuance (Supabase dashboard or CLI, owner action)

- Create a NEW secret API key for the terminal-server Supabase project,
  named e.g. `litt-terminal-server-prod`.
- Do NOT reuse or copy the litt-shell or website key values.
- Record only the key NAME/fingerprint in coordination docs — never the
  value. Store the value directly into Railway (see step 3); never into
  git, chat, or logs.

### 3. Staging — WIRED with isolated credentials (2026-12-05)

DONE (staging only, no production contact): staging `litlabs-terminal-server`
service now carries the staging Supabase project's own credentials —
`SUPABASE_URL`/`NEXT_PUBLIC_SUPABASE_URL` → `txsalzljvglbrnldikco.supabase.co`,
`SUPABASE_SERVICE_ROLE_KEY` (staging-project JWT, distinct value),
`NEXT_PUBLIC_SUPABASE_ANON_KEY` — copied from the staging `web` service via
`railway run` env injection + `railway variable set --stdin` (values never
printed). Verified: users REST 200, `get_user_balances` RPC 200. Sourced
from the STAGING project — NOT production `rokbfvuoqildggnhappy`, NOT any
production key. Set with `--skip-deploys`; takes effect on next staging
deploy.

This gives a real staging target for mechanism validation: set a variable,
redeploy staging service, exercise the billing-gate code path against the
staging Supabase project. It does NOT and must NOT validate against the
production database (per constraint).

### 3b. Production credential replacement — EXACT PROCEDURE (awaiting owner approval)

Scope: ONE variable on ONE service — `SUPABASE_SERVICE_ROLE_KEY` on Railway
service `litlabs-terminal-server`, environment `production`, project
`69a241af-cd1b-4cf1-baff-f5a6a5a5d7d5`. Nothing else is touched.

**Step 0 — pre-flight (read-only, ~2 min)**

- `railway status` in a linked checkout → confirm project/environment/service.
- Re-probe current state (status codes only, no values):
  `node C:\LiTT\Temp\remote-qual\sb-probe.mjs` under `railway run` for the
  prod `litlabs-terminal-server` service — expect 401 (confirms still broken).
- Snapshot current variable NAMES (not values): `railway variables --service
  litlabs-terminal-server --environment production --kv` → record that
  `SUPABASE_SERVICE_ROLE_KEY` exists. Note: current value is already invalid;
  no valid-value backup exists or is needed.

**Step 1 — issue the dedicated key (owner, Supabase dashboard)**

- Supabase Dashboard → project `rokbfvuoqildggnhappy` → Settings → API Keys
  → create new secret key named `litt-terminal-server-prod`.
- Do NOT copy/reuse the `web` service's key or any litt-shell/website key.
- The owner pastes the value directly into the Railway variable set command
  (Step 2) or into a local temp file with restrictive ACL — never into git,
  chat, tickets, or logs. Delete any temp copy immediately after.

**Step 2 — set the variable (staging-proven mechanism, prod target)**

- Preferred (value never touches shell history or logs):
  `railway variable set SUPABASE_SERVICE_ROLE_KEY --stdin --service
  litlabs-terminal-server --environment production` — paste value at prompt,
  or pipe from a temp file then `Remove-Item` it.
- Alternative (if stdin unsupported): `railway variables --set
  "SUPABASE_SERVICE_ROLE_KEY=<value>"` executed by the owner directly.
- Trigger redeploy of that service only (Railway auto-deploys on variable
  change; if `--skip-deploys` was used, redeploy manually via Railway
  dashboard/MCP `accept-deploy`).

**Step 3 — verify (in order; stop at first failure)**

1. Probe (status codes only): users REST + `get_user_balances` RPC via
   `railway run` + `sb-probe.mjs` → expect 200/200.
2. `litt ask --remote "Reply with exactly: OK"` on **Windows** → expect
   completed run, exit 0, real model response.
3. Same on **Android** (`ssh litt-phone`, `~/litt-rc`) → expect exit 0.
4. One cancellation check: start a longer `--remote` ask, interrupt
   mid-stream → run settles cancelled, no hang.
5. `litt whoami` unchanged on both devices.

**Step 4 — rollback**

- If Step 3 fails: set `SUPABASE_SERVICE_ROLE_KEY` back to the prior
  (already-invalid) value — prod returns to its current broken-but-known
  state; OR delete the variable if Railway history shows it was unset.
  Redeploy service. No data or schema changes exist to roll back — this is
  a read-only credential swap.
- If a previously VALID value is later found in Railway variable history,
  restore that instead.
- Rollback does NOT touch `web`, `litt-voice-worker`, staging, or any
  litt-shell/website Supabase key.

### 4. Post-repair closeout (only after Step 3 all-green)

- Record runIds + timestamps in this doc; mark REMOTE inference QUALIFIED.
- Update `QUALIFICATION-REPORT.md` → CLI qualification closed permanently;
  transition to maintenance-only support.
- Leave staging credentials as-is (isolated staging project — correct).

## Explicit non-goals / holds

- No production variable changes, no redeploys, no Supabase dashboard
  changes until Larry authorizes Steps 1–3.
- No key values in this document, tickets, or agent transcripts.
- Do not "fix" by pointing terminal-server at a different Supabase
  project — verify same-project targeting first.
