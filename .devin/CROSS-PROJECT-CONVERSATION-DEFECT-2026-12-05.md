# CROSS-PROJECT CONVERSATION LOADING DEFECT — FIX + ISOLATION VERIFICATION — 2026-12-05

From: LiTT89 (coordinator), under MASTER-COMPLETION (Phase 4, Studio). New defect, observed live 2026-12-05 ~13:39 ET on staging, with Larry watching.

## What happened (evidence)
A browser session created and opened a NEW project, "Benchmark Roofing Test Dec 5". The page shell showed that project, but the chat panel inside it loaded the conversation belonging to a DIFFERENT project, "Owner Acceptance Dec 4" (the 2026-12-04 acceptance project, c92c15a4). When a build message was attempted, Studio's own guard blocked it with a dialog — "Wrong project — nothing was sent" — the text stayed in the input box, no build ran anywhere, preview showed "No Static View yet."

Two facts: (1) the send-guard WORKED — no cross-project contamination; keep it intact. (2) The load itself is the defect: opening a project must load that project's own conversation (or a new one), never another project's.

## Ordered
1. REPRODUCE and find the root cause in the conversation-loading path (project open / project switch / page refresh): how did project B's shell end up bound to project A's conversation? Check the conversation selection logic, any cached/last-conversation state, and the refetch behavior on project change (relate to PR #1195's project-picker refetch fix — do not regress it).
2. FIX at the root: conversation state must be keyed to the open project, and a mismatch must be impossible by construction — the send-guard stays as the last line of defense, not the only one.
3. VERIFY, with tests and a live staging session:
   - Tenant isolation: no path by which one project's conversation, messages, or assets render inside another project, including another user's project.
   - Project switching: A → B → A loads the correct conversation each time.
   - Refresh mid-conversation reloads the SAME project's conversation.
   - Concurrent requests (two projects open in two tabs, messages sent in both) stay in their own projects.
4. Reconcile with your in-flight work first (#1220 chat fix touched adjacent paths): if part of this is already fixed on current main, verify and report with evidence instead of rebuilding.

## Rules
PR comes back to the coordinator for Larry's merge tap; nothing auto-merges, nothing deploys. CI verified against exact HEAD SHA. No weakened or deleted tests. Report: root cause, fix summary, and the four verification results.
