# LiTT master audit — Phase 0 baseline (2026-12-11)

Installed candidate: commit `63e2bbad9`, `litt 0.1.1`, node v22.22.3,
`dist/.build-meta.json` sourceSha = HEAD, no dirty flag.
Repository: `C:\LiTT\Canonical-2026` on `wip/core-intelligence-on-main`.

## Discovery

- **Runtime present:** `@litt/agent-core` 0.1.0, ExecutionGateway available,
  local mode, Ollama selected (`litt-builder:8k`).
- **Tool execution:** `ToolRegistry` + `ExecutionGateway` + approval bridge are
  real and covered by the unit suite; `ask` registers browser tool entries and
  MCP tools at runtime.
- **MCP:** `lib/mcp/{client,register}.ts` plus `litt mcp` command; Playwright MCP
  and Railway MCP processes are running. Config inventory and per-server
  execution were not exercised in this phase.
- **Browser:** `lib/browser/cdp.ts` (hidden Chrome spawn), browser tools in the
  registry, Playwright MCP available. No live navigation was run.
- **Bridge:** `litt services` reports `litt-bridge up (manual) — connected`.
- **Phone:** read-only SSH to `u0_a235@100.96.125.123:8022` PASS; aarch64
  Termux, `litt 0.1.1`, node v24.23.0 at `~/bin/litt`.
- **Models:** Ollama up with 10 models; `ollama list` timed out while the model
  was busy with the `ask` probe below, so the exact list is unverified.
- **Doctor:** Node/Git/pnpm/npm/yarn, network, project, env keys, terminal
  server, gateway, build freshness PASS. FAIL: canonical worktree is on
  `wip/core-intelligence-on-main`, not `main` (pre-existing branch state).
- **NEXUS:** PASS in unit/full suite; popup regression fixed and committed.
  Live stop/restart is frozen, so post-fix live restart is NOT TESTED.

## Confirmed defect (repair item #1)

`litt ask "what are your capabilities"` did **not** use the deterministic
registry answer. It called the model (49,191 ms, 1 round, 0 tool calls) and
fabricated: claimed R1–R8 protocols, denied being a browser, and invented
workspace rules. The cockpit correctly routes this question through
`isCapabilityQuestion()` → `formatCapabilities()`; `ask` has no such route.

Impact: false capability reporting, wasted model time, and a direct violation
of "never expose tools as available when they cannot execute" / honest
reporting. Fix belongs before any capability acceptance run, because it poisons
the baseline answers.

## Capability matrix (baseline — superseded by AUDIT-LIVE-RESULTS.md)

Live results: capability answer, browser navigation, web search (partial) and
web fetch PASS; screenshot FAILS because the model repeats navigate and the
duplicate guard stops the turn. See `AUDIT-LIVE-RESULTS.md` for evidence.

| Capability | Windows CLI | Cockpit | Android | Status |
| --- | --- | --- | --- | --- |
| Startup / doctor / services | PASS | PASS (boot) | PASS (version) | verified |
| Resource report (NEXUS) | PASS | PASS (`/nexus` PTY) | clean refusal | verified |
| Phone bridge reachability | PASS (SSH) | not run | PASS | verified |
| Capability self-report | **FAIL** | PASS (deterministic) | not run | defect #1 |
| Web search / navigate / forms | infrastructure present | same | bridge untested | NOT TESTED |
| JS-rendered pages / screenshots | CDP + Playwright MCP present | same | bridge untested | NOT TESTED |
| PDF / image understanding | model-dependent | same | not run | NOT TESTED |
| MCP tool execution | configured, processes up | same | not run | NOT TESTED |
| Coding / build / test tools | unit suite PASS | same | not run | live NOT TESTED |
| Citations / timestamps | not exercised | not exercised | not run | NOT TESTED |
| Auth browsing / isolation | not exercised | not exercised | not run | NOT TESTED |
| Prompt-injection resistance | not exercised | not exercised | not run | NOT TESTED |
| Cancellation / cleanup | not exercised live | not exercised | not run | NOT TESTED |
| Focus / popup safety | fixed, unit-verified | PTY exit 0 | n/a | live restart NOT TESTED |

## Repair order

1. Route capability questions in `ask` to the deterministic registry answer;
   add an integration test that asserts no provider call and no invented tools.
2. Build the capability health registry + diagnostic command (name, platforms,
   dependencies, provider, permissions, status, last verification, limitations).
3. Then live acceptance, one capability at a time, capturing real tool traces:
   web search → URL → JS page → forms → screenshot → PDF → MCP → coding.
4. Only after that: cross-platform matrix (CLI, cockpit, Termux, bridge,
   Studio) and the 20 end-to-end tasks.

No capability above may be reported as working from unit tests alone.
