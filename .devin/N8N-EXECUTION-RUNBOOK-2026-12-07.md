# n8n execution runbook — Brain Bridge proof on existing Railway infrastructure

**Scope:** import and execute workflow 09 (`n8n/workflows/09-brain-connection-proof.json`)
once, from the n8n instance already running on Railway, and capture evidence that the
inference request originated there.

**Explicitly out of scope:** new Railway services, redeploys, plan changes, new n8n
instances, new tunnels, workflow activation, any paid inference. Budget $0.

**Current blocker (2026-12-07):** the bridge is not operational. Access app, DNS record,
connector and proxy task do not exist, and the Cloudflare token is denied
`Zone:DNS:Edit` (`403/10000`) and `Access: Apps and Policies:Edit` (`403/1010`).
Steps 0–1 are executable now; step 2 onward is gated on that boundary clearing.

---

## 0. Preconditions (all must be true)

| # | Condition | How to check |
|---|---|---|
| 0.1 | Cloudflare token can write DNS + Access | `node tools/brain-bridge/cloudflare/provision.mjs --diagnose` shows no `blocked` permission |
| 0.2 | Access app exists and is service-auth-only | `node tools/brain-bridge/cloudflare/provision.mjs --verify-only` |
| 0.3 | Local proxy rejects unauthenticated requests | `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:11435/api/tags` → `401` |
| 0.4 | Public edge enforces Access | `curl -s -o /dev/null -w '%{http_code}' https://brain.litlabs.net/api/tags` → `401`, `403` or `302` — **never `200`** |
| 0.5 | `litt-brain` connector is running | `cloudflared tunnel info litt-brain` shows ≥1 connector |
| 0.6 | `doctor --strict` exits 0 | `node tools/brain-bridge/doctor.mjs --strict` |

Do not continue if 0.3 or 0.4 returns `200`. That is an exposure, not a pass.

---

## 1. Identify the existing Railway project and n8n service (read-only)

```sh
railway status            # project + environment the CLI is linked to
railway service           # confirm the n8n service (do not change it)
railway variables --json  # names only — never paste values into a doc or terminal log
```

Record, without secrets: project name, environment, n8n service name, public domain.
If `railway status` is not linked, `railway link` to the **existing** project — never
`railway init`.

If the Railway CLI is unavailable in this shell:

```sh
npx @railway/cli@latest status
```

No `railway up`, no `railway redeploy`, no variable changes in this runbook.

---

## 2. Reach the n8n editor

n8n on Railway is private (editor only through the platform). Use the existing service:

```sh
railway run --service <n8n-service> -- printenv N8N_HOST N8N_PORT
```

Or open the service's Railway domain from the dashboard. Do not expose n8n publicly for
this qualification and do not change `N8N_*` variables.

If `N8N_API_KEY` is already set for the service, the CLI path in step 3 is available.
Otherwise use the editor. Do not create a new API key just for this run unless the owner
asks for it.

---

## 3. Import workflow 09 — inactive

Preferred (editor):

1. n8n → **Workflows → Import from File** → `n8n/workflows/09-brain-connection-proof.json`.
2. Confirm the imported workflow is **Inactive** (toggle off). The JSON has `"active": false`;
   the editor must show the same.
3. Confirm the name is `LiTT Brain — Connection Proof` and the graph has 10 nodes ending in
   `Record Result` / `Record Failure`.

CLI alternative (only when `N8N_API_KEY` exists; still import inactive):

```sh
railway run --service <n8n-service> -- \
  n8n import:workflow --input=/data/workflows/09-brain-connection-proof.json
```

`n8n import:workflow` preserves the file's `active: false`. Verify in the editor afterwards;
if the toggle shows active, switch it off before proceeding.

---

## 4. Create the credential (once)

Credential name (exact): `LiTT Brain Bridge — Access + shared secret`
Type: **Custom Auth**.

| Field | Source | Never |
|---|---|---|
| `CF-Access-Client-Id` | `C:\ProgramData\LiTT\brain-bridge\cloudflare\access-token.json` → `client_id` | paste into chat, docs, git, or logs |
| `CF-Access-Client-Secret` | same file → `client_secret` | same |
| `x-litt-bridge-secret` | `BRIDGE_SECRET_FILE` (default `C:\ProgramData\LiTT\brain-bridge\bridge.secret`) | same |

Read the values locally and type/paste them directly into the n8n credential form. Do not
echo them (`cat`, `Get-Content`, `printenv`). After saving, the credential is stored by n8n;
do not export it back out.

The workflow references this credential by name only; no secret is in the JSON.

---

## 5. Execute once and capture evidence

1. Open workflow 09 → **Execute Workflow** (manual trigger).
2. Wait for a terminal state. Expected: `Record Result` with
   `status: "PASS"`, `model: "litt-builder:8k"`, `inference: "ok"`,
   `response_chars > 0`, a non-empty `response_preview`, `duration_ms`.
   `Record Failure` means the run failed — record its `model_discovery` / `inference` fields
   verbatim and stop.
3. Record the **execution ID** from the editor URL or the execution list
   (`n8n → Overview → Executions`). This is the primary evidence.
4. Save the execution's JSON (`Download` in the execution view) under
   `artifacts/brain-bridge/execution-<id>.json`. It contains the workflow's real output,
   not a hand-written claim.
5. Cross-check the local side: the proxy log for the same timestamp must show one
   `/api/chat` request from the Railway egress, with `model=litt-builder:8k` and a `200`.
   The bridge does not expose a heartbeat counter; do not claim one.

### Evidence table to fill

| Item | Value |
|---|---|
| Candidate / bridge commit | |
| Railway project / environment / service | |
| n8n execution ID | |
| Execution status (`Record Result.status`) | |
| `duration_ms` / `response_chars` | |
| `response_preview` (≤80 chars, non-secret) | |
| Proxy log line timestamp + status | |
| Local unauthenticated probe (0.3) | |
| Public unauthenticated probe (0.4) | |
| `doctor --strict` exit code | |

Only when every row is filled and 0.3/0.4 never returned `200` may the bridge be described
as operational from Railway.

---

## 6. Stop conditions

Stop and report — do not work around — if:

- any precondition in step 0 fails;
- the editor shows the workflow active before execution;
- `Record Failure` reports `litt-builder:8k missing from /api/tags`;
- the public edge answers `200` without credentials (exposure: stop the connector first);
- Railway requires a redeploy, a plan change, or a paid feature;
- credentials would have to be printed or committed to proceed.

## 7. Rollback

- Workflow: delete the imported workflow 09 (it was never active).
- Credential: delete `LiTT Brain Bridge — Access + shared secret` in n8n.
- Bridge: `node tools/brain-bridge/cloudflare/provision.mjs --rollback --yes` removes only
  bridge-owned Cloudflare objects; `litt-brain` is preserved unless explicitly targeted, and
  `litlabs-tunnel` / its cloudflared service are never touched.
- Railway: no change was made, so there is nothing to roll back.
