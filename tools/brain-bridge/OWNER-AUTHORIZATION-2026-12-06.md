# Brain Bridge — Owner Authorization & Qualification Batch (2026-12-06)

One sitting. The dedicated `litt-brain` tunnel is now provisioned (`f7485a46-fdfa-4396-9c19-a6618c870a82`, 0 connectors) and is reused; Access/DNS remain owner-gated. Everything local is built and tested; this document covers only the actions that require Larry's Cloudflare/Railway authority.
For the one-page, copy-paste sequence see `OWNER-SETUP-CHECKLIST-2026-12-06.md`.

## Status vocabulary (applied honestly)

| State | Meaning | Current Brain Bridge items |
|---|---|---|
| **Implemented** | Code exists in the branch | proxy, provisioner, doctor, dispatch, lane registry, capability reporting |
| **Tested** | Automated/local runtime evidence | proxy 110 checks, live 18 checks, 53 app tests, typecheck clean |
| **Provisioned** | Created in Cloudflare / installed on the PC | **`litt-brain` tunnel only** (0 connectors); no Access/DNS/task |
| **Operational** | Proven from Railway | **none** |

## 1. Exact Cloudflare token permissions

Create a token (or add to the existing one) with exactly:

| # | Scope | Permission group | Level | Why |
|---|---|---|---|---|
| 1 | Zone `litlabs.net` | **DNS** | Edit | create/verify/rollback `brain.litlabs.net` CNAME |
| 2 | Zone `litlabs.net` | **Zone** | Read | resolve the zone id |
| 3 | Account | **Access: Apps and Policies** | Edit | create/verify the Access app + service-auth-only policy |
| 4 | Account | **Access: Service Tokens** | Edit | create/verify/revoke `n8n-brain-bridge` |
| 5 (optional) | Account | **Access: Organizations, Identity Providers, and Groups** | Read | Zero Trust readiness check only |
| 6 (optional) | Account | **Cloudflare Tunnel** | Edit | only if creating the tunnel via API; see note |

**Tunnel note:** this setup creates `litt-brain` through the `cloudflared` CLI, which is already
authenticated by `C:\Users\litbi\.cloudflared\cert.pem` (`cloudflared tunnel list` works today).
The API token therefore does **not** need Cloudflare Tunnel:Edit. If you prefer API-only
provisioning, add it and the provisioner's CLI step can be replaced.

If the token cannot list accounts, pass `--account <account-id>`; "Account Settings: Read" is not
required when the id is supplied.

## 2. The "2 vs 4 scopes" discrepancy, resolved

Earlier reports showed two lines — "Zero Trust read/edit" and "DNS". The exact list is **four**
permission groups (#1–#4 above). The two-line message came from two separate issues:

- The provisioner **collapsed** Access Apps and Access Service Tokens into one "Zero Trust
  read/edit" line. It now enumerates them separately.
- The Zero Trust **organizations** endpoint returns an auth error even when the Access app
  endpoints are readable, so the old code inferred a missing scope that was not actually missing.
  It is now recorded as a warning; the app/policy/token endpoints decide.

With the `cloudflared` cert.pem path, the practical minimum is **3 API permissions** (DNS Edit,
Access Apps/Policies Edit, Access Service Tokens Edit) plus the existing CLI login. Tunnel:Edit is
only needed for API-driven tunnel creation.

### 2.1 Observed failure codes (2026-12-07, after the owner apply)

The token has the Access **Read** operations but not **Edit**. Captured with the non-mutating
empty-body write probe and a throwaway service-token create/delete:

| Operation | HTTP | Code | Verdict |
|---|---|---|---|
| DNS read / write probe | 403 | `10000` | `Zone:DNS:Edit` missing |
| Access apps read | 200 | — | read granted |
| Access apps write probe | 403 | `1010` | `Access: Apps and Policies:Edit` missing |
| Access tokens read | 200 | — | read granted |
| Access tokens write probe | 403 | `1010` | `Access: Service Tokens:Edit` missing |
| Access organizations read | 403 | `10000` | optional; never gates writes |

`1010: undefined` is Cloudflare's opaque Access write rejection, not a payload error — the same
code appeared for a minimal body and for a throwaway service token. Grant **Edit** (not Read) on
the three groups above; no other change is needed.

If `1010` persists after the grant (Cloudflare has an open report of this exact failure), create the
Access app + service-token-only policy and the `n8n-brain-bridge` service token in the Zero Trust
dashboard, place the token's `client_id`/`client_secret` in
`C:\ProgramData\LiTT\brain-bridge\cloudflare\access-token.json`, then re-run `--apply`. Existing
objects are reused, so only the DNS API grant remains.

## 3. One-command provisioning (owner, admin shell)

```powershell
cd C:\LiTT\Canonical-2026
git checkout agent/brain-bridge-20261206

# 1. Read-only preflight, permission diagnosis and plan
node tools\brain-bridge\doctor.mjs
node tools\brain-bridge\cloudflare\provision.mjs --diagnose
powershell -ExecutionPolicy Bypass -File tools\brain-bridge\setup.ps1

# 2. Review output, then apply (reuses litt-brain; Access before DNS; installs the task)
powershell -ExecutionPolicy Bypass -File tools\brain-bridge\setup.ps1 -Apply -AcceptFreeTier
```

The apply run reuses the existing tunnel, verifies all three write permissions **before any
write**, creates and verifies the Access app/policy/token **before** the CNAME, installs the proxy
task, and leaves the tunnel connector stopped. It prints every object and writes no secret to
stdout. If a step is blocked, it exits 2 with the exact permission and sanitized code; zero
Cloudflare writes occurred. Re-running resumes from `provision-state.json`: existing objects are
reused and a conflicting DNS record is never overwritten.

Activate the connector only after `--verify-only` passes:

```powershell
cloudflared tunnel --config "C:\ProgramData\LiTT\brain-bridge\cloudflared\config.yml" run litt-brain
```

Provisioner flags, if you prefer to run steps separately:

```bash
node tools/brain-bridge/cloudflare/provision.mjs                    # plan
node tools/brain-bridge/cloudflare/provision.mjs --apply --accept-free-tier
node tools/brain-bridge/cloudflare/provision.mjs --verify-only      # audit only
node tools/brain-bridge/cloudflare/provision.mjs --rollback         # dry run
node tools/brain-bridge/cloudflare/provision.mjs --rollback --yes   # remove owned objects
```

## 4. Post-provision verification (automatic)

`--apply` verifies the Access app, the absence of an allow/bypass policy, the service-token-only
policy and the `n8n-brain-bridge` token before it reports success. It also probes the **local**
proxy (expects `401`; a `200` is CRITICAL) and the public edge (`401/403/302` pass; `0`/`5xx` are
pending until the connector runs; a `200` aborts with CRITICAL). The connector is never started by
the provisioner, so no public route exists until Access is verified and the owner starts it.

After activation, re-check:

```powershell
node tools\brain-bridge\cloudflare\provision.mjs --verify-only
node tools\brain-bridge\doctor.mjs --strict
curl.exe -s -o NUL -w "%{http_code}`n" https://brain.litlabs.net/api/tags   # 401/403/302, never 200
```

## 5. Railway / n8n acceptance tests

**Important:** `railway run` executes on the PC, not on Railway. It is not proof. Use one of these:

### Option A — n8n execution (preferred)

1. Import `n8n/workflows/09-brain-connection-proof.json` **inactive**.
2. Create a Custom Auth credential named `LiTT Brain Bridge — Access + shared secret` with:
   `CF-Access-Client-Id`, `CF-Access-Client-Secret`, `X-LiTT-Bridge-Secret`
   (shared secret is in `C:\ProgramData\LiTT\brain-bridge\bridge.secret`).
3. Run it once manually; capture the execution ID and the `Record Result` output (`status: PASS`).
4. Evidence to keep: n8n execution JSON, the timestamp, and the bridge heartbeat
   (`health.json` → `requests` increments, `client` shows the Cloudflare IP + token id).

### Option B — shell inside the Railway n8n container (owner-run; read-only)

```bash
railway ssh --service <n8n-service> --environment production
# inside the container:
curl -sS -o /dev/null -w "%{http_code}\n" https://brain.litlabs.net/api/tags          # expect 401
curl -sS -o /dev/null -w "%{http_code}\n" -H "CF-Access-Client-Id: $ID" \
  -H "CF-Access-Client-Secret: $SECRET" -H "X-LiTT-Bridge-Secret: $BRIDGE" \
  https://brain.litlabs.net/api/tags                                                   # expect 200
```

### Negative acceptance (run from either path)

| Case | Expected |
|---|---|
| no `X-LiTT-Bridge-Secret` | 401 |
| wrong secret | 401 |
| no/wrong Access assertion | 401 / 302 to Access |
| replayed assertion | 401 |
| `model: litt-builder:16k` | 403 `model_not_allowed` |
| `POST /api/pull` | 404 |
| body > 256 KiB | 413 |
| two simultaneous jobs | second waits (single slot), no 5xx |
| PC offline | 503 `brain_offline`, no paid fallback |

### Dispatch workflow (only after the proof returns PASS)

Import `10-agent-dispatch.json` inactive, then test: single CHAT job → `ok`; batch of three with
mixed priorities → ordered high→normal→low; `lane: QUICK` → `skipped/lane_disabled`; offline brain
→ `offline` with `retryable: true`.

## 6. Android / Termux regression commands (owner)

Run on the Android device with Tailscale connected:

```bash
litt --version
litt doctor
printf '/ask reply with the single word pong\n' | litt
curl -sS --max-time 10 http://100.107.123.73:11434/api/tags >/dev/null && echo "tailnet brain reachable"
curl -sS --max-time 3 http://192.168.0.112:11434/api/tags >/dev/null 2>&1 && echo "UNEXPECTED LAN EXPOSURE" || echo "LAN closed (expected)"
```

Expected: version prints, `doctor` reports `ollama:litt-builder:8k`, the ask returns a real answer,
the tailnet address answers, and the LAN address does not. Android uses Ollama directly over
Tailscale — it does not need the bridge.

## 7. Windows regression commands (owner)

```powershell
litt --version
litt doctor
# local brain untouched
curl.exe -s -o NUL -w "%{http_code}`n" http://127.0.0.1:11434/api/tags   # expect 200
# bridge ready
node tools\brain-bridge\doctor.mjs
```

## 8. Resource-contention guarantees

Existing Ollama settings stay untouched (`OLLAMA_NUM_PARALLEL=1`, `OLLAMA_MAX_LOADED_MODELS=1`,
`OLLAMA_KEEP_ALIVE=2m`). The bridge adds: one concurrent inference, queue of 2, 60 s queue
deadline, 300 s inference timeout, 30 req/min, duplicate-body rejection and a circuit breaker.
Local CLI/Android calls bypass the bridge and queue inside Ollama, so they are never starved by
more than one remote inference and its timeout.

Measured locally: two bridge jobs plus one direct local request all returned 200 in one run
(`bridgeA=2026 ms`, `bridgeB=3415 ms` — queued, `local=611 ms`). That is contention *bounded*, not
"no contention": a long remote generation still occupies the single Ollama slot.

## 9. Persistent health and automatic recovery (existing infrastructure)

- The proxy writes `C:\ProgramData\LiTT\brain-bridge\health.json` every 30 s: status, pid,
  counters, queue depth, circuit state. No prompts, bodies or credentials.
- The `LiTT Brain Bridge` scheduled task starts at boot as SYSTEM, restarts on failure (3 attempts,
  1 min apart) and ignores duplicate instances.
- `cloudflared` already runs as an automatic Windows service.
- `doctor.mjs` fails on a stale heartbeat and reports a stale/absent edge truthfully.
- `setup.ps1 -Rollback` stops/removes the task and deletes the ProgramData directory.

## 10. Per-object rollback (nothing shared is removed)

| Object | Removed by | Guard |
|---|---|---|
| DNS CNAME `brain.litlabs.net` | `provision.mjs --rollback --yes` | only if the comment is `LiTT Brain Bridge (loopback proxy origin)` |
| Access app `LiTT Brain Bridge` | same | only if name **and** domain match |
| Access policy | deleted with the app | n/a |
| Service token `n8n-brain-bridge` | same | exact name only; other tokens untouched |
| Tunnel `litt-brain` | same | refuses any name other than `litt-brain`; `litlabs-tunnel` is never deleted |
| Scheduled task + secret + heartbeat | `setup.ps1 -Rollback` | only `LiTT Brain Bridge` task and `C:\ProgramData\LiTT\brain-bridge` |
| Local tunnel/Access artifacts | `provision.mjs --rollback --yes` | only files this tool wrote |

Unit tests assert that unrelated DNS records, apps and tokens are skipped, and that a shared
tunnel is never deleted.

## 11. Credential handling

- Shared secret: generated by the installer into `C:\ProgramData\LiTT\brain-bridge\bridge.secret`,
  ACL restricted to SYSTEM + Administrators. Never in the repo, Git, workflow JSON or logs.
- Access client id/secret: created once, written to
  `C:\ProgramData\LiTT\brain-bridge\cloudflare\access-token.json` with the same ACL. Copy into the
  n8n credential manager, then treat the file as the only other copy.
- Tunnel token: `cloudflared/tunnel.token` under the same directory.
- Rotation: regenerate the shared secret, restart the task, update the n8n credential (README §
  Credential rotation). Rotate the Access token in the dashboard and delete the old one.
- The repo carries a secret-hygiene test that fails on JWT/client-secret-shaped values and on
  committed secret files.

## 12. Coordination with the CLI remediation worktree

- Worktree: `C:\LiTT\Worktrees\cli-remediation-20261206`, branch `agent/cli-remediation-20261206`,
  HEAD `f1ef3dd56`, clean.
- Its committed change set does **not** touch `runtime-context-injector.ts`,
  `src/app/api/agents/chat/route.ts`, `brain-bridge-*`, or `model-registry.ts` (checked with
  `git diff --name-only main...HEAD`).
- This branch modifies only two shared app files: an optional `brainBridge` field plus one context
  block in the injector, and one import/field in the agents chat route. No CLI or agent-core source
  is modified; lane synchronization is test-only (read files, assert constants).
- If the remediation branch later touches either file, rebase this branch and re-run
  `node --test tools/brain-bridge/test/*.test.mjs` plus the two vitest files.

## 13. Qualification commands (anyone can re-run)

```bash
node tools/brain-bridge/qualify.mjs        # unit + live + doctor + verify, writes artifacts/
node --test tools/brain-bridge/test/*.test.mjs
node tools/brain-bridge/test/live-proof.mjs
pnpm exec vitest run tests/brain-bridge-runtime-context.test.ts \
  src/lib/litt-intelligence/brain-bridge-capability.test.ts tests/litt-grounding.test.ts
pnpm exec tsc --noEmit
```
