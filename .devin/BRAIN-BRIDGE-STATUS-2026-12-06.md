# LiTT Brain Bridge — Status and Evidence (2026-12-06, round 2)

Directive: complete the missing Railway n8n ↔ local Ollama connection, zero cost, no public Ollama exposure.
Overall status: **PARTIAL** — all locally executable work is done and proven; only Cloudflare account authorization and the Railway-originated run remain.

No production deployment, no migration, no Cloudflare change, no spend, no new model, no change to the qualified LiTT installation.

## Components

| Component | State | Evidence |
|---|---|---|
| Local security proxy (`tools/brain-bridge/`) | built, tested, live-proven | 71/71 unit+integration, 17/17 live |
| Replay protection (Access assertion) | implemented + proven | live: `first=200 replay=401` |
| Preflight doctor (`doctor.mjs`) | built, run against real machine | 8 pass / 2 warn / 2 fail (both owner-gated) |
| Cloudflare provisioner (`cloudflare/provision.mjs`) | built, dry-run against real account | reuses existing objects, blocks on missing scopes |
| Consolidated setup (`setup.ps1`) | built, parses; dry-run default | preflight → plan → apply → install → verify |
| n8n connection proof (`09-…json`) | prepared, inactive | valid, 10 nodes |
| n8n agent dispatch (`10-…json`) | prepared, inactive | valid, 17 nodes, 6 lanes |
| Tunnel ingress config | prepared, not applied | origin is always 127.0.0.1:11435 |
| Proxy auto-start installer | prepared, not run | owner-gated (needs AUD) |
| Shared agent task protocol | written | `.devin/AGENT-TASK-PROTOCOL-2026-12-06.md` |
| Cloudflare tunnel/DNS/Access | **not created** | token lacks DNS + Zero Trust write scopes |

## Actual runtime results

Unit + integration — `node --test tools/brain-bridge/test/*.test.mjs`:
`# tests 71 / # pass 71 / # fail 0`.

Live proof — `node tools/brain-bridge/test/live-proof.mjs` (real proxy on 11435, real Ollama on 11434, real RS256 assertions from a throwaway key):

```
PASS  missing shared secret rejected — status 401
PASS  invalid shared secret rejected — status 401
PASS  missing Access assertion rejected — status 401
PASS  forged Access assertion rejected — status 401
PASS  expired Access assertion rejected — status 401
PASS  replayed Access assertion rejected — first=200 replay=401
PASS  GET /api/tags through bridge — 200, 6 models, 46ms
PASS  real litt-builder:8k inference — 200, 5232ms, chars=4, sample="pong"
PASS  real /api/generate inference — 200, 561ms
PASS  unauthorized model blocked — status 403
PASS  model mutation endpoint blocked — status 404
PASS  path traversal blocked — status 404
PASS  oversized request rejected — status 413
PASS  streaming passthrough — 200, 8 NDJSON lines
PASS  concurrent inference serialized — elapsed=3271ms first=1602ms second=3269ms (waited 1667ms)
PASS  client cancellation leaves bridge healthy — cancel=aborted next=200
PASS  direct local client and bridge inference coexist — local=200 bridge=200
17/17 live checks passed
```

Preflight doctor (real machine, read-only):

```
PASS  ollama_reachable     6 models served
PASS  ollama_models        all 6 expected models present
PASS  ollama_lan           Ollama localhost-only (100.107.123.73, 127.0.0.1, [fd7a:...])
PASS  ollama_localhost     127.0.0.1:11434 serving
PASS  tailscale            Tailscale listener present
PASS  bridge_port          port 11435 free
PASS  ollama_processes     one Ollama daemon (pid 7240)
PASS  cloudflared_service  cloudflared service: Running
WARN  tunnel               litt-brain not created; litlabs-tunnel exists (owner step pending)
FAIL  scheduled_task       task LiTT Brain Bridge not installed (owner step pending)
FAIL  credentials          missing C:\ProgramData\LiTT\brain-bridge\bridge.secret (run installer)
WARN  public_edge          brain hostname not provisioned yet
8/12 pass, 2 warn, 2 fail
```

Note: the Tailscale-address listener on 11434 belongs to `tailscaled.exe`, which proxies the
tailnet to `127.0.0.1:11434`. There is exactly one Ollama daemon; the doctor now checks the
process list rather than netstat PIDs.

Cloudflare dry run (real account, changes nothing):

```
pass     token active
pass     zone plan: Free Website
pass     account resolved
planned  would create tunnel litt-brain
blocked  token cannot read DNS records (needs Zone:DNS:Edit)
planned  would create self-hosted Access app for brain.litlabs.net
planned  would write ...\cloudflared\config.yml (origin 127.0.0.1:11435)
owner actions:
  - Access: Apps and Policies (Edit) + Access: Service Tokens (Edit)
  - Create proxied CNAME brain.litlabs.net -> <tunnel-id>.cfargotunnel.com (Zone:DNS:Edit)
```

## Acceptance matrix

| Item | Result |
|---|---|
| Railway reaches the bridge | **NOT RUN** — no Cloudflare route yet |
| n8n reaches the bridge | **NOT RUN** — workflow prepared, inactive |
| Model discovery works | PASS |
| Real Ollama inference works | PASS (`litt-builder:8k`, chat + generate) |
| Both authentication layers enforced | PASS |
| Missing / invalid credentials rejected | PASS |
| Unauthorized methods / endpoints | PASS (405 / 404) |
| Unauthorized models | PASS (403) |
| Oversized payloads | PASS (413) |
| Path traversal | PASS (404) |
| Access JWT issuer/audience/signature/expiry | PASS (unit + live) |
| Replay protection | PASS (live 200 → 401) |
| Secret redaction | PASS (unit: secret + prompt absent from logs) |
| Concurrent requests safely managed | PASS (serialized, bounded queue, 429 full) |
| Cancellation | PASS (upstream torn down, bridge healthy) |
| Simultaneous local (Android/CLI path) + bridge | PASS (simulated locally: local=200 bridge=200) |
| PC offline behavior | PASS in tests (503 `brain_offline`); not live-stopped to protect the qualified setup |
| PC restart recovery | PREPARED (startup task, not installed) |
| Tunnel kill switch | PREPARED (dedicated tunnel + task stop) |
| Ollama LAN exposure closed | PASS |
| Tailscale connectivity | PASS |
| Windows CLI | PASS (defaults unchanged) |
| Android CLI | **NOT TESTED** — no device |
| No secrets in logs/repo | PASS (secret scan of staged diff clean) |
| No paid services / no production deploy | PASS |
| No duplicate orchestration infrastructure | PASS (extends `.devin`) |

## Remaining owner batch (one sitting)

1. **Token scopes.** Add to `CLOUDFLARE_API_TOKEN` (or run the provisioner with an owner token):
   `Zone:DNS:Edit`, `Account:Cloudflare Tunnel:Edit`, `Access: Apps and Policies:Edit`,
   `Access: Service Tokens:Edit`.
2. **Provision.** `setup.ps1 -Apply -AcceptFreeTier` (creates tunnel `litt-brain`, proxied CNAME,
   self-hosted Access app, service-token-only policy, service token, ingress config).
3. **Install.** The same command installs the `LiTT Brain Bridge` startup task and stores the
   shared secret under `C:\ProgramData\LiTT\brain-bridge` (SYSTEM + Administrators only).
4. **n8n.** Import `09-brain-connection-proof.json` **inactive**; create the Custom Auth credential
   (`CF-Access-Client-Id`, `CF-Access-Client-Secret`, `X-LiTT-Bridge-Secret`); run once from Railway.
5. **Only after PASS:** import `10-agent-dispatch.json` inactive. Enabling QUICK/CODE/TOOLS/OPENCODE
   additionally requires Larry's approval and adding each model to `BRIDGE_ALLOWED_MODELS`.
6. Optional hardening: retire the existing `ollama.litlabs.net → 11434` ingress once the brain
   hostname passes, so every remote path goes through the proxy.

## Why Railway/n8n verification is not reported

`brain.litlabs.net` does not exist, no Access application or service token exists, and this token
cannot create DNS or Zero Trust objects. Reporting a Railway run would require fabricating it.
The local proof exercises the identical code path Railway will use.

## Rollback

`powershell -File tools/brain-bridge/setup.ps1 -Rollback` stops/removes the task and deletes
`C:\ProgramData\LiTT\brain-bridge`. Then remove the `litt-brain` tunnel, `brain.litlabs.net` DNS
record, Access app and service token in Cloudflare. Ollama configuration was never touched.

## Cost and resources

Additional cost **$0**. Proxy is one Node process; one inference at a time. Live proof ran a
handful of short `litt-builder:8k` generations on the existing model. No new model download,
no Railway change, no paid API.
