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
| Positional argument arrays for no-arg tools and nested argv accepted | **tested** | `c4d2ba2cb` — `packages/litt-agent-core/src/__tests__/arg-normalization.test.ts` — any array → `{}` for a tool that declares no args (`project.build`), `[\"node\",[\"script.js\"]]` maps onto a declared `array` slot; a nested array in a `string` slot is still refused. Live: array-shaped rejections disappeared from real Ollama runs |
| Duplicate-call guard keyed on the normalized call | **accepted** | `c4d2ba2cb` — `recordToolOutcome` stored the RAW argument shape while the pre-dispatch check compared NORMALIZED arguments, so every normalized call looked new: one `[\"node\",\"--version\"]` positional call executed 3×. Keyed canonically now; guard harness 6/6, `qualify-agent-guards.mjs` `positional-argv-array` = 1 execution |
| One file target cannot be rewritten without bound | **accepted** | `c4d2ba2cb` — `MAX_WRITES_PER_PATH = 3`; 4th write refused pre-dispatch (`REWRITE_REFUSED`) and counted toward the repeat hard stop. Test: 6 rewrites → 3 real writes, third content stands |
| An existing file the request never named is never overwritten | **accepted** | `c4d2ba2cb` — `checkFileTargetAuthorization` — authorized only when the target is new, under `.litt/scratch/`, named in the request, already read this run, or already written this run. Test writes a 600-byte manifest from an unrelated request → file byte-identical, `UNAUTHORIZED_TARGET` |
| "then run it" / "run it again" / "run it with node" resolve to the file actually written | **accepted** | `b8db6eeb3` — `run-file.ts` pronoun clauses + `requestedRuntimeForClause`; `ask-sequential-steps` still proves the file a previous step wrote is what runs |
| "create x.js that prints exactly: TEXT, then run it" executes deterministically | **accepted** | `b8db6eeb3` — `direct-ops.ts` literal print payload → real statement + `run_file`. Live (real Ollama, Windows, 2 runs): write + `node scratch/probe.js` exit 0, stdout `QUALIFY_OK`, 713–843 ms, no model call, unrelated files untouched |

## Live runtime qualification

| Test | Status | Evidence |
|------|--------|----------|
| Repository inspection | **implementing** | `project.status`/`diff`/`branch` all execute and return real data; run still ends `failed` because the model loops on already-succeeded calls after the mission planner made a report clause into a step |
| Scratch file create / read / edit | **implementing** | create+run is now authoritative (see the deterministic row above). The *edit* shape ("add a second line to …") still goes to the model lane: one run wrote the wrong path (`src/scratch/probe.js`) and a later run produced no tool call at all, then stepped to "run it again" with no artifact and failed honestly in 7 rounds — truthful, not completed |
| Script execution and verification | **implementing** | the 11× rewrite loop is bounded (3 writes max, `REWRITE_REFUSED`) and the duplicate guard now sees normalized repeats. Deterministic create→execute→stdout is accepted; model-lane execution of a file it edited itself is still unreliable on `litt-coder:16k` |
| Conversation follow-ups | **pending** | not yet exercised with `--session` |
| Cancellation and recovery | **pending** | cancel path exercised only in unit tests |
| Mission PLAN and PROGRESS rendering | **pending** | plans are produced (2-step plan observed live) but the cockpit PLAN/PROGRESS probes have not been re-run |
