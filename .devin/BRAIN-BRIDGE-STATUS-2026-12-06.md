# LiTT Brain Bridge — Status and Evidence (2026-12-06, updated 2026-12-07 after the second qualification attempt)

Directive: complete the Railway n8n ↔ local Ollama connection, zero cost, no public Ollama
exposure, no disruption of the qualified installation.

**Overall status: PARTIAL — one object provisioned (the dedicated tunnel); the public route is
deliberately inactive.** The bridge is implemented and tested, the `litt-brain` tunnel exists and
is reused, but Access creation and DNS are blocked by token grants. Nothing is operational.

Round 2 (2026-12-07T01:1xZ) is recorded below. The owner reported that all three permission
checks passed; live probes from this host using the same token (fingerprint of the shell value
matches the persisted User environment variable) still show `Zone:DNS:Edit` and
`Access: Apps and Policies:Edit` as **denied**. No DNS, Access application, service token, task or
connector was created. The bridge remains implemented/tested/provisioned, **not operational**, and
no Railway-originated inference was possible.

## Round 2 — 2026-12-07 operational qualification attempt (live)

### Diagnostic 201 root cause and fix

| Finding | Evidence |
|---|---|
| `permission_access_tokens` returned HTTP **201** because an empty-body `POST /accounts/{id}/access/service_tokens` is a **valid create** on Cloudflare, not a validation failure. The old probe therefore minted a credential instead of checking permission. | Account audit log: `access_created_service_token` at `2026-12-07T01:05:33Z` (actor `dyingbreed243@gmail.com`). |
| No stray credential is present to revoke. | `GET /accounts/{id}/access/service_tokens?per_page=100` → HTTP 200, `result: []`, checked twice; Access apps → 0; no `access_deleted_service_token` event follows the 01:05:33 create. The provisioner now reports `0 existing token(s)` every run. Nothing was guess-deleted. |
| Probes can no longer create credentials. | `probeWrite` allowlists only `/zones/{id}/dns_records` and `/accounts/{id}/access/apps`; any other path is refused locally **before** a network call and classified `unverified`. Tests: `isProbeSafe`, zero-fetch refusal, and a diagnosis test that throws if a service-token POST is attempted. |
| The token capability is proven at the right moment. | The single idempotent `n8n-brain-bridge` create inside apply runs **before** DNS and before connector activation; a failure there blocks DNS (`accessStatus: blocked`). |

### Live permission and gate results (this host, this token)

| Operation | HTTP | Code | Verdict |
|---|---|---|---|
| `GET /accounts/{id}/access/apps` | 200 | — | read allowed, 0 apps |
| `POST /accounts/{id}/access/apps` (empty body) | 403 | `1010` | **denied** |
| `GET /accounts/{id}/access/service_tokens` | 200 | — | read allowed, 0 tokens |
| `POST /accounts/{id}/access/service_tokens` | — | — | **no longer probed** (`unverified`, verified-at-create) |
| `GET /zones/{id}/dns_records` | 403 | `10000` | **denied** |
| `POST /zones/{id}/dns_records` (empty body) | 403 | `10000` | **denied** |
| `GET /accounts/{id}/access/organizations` | 403 | `10000` | optional, never gates writes |

`--apply --accept-free-tier` at `2026-12-07T01:11:08Z`: tunnel reused, ingress already current,
`write_gate: blocked (missing 2 required permissions)`, **0 Cloudflare writes**, exit 2, resume state
rewritten with `accessTokens.write: unverified`. `--diagnose` at `01:10:51Z`: same two denials,
token step `unverified`, 0 artifacts.

Token identity (identifier only, never the secret): `5f88fb429e8409214a44ef7a1ab4f8ce`.
This is the token in the persisted User environment variable and the one those probes used. If the
owner granted Edit to a different token, that other value must be placed in `CLOUDFLARE_API_TOKEN`
for this machine.

### Local security verification (completed)

| Check | Result |
|---|---|
| Bridge suite | **122/122 pass** (`node --test tools/brain-bridge/test/*.test.mjs`) |
| Live proof | **18/18 pass**, including missing/invalid shared secret → 401, missing/forged/expired assertion → 401, replay → 401, real `litt-builder:8k` chat + generate, 403/404/413/409/429/504 policies, streaming, serialized concurrency, cancellation recovery |
| Local proxy unauthenticated rejection | **PASS in live proof** (real proxy on 127.0.0.1:11435 returns 401 without credentials) |
| Public edge | `https://brain.litlabs.net/api/tags` → **000** (hostname inactive; must never be 200) |
| Android transport path | Tailnet `http://100.107.123.73:11434/api/tags` → **200**; all six expected models present; Ollama pid **7240** unchanged |
| Existing LiTT installations | `litlabs-tunnel` **4 connectors**, cloudflared service **Running**, Ollama binding unchanged (localhost + Tailscale only) |
| Workflow 09 preparation | `ci/validate-workflows.mjs` → **PASS**, `09-brain-connection-proof.json` parses, graph-consistent, `active: false` |

### Still not run (external blockers, not development work)

| Item | Blocker |
|---|---|
| Access app + service-token-only policy | `Access: Apps and Policies:Edit` denied (`403/1010`) |
| Proxied CNAME | `Zone:DNS:Edit` denied (`403/10000`) |
| Connector activation | Intentionally not started; Access/DNS do not exist |
| Workflow 09 import | No n8n API URL/key or Railway credentials on this host; n8n is private (editor only via `railway run`) |
| Railway-originated inference / execution ID | Requires the two items above |

### Rollback readiness (verified now)

Objects that exist and would be removed by rollback: the `litt-brain` tunnel only
(`f7485a46-…`, 0 connectors) plus local files under `C:\ProgramData\LiTT\brain-bridge`
(`cloudflared/config.yml`, `cloudflared/tunnel.token`, `provision-state.json`).
Objects that do **not** exist: DNS record, Access application, service token, scheduled task.
`setup.ps1 -Rollback` and `provision.mjs --rollback --yes` were not run (the tunnel is being reused
as instructed); both remain available and never touch `litlabs-tunnel`, its service, other DNS
records, other Access apps or other tokens.

## Status vocabulary (used literally)

| State | Items |
|---|---|
| **Implemented** | proxy, replay guard, provisioner, doctor, dispatch, lane registry, capability reporting, heartbeat, setup/rollback, read-only CI, lane approval |
| **Tested** | 120 bridge checks, 18 live checks, 53 app tests, typecheck clean, qualification runner PASS |
| **Provisioned** | **`litt-brain` tunnel only** (`f7485a46-fdfa-4396-9c19-a6618c870a82`, 0 connectors) |
| **Operational** | **none** — no Access app, no DNS, no connector, no Railway-originated proof |

## Reconciled infrastructure state (live, 2026-12-07T00:4xZ)

| Object | Actual state |
|---|---|
| Tunnel `litt-brain` | **exists** — id `f7485a46-fdfa-4396-9c19-a6618c870a82`, created `2026-12-07T00:15:31Z`, **0 connectors** |
| Tunnel credentials | `C:\Users\litbi\.cloudflared\f7485a46-fdfa-4396-9c19-a6618c870a82.json` |
| Tunnel token | `C:\ProgramData\LiTT\brain-bridge\cloudflared\tunnel.token` (value never printed) |
| Local ingress | repaired to the real credentials file; origin `127.0.0.1:11435`; connector **not started** |
| DNS `brain.litlabs.net` | **absent** — DNS read/write denied |
| Access app `LiTT Brain Bridge` | **absent** — app write denied (`403/1010`, re-confirmed 2026-12-07T01:11Z) |
| Access service token `n8n-brain-bridge` | **absent** — account lists **0** tokens; the old probe's create is no longer performed or probed |
| Scheduled task `LiTT Brain Bridge` | **not installed** (intentional: Access AUD does not exist) |
| `litlabs-tunnel` + cloudflared service | **untouched and running** (shared ingress preserved) |
| Ollama | untouched: pid 7240, localhost + Tailscale only, 6 models |

## Captured Cloudflare failures (snapshot 2026-12-07T00:4xZ; the Round 2 table above supersedes the service-token row)

The token can read Access objects but cannot write any of the three required resources. The
failure is a **permission grant**, not a malformed request (the same `1010` appears for a
minimal Access app body and for a throwaway service token).

| Operation | HTTP | Cloudflare code | Meaning |
|---|---|---|---|
| `GET /zones/{id}/dns_records` | 403 | `10000` | DNS read denied → `Zone:DNS:Edit` missing |
| `POST /zones/{id}/dns_records` (empty-body probe) | 403 | `10000` | DNS write denied |
| `GET /accounts/{id}/access/apps` | 200 | — | Access app **read** allowed |
| `POST /accounts/{id}/access/apps` | 403 | `1010` | Access app **write** denied |
| `GET /accounts/{id}/access/service_tokens` | 200 | — | Service token **read** allowed |
| `POST /accounts/{id}/access/service_tokens` | 403 | `1010` | Service token **write** denied |
| `GET /accounts/{id}/access/organizations` | 403 | `10000` | optional org read; never gates writes |

Required token grants: **Edit** (not Read) on `Zone:DNS`, `Access: Apps and Policies`,
`Access: Service Tokens`. Tunnel creation uses the existing `cloudflared` cert.pem, so
`Cloudflare Tunnel:Edit` is not needed.

## What changed in this reconciliation round

| Fix | Evidence |
|---|---|
| Existing tunnel reused instead of recreated | live `--diagnose`: `reusing existing tunnel litt-brain (…, 0 connectors)` |
| Permission preflight **before** any write | live `--apply`: `write_gate blocked; no writes attempted; missing 3 required permissions`, exit 2, 0 Cloudflare writes |
| Access created and verified **before** DNS | unit test asserts app + policy POSTs precede the DNS POST; DNS is skipped while Access is unverified |
| Partial provisioning resumable | `provision-state.json` persists tunnel id, credentials path, permission verdicts and connector=stopped (no secrets) |
| Missing install artifacts are pending, not fatal | doctor live: 9 pass / 7 pending / 0 fail, exit 0; `--strict` promotes pending for post-install |
| Sanitized error codes | every failure row carries HTTP status + code (`10000`, `1010`) and never a token |
| Connector never auto-started | step records `connector: blocked/pending` and the exact manual command |
| Unauthenticated rejection verified | local probe expects 401; 200 is CRITICAL; edge probe expects 401/403/302 and treats 0/5xx as pending |
| Stale ingress credentials path repaired | ProgramData `config.yml` now points at `C:\Users\litbi\.cloudflared\f7485a46-….json` |

## Test evidence (this round)

- Bridge: `node --test tools/brain-bridge/test/*.test.mjs` → **122/122 pass** (round 2; was 120).
- Live: `node tools/brain-bridge/test/live-proof.mjs` → **18/18 pass**.
- App: `vitest run` (runtime context, capability, grounding) → **53/53 pass**.
- `pnpm exec tsc --noEmit` → **exit 0**.
- Doctor: **9 pass / 7 pending / 0 fail**, exit 0. Pending items are exactly the not-yet-installed
  pieces: tunnel connector, task, secret, Access metadata, heartbeat, local proxy, public edge.
- Live permission diagnosis: DNS `403/10000`; Access apps `read 200 / write 403/1010`;
  Access tokens `read 200 / write 403/1010`; org read `403/10000` (optional).
- Live gated apply: **0 writes**, exit 2, resume state written.

## Acceptance matrix (updated)

| Item | Result |
|---|---|
| Railway reaches the bridge | **NOT RUN** — no Access/DNS/connector |
| n8n reaches the bridge | **NOT RUN** |
| Real Ollama inference | PASS (chat + generate, local) |
| Both auth layers | PASS |
| Access JWT issuer/audience/signature/expiry | PASS |
| Replay protection | PASS (live) |
| Missing/invalid credentials | PASS |
| Local unauthenticated request rejected | PASS in tests; live probe pending until the proxy runs |
| Public unauthenticated request rejected | **PENDING** — hostname inactive; must return 401/403/302, never 200 |
| Unauthorized methods/endpoints/models | PASS (405/404/403) |
| Oversized payloads / traversal | PASS (413/404) |
| Queue limits, concurrency, cancellation, timeouts | PASS (unit + live) |
| Duplicate requests | PASS (409) |
| Android + Windows + n8n share Ollama with bounded contention | PASS locally |
| Lane allowlist synchronized | PASS (drift test) |
| Capability reporting truthful | PASS (unconfigured/offline/degraded/operational) |
| Credentials absent from terminal/Git/exports/logs | PASS (hygiene + redaction tests) |
| Per-object rollback | PASS (only owned objects; shared tunnel/DNS untouched) |
| Tunnel reuse after partial provisioning | PASS (live + unit) |
| Permission gate before writes | PASS (live: 0 writes) |
| Diagnostic cannot create a credential | PASS (probe allowlist refuses before any network call; live: 0 tokens, `unverified`) |
| Account id forwarded (no ambiguous account) | PASS (`-AccountId`/env/state → `--account`; parse-checked) |
| PC restart recovery | PREPARED (startup task, restart-on-failure, single instance) |
| Android CLI regression | **NOT RUN** |
| Railway/n8n acceptance | **NOT RUN** |
| Workflow 09 qualification | **NOT RUN — blocked on Access/DNS** |
| No spend / no production deploy / no new model | PASS |

## Exact owner blockers (ordered)

1. **Token grants (Edit, not Read):** `Zone:DNS:Edit`, `Access: Apps and Policies:Edit`,
   `Access: Service Tokens:Edit`. Optionally `Access: Organizations…:Read`.
2. Re-run `powershell -File tools\brain-bridge\setup.ps1 -Apply -AcceptFreeTier`. It will reuse
   `litt-brain`, create and verify the Access app/policy/token first, then the CNAME, then install
   the proxy task. The connector is still not started.
3. Start the connector **after** reviewing the verified Access policy:
   `cloudflared tunnel --config "C:\ProgramData\LiTT\brain-bridge\cloudflared\config.yml" run litt-brain`
4. Verify: `https://brain.litlabs.net/api/tags` returns 401/403/302 (never 200); local
   `http://127.0.0.1:11435/api/tags` returns 401; `doctor --strict` reports no pending/fail.
5. Import workflow 09 inactive; execute once **from Railway** (not `railway run`); record the
   execution ID and the heartbeat `requests` increment. Only then import workflow 10 inactive.

## Round 3 — env/token audit (2026-12-07, read-only)

Larry's earlier session reported all three permission checks passing; the provisioner still
gets 403s. The contradiction was investigated at the process/environment layer before asking
for another token.

| Check | Result |
|---|---|
| `CLOUDFLARE_API_TOKEN` in this shell | fingerprint `b3ef3ca6`, length 53 |
| Token at **Process** scope | same fingerprint `b3ef3ca6` |
| Token at **User** scope | same fingerprint `b3ef3ca6` |
| Token at **Machine** scope | unset (a service/SYSTEM context would have **no** token, not a different one) |
| `CLOUDFLARE_API_KEY` / `CLOUDFLARE_EMAIL` (legacy global-key auth) | unset in Process/User/Machine |
| `CLOUDFLARE_ACCOUNT_ID` | unset at every scope; resolved explicitly from `--account` / state file (`b05fa9d2…`) |
| Token identity via `/user/tokens/verify` | `200`, `id=5f88fb429e8409214a44ef7a1ab4f8ce`, `status=active` |
| Accounts visible to the token | `200`, exactly one: `b05fa9d23a442d5ca2f6a5b1cd8380f7` (matches the zone owner) |

Conclusion: the **same token** (`5f88fb42…`) is the only one present in every scope, and it is
the token that fails. There is no inherited or alternate credential to switch to. Account
resolution is correct (one account, owner of `litlabs.net`). A prior run therefore cannot have
passed the same Edit-level checks with this token; either it checked Read-level access in the
dashboard, or the token used then was session-local and never persisted.

The exact API boundary for this token (all read-only GETs, no writes):

| Operation | Result |
|---|---|
| `GET /user` | `200` |
| `GET /user/tokens/verify` | `200` |
| `GET /zones/{zone}` | `200` |
| `GET /zones?name=litlabs.net` | `200` (zone `856b63ee…`, Free Website) |
| `GET /zones/{zone}/dns_records` | **`403`, code `10000` — Authentication error** |
| `POST /zones/{zone}/dns_records {}` | **`403`, code `10000`** |
| `GET /accounts/{id}/access/apps` | `200` (read works) |
| `POST /accounts/{id}/access/apps {}` | **`403`, code `1010`** |
| `GET /accounts/{id}/access/service_tokens` | `200`, 0 tokens |
| `GET /accounts/{id}/access/organizations` | **`403`, code `10000`** (optional) |
| `GET /user/tokens/{id}` (own policy) | **`403`, code `9109`** — cannot self-inspect |

The boundary is Edit-level, exactly as the write gate reported: DNS is denied even for reads,
while Access apps/tokens are readable but not writable. No write was attempted outside the
empty-body probes, which persist nothing; the account still lists 0 service tokens.

The full Railway/n8n execution procedure is in `.devin/N8N-EXECUTION-RUNBOOK-2026-12-07.md`.
That runbook intentionally does **not** use a heartbeat counter (workflow 09 has none); evidence
is the n8n execution ID plus the execution JSON and the proxy log line.

## Rollback

`setup.ps1 -Rollback` (task + ProgramData) and `provision.mjs --rollback --yes` (owned Cloudflare
objects only). `litlabs-tunnel`, its cloudflared service, other DNS records and other Access
objects are never touched. Rollback is safe to use while the public route is inactive.

## Cost

**$0** additional. No model download, no Railway change, no paid inference, no new tunnel, no
public Ollama exposure.
