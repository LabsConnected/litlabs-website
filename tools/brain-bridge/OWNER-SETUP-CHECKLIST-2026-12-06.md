# Brain Bridge — Consolidated Owner Setup Checklist (2026-12-06)

One sitting. Everything code-side is implemented and tested; nothing below is provisioned
yet. Stop when Phase 6 evidence is collected. Do not activate workflows, do not expose Ollama.

Budget: **$0**. No new models. No paid inference. No production deploy or migration.

## Phase 0 — Permissions (one token)

Cloudflare dashboard → My Profile → API Tokens → Edit the token used by this repo.

| Scope | Permission group | Level |
|---|---|---|
| Zone `litlabs.net` | DNS | Edit |
| Zone `litlabs.net` | Zone | Read |
| Account | Access: Apps and Policies | Edit |
| Account | Access: Service Tokens | Edit |
| Account (optional) | Access: Organizations, Identity Providers, and Groups | Read |

Tunnel creation uses the existing `cloudflared` cert.pem, so **Cloudflare Tunnel:Edit is not
required**. If the token cannot list accounts, pass `--account b05fa9d23a442d5ca2f6a5b1cd8380f7`.
Rationale and the resolved "2 vs 4 scopes" discrepancy: `OWNER-AUTHORIZATION-2026-12-06.md` §1–2.

## Phase 1 — Preflight (admin PowerShell, repo root)

```powershell
cd C:\LiTT\Canonical-2026
git fetch origin
git checkout agent/brain-bridge-20261206
git pull --ff-only

node tools\brain-bridge\doctor.mjs
node tools\brain-bridge\cloudflare\provision.mjs
powershell -ExecutionPolicy Bypass -File tools\brain-bridge\setup.ps1
```

Expected preflight: local checks pass; FAIL only `scheduled_task` / `credentials`; plan status
`blocked` with only the DNS permission action (Access app is `planned`). Nothing is written.

## Phase 2 — Provision + install (one command)

```powershell
powershell -ExecutionPolicy Bypass -File tools\brain-bridge\setup.ps1 -Apply -AcceptFreeTier
```

Creates, in order: `litt-brain` tunnel → proxied CNAME `brain.litlabs.net` → Access app
`LiTT Brain Bridge` → service-token-only policy → service token `n8n-brain-bridge` → local
ingress (`127.0.0.1:11435`) → `LiTT Brain Bridge` scheduled task. Re-running is idempotent.
It verifies the Access app, policy, token and public edge before reporting success.

If it stops with `exit 2`, apply the named permission and re-run; no partial object is duplicated.

## Phase 3 — Local verification

```powershell
node tools\brain-bridge\doctor.mjs
Get-ScheduledTask -TaskName "LiTT Brain Bridge" | Format-List State
curl.exe -s -o NUL -w "%{http_code}`n" http://127.0.0.1:11435/api/tags        # expect 401
curl.exe -s -o NUL -w "%{http_code}`n" https://brain.litlabs.net/api/tags        # expect 401/403/302, NEVER 200
curl.exe -s -o NUL -w "%{http_code}`n" http://127.0.0.1:11434/api/tags          # expect 200 (Ollama unchanged)
```

Doctor must show `service_health` PASS once the heartbeat appears (≤30 s after the task starts).

## Phase 4 — n8n credential (Railway UI)

1. Import `n8n/workflows/09-brain-connection-proof.json` — leave **Inactive**.
2. Create a Custom Auth credential `LiTT Brain Bridge — Access + shared secret`:
   - `CF-Access-Client-Id` / `CF-Access-Client-Secret` from
     `C:\ProgramData\LiTT\brain-bridge\cloudflare\access-token.json`
   - `X-LiTT-Bridge-Secret` from `C:\ProgramData\LiTT\brain-bridge\bridge.secret`
3. Run the workflow **once, manually, on Railway**. Record the execution ID.

`railway run` is not proof: it executes on this PC. Proof requires the n8n execution record
from the Railway-hosted instance, plus the bridge heartbeat `requests` increment.

## Phase 5 — Acceptance

### Negative checks (from n8n or `railway ssh`)

| Case | Expect |
|---|---|
| no shared-secret header / wrong secret | 401 |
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

Expected everywhere: real local answer; Android reaches Ollama over Tailscale, not the bridge.

### Dispatch (only after the proof returns PASS)

Import `10-agent-dispatch.json` inactive, then: single CHAT job → `ok`; batch of three →
high→normal→low; QUICK → `lane_disabled`; brain off → `offline` with `retryable: true`.
Do **not** activate it.

## Phase 6 — Evidence to record

| Field | Value |
|---|---|
| Provisioning status / date | |
| Edge HTTP status | |
| n8n execution ID / timestamp | |
| Bridge heartbeat `requests` before → after | |
| Android result | |
| Windows result | |
| Rollback tested? (Y/N, dry run only is fine) | |

## Rollback (any time)

```powershell
# stop and remove the local proxy, secret and task
powershell -ExecutionPolicy Bypass -File tools\brain-bridge\setup.ps1 -Rollback

# remove only Cloudflare objects this tool created (dry run first)
node tools\brain-bridge\cloudflare\provision.mjs --rollback
node tools\brain-bridge\cloudflare\provision.mjs --rollback --yes
```

Never deletes `litlabs-tunnel`, other DNS records, other Access apps or other service tokens.
Ollama's binding and the qualified Windows/Android installs are untouched.

## Lane enablement (separate approval, later)

```powershell
node tools\brain-bridge\lane-enable.mjs --lane CODE --approve `
  --approved-by "Larry" --reason "<why>" --dry-run
```

Without `--approve`, `--approved-by` and `--reason` it refuses and changes nothing. It flips one
lane in `lanes.json`; the drift test then requires the n8n map and Studio mirror to be updated in
the same change. Proxy restart applies the new allowlist. No lane is enabled by this checklist.

## Stop condition

After Phase 6: stop. The bridge is **operational only if** the Railway-originated n8n execution
and a real `litt-builder:8k` inference both succeeded. Anything less is "provisioned/tested".
