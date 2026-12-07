# Brain Bridge — Infrastructure Reconciliation (2026-12-06/07)

This note replaces the earlier claim that no tunnel existed. It records the state after the
owner ran `setup.ps1 -Apply -AcceptFreeTier`, plus the fixes made to reconcile it.

## Actual provisioning result

| Step | Result |
|---|---|
| Tunnel `litt-brain` | **created and preserved** — `f7485a46-fdfa-4396-9c19-a6618c870a82` |
| Tunnel credentials | stored at `C:\Users\litbi\.cloudflared\f7485a46-fdfa-4396-9c19-a6618c870a82.json` |
| Tunnel token | stored at `C:\ProgramData\LiTT\brain-bridge\cloudflared\tunnel.token` |
| Ingress | created; repaired to the real credentials path; origin `127.0.0.1:11435` |
| DNS `brain.litlabs.net` | **blocked** — `403`, code `10000` |
| Access app | **failed** — `403`, code `1010` |
| Scheduled task | **not installed** (no AUD exists yet) |
| Connector | **not started** (correct: Access is not verified) |

`litlabs-tunnel` and the `cloudflared` Windows service were not modified. The shared ingress
(`api`, `admin`, `ollama`, `n8n`, `n8n-hook`) is intact.

## Sanitized Cloudflare diagnosis

Live probes, no secrets logged:

```
GET  /zones/<zone>/dns_records                      403  code 10000
POST /zones/<zone>/dns_records        (empty body)   403  code 10000
GET  /accounts/<acct>/access/apps                    200
POST /accounts/<acct>/access/apps     (empty body)   403  code 1010
GET  /accounts/<acct>/access/service_tokens          200
POST /accounts/<acct>/access/service_tokens (empty)  403  code 1010
GET  /accounts/<acct>/access/organizations           403  code 10000  (optional)
```

`1010: undefined` is Cloudflare's opaque Access write rejection. The same code appeared for a
minimal app body and for a throwaway service token (created then not stored), so it is a
**write-permission grant**, not a payload defect. The token currently has Access **Read** but not
**Edit**.

If the `1010` persists after granting Access **Edit** (Cloudflare has an open report of this exact
opaque failure), create the Access app + service-token-only policy and the `n8n-brain-bridge`
service token in the Zero Trust dashboard. The provisioner reuses an existing app by hostname and
token by name; store the token's `client_id`/`client_secret` at
`C:\ProgramData\LiTT\brain-bridge\cloudflare\access-token.json` for n8n, then re-run `--apply`
(only DNS still needs API `Edit`).

Required: Edit on `Zone:DNS`, `Access: Apps and Policies`, `Access: Service Tokens`.
`Cloudflare Tunnel:Edit` is not required because the tunnel is created via the authenticated
`cloudflared` CLI.

## Final read-only snapshot (after this round)

```
litlabs-tunnel 8a995361-… connectors=4     (unchanged, shared ingress serving)
litt-brain     f7485a46-… connectors=0     (created by owner apply, reused, connector stopped)
cloudflared service: Running
Access apps: 0        Access service tokens: none
https://brain.litlabs.net/api/tags: 000 (inactive)
```

No duplicate tunnel, no Access object and no DNS record was created by the reconciliation work.

## Code changes that reconcile the state

1. **Tunnel reuse** — `runProvision` lists tunnels first and reuses `litt-brain`; it never
   recreates it and never touches `litlabs-tunnel`. Live run logged `reusing existing tunnel`.
2. **Permission gate before writes** — three read checks plus non-mutating empty-body POST probes
   (400 = allowed, 401/403 = denied). If any required write is denied, it returns `blocked`
   before a single Cloudflare write. Live run: `no writes attempted; missing 3 required permissions`.
3. **Access before DNS** — the Access app, service-token-only policy and service token are created
   and verified first; DNS is skipped while `accessProtected` is false. A public hostname can
   therefore never precede Access protection.
4. **Resumable partial state** — `provision-state.json` holds tunnel id, credentials path,
   permission verdicts, Access ids/status, DNS status and `connector: stopped`. No secrets.
5. **Preflight pending classification** — doctor now reports missing task/secret/config/heartbeat/
   Access metadata/connector/local proxy/edge as `pending` (exit 0), not `fail`. `--strict`
   promotes pending for post-install verification.
6. **Sanitized codes** — `describeFailure` includes HTTP status and Cloudflare code, redacts
   `Bearer` values, and is used by provisioning, verification and rollback.
7. **Unauthenticated rejection** — verification probes the local proxy (expects 401; 200 is
   CRITICAL) and the edge (401/403/302 pass; 0/5xx pending).
8. **Connector never auto-started** — the step records `blocked`/`pending` plus the exact command;
   activation remains an owner action after Access is verified.
9. **Stale ingress repaired** — the earlier file referenced a nonexistent ProgramData credentials
   file; it now points at `~/.cloudflared/f7485a46-….json`.

## Verification run

- `node --test tools/brain-bridge/test/*.test.mjs` → **120/120 pass**.
- `node tools/brain-bridge/doctor.mjs` → **9 pass / 7 pending / 0 fail**, exit 0.
- `node tools/brain-bridge/cloudflare/provision.mjs --diagnose` → all three permission gaps with
  codes; 0 artifacts.
- `node tools/brain-bridge/cloudflare/provision.mjs --apply --accept-free-tier` → blocked at
  `write_gate`, **0 Cloudflare writes**, exit 2, resume state written.

## Next action (single external boundary)

Add the three **Edit** grants, then re-run:

```powershell
powershell -ExecutionPolicy Bypass -File tools\brain-bridge\setup.ps1 -Apply -AcceptFreeTier
```

The run resumes from the existing tunnel, creates and verifies Access first, creates DNS second,
installs the proxy task, and leaves the connector stopped. Start the connector only after the
Access policy is confirmed service-token-only. Workflow 09 qualification then proceeds from
Railway; nothing is operational until that succeeds.
