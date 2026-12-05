# Qualification evidence from the independent Claude audit — 2026-12-03

Not written into `codex-qualification-system-20261203`'s `qualification/` tree —
that worktree was actively being edited while this audit ran, and this file
is additive evidence for whoever reconciles it, not a competing registry.
Requirement IDs below are from `qualification/requirements.json` as read at
commit `517f10fa9` (branch `codex/qualification-system-20261203`).

PR under qualification: https://github.com/LabsConnected/litlabs-website/pull/1196
(branch `claude/independent-audit-20261203`, commits `652051d68`, `946022fec`,
`0ac40d255`, `fa283e15d`).

| Requirement | Evidence | Verdict |
|---|---|---|
| CLI-AGENT-003 (bound retries, recover from malformed/positional tool calls) | Live Ollama run, disposable fixture, no-TTY approval-denied path: honest failure, no fabricated success, no retry loop (1 round, 1 tool call, 12.1s). Separately, with `--yes`: full success (4 rounds, 3 tool calls, 9.2s, correct file-change count). | PASS (both branches live-tested, this session) |
| CLI-AGENT-004 (verify every operation, report partial completion truthfully) | Same live runs: the approval-denied run reported "Agent failed... requested task was not completed" with zero file written (confirmed via `cat`), not a false success. | PASS |
| CLI-AGENT-007 (never fabricate success) | Same evidence as above. | PASS |
| CLI-AUTH-004 (unsigned local vs. authenticated remote) | `litt doctor` + `litt ask --local` ran unsigned against local Ollama with no auth prompt, as designed; not independently tested against the remote/authenticated path this session. | PARTIAL — local leg only |
| INFRA-BRIDGE-001 (terminal server, Studio APIs, PC bridge, phone bridge healthy/recoverable) | Full read of `bridge-relay/server.ts` (894 lines): WS auth is a challenge-nonce + Ed25519 signature over the server-issued nonce (replay-safe, fingerprint derived from the verified key), revocation checked at WS-auth time and at every `/d/` and `/call/` request, forwarding is hop-bounded and fails safe, service-authenticated routes gated by a constant-time Bearer compare. No vulnerability found. Not independently verified: the actual presence/failover behavior across multiple relay instances (read the code, did not run a multi-instance scenario). | PASS (code-level); multi-instance failover UNVERIFIED |
| STUDIO-HISTORY-001 (version history, recovery, save, reopen) | Project persistence after reload: verified live (a created project correctly reappeared in `/projects` after reload). Project *activation* (new project becoming the URL-pinned active project) was a confirmed live defect, root-caused via network trace, fixed in `0ac40d255` with RED/GREEN unit evidence across 4 new tests plus a 175-test regression sweep of every `CommandStudio` suite. | PASS post-fix (this PR); pre-fix was a confirmed FAIL |
| (none — route-level, not yet a named requirement) | `GET /api/users/{userId}/plan` 500: reproduced live against the running release-completion instance (console-log-confirmed, not assumed), root-caused, fixed in `946022fec`, verified with both a unit test and a route-handler-level test (`fa283e15d`) that throws the identical line against the pre-fix module and resolves 200 after. | Recommend a new requirement ID if this route isn't covered by an existing one — I don't see a clean fit in the current registry. |

## Known gaps in this evidence (stated, not hidden)

- CLI-MOBILE-001/002 (Android): already correctly marked `BLOCKED`/`OWNER` in
  the registry. Nothing in this audit changes that — physical device
  interaction stayed with Larry/Devin (Termux SSH confirmed reachable at the
  TCP level only, no credentials available to drive it further).
- INFRA-RAILWAY-001/SUPABASE-001/CLERK-001/STRIPE-001/AI-001: correctly
  `BLOCKED`/`OWNER_REQUIRED` already — not attempted here, consistent with
  the active P2–P5 credential rotation and the standing rule against
  independently probing live credentials.
- No fix in this PR touches Stripe, Railway, Supabase config, or any
  deployment path — scope was Studio client-side reliability plus one
  server-side lazy-config bug.
