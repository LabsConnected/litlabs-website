# Brain Bridge — Consolidated Owner Setup Checklist (2026-12-06)

One sitting. The `litt-brain` tunnel **already exists** and is reused; do not create another one.
The public hostname is intentionally inactive until Access is provisioned and verified.

Budget: **$0**. No new models, paid inference, production deploy or migration. Do not expose
Ollama. Do not modify `litlabs-tunnel` or the `cloudflared` service.

## Current state (verified 2026-12-07)

| Item | State |
|---|---|
| Tunnel `litt-brain` | exists — `f7485a46-fdfa-4396-9c19-a6618c870a82`, 0 connectors |
| Tunnel credentials/token | stored under `~/.cloudflared` and `C:\ProgramData\LiTT\brain-bridge` |
| Ingress | repaired; origin `127.0.0.1:11435`; connector stopped |
| DNS / Access app / service token | blocked — token lacks Edit grants |
| Scheduled task | not installed (waits for the Access AUD) |
| Shared `litlabs-tunnel` + cloudflared service | untouched, running |

## Phase 0 — Token grants (the only real blocker)

Cloudflare dashboard → My Profile → API Tokens → Edit the token used by this repo.

| Scope | Permission group | Level |
|---|---|---|
| Zone `litlabs.net` | DNS | **Edit** |
| Zone `litlabs.net` | Zone | Read |
| Account | Access: Apps and Policies | **Edit** |
| Account | Access: Service Tokens | **Edit** |
| Account (optional) | Access: Organizations, Identity Providers, and Groups | Read |

Round 2 (2026-12-07) live checks on the token already in this machine's User environment
(identifier prefix `5f88fb42`, value never printed): Access apps write `403/1010` and DNS
read/write `403/10000` are **still denied**, while Access service-token create succeeded once at
`2026-12-07T01:05:33Z` (HTTP 201). If the dashboard shows the grants as saved, confirm you edited
*this* token and that its value is the one in `CLOUDFLARE_API_TOKEN`; an edited copy of the token is
a different credential. `Cloudflare Tunnel:Edit` is **not** required — the tunnel is created by the
authenticated `cloudflared` CLI.

Never POST an empty body to `/access/service_tokens` to test permission: Cloudflare treats it as a
valid create and returns 201 with a real credential. The provisioner no longer probes that endpoint
and the diagnostic now reports it as `unverified`, proven by the idempotent create during apply.
`setup.ps1` also forwards the account id (`-AccountId`, environment, or resume state) so a
multi-account token cannot silently address the wrong account.

If `1010` persists after granting Access **Edit** (Cloudflare has an open report of this opaque
failure), create the Access app + service-token-only policy and the `n8n-brain-bridge` token in the
Zero Trust dashboard, copy the token's `client_id`/`client_secret` to
`C:\ProgramData\LiTT\brain-bridge\cloudflare\access-token.json`, then re-run. The provisioner
reuses an existing app by hostname and token by name, so only the DNS API grant is still needed.

## Phase 1 — Preflight and diagnosis

```powershell
cd C:\LiTT\Canonical-2026
git fetch origin
git checkout agent/brain-bridge-20261206
git pull --ff-only

node tools\brain-bridge\doctor.mjs
node tools\brain-bridge\cloudflare\provision.mjs --diagnose
powershell -ExecutionPolicy Bypass -File tools\brain-bridge\setup.ps1
```

Expected now:

- Doctor: local checks pass; tunnel exists but **0 connectors**; task/secret/Access/heartbeat are
  **PEND**, not FAIL. Exit 0.
- `--diagnose`: three permission rows, each with the exact missing grant and sanitized code; zero
  writes.
- Dry run: `status: planned` with the tunnel reused; DNS planned only after Access.

## Phase 2 — Provision and install

```powershell
powershell -ExecutionPolicy Bypass -File tools\brain-bridge\setup.ps1 -Apply -AcceptFreeTier
```

Order is enforced in code:

1. Reuse the existing `litt-brain` tunnel (never recreate it).
2. Verify all three write permissions **before any write**; stop with exit 2 if any is missing.
3. Create the Access app `LiTT Brain Bridge`.
4. Create/reuse the service token `n8n-brain-bridge` and add a **service-token-only** policy.
5. Verify the Access app + policy before proceeding.
6. Create the proxied CNAME `brain.litlabs.net -> f7485a46-….cfargotunnel.com`.
7. Write local ingress (`127.0.0.1:11435`) and install the `LiTT Brain Bridge` task.
8. Leave the tunnel connector **stopped** and print the exact start command.

Re-running is idempotent and resumable: `provision-state.json` records the tunnel, Access ids,
permission verdicts, DNS status and `connector: stopped`. No secret is stored in that file.

If it exits 2, nothing public was created; fix the named grant and re-run — it resumes.

## Phase 3 — Verify protection before activation

```powershell
# Access must exist before the connector starts
node tools\brain-bridge\cloudflare\provision.mjs --verify-only

# Local proxy must reject an unauthenticated request (expect 401, never 200)
curl.exe -s -o NUL -w "%{http_code}`n" http://127.0.0.1:11435/api/tags

# Public hostname must be inactive until the connector starts
curl.exe -s -o NUL -w "%{http_code}`n" https://brain.litlabs.net/api/tags
```

Do **not** start the connector if `--verify-only` reports a missing app, a missing service-token
policy, an allow/bypass policy, or (after activation) a `200` without credentials.

## Phase 4 — Start the connector (separate action)

Only after Phase 3 passes:

```powershell
cloudflared tunnel --config "C:\ProgramData\LiTT\brain-bridge\cloudflared\config.yml" run litt-brain
```

Run it as its own process/service; do not modify the existing `litlabs-tunnel` service. Then
re-check the edge:

```powershell
curl.exe -s -o NUL -w "%{http_code}`n" https://brain.litlabs.net/api/tags   # expect 401/403/302, NEVER 200
node tools\brain-bridge\doctor.mjs --strict
```

`--strict` turns any remaining pending install item into a failure.

## Phase 5 — n8n credential (Railway UI)

1. Import `n8n/workflows/09-brain-connection-proof.json` — leave **Inactive**.
2. Create a Custom Auth credential `LiTT Brain Bridge — Access + shared secret`:
   - `CF-Access-Client-Id` / `CF-Access-Client-Secret` from
     `C:\ProgramData\LiTT\brain-bridge\cloudflare\access-token.json`
   - `X-LiTT-Bridge-Secret` from `C:\ProgramData\LiTT\brain-bridge\bridge.secret`
3. Run the workflow **once, manually, on Railway**. Record the execution ID.

`railway run` executes on this PC, not on Railway; it is not proof. Proof requires the Railway
execution record plus a bridge heartbeat `requests` increment.

## Phase 6 — Acceptance

### Negative checks (from n8n or `railway ssh`)

| Case | Expect |
|---|---|
| no/wrong `X-LiTT-Bridge-Secret` | 401 |
| no Access headers | 302 to Access |
| replayed assertion | 401 |
| `litt-coder:16k` (gated lane model) | 403 `model_not_allowed` |
| `POST /api/pull` | 404 |
| body > 256 KiB | 413 |
| two jobs at once | one waits; both 200, no 5xx |
| Ollama stopped | 503 `brain_offline`, no fallback |

### Android (Tailscale connected)

```bash
litt --version
litt doctor
printf '/ask reply with the single word pong\n' | litt
curl -sS --max-time 10 http://100.107.123.73:11434/api/tags >/dev/null && echo "tailnet brain reachable"
curl -sS --max-time 3 http://192.168.0.112:11434/api/tags >/dev/null 2>&1 && echo "UNEXPECTED LAN" || echo "LAN closed (expected)"
```

### Windows

```powershell
litt --version
litt doctor
printf '/ask reply with the single word pong\n' | litt
```

### Dispatch (only after Phase 6 proof passes)

Import `10-agent-dispatch.json` inactive. Single CHAT job → `ok`; batch of three →
high→normal→low; QUICK → `lane_disabled`; brain off → `offline` with `retryable: true`.
Do **not** activate it.

## Phase 7 — Evidence to record

| Field | Value |
|---|---|
| Provisioning status / date | |
| Tunnel id reused | `f7485a46-fdfa-4396-9c19-a6618c870a82` |
| Access app id / AUD | |
| Edge HTTP status after connector | |
| n8n execution ID / timestamp | |
| Bridge heartbeat `requests` before → after | |
| Android result | |
| Windows result | |
| `doctor --strict` result | |

## Rollback (any time; public route is currently inactive)

```powershell
powershell -ExecutionPolicy Bypass -File tools\brain-bridge\setup.ps1 -Rollback
node tools\brain-bridge\cloudflare\provision.mjs --rollback        # dry run
node tools\brain-bridge\cloudflare\provision.mjs --rollback --yes  # owned objects only
```

Never deletes `litlabs-tunnel`, its service, other DNS records, other Access apps or other service
tokens. Ollama's binding and the qualified Windows/Android installs are untouched.

## Lane enablement (separate approval, later)

```powershell
node tools\brain-bridge\lane-enable.mjs --lane CODE --approve `
  --approved-by "Larry" --reason "<why>" --dry-run
```

Without `--approve`, `--approved-by` and `--reason` it refuses and changes nothing. No lane is
enabled by this checklist.

## Stop condition

Stop after Phase 7. The bridge is **operational only if** the Railway-originated n8n execution and
a real `litt-builder:8k` inference both succeeded. Anything less is “provisioned/tested”.
