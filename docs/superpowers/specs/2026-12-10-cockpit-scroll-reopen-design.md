# Cockpit scroll/render reopen — design

**Status:** reopened. The "cockpit polish mission" that commit `6c98b8481`
fixed and `b8061753a` froze/accepted on 2026-12-09 passed its automated proof
(tsc clean, 3917 tests, ConPTY proof 13/13, installed-launcher proof 12/12)
but **failed real user acceptance** on 2026-12-10: Larry reviewed a screen
recording of actual interactive use (Windows + Android) and found the
experience still not acceptable. This reopens
`docs/litt-cockpit-android-acceptance-2026-12-08.md`'s freeze. Per Larry's
explicit instruction, automated test results and ConPTY proofs are **not**
accepted as proof this time — only his own confirmation on his physical
Windows and Android devices closes this out.

## Larry's P0 requirements (verbatim, 2026-12-10)

- Natural, line-by-line scrolling instead of jumping between message blocks.
- Smooth mouse-wheel and Android touch scrolling.
- Correctly handle wrapped text, Markdown, code blocks and long responses.
- Preserve the exact viewport position while new content streams.
- Automatically follow new content only when the user is already at the bottom.
- Never snap back to the latest response while reviewing history.
- Keep the composer anchored and accessible.
- Eliminate flickering, blank spaces and unnecessary full-screen redraws.
- Preserve native text selection and copying.
- Verify Ctrl+C cancels active work without exiting LiTT.

Reference UX: Claude Code and OpenCode's interactive scrolling, while keeping
LiTT's own identity (not a reskin).

Hard constraints from the same message: reproduce defects before fixing;
verify on real interactive Windows and Android sessions; do not accept
automated results as proof; preserve all working functionality, security
controls, backups and rollback installs; no new models, paid APIs, production
deploys, or unrelated refactoring. This is a release gate — no final GO until
Larry confirms on his own devices.

## Root cause (confirmed by direct code reading, not guessed)

The cockpit's scroll engine, as shipped in `6c98b8481`, operates at **message
granularity**, not line granularity:

- `src/ink/scroll-model.ts`'s `computeViewport()` takes an `anchor` that is a
  **message index**. The viewport is always a contiguous run of whole
  `ChatMessage` objects (`src/ink/shell/transcript.tsx`'s `TranscriptArea`
  renders `messages.slice(viewport.start, viewport.end)` as whole
  `<ChatMessageView>` blocks).
- `src/ink/cockpit-store.ts`'s `scrollWheel()` (`MOUSE_WHEEL_STEP = 1`, line
  ~1155) moves the anchor by **one whole message per wheel notch**, and
  `scrollPgUp`/`scrollPgDn` move by a "page" that is itself a **count of
  messages** (`transcriptPage`, synced from how many messages fit the live
  viewport in `shell.tsx`'s page-size effect).
- A single assistant message can be a one-line reply or a 50-line code block.
  Because the unit of scrolling is "one message," a wheel notch or PgUp/PgDn
  over a long message moves the viewport by that entire block at once — this
  **is** the "jumping between message blocks instead of natural line-by-line
  scrolling" defect. It is not a rendering bug; it is the scroll model's unit
  of measure.
- The only place the old code handles a message taller than the viewport is
  `clipTextToRows`/`clipTextToRowsHead` in `scroll-model.ts`, which special-
  case the ONE message straddling the viewport edge (live tail-clip /
  scrolled head-clip). This is a symptom patch over the real limitation: the
  viewport can only ever show a whole-message slice plus at most one
  partially-clipped edge message, never an arbitrary line range.
- Mouse wheel reporting is enabled on desktop specifically so the app can
  drive this message-level scroll itself (`src/commands/cockpit.ts`'s comment
  "Wheel scrolling IS enabled... because the transcript lives in a fixed-
  height viewport... a wheel notch must scroll the transcript itself") — so
  the terminal's own smooth per-line wheel behavior is deliberately replaced
  by the app's coarser message-level stepping. That trade only makes sense if
  the app-level stepping is itself line-granular, which it currently is not.

This single root cause (message-granularity scrolling) is the direct cause of
at least these three of Larry's bullets: line-by-line scrolling, smooth wheel
scrolling, and (partially) the viewport-position/auto-follow bullets, since
the existing "auto-return to live" and "don't yank while scrolled" logic in
`shell.tsx` is correct in intent but inherits the same coarse unit.

Two more root causes, narrower in scope:

- **Flicker/redraw risk:** `TranscriptArea` keys each visible block by
  `msg.id` today, which is fine at message granularity. Any line-granular
  rewrite must key each rendered row by stable content
  (`${messageId}:${lineIndex}`), not by its position in the visible slice —
  an index-keyed list would make React/Ink treat a scroll as "every row
  changed," which repaints more of the frame than actually changed. This is
  a known Ink/React footgun and must be designed out from the start, not
  discovered later.
- **Ctrl+C / native selection:** direct code reading of `app.tsx`'s
  `isCtrl(input, key, "c")` handler and `cockpit.ts`'s
  `buildCockpitInkRenderOptions` (`exitOnCtrlC: false`) shows these are
  already wired correctly in the source: Ctrl+C cancels active work when
  busy and only exits when idle, and Ink's own Ctrl+C-kills-process default
  is explicitly disabled. No code defect was found here. Native selection is
  architecturally sound too: the cockpit deliberately avoids the alternate
  screen so the terminal's own buffer is the real screen, and the code
  explicitly preserves Shift+drag selection as "the standard convention once
  an app claims the mouse." Both are therefore **verification items**, not
  known bugs — Larry's own real-device test is exactly the verification this
  spec cannot substitute for, which is consistent with his explicit
  instruction not to trust automated proof alone.

## Design: line-granular scroll model

Keep the existing `ChatMessage[]` logical transcript and the existing
message-level `layoutTranscript()`/`estimateMessageHeight()` budget
arithmetic in `shell.tsx` completely unchanged — that machinery already
counts in **rows**, it just currently groups rows into whole-message chunks
for the viewport. The fix is to add a row-granular flattening and viewport
layer alongside it, used only for the actual visible slice:

1. `src/ink/transcript-rows.ts` (new, pure, no React): `buildMessageRows(msg,
   width): TranscriptRow[]` — the same wrapping/markdown/fence/cursor/footer
   logic `AssistantMessage`/`UserMessage` already contain, promoted to a pure
   function that returns one row descriptor per rendered line (marker slot,
   text or markdown segments, tone, cursor flag). `flattenTranscriptRows(
   messages, width): TranscriptRow[]` concatenates every message's rows plus
   one blank separator row between messages — its length must always equal
   `layoutTranscript(messages, width).total` (enforced by a unit test), so
   the existing budget math and the new row array never disagree.
2. `src/ink/scroll-model.ts` gains row-granular viewport functions
   (`computeRowViewport`) operating on a total row count instead of a
   message count. `homeAnchor`/`endAnchor` are already granularity-agnostic
   (`0` / `null`) and are reused as-is. `clipTextToRows`/`clipTextToRowsHead`
   and the message-based `computeViewport`/`layoutTranscript` stay — they are
   still used for unrelated budget math and have their own passing tests
   (`observability-integration.test.ts`, `tui-collision-regression.test.ts`,
   `shell-polish.test.ts`) that must keep passing unmodified.
3. `shell/transcript.tsx`'s `TranscriptArea` renders a slice of the flattened
   row array (`rows.slice(viewport.start, viewport.end)`), one
   `TranscriptRowView` per row, keyed by `${row.messageId}:${row.lineIndex}`.
4. `shell/shell.tsx` swaps the viewport `useMemo`/page-sync effect/auto-
   return effect from the message-based `computeViewport` call to
   `computeRowViewport`, and deletes the `rendered` useMemo's single-oversized-
   message clip special case (no longer needed — any message can be sliced
   at any line now). All surrounding budget variables
   (`extraBudget`, `liveIndicatorRows`, `contentRows`) are untouched.
5. `cockpit-store.ts`'s `transcriptAnchor`/`transcriptPage` keep their names
   and shapes but now count rows instead of messages; `MOUSE_WHEEL_STEP`
   becomes a small row count (not 1 message) for smooth wheel motion; the
   PgDn/wheel-down overflow clamp needs a row total from the shell (new
   `onTranscriptTotalRowsChange` callback, parallel to the existing
   `onLiveViewportStart`).

Because a fixed row offset from the top of an immutable history is naturally
stable while only the newest message's trailing rows grow, "preserve exact
viewport position while streaming" and "never snap back while reviewing
history" fall out of this design directly, the same way they already did at
message granularity — this is a granularity change, not a new mechanism.

## Verification standard

Automated (regression safety net, not acceptance proof): unit tests for
`buildMessageRows`/`flattenTranscriptRows` row-count invariants, a rewritten
`transcript-scroll.test.ts` at row granularity, and an extended ConPTY-driven
interactive proof script that drives a real built `litt cockpit` child
process (not just pure functions) for wheel/page motion, Ctrl+C-while-busy,
and frame-diff flicker counting.

Acceptance (the only thing that can close this mission): Larry runs the
rebuilt CLI interactively on his own Windows terminal and Android/Termux
device and confirms each P0 bullet himself. No commit in this mission may
claim "fixed," "qualified," or "frozen" on its own — only Larry's own
confirmation does.
