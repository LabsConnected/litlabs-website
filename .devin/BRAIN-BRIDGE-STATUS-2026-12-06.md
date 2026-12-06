# LiTT Brain Bridge — Status and Evidence (2026-12-06)

Directive: complete the missing Railway n8n ↔ local Ollama connection, zero cost, no public Ollama exposure.
Overall status: **PARTIAL** — the PC-side bridge is built and proven against the real brain; the Cloudflare route and the Railway-originated proof require Larry's Cloudflare account authorization.

No production deployment, no migration, no Cloudflare change, no spend, no new model.

## What is done

| Component | State | Evidence |
|---|---|---|
| Local security proxy (`tools/brain-bridge/`) | built, tested, live-proven | 54/54 unit+integration, 15/15 live checks |
| Port 11435 conflict | resolved | stray duplicate `ollama.exe serve` (PID 16696) stopped; 11434 untouched |
| Real inference through both auth layers | proven | `litt-builder:8k` → `"pong"` (10557 ms cold, 368 ms warm) |
| n8n proof workflow (inactive, credential refs only) | prepared, not imported | `n8n/workflows/09-brain-connection-proof.json` |
| Dedicated tunnel ingress | prepared, not applied | `tools/brain-bridge/cloudflared.brain.yml` |
| Auto-start installer | prepared, not run | `tools/brain-bridge/install-brain-bridge.ps1` |
| Operations doc (install/rotation/kill switch/rollback) | written | `tools/brain-bridge/README.md` |
| Shared agent task protocol | written | `.devin/AGENT-TASK-PROTOCOL-2026-12-06.md` |
| Cloudflare route + Access app | **not created** | owner-gated |
| Railway-originated proof execution | **not run** | blocked on the above + n8n credential |

## Actual test results

Unit + integration (`node --test tools/brain-bridge/test/*.test.mjs`):
`# tests 54 / # pass 54 / # fail 0` — 2026-12-06.

Live proof (`node tools/brain-bridge/test/live-proof.mjs`), real proxy on 127.0.0.1:11435,
real Ollama on 127.0.0.1:11434, real RS256 assertions from a throwaway key whose public half
is served by a local certs endpoint:

```
PASS  missing shared secret rejected — status 401
PASS  invalid shared secret rejected — status 401
PASS  missing Access assertion rejected — status 401
PASS  forged Access assertion rejected — status 401
PASS  expired Access assertion rejected — status 401
PASS  GET /api/tags through bridge — 200, 6 models, 56ms
PASS  real litt-builder:8k inference — 200, 368ms, chars=4, sample="pong"
PASS  real /api/generate inference — 200, 582ms
PASS  unauthorized model blocked — status 403
PASS  model mutation endpoint blocked — status 404
PASS  path traversal blocked — status 404
PASS  oversized request rejected — status 413
PASS  streaming passthrough — 200, 9 NDJSON lines
PASS  concurrent inference serialized — elapsed=3289ms first=1479ms second=3287ms (waited 1808ms)
PASS  client cancellation leaves bridge healthy — cancel=aborted next=200
15/15 live checks passed
```

## Acceptance matrix

| Item | Result |
|---|---|
| Railway reaches the bridge | **NOT RUN** — no Cloudflare route yet |
| Model discovery works | PASS (local, through both auth layers) |
| Real Ollama inference works | PASS (`litt-builder:8k`) |
| Both authentication layers enforced | PASS |
| Missing credentials rejected | PASS |
| Invalid credentials rejected | PASS |
| Unauthorized methods blocked | PASS (405) |
| Unauthorized endpoints blocked | PASS (404) |
| Unauthorized models blocked | PASS (403) |
| Oversized requests rejected | PASS (413) |
| Path traversal rejected | PASS (404) |
| Concurrent requests safely managed | PASS (1 at a time, bounded queue, 429 when full) |
| Cancellation works | PASS (upstream torn down, bridge healthy) |
| Offline behavior truthful | PASS (503 `brain_offline`, no fallback) |
| PC restart recovery | PREPARED (startup task; not installed) |
| Tunnel kill switch | PREPARED (dedicated tunnel + task stop) |
| Ollama LAN exposure remains closed | PASS (still `127.0.0.1` + Tailscale only) |
| Existing Tailscale connectivity | PASS (listener unchanged) |
| Existing Windows CLI | PASS (defaults still `OLLAMA_HOST=127.0.0.1:11434`; `LITT_OLLAMA_URL` unchanged) |
| Existing Android CLI | **NOT TESTED** — no device |
| No secrets in logs or repo | PASS (log test asserts secret + prompt absent; no secret file in repo) |
| No new paid services | PASS |
| No production deployment | PASS |
| No duplicate orchestration infrastructure | PASS (extends `.devin`, no parallel board) |

## Discovery worth acting on

The live tunnel `litlabs-tunnel` already has `ollama.litlabs.net → http://127.0.0.1:11434`.
It is behind Cloudflare Access (a browser request redirects to
`master-lit.cloudflareaccess.com`), so it is not anonymous — but it bypasses the
shared-secret layer and points straight at Ollama. Recommended, owner-gated: remove that
ingress entry when `brain.litlabs.net` passes, then restart `cloudflared` once. The API token
available here cannot see Access applications or DNS records, so this agent made no
Cloudflare changes.

## Owner actions — one batch (Cloudflare dashboard, dyingbreed account)

1. Create a dedicated tunnel `litt-brain`; copy its credentials JSON to
   `C:\ProgramData\LiTT\brain-bridge\cloudflared\`.
2. Route `brain.litlabs.net` to tunnel `litt-brain` (DNS CNAME, proxied).
3. Access → Applications → add self-hosted app `brain.litlabs.net`; policy
   **Service Auth only** (no allow/email bypass). Copy the **Application Audience (AUD) tag**.
4. Access → Service Auth → create token `n8n-brain-bridge`; copy Client ID + Client Secret once.
5. Run the installer with the real domain + AUD:
   `powershell -ExecutionPolicy Bypass -File tools\brain-bridge\install-brain-bridge.ps1 -TeamDomain master-lit.cloudflareaccess.com -Aud <AUD>`
6. Import `n8n/workflows/09-brain-connection-proof.json` **inactive**; create the Custom Auth
   credential with `CF-Access-Client-Id`, `CF-Access-Client-Secret`, `X-LiTT-Bridge-Secret`.
   The shared secret is in `C:\ProgramData\LiTT\brain-bridge\bridge.secret` on the PC.
7. Run it once manually from Railway and record the PASS output. Only then enable downstream workflows.

Steps 1–4 and 7 must be done by Larry or with his explicit approval of this batch; the
proxy never required them, which is why it could be finished now.

## Remaining orchestration workflows

The ten agent-orchestration workflows are deliberately **not** built yet: the directive gates
them on a passing connection proof, and building them against an unproven route would be
simulated work. The shared task protocol they will write into is in place.

## Rollback

Stop the `LiTT Brain Bridge` task; stop/remove the `litt-brain` tunnel; delete the
`brain.litlabs.net` DNS record; revoke the service token and delete the Access app; delete
`C:\ProgramData\LiTT\brain-bridge`; revert the bridge commit. Ollama's configuration was
never modified, so local CLI and Android behavior is unaffected throughout.

## Resource consumption and cost

- Proxy: one Node process, a few MB idle; one concurrent inference by design.
- Live proof: 5 short generations on `litt-builder:8k`, model kept warm by the existing
  `OLLAMA_KEEP_ALIVE=2m`.
- Additional cost: **$0**. No paid API, no new model download, no Railway change.
