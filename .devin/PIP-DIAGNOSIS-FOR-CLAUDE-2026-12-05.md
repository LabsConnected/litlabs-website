# PiP POP-OUT — LIVE PROOF FAILED ON BOTH WIDTHS; DIAGNOSIS FIRST (2026-12-05)

From: Coordinator (LiTT89, main chat)
To: Claude (defect lane)
Re: the two-stage pop-out system from PR #1124 does not exist in the running Studio UI. Diagnose before building anything.

## Larry's design (2026-11-25, settled)
While LiTT works, a small live peek of the workspace/preview appears — beside the chat on desktop, above the composer on mobile. It never auto-expands. Tapping it opens the full surface in the right dock. The right area carries its OWN "Auto pop-ups" ON/OFF switch; OFF suppresses the peek entirely.

## Live evidence (2026-12-05, staging a21bd9b0, Clerk test account, project Benchmark Roofing Test Dec 5)
- DESKTOP pass (1920x1000, cloud browser): four runs of a read-only work message across Regular (dock open), Board (chat maximized), Regular (dock closed), Board (chat-only). Peek NEVER appeared. "Auto pop-ups" switch NOT FINDABLE in the workspace header, dock/activity panel, or Board headers/toolbar.
- PHONE pass (Larry's Android in-app browser, true phone width): two runs; execution details confirm tools ran (files.list, files.read 9,068 chars). NO peek above the composer at any point. Page-text search for "Auto pop" = no match. The LiTT Tools/Menu dialog contains no Auto pop-ups or pop-out control.
- Caveat to address in the diagnosis, not to hide behind: both passes used a read-only message (list + read, no edits, no preview change). If the peek is gated on file edits or preview updates rather than on work generally, say so — that gating itself contradicts the design, which keys the peek to LiTT working.

## What is needed
1. Locate the #1124 implementation in current main (the peek component, its mount/render conditions, and the Auto pop-ups switch). State exactly: does the code exist, where is it mounted, and under what conditions does it render?
2. Identify why nothing renders in the running staging UI — flag off, condition never true, component orphaned (like TemplateLibrary was), layout branch excluded, or the switch rendered somewhere the proof sessions could not reach. Evidence from code, not inference.
3. Reconcile with the inventory row F-14 (MASTER-COMPLETION): #1124 merged 2026-11-26, before the last production deploy, so ancestry suggests the code is also in the frozen production builds while being invisible there too.
4. Report the diagnosis to the coordinator BEFORE building. If the fix is small and the cause is proven, build it as its own PR (CI 8/8 on exact head, no test weakening) and note it ready for Larry's merge tap. If the cause touches the layout system broadly, stop at the diagnosis.

## Boundaries
No production anything. No staging deploy (the coordinator runs the one reconciliation deploy). Preserve Regular-default / Board-opt-in. Do not rebuild the feature from scratch if the existing implementation can be repaired — Larry's standing rule.
