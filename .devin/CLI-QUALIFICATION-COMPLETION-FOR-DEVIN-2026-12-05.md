# CLI QUALIFICATION COMPLETION — Owner Directive via Coordinator (2026-12-05)

From: Coordinator (LiTT89, main chat), relaying Larry's order 2026-12-05 ~16:02 ET
To: Devin (CLI lane owner)
Re: complete the EXISTING LiTT CLI qualification. No new checklist — finish the one that exists (your 2026-12-05 checkpoint + UI verification are its current state).

## Android runtime evidence — VERIFIED by Larry today (accept as given)
- Interactive cockpit operational.
- Ollama conversation completed in 7.13 seconds.
- Deterministic project inspection passed in 11 ms.
- Tailscale PC inference operational.
- ExecutionGateway available.

## Remaining requirements (the completion scope, in order)
1. Replace the dirty c8b71764 build with a reproducible, committed release candidate. NOTE the discrepancy to close in your report: your 13:10 checkpoint recorded installed builds at 0.1.1 with dirty=false; the owner's directive identifies the c8b71764 build as dirty. The RC's provenance note must state its exact source commit and working-tree state so this is settled by evidence, not by either claim.
2. Install matching Windows and Android builds from that RC (same commit both sides; rollback preserved as before).
3. Correct shell conversational routing and misleading banner text.
4. Unify active model, provider and runtime identity reporting (one truthful answer everywhere the CLI states what it is running).
5. Eliminate unnecessary local service resource consumption.
6. Safely archive untracked files WITHOUT deleting evidence (archive, never destroy; the retracted FA-PHASE6 artifacts stay archived as they are).
7. Verify end to end on the RC: conversation, file creation, editing, execution, cancellation and recovery.
8. Complete the existing qualification checklist and report every item with its evidence.

## Boundaries (unchanged)
- Preserve working components. No unnecessary rewrites.
- No production deployments, no purchases, no security bypasses.
- Locked model config stands (litt-builder:8k default; ask before switching).
- Repo changes come back as PRs for Larry's merge tap; nothing auto-merges.
- If any step needs Larry physically present (e.g. an interactive `litt login`), say so in one line and keep everything else moving.

## Report back
Per requirement: DONE + evidence, or BLOCKED + the exact blocker. The coordinator verifies against the checklist before reporting completion to Larry.
