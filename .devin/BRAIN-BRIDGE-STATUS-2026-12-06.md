# LiTT Brain Bridge — Status and Evidence (2026-12-06, final local round)

Directive: complete the Railway n8n ↔ local Ollama connection, zero cost, no public Ollama
exposure, no disruption of the qualified installation.
**Overall status: PARTIAL** — every locally executable item is implemented and tested; nothing is
provisioned or operational yet.

## Status vocabulary (used literally)

| State | Items |
|---|---|
| **Implemented** | proxy, replay guard, provisioner, doctor, dispatch, lane registry, capability reporting, heartbeat, setup/rollback |
| **Tested** | 88 bridge checks, 18 live checks, 53 app tests, typecheck clean, qualification runner PASS |
| **Provisioned** | **none** — no tunnel/DNS/Access object created, no task installed |
| **Operational** | **none** — no Railway-originated proof executed |

## Components

| Component | State |
|---|---|
| Local security proxy + replay protection | implemented, tested (live replay 200 → 401) |
| Cloudflare provisioner (idempotent, dry-run default, verify, per-object rollback) | implemented, tested, dry-run against the real account |
| Preflight doctor (Ollama, 6 models, ports, LAN, tunnel, task, heartbeat, edge) | implemented, run on the real machine |
| Lane registry (`lanes.json`) + drift test across CLI / Studio / n8n / bridge | implemented, tested |
| n8n connection proof + agent dispatch workflows | prepared, inactive, validated JSON |
| Runtime capability reporting (truthful bridge status) | implemented, tested (app tests) |
| Persistent heartbeat + scheduled-task recovery | implemented (not installed) |
| Owner authorization checklist + Android/Railway acceptance | written, owner-gated |

## Test evidence (this round)

- Bridge: `node --test tools/brain-bridge/test/*.test.mjs` → **88/88 pass**.
- Live: `node tools/brain-bridge/test/live-proof.mjs` → **18/18 pass**, including
  `three-way contention bounded (2 bridge + 1 local) — bridgeA=2026ms bridgeB=3415ms local=611ms queued=true`.
- App: `vitest run` (runtime context, capability, grounding) → **53/53 pass**.
- `pnpm exec tsc --noEmit` → **exit 0**.
- `node tools/brain-bridge/qualify.mjs` → PASS; evidence JSON under `artifacts/brain-bridge/`.
- Doctor: **8 pass / 3 warn / 2 fail** (warn: tunnel, edge, heartbeat absent; fail: task and
  credentials — all owner-gated).
- Provisioner dry run: token pass, zone Free, zero-trust **warn**, account pass, tunnel planned,
  DNS **blocked (Zone:DNS:Edit)**, Access app planned, ingress planned.

## Acceptance matrix (updated)

| Item | Result |
|---|---|
| Railway reaches the bridge | **NOT RUN** |
| n8n reaches the bridge | **NOT RUN** |
| Real Ollama inference | PASS (chat + generate) |
| Both auth layers | PASS |
| Access JWT issuer/audience/signature/expiry | PASS |
| Replay protection | PASS (live) |
| Missing/invalid credentials | PASS |
| Unauthorized methods/endpoints/models | PASS (405/404/403) |
| Oversized payloads / traversal | PASS (413/404) |
| Queue limits, concurrency, cancellation, timeouts | PASS (unit + live) |
| Duplicate requests | PASS (409; dispatch dedupes by idempotency key) |
| Android + Windows + n8n share Ollama with bounded contention | PASS locally (direct + 2 bridge jobs, all 200, serialized) |
| Lane allowlist synchronized (CLI/Studio/n8n/bridge) | PASS (drift test) |
| Capability reporting truthful | PASS (unconfigured/offline/degraded/operational) |
| Credentials absent from terminal/Git/exports/logs | PASS (hygiene test + redaction test) |
| Per-object rollback | PASS (tests: only owned objects; shared tunnel/DNS untouched) |
| PC restart recovery | PREPARED (startup task, restart-on-failure, single instance) |
| PC offline behavior | PASS in tests (503), not live-stopped |
| Android CLI regression | **NOT RUN** — commands prepared |
| Railway/n8n acceptance | **NOT RUN** — steps prepared |
| No spend / no production deploy / no new model | PASS |

## Owner blockers (exact)

1. Cloudflare token permissions: `Zone:DNS:Edit`, `Access: Apps and Policies:Edit`,
   `Access: Service Tokens:Edit` (plus `Zone:Zone:Read`; Tunnel:Edit only for API tunnels).
   The "2 vs 4 scopes" discrepancy is resolved in `OWNER-AUTHORIZATION-2026-12-06.md` §2.
2. Run `setup.ps1 -Apply -AcceptFreeTier` to create the tunnel, CNAME, Access app/policy/token and
   install the scheduled task.
3. Import workflow 09 inactive and execute once **from Railway** (not `railway run`).
4. Only after PASS: import workflow 10; enabling QUICK/CODE/TOOLS/OPENCODE needs approval and the
   model added to the bridge allowlist.

## Rollback

`setup.ps1 -Rollback` (task + ProgramData) and `provision.mjs --rollback --yes` (owned Cloudflare
objects only). `litlabs-tunnel`, other DNS records and other Access objects are never touched.

## Cost

**$0** additional. No model download, no Railway change, no paid inference.
