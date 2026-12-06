# LiTT Architectural Completion Register

Branch: `agent/cli-remediation-20261206` · Base stable: `612e5330f` (untouched)
Rule: one item at a time, one verified commit per repair, no competing branches.

Status vocabulary — **pending** (not started) · **implementing** (in progress,
not yet trustworthy) · **tested** (implemented and passing automated checks, not
yet accepted as a user-visible outcome) · **accepted** (implemented, tested and
observed working end to end).

---

## P0 — correctness and truthfulness

| ID | Requirement | Status | Commit / evidence |
|----|-------------|--------|-------------------|
| P0-1 | Windows-native diagnostic capabilities | **accepted** | `651f49476` — `system.services.list`, `system.tasks.list`, `system.processes.list`, `system.network.status` through the shared registry; 6/6 integration tests against this machine |
| P0-2 | PowerShell read-only invocations recognized by the machine lane | **accepted** | `033bd60d0` — `isReadOnlyPowerShellInvocation` + verb allowlist |
| P0-3 | One behaviour across entry points (`litt ask` = cockpit) | **accepted** | `163c7e959` — ask dispatches the same machine lane; live: systeminfo + tasklist exit 0 in 4.2 s; headless mutating request still refused |
| P0-4 | No phantom tools (`project.edit_file`) | **accepted** | `497a9a8cb` — removed from planner and controller |
| P0-5 | Honest `readOnly` metadata (no parallel mutation) | **accepted** | `49733c838` — `project.run/check/test/build` no longer read-only |
| P0-6 | Accurate runtime self-awareness (repository conventions) | **accepted** | `0ee071a2a` — bounded `AGENTS.md`/`LITT.md` into every system prompt |
| P0-7 | MCP client (external tools without new built-ins) | **pending** | no MCP code in the tree |
| P0-8 | n8n integration | **pending** | no n8n code in the tree |

## P1 — architecture

| ID | Requirement | Status | Commit / evidence |
|----|-------------|--------|-------------------|
| P1-1 | One authoritative intent router | **pending** | `lib/intent.ts` regex ladder still separate from `machine-lane`, `direct-ops`, `local-fast-lane`, `resolveAskExecMode` |
| P1-3 | One canonical tool-call representation | **implementing** | native `tool_calls` still re-encoded as fenced `tool_call` text; argument-shape normalization repaired (`bfd25327c`) |

## Cross-cutting repairs found by live qualification

| Repair | Status | Commit / evidence |
|--------|--------|-------------------|
| write_file may not truncate a real file to a stub | **accepted** | `a7907d0e8` — `TRUNCATION_REFUSED`; a live run had replaced the 6,329-byte root `package.json` with `beta` |
| Local models' `inputs: []` / `[{...}]` shapes accepted | **accepted** | `bfd25327c` — 4 tests + live runs |
| Repeated *successful* call reported as "invalid call" | **accepted** | `bfd25327c` — duplicate loop now reported honestly |

## Live runtime qualification

| Test | Status | Evidence |
|------|--------|----------|
| Repository inspection | **implementing** | `project.status`/`diff`/`branch` all execute and return real data; run still ends `failed` because the model loops on already-succeeded calls after the mission planner made a report clause into a step |
| Scratch file create / read / edit | **implementing** | content reached `.litt/scratch/runtime-probe.txt` (`beta`), but the same run wrote `beta` over `package.json` (now blocked) and hit `max_rounds` |
| Script execution and verification | **implementing** | model wrote `.litt/scratch/calc.mjs` correctly (also once to a stray root `scratch/`, its own path error — removed), then rewrote the same file 11× in 25 s and never ran it; `max_rounds`. Tool execution itself is proven by earlier `project.run` runs |
| Conversation follow-ups | **pending** | not yet exercised with `--session` |
| Cancellation and recovery | **pending** | cancel path exercised only in unit tests |
| Mission PLAN and PROGRESS rendering | **pending** | plans are produced (2-step plan observed live) but the cockpit PLAN/PROGRESS probes have not been re-run |
