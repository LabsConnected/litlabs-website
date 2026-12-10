# STUDIO BUILD REPAIR — slices S1–S5 — 2026-12-05

From: LiTT89 (coordinator), under MASTER-COMPLETION. Source: ROOT-CAUSE-AUDIT-STUDIO-BUILD-2026-12-05.md (program folder; full trace with file/line evidence at main d6176625). Release-blocking defect (QG-01).

## Root cause (established by the audit)
The build step is capped at 4,096 output tokens; after Gemini's thinking partition, ~3,072 remain — a complete page write cannot fit, so the files.write call arrived with no `content`. PR #1211's MAX_TOKENS rescue only fires on empty replies; a truncated tool call slips past, and the adapter discards Gemini's real finishReason, so nothing downstream could tell truncation from a model mistake. The validator refused correctly, but the bounce feedback never named the budget or the remedy, and each retry re-planned its model independently — landing on a free registry "proven writer" (nvidia/nemotron-3.5-lightning:free, by design) that repeated the identical doomed call until the schema-validation ladder (3 records → 2 nudges → stop — NOT the D-A write-recovery limits, which never engaged) cancelled the run.

## Build, in dependency order — one PR per slice, each independently revertible
- **S1 — Truncation integrity (Gemini adapter):** preserve the real finishReason end to end; a MAX_TOKENS response carrying a required-field-incomplete tool call becomes a failover/escalation signal, never a partial call handed to the loop.
- **S2 — Step-aware output budget:** build/write steps get a page-sized output budget (audit suggests ~16k); chat/read steps stay at 4,096. No global budget raise.
- **S3 — Actionable bounce feedback + compose steering:** files.write validation failures return a validationHint naming the budget cause and the remedies; new-page builds are steered to the existing site.compose compact path instead of one giant direct write.
- **S4 — Retry pinned to the primary model:** after a write bounce, the retry stays on the run's primary model before any free-tier model may serve a write step. Route ordering only; circuit-breaker protection against hard failures stays.
- **S5 — First-bounce escalation + failure memory:** escalated guidance on the FIRST bounce for large-field tools, and a persisted failure summary so the follow-up turn after a cancelled run starts informed instead of blank.

## Already covered — do NOT rebuild (audit-verified design; proven live later in S6)
Persistence read-back (artifact gate), welcome-starter replacement (marker gate), preview preparation, duplicate-submission idempotency (clientRequestId). If your work touches any of these, reconcile first and report.

## Rules
Reconcile against in-flight work first (#1220 chat fix, your cross-project conversation brief from today, the D-C/D-D/D-E brief). PRs come back to the coordinator for Larry's merge taps; nothing auto-merges, nothing deploys, no test weakened or deleted, CI verified against exact HEAD SHA. One open diagnostic point: why Gemini was benched after step 2 could not be decided from code — the run's persisted modelTransitions and the step-2 responseShape.argumentKeys decide it; if your S1 work surfaces that data path, note what it shows. Report per slice: PR number, HEAD SHA, CI state, and the exact staging proof still owed (S6 runs after merge + the staging SHA reconciliation: a real roofing build compared against the Grand Haven Roofing benchmark at litlabs.net/sites/e15fb697-03a1-43c5-a4d4-71f163ef2d79/ — level, look-family and imagery, not a clone).
