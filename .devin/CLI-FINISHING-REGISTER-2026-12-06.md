# LiTT CLI — Consolidated Finishing Register (2026-12-06)

**One finishing list for the CLI.** This register merges Larry's 8-requirement completion order (2026-12-05, Devin's lane) with the Freebuff architectural completion register (received via Larry 2026-12-06, worktree cli-remediation-20261206). No competing lists, no competing branches. States: **pending / implementing / tested / accepted**. Nothing is "accepted" without live runtime evidence. Passing unit tests alone never mark an item accepted.

## The register

| # | Requirement | Source | State | Evidence / notes |
|---|---|---|---|---|
| R1 | Reproducible committed release candidate replacing the dirty c8b71764 build; provenance note settling the dirty=false discrepancy by evidence | Larry #1 | pending | Devin's checkpoint claims builds dirty=false; RC provenance note still owed |
| R2 | Matching Windows + Android installs from that RC | Larry #2 | pending | Blocked on R1 |
| R3 | One authoritative intent router; shell conversational routing + banner text | Larry #3 + Freebuff P0-1 | pending | Consolidate existing routers; no replacement subsystem |
| R4 | One canonical tool-call representation; one consistent execution + verification pipeline | Freebuff P0-2 (+ pipeline) | pending | |
| R5 | Accurate runtime self-awareness: unified model/provider/runtime identity reporting; no unsupported capability claims | Larry #4 + Freebuff P0-3 | pending | |
| R6 | Reliable Windows-native execution + Windows-native diagnostics | Freebuff P0-4 | pending | |
| R7 | Real-time visible execution activity | Freebuff P0-5 | pending | |
| R8 | Evidence-backed completion: no false completion; completion claims carry runtime proof | Freebuff P0-6 | pending | Governs every other row |
| R9 | Responsive cancellation + error recovery, proven live | Larry #7 (part) + Freebuff P0-7 | implementing | Second signal now force-exits immediately (a repeated SIGINT used to restart the grace timer, which is why a background run survived 10 s); single-signal hard stop bounded at 3 s. `scripts/termux/qualify-cancel.sh` targets the real node pid and checks exit/cleanup/unchanged file. Windows abort path self-terminates in 3 s. Android live run still owed (T5). Candidate `27bdf8b0d` |
| R10 | Intelligent routing across existing Ollama models (locked config: litt-builder:8k default, switching ask-first) | Freebuff directive | pending | Config stays locked |
| R11 | Conversation continuity: reliable follow-ups, persistent memory + context | Freebuff P1-1 | pending | Live test owed (see T4) |
| R12 | Eliminate unnecessary local service resource use; performance optimization | Larry #5 + Freebuff P1 (perf) | pending | |
| R13 | Safely archive untracked files | Larry #6 | pending | Archive, never delete |
| R14 | Brain Bridge integration (n8n ↔ brain) | Freebuff P1 | implementing | Proxy, doctor, resumable provisioner, lane registry and truthful capability reporting built and proven — **122/122** bridge checks, 18/18 live, 53/53 app tests, tsc clean; read-only CI + scope audit + lane approval + rollback ownership verified. **Reconciled after owner apply:** `litt-brain` tunnel exists (`f7485a46-…`, 0 connectors) and is reused; ingress current; missing install artifacts PEND not FAIL. **Round 2 (2026-12-07):** fixed the diagnostic that could mint a service token (empty-body POST is a valid create; audit `access_created_service_token` at 01:05:33Z; account now lists 0 tokens so nothing was revoked), added a local probe allowlist + regression tests, and forwarded `CLOUDFLARE_ACCOUNT_ID` through `setup.ps1`. Live: DNS `403/10000`, Access apps `403/1010` still denied for token prefix `5f88fb42`; gated apply **0 writes**, exit 2; local auth verified by 18/18 live proof; tailnet Android path 200; `litlabs-tunnel` 4 connectors untouched. Public route intentionally inactive; 09 import/qualification blocked (no n8n/Railway credentials; no Access/DNS). See `.devin/BRAIN-BRIDGE-STATUS-2026-12-06.md` |
| R15 | Android coordination surface | Freebuff P1 | pending | Behind R2 |
| R16 | Complete the existing qualification checklist | Larry #8 | pending | The checklist of record; this register feeds it, never replaces it |

P2 (MCP integrations, LSP diagnostics feeding verification) is recorded as future breadth — **out of scope for "finished"** per the Freebuff report itself and Larry's scope freeze.

## Outstanding live runtime tests (the real finish line — all UNQUALIFIED)

| # | Test | State |
|---|---|---|
| T1 | Repository inspection | unqualified |
| T2 | Scratch file creation, reading, editing | partial — Windows live direct read PASS @ `27bdf8b0d`: fixture "seed line" surfaced verbatim, zero model calls, file unchanged; Android retest pending |
| T3 | Script execution + verification | unqualified |
| T4 | Conversation follow-ups | unqualified (partial: Ollama conversation 7.13s and project inspection 11 ms verified by Larry 2026-12-05 — evidence toward, not acceptance) |
| T5 | Cancellation + recovery | partial — Windows: abort/timeout path exits in 3 s, no hang; Android: SIGINT must be sent to the node pid (`qualify-cancel.sh`); live device run pending |
| T6 | Mission-lane PLAN / PROGRESS rendering | unqualified |

## Definition of finished (Larry's standard, via the Freebuff report)
You open LiTT on Windows, give it a task in plain English, watch it work, and receive a verified result without needing another assistant to finish the job.

## Standing constraints
- Consolidate existing systems; no replacements, no new subsystems, no scope expansion, no repeat architectural audits.
- Commit each verified repair individually. One completion register (this file). Budget $0.
- Preserve Brain Bridge work, the production freeze, stable installations, and backups.
- Freebuff's "~8 focused commits" is an unverified estimate, recorded as such — not a promise.
- Freebuff's claim that LiTT's authorization/verification layers beat the reference agents is unproven and is not relied on anywhere in this register.
