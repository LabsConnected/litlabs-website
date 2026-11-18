# LiTT Cloud Bridge — Staging Deployment & WAN Acceptance Runbook

Status: prepared for approval. Nothing here has been deployed. No paid
resources have been created. Production remains NO-GO until every gate in
§7 passes against a real deployment.

## 1. Architecture recap

```
Hosted LiTT Studio (Next.js)
  -> service-key calls to relay: POST /call/:fingerprint, ANY /d/:fingerprint/*
Authenticated LiTT Cloud Relay (bridge-relay/server.ts, WSS)
  <- outbound agent channel WS /agent (Ed25519 proof-of-possession)
PC bridge-agent (terminal-server/bridge-agent.ts)
  -> forwards to local terminal-server (loopback only)
  -> authorized local project folders
```

The PC never accepts inbound connections. All cloud traffic is outbound WSS.

## 2. Relay service configuration

`bridge-relay/server.ts` is a plain Node HTTP+WS server. Run under a process
manager (systemd unit, Docker, or the target host's service runner).

Required environment variables:

| Variable | Required | Notes |
|---|---|---|
| `BRIDGE_RELAY_SERVICE_KEY` | yes | Bearer key for Studio->relay calls. MUST be >= 32 chars; shorter fails closed (all service endpoints 401). Generate with `openssl rand -hex 32`. Server-only; never ship to browser. |
| `BRIDGE_RELAY_PUBLIC_URL` | yes (prod) | Public `wss://`/`https://` base agents + Studio use, e.g. `wss://bridge.example.com`. |
| `BRIDGE_RELAY_DATABASE_URL` | yes (prod) | Postgres DSN for durable revocation store. See §3. |
| `BRIDGE_RELAY_STATE_FILE` | optional | JSON-file fallback store. Dev/staging only — NOT durable across hosts. |
| `BRIDGE_RELAY_PORT` | no | Default `4300`. |
| `BRIDGE_RELAY_HOST` | no | Default `127.0.0.1`. Set `0.0.0.0` ONLY behind a TLS terminator that is the sole public ingress. |

Fail-closed guarantee: when `NODE_ENV=production` (or the store reports
unavailable), the relay refuses to run without `BRIDGE_RELAY_DATABASE_URL`
or `BRIDGE_RELAY_STATE_FILE`. If the store errors at runtime, service
endpoints return `503 STORE_UNAVAILABLE` — verified in the multi-instance
gate. Never roll back to in-memory revocation in production.

Next.js (Studio) side additionally needs:

| Variable | Notes |
|---|---|
| `BRIDGE_RELAY_URL` | Internal relay base, e.g. `http://bridge.internal:4300` or `https://bridge.example.com`. |
| `BRIDGE_RELAY_SERVICE_KEY` | Same value as relay. Server-only env. |

## 3. PostgreSQL configuration

The relay needs one table (created by migration
`supabase/migrations/20261124000000_local_device_transport.sql`, which also
adds `local_devices.transport`):

```sql
CREATE TABLE IF NOT EXISTS bridge_relay_revoked (
  fingerprint text PRIMARY KEY,
  revoked boolean NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
```

- Point `BRIDGE_RELAY_DATABASE_URL` at a dedicated Postgres (Supabase
  project, Railway Postgres, or managed PG). Use a least-privilege role
  with only `SELECT/INSERT/UPDATE` on `bridge_relay_revoked`.
- Apply `20261124000000_local_device_transport.sql` to the SAME database
  the Studio app uses (it also alters `local_devices`/`studio_projects`).
- TLS: require `sslmode=require` (or provider equivalent) in the DSN.
- Backups: include `bridge_relay_revoked` in normal DB backups; losing it
  silently un-revokes devices — treat as security data.

## 4. HTTPS/WSS termination

The relay speaks plain HTTP/WS. Terminate TLS in front:

- **Staging (verified):** `bridge-relay/staging-tls-proxy.mjs` — a Node
  TLS terminator on `:4443` forwarding to the relay. Used in the WSS gate;
  self-signed cert generated for the test. Do NOT use self-signed certs in
  production.
- **Production options:** managed LB/ingress (Railway, Cloudflare, ALB,
  nginx) terminating TLS and proxying `wss://` -> `ws://127.0.0.1:4300`.
  Requirements: WebSocket upgrade passthrough, no buffering of upgrade
  requests, idle timeout >= agent heartbeat interval, TLS 1.2+.
- `BRIDGE_RELAY_PUBLIC_URL` must match the public `wss://` origin agents
  dial; mismatched origins break nothing cryptographically (auth is
  per-message Ed25519) but breaks routing assumptions in clients.

## 5. Database migration instructions (staging first)

1. Apply to the isolated/staging Supabase project ONLY:
   `supabase db push` scoped, or apply the three bridge migrations in
   order: `20261121000000`, `20261122000000`, `20261123000000`,
   `20261124000000` (check `supabase/migrations/` for exact filenames).
2. Verify: `local_devices` has `transport`, `public_key`,
   `local_exec_granted`, `local_ai_consented`; `bridge_relay_revoked`
   exists; RLS enabled with service_role-only policy.
3. Production apply requires explicit approval — do NOT run against the
   production project from this branch.

## 6. Health checks

- `GET /health` on the relay -> `{"ok":true,"devices":N,"protocol":1}`.
  Use for LB/uptime probes. It exposes no device data.
- `GET /devices/:fingerprint/status` (service-key auth) ->
  `{online, revoked, lastSeen}` — for Studio presence + alerting on
  unexpected `revoked:false` for known devices.
- Studio-side: device list shows online/offline derived from relay status.
- Agent-side: `%USERPROFILE%\.litt-bridge\keys\.litt-bridge-status.json`
  states: `connecting`, `connected`, `reconnecting`, `revoked` (heartbeat
  every 30 s while connected). `bridge-agent/status.ps1` renders it.

## 7. Security verification checklist (run against staging)

- [ ] Service endpoints reject missing/short/wrong `BRIDGE_RELAY_SERVICE_KEY` (401).
- [ ] `/agent` auth requires fresh nonce + valid Ed25519 signature; replayed/forged signatures rejected (covered by `bridge-relay/protocol` tests + gates spec).
- [ ] Pairing codes: hashed at rest, ~10 min TTL, single-use (gates spec).
- [ ] Revoked device: WS close 4003, `/call` + `/d/*` refuse, reconnect refused; agent exits with status `revoked` (verified in installer lifecycle).
- [ ] Cross-user isolation: user B cannot claim/use user A's device (gates spec, 403 on steal).
- [ ] Store outage -> `503 STORE_UNAVAILABLE` (fail closed), never silent allow (verified on multi-instance gate).
- [ ] WSS end-to-end: agent auth over `wss://` through TLS terminator (verified via `staging-tls-proxy.mjs`).
- [ ] No public terminal endpoint: terminal-server stays loopback; only the relay is public.
- [ ] Browser never receives service key or device private key (server-side env only; agent logs fingerprint only).

## 8. Rollback procedure

1. Stop the relay service (agents will retry with backoff — safe).
2. Revert the relay to the previous package/commit; keep Postgres schema
   (all bridge migrations are additive — no down-migration needed for
   rollback of the app).
3. Do NOT delete `bridge_relay_revoked` — deleting it un-revokes devices.
4. Studio rollback: revert env vars `BRIDGE_RELAY_URL`/`BRIDGE_RELAY_SERVICE_KEY`;
   `local_devices.transport='lan'` rows keep working on LAN transport.
5. If revocation store must be rebuilt: restore `bridge_relay_revoked`
   from backup BEFORE bringing the relay back up, or run with the store
   unavailable (fail-closed = devices offline, which is safe but down).

## 9. WAN acceptance procedure (no paid infra required)

Goal: prove the outbound-only path across real NAT/CGNAT. Two options:

### Option A — disposable cloud relay (preferred, needs approval to spend ~$0-5)

- Cheapest: a $4-6/mo VPS (Hetzner CX11 / DigitalOcean droplet) or a free
  tier (Oracle Cloud free tier, Fly.io small VM). Run `bridge-relay` +
  `staging-tls-proxy.mjs` (or Caddy/nginx for TLS) + the existing
  Postgres (or the JSON state file for a short test — acceptable for WAN
  transport validation, NOT for production).
- Point the Windows PC agent at `wss://<vps-ip-or-domain>`; Studio dev
  server on the PC uses `BRIDGE_RELAY_URL` to the same endpoint.
- Phone on mobile data is NOT strictly required — the WAN property is
  the PC's outbound connection traversing real NAT. The phone test adds
  client-side network diversity; use it to browse Studio from cellular
  if desired.

### Option B — zero-cost reproducible WAN test (no deploy)

Requires an existing reachable endpoint. If none exists, this cannot be
faked: loopback+TLS proves crypto, not NAT traversal.

1. PC runs relay on `0.0.0.0:4300` + TLS proxy on `:4443` with a real
   cert (e.g., `localhost` won't work — need a DNS name; a free
   `sslip.io`/`nip.io` name or a temporary domain works).
2. Phone (mobile data) opens Studio URL; PC firewall allows inbound 4443
   TEMPORARILY for the test only — document and close afterward.
   NOTE: this tests inbound reachability, NOT the production outbound
   path; it validates TLS+auth over WAN but not CGNAT traversal.
3. Alternatively: run the relay on the phone-accessible network's edge —
   e.g., a free Cloudflare Tunnel (`cloudflared tunnel --url`) to the
   local relay gives a real `https://*.trycloudflare.com` WSS endpoint
   with zero cost and real WAN traversal. This is the recommended
   zero-cost option: outbound-only from the PC, real internet path,
   no router changes, no cost.

Recommended: **Option B with a Cloudflare quick tunnel** — free,
reversible, exercises true WAN + WSS. Steps:

```
cloudflared tunnel --url http://127.0.0.1:4443   # prints https://<rand>.trycloudflare.com
# set agent config relayUrl = wss://<rand>.trycloudflare.com
# set BRIDGE_RELAY_PUBLIC_URL likewise; run install/pair on the PC
# sign into Studio from the Android phone (mobile data) and repeat:
#   pair -> register project -> read file -> approved write -> exec -> preview -> revoke
```

Pass criteria: same assertions as the gates spec, executed over the
internet path. Record latency, reconnect behavior on phone network
switch (wifi<->data), and revocation propagation time.

## 10. Known limitations / honest gaps

- Agent packaging is scripts + scheduled task, not a signed MSI/NSIS
  installer. Code-signing and a bundled Node runtime are still needed
  for customer distribution.
- `last_seen_at` on `local_devices` updates at pairing/re-pair, not as a
  periodic heartbeat; presence is relay-derived.
- Heartbeat is status-file refresh (30 s), not a signed relay ping —
  sufficient for status display; do not rely on it for security decisions
  (revocation is enforced at the relay, not by heartbeat freshness).
- Multi-device per account is supported by per-fingerprint routing;
  verified with 2 devices in gates, not stress-tested at scale.
