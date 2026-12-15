# INF-15 — SEPARATE FILESYSTEM READINESS FROM SANDBOX READINESS — 2026-12-05

From: LiTT89 (coordinator), under MASTER-COMPLETION (INF-15). Design: E2B-STUDIO-SEPARATION-PLAN-2026-12-05.md (program folder; full inventory + file/line evidence at main 0d61aed0). This is the fix for Larry's workspace latching to "blocked" when E2B credits ran out.

## The mechanism (from the design, verified in code)
One database field, `studio_projects.workspaceStatus`, carries both "the project's files are ready" and "the terminal's workspace is alive right now" — and every file operation refuses to run unless it reads "ready." For ordinary (non-GitHub) projects, a single failed liveness check against the terminal rewrites the field to "not_prepared" and forces a full re-provision that can only succeed through the sandbox gate. With E2B exhausted, the heal can never complete, so the workspace stays blocked even though the files were never gone.

## The fix (smallest surface, per the design — read it before writing code)
- The ordinary-project branch of `workspace-recovery.ts` gains the same never-demote posture its GitHub-mirror branch already has: a failed terminal liveness check must NOT rewrite a ready project's file status.
- One scheduler condition in `project-runtime/route.ts` per the design.
- Presentation: two separate indicators over state fields that already exist — filesystem readiness (from project storage) and sandbox readiness (optional; its failure may only disable sandbox features, never the workspace).

## Hard requirements
- Preserve all existing project files and persistence mechanisms. No new storage system, no duplicate service.
- Exhausted/absent E2B must not block create, edit, save, reopen, static preview or publish.
- The terminal service and its authorization gates stay exactly as they are; sandbox isolation is not weakened.
- Regression test required: terminal restart with the sandbox provider disabled must NOT demote a ready project (protocol step P-3 in the design) — this test can fail until your fix lands; it must pass with it.

## Rules
Reconcile with your in-flight queue first (S1–S5 repair, cross-project conversation fix, D-C/D-D/D-E): if your cross-project work already touches workspace-recovery or the runtime route, fold this in and say so rather than opening a competing PR. PR returns to the coordinator for Larry's merge tap; nothing auto-merges or deploys; no weakened tests; CI verified against exact HEAD SHA. Report: PR number, HEAD, CI, and which protocol steps (P-1…P-12 in the design) your PR makes passable.
