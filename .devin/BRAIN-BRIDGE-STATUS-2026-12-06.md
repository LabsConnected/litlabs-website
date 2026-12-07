# LiTT Brain Bridge — Status and Evidence (2026-12-06, reconciled after owner setup)

Directive: complete the Railway n8n ↔ local Ollama connection, zero cost, no public Ollama
exposure, no disruption of the qualified installation.

**Overall status: PARTIAL — one object provisioned (the dedicated tunnel); the public route is
deliberately inactive.** The bridge is implemented and tested, the `litt-brain` tunnel exists and
is reused, but Access creation and DNS are blocked by token grants. Nothing is operational.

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
| Access app `LiTT Brain Bridge` | **absent** — app write denied |
| Access service token `n8n-brain-bridge` | **absent** — token write denied |
| Scheduled task `LiTT Brain Bridge` | **not installed** (intentional: Access AUD does not exist) |
| `litlabs-tunnel` + cloudflared service | **untouched and running** (shared ingress preserved) |
| Ollama | untouched: pid 7240, localhost + Tailscale only, 6 models |

## Captured Cloudflare failures (sanitized, no credentials)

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

- Bridge: `node --test tools/brain-bridge/test/*.test.mjs` → **120/120 pass**.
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

## Rollback

`setup.ps1 -Rollback` (task + ProgramData) and `provision.mjs --rollback --yes` (owned Cloudflare
objects only). `litlabs-tunnel`, its cloudflared service, other DNS records and other Access
objects are never touched. Rollback is safe to use while the public route is inactive.

## Cost

**$0** additional. No model download, no Railway change, no paid inference, no new tunnel, no
public Ollama exposure.
