# LiTT Brain Bridge

Railway n8n → Cloudflare Access → Cloudflare Tunnel → local security proxy → Ollama on LITREECEO.

Status: **proxy implemented and proven locally; dedicated `litt-brain` tunnel provisioned; Access/DNS and Railway-side proof are owner-gated.**
See `.devin/BRAIN-BRIDGE-STATUS-2026-12-06.md` for the acceptance matrix and evidence.

```
n8n (Railway)
   │  HTTPS + CF-Access-Client-Id / CF-Access-Client-Secret + X-LiTT-Bridge-Secret
   ▼
Cloudflare Access (service-token-only policy, no anonymous bypass)
   ▼
Cloudflare Tunnel  ── outbound only, dedicated tunnel "litt-brain"
   ▼
127.0.0.1:11435  tools/brain-bridge/server.mjs   ← the only origin cloudflared may use
   ▼
127.0.0.1:11434  Ollama (unchanged binding)
```

Ollama keeps `OLLAMA_HOST=127.0.0.1:11434`. No LAN listener is added, no Funnel, no
public Ollama exposure. Stopping the proxy or the tunnel is the kill switch.

## Endpoints

| Method | Path            | Purpose                              |
| ------ | --------------- | ------------------------------------ |
| GET    | `/api/tags`     | model discovery                      |
| POST   | `/api/chat`     | chat inference (stream or buffered)  |
| POST   | `/api/generate` | completion inference                 |

Everything else is `404`; a wrong method on those paths is `405`. Model creation,
deletion, pulls, pushes, shell and file access are impossible: the bridge can only
reach these three paths, and the upstream origin is fixed in config.

Only `litt-builder:8k` is allowed by default. Enabling another installed model is an
explicit `BRIDGE_ALLOWED_MODELS` change (comma-separated, exact names, no wildcards).

## Security boundaries

- **Two auth layers, both mandatory.** Cloudflare Access service-token JWT (RS256,
  verified locally against the Access cert set, including issuer/audience/expiry) and
  a shared-secret header compared in constant time.
- **Replay protection.** Cloudflare mints a fresh assertion per request, so a repeated
  `Cf-Access-Jwt-Assertion` is rejected (hashed, bounded, TTL cache).
- **Fail closed.** No secret, no `ACCESS_TEAM_DOMAIN`, or no `ACCESS_AUD` → the process
  exits non-zero. There is no dev bypass flag.
- **Loopback only.** Bind and upstream must be loopback addresses; `loadConfig` refuses
  anything else, including `0.0.0.0` and Tailscale/LAN addresses.
- **Bounded requests.** Body size cap, request/queue/inference timeouts, per-client rate
  limit, one concurrent inference, bounded FIFO queue, duplicate-body rejection.
- **Truthful failure.** Offline brain → `503 {"error":"brain_offline"}`; timeout → `504`;
  circuit open → `503 {"error":"brain_unavailable"}`. No paid fallback is ever invoked.
- **No content in logs.** One JSON line per request: method, path, model, status,
  duration, bytes. Never bodies, prompts, headers or credentials.

## Configuration

| Variable                       | Default                              | Notes |
| ------------------------------ | ------------------------------------ | ----- |
| `BRIDGE_SECRET`                | —                                    | ≥32 chars. Prefer `BRIDGE_SECRET_FILE`. |
| `BRIDGE_SECRET_FILE`           | —                                    | Path outside the repo, ACL-restricted. |
| `ACCESS_TEAM_DOMAIN`           | —                                    | e.g. `master-lit.cloudflareaccess.com`. |
| `ACCESS_AUD`                   | —                                    | Access application AUD tag. |
| `ACCESS_CERTS_URL`             | `https://<team>/cdn-cgi/access/certs`| Override used by tests only. |
| `UPSTREAM_URL`                 | `http://127.0.0.1:11434`             | Must be loopback. |
| `BRIDGE_BIND_HOST` / `_PORT`   | `127.0.0.1` / `11435`                | Must be loopback. |
| `BRIDGE_ALLOWED_MODELS`        | `litt-builder:8k`                    | Comma-separated exact names. |
| `BRIDGE_MAX_BODY_BYTES`        | `262144`                             | Oversized → 413. |
| `BRIDGE_MAX_QUEUE`             | `2`                                  | Full queue → 429. |
| `BRIDGE_QUEUE_WAIT_MS`         | `60000`                              | Queue deadline → 503. |
| `BRIDGE_INFERENCE_TIMEOUT_MS`  | `300000`                             | → 504. |
| `BRIDGE_RATE_LIMIT_PER_MIN`    | `30`                                 | → 429 + `Retry-After`. |
| `BRIDGE_CIRCUIT_FAILURES`      | `3`                                  | Consecutive upstream failures. |
| `BRIDGE_CIRCUIT_COOLDOWN_MS`   | `30000`                              | Half-open after cooldown. |
| `BRIDGE_DUPLICATE_WINDOW_MS`   | `10000`                              | Identical body → 409. |

## Run and verify

```bash
# unit + integration suite (120 checks, no network)
node --test tools/brain-bridge/test/*.test.mjs

# read-only CI trigger / permission audit and inactive n8n validation
node tools/brain-bridge/ci/audit-workflows.mjs --self-check
node tools/brain-bridge/ci/validate-workflows.mjs

# live end-to-end proof against the real Ollama daemon (real RS256 assertions)
node tools/brain-bridge/test/live-proof.mjs

# read-only preflight: Ollama, six models, ports, tunnel/service, task, edge, heartbeat
node tools/brain-bridge/doctor.mjs
node tools/brain-bridge/doctor.mjs --json

# full local qualification (unit + live + doctor + verify; writes artifacts/)
node tools/brain-bridge/qualify.mjs

# Cloudflare plan (dry run, changes nothing)
node tools/brain-bridge/cloudflare/provision.mjs

# one consolidated owner command (dry run; -Apply to provision + install)
powershell -ExecutionPolicy Bypass -File tools/brain-bridge/setup.ps1
```

`live-proof.mjs` starts the real proxy on 11435 with a throwaway signing key whose
public half is served from a local certs endpoint. It then exercises auth rejection,
model discovery, real `litt-builder:8k` chat and generate, policy rejections,
streaming, serialized concurrency and cancellation recovery.

Manual start (uses real env config):

```bash
BRIDGE_SECRET_FILE=/c/ProgramData/LiTT/brain-bridge/bridge.secret \
ACCESS_TEAM_DOMAIN=master-lit.cloudflareaccess.com \
ACCESS_AUD=<aud-tag> \
node tools/brain-bridge/server.mjs
```

## Cloudflare provisioning (owner token required)

`cloudflare/provision.mjs` is idempotent, resumable and dry-run by default. It reuses an existing
`litt-brain` tunnel, verifies all required token permissions **before any write**, then creates
and verifies Access (app + service-token-only policy + token) **before** the DNS record. The
tunnel connector is never started by provisioning. It never points a tunnel at `11434` and never
logs a credential. Required token grants: **Edit** on `Zone:DNS`, `Access: Apps and Policies`,
`Access: Service Tokens` (plus `Zone:Read`). Tunnel creation uses the existing `cloudflared`
cert.pem, so `Cloudflare Tunnel:Edit` is not needed.

```bash
node tools/brain-bridge/cloudflare/provision.mjs          # plan
node tools/brain-bridge/cloudflare/provision.mjs --diagnose   # permission + error-code report
node tools/brain-bridge/cloudflare/provision.mjs --apply --accept-free-tier
node tools/brain-bridge/cloudflare/provision.mjs --verify-only   # audit, no writes
node tools/brain-bridge/cloudflare/provision.mjs --rollback      # dry run
node tools/brain-bridge/cloudflare/provision.mjs --rollback --yes
```

`--apply` probes write permission with an empty body only on endpoints that validate the body
before creating anything (`dns_records`, `access/apps`), so a missing grant stops the run with `0`
writes. `POST /access/service_tokens` is **never** probed: an empty body is a valid create (Cloudflare
answers 201 and mints a permanent credential), so that grant is proven by the single idempotent
`n8n-brain-bridge` create during apply, which is ordered before DNS and before connector activation.
`setup.ps1` forwards `CLOUDFLARE_ACCOUNT_ID` (`-AccountId`, then the environment, then the account id
recorded in `provision-state.json`) so provisioning cannot fall back to an ambiguous account. It persists non-secret resume state in
`provision-state.json`, verifies the local proxy rejects an unauthenticated request (`401`), and
verifies the public edge only once active (`401/403/302`, never `200`). `--rollback` removes only
objects this tool created: it never deletes `litlabs-tunnel`, unrelated DNS records, other apps
or other tokens. The exact token permissions are in `OWNER-AUTHORIZATION-2026-12-06.md`.

The doctor treats not-yet-installed artifacts (task, secret, Access metadata, heartbeat, local
proxy, connector) as `pending`; use `--strict` after installation to make pending items fail.

## CI and qualification harness

`.github/workflows/brain-bridge.yml` runs on pull requests touching the bridge paths (plus manual
`workflow_dispatch`). It has `permissions: contents: read`, no secrets, no deploy/provision
commands, and no `push` trigger. Jobs: bridge unit/integration (including dry-run provisioning,
rollback ownership, lane approval and scope mapping), the CI trigger audit, inactive n8n graph
validation, and app capability tests plus typecheck. `ci/audit-workflows.mjs --self-check` fails
if this workflow ever gains a write permission, a secret, a deploy command or an auto-provisioning
step; it also fails if any auto-triggered workflow can provision the bridge. The token permission
map lives in `lib/scopes.mjs` and is pinned to the provisioner's real API calls by
`test/scope-audit.test.mjs`.

## Agent dispatch workflow

`n8n/workflows/10-agent-dispatch.json` (inactive) is the centralized dispatcher:

| Lane | Model (proposed) | Enabled now |
| --- | --- | --- |
| QUICK | `litt-hermes-fast:4k` | no (needs owner approval + `BRIDGE_ALLOWED_MODELS`) |
| CHAT | `litt-builder:8k` | **yes** |
| BUILD | `litt-builder:8k` | **yes** |
| CODE | `litt-coder:16k` | no |
| TOOLS | `litt-tools:4k` | no |
| OPENCODE | `litt-opencode:8k` | no |

It validates jobs, orders a batch high → normal → low, dedupes by idempotency key
(10 min), enforces per-lane context limits and timeouts, health-checks `/api/tags`
before every call, reports `offline` truthfully with no paid fallback, optionally warms
the model, and aggregates a sanitized report. Gated lanes return `lane_disabled` — they
are not silently routed. The bridge still enforces one inference at a time.

## Lane registry and capability reporting

`lanes.json` is the single source of truth for lane → model mapping. The bridge allowlist is
*derived* from the lanes marked `bridge_enabled`, so a lane cannot be enabled in n8n while the
proxy still rejects its model. `tools/brain-bridge/test/lane-sync.test.mjs` fails on drift between
`lanes.json`, the CLI's fast/mission/default model constants, the Studio mirror
(`brain-bridge-lanes.ts`), the Studio model registry, and the n8n dispatch map.

Enabling a lane is a separate, explicit approval — never automatic:

```bash
node tools/brain-bridge/lane-enable.mjs --lane CODE --approve \
  --approved-by "Larry" --reason "approved for dispatch" --dry-run
```

Without all three approval flags it refuses and changes nothing. It flips exactly one lane and
records the approval; n8n and the Studio mirror stay gated by the drift test.

The app reports the bridge truthfully through `src/lib/litt-intelligence/brain-bridge-capability.ts`:
the runtime context says `unconfigured` when no heartbeat exists, `offline` on a stale heartbeat,
`degraded` when the circuit is open, and `operational` only from a fresh local heartbeat. It never
claims availability from configuration alone. The heartbeat (`health.json`) contains counters and
state only — no prompts, bodies or credentials.

## Install (owner, admin, after the Access app exists)

```powershell
powershell -ExecutionPolicy Bypass -File tools\brain-bridge\install-brain-bridge.ps1 `
  -TeamDomain master-lit.cloudflareaccess.com -Aud <aud-tag>
```

Creates `C:\ProgramData\LiTT\brain-bridge` (SYSTEM + Administrators only), generates the
shared secret there, and registers the `LiTT Brain Bridge` startup task.

## Kill switch

```powershell
Stop-ScheduledTask -TaskName "LiTT Brain Bridge"       # proxy down
cloudflared tunnel --config C:\ProgramData\LiTT\brain-bridge\cloudflared\config.yml ingress stop  # or stop the brain tunnel service
```

Either one alone makes the hostname unreachable (tunnel to a dead origin → 502; proxy
down with tunnel up → 502). Ollama itself is untouched and keeps serving local CLI/Android use.

## Credential rotation

```powershell
# 1. Generate a new shared secret (SYSTEM/Administrators only)
$b = New-Object byte[] 48; [System.Security.Cryptography.RandomNumberGenerator]::Fill($b)
[System.IO.File]::WriteAllText("C:\ProgramData\LiTT\brain-bridge\bridge.secret", [Convert]::ToHexString($b))
# 2. Restart the task, then update the n8n Custom Auth credential's X-LiTT-Bridge-Secret.
Restart-ScheduledTask -TaskName "LiTT Brain Bridge"
```

Cloudflare service token rotation is done in the Cloudflare dashboard (Access → Service
Auth). Update both n8n header values, then delete the old token. Never place either value
in a workflow JSON, a commit, a report or a chat message.

## Rollback

1. Stop the `LiTT Brain Bridge` task (bridge off).
2. Stop/remove the `litt-brain` tunnel and delete the `brain.litlabs.net` DNS record.
3. Revoke the Access service token and delete the Access application for that hostname.
4. Delete `C:\ProgramData\LiTT\brain-bridge`.
5. `git revert` the `tools/brain-bridge` + `n8n/workflows/09-brain-connection-proof.json` commit.

Ollama configuration was never changed, so local CLI/Android continue to work throughout.

## Troubleshooting

| Symptom | Check |
| ------- | ----- |
| 302 to `*.cloudflareaccess.com` | Request is missing the service-token headers, or the Access policy is not service-token-only. |
| 401 from the proxy | Either the shared secret or the Access JWT failed. The log line's `reason` distinguishes them (`secret_invalid`, `access_bad_signature`, ...). |
| 403 `model_not_allowed` | Model not in `BRIDGE_ALLOWED_MODELS` (exact match, tag included). |
| 409 `duplicate_request` | Identical body inside `BRIDGE_DUPLICATE_WINDOW_MS`; change the prompt or wait. |
| 429 `busy` | Queue full — one inference at a time by design. |
| 503 `brain_offline` | Ollama is not running on 127.0.0.1:11434. Start it; do not add a paid fallback. |
| 503 `circuit_open` | Wait `BRIDGE_CIRCUIT_COOLDOWN_MS`, then retry. |
| 504 `inference_timeout` | Prompt too large for the 8k model, or PC under load. |
| Tunnel 502 | Tunnel up, proxy down — check the scheduled task. |

## What is deliberately not here

- No model management, shell, filesystem or system-control endpoints.
- No anonymous Access bypass and no Tailscale Funnel.
- No paid provider fallback.
- No changes to Ollama's binding or to the existing `litlabs-tunnel` ingress.
