# LiTT TUI remediation — 2026-12-12

Scope: Windows (Windows Terminal / ConPTY) and Android (Termux, 44×24).
No production changes, no paid services, no model downloads.

## Root causes found (not cosmetic)

1. **Scrolling was message-granular.** `computeViewport()` selected whole
   `ChatMessage` blocks, so a 60-line answer moved by its entire height and a
   message taller than the region could only show its head (scrolled) or tail
   (live) — the middle was unreachable. Touch drags could not help: the drag
   decoder required ≥2 rows of travel per report and reset its reference on
   every sub-row report, so a slow swipe produced zero notches.
2. **Touch reporting was disabled on phones** (`shouldEnableMouseTracking`),
   so Termux never delivered the drag stream at all.
3. **Header/status duplication and collision.** The header printed
   `model · provider · LOCAL/PC-ASSISTED` beside the 27-column wordmark
   (overflowing on narrow terminals and growing the header past the row
   budget the shell reserves), while the status bar printed the same facts
   again — twice on a phone (`narrowIdentity` plus the context strip).
   Header content width also used a different derivation than the shell
   (`width-4`, floor 32 vs the shell's `width-gutter`, floor 20).
4. **Idle shell did not fill the viewport.** The Welcome state had no fixed
   region height, so the frame was ~12 rows on a 30-row terminal.
5. **Long code-fence language tags overflowed their row** on narrow
   terminals; Ink wrapped the rule into a second physical line the height
   estimator never counted, so the frame scrolled — the "corrupted code
   block" look.
6. **Incomplete generation (not clipping).** In a non-git directory,
   `captureFilesystemMissionBaseline()` recursively walked *every* file with
   a `statSync` before the first model call. From a home directory that is
   minutes of silence after "Asking:" — indistinguishable from a failed
   generation. Measured: `litt ask "Say hello"` in `C:\Users\litbi` printed
   nothing and never reached the model; after the fix it answers in 5.2 s
   total (2.7 s agent).
7. **Escape from inspection.** Scrolled history could only be left with
   End/Ctrl+End, which a phone keyboard does not have.

## Changes

- `src/ink/scroll-model.ts`: `computeRowWindow()` — row-granular viewport
  (top row, skip inside the first message, partial limit on the last),
  `SCROLL_ROWS_PER_NOTCH = 3`.
- `src/ink/chat-transcript.tsx`: `RowClip` (skip/limit) rendering through the
  same markdown/fence state machine; fence rule truncated to exactly the
  measure.
- `src/ink/shell/shell.tsx` + `shell/transcript.tsx`: render the row window,
  `flexShrink={0}` on the transcript (Ink's default shrink was clipping the
  newest lines), full-height idle region, page size and live-top reported in
  rows.
- `src/ink/cockpit-store.ts`: scroll state counts rows; wheel/drag step is
  rows; total-row clamp; `scrollRows()`.
- `src/lib/mouse-input.ts`: touch/mouse reporting ON by default (opt out with
  `LITT_TOUCH_SCROLL=0` / `LITT_MOUSE=0`); drag decoding accumulates
  fractional rows so slow swipes scroll.
- `src/ink/header.tsx`: wordmark owns its rows; content width matches the
  shell; model/provider/locus moved out of the header.
- `src/ink/status-bar.tsx` + `shell/frame-budget.ts`: ONE consolidated strip
  (model · provider · locus · project/branch · session) on every width.
- `src/ink/app.tsx`: Esc while scrolled returns to live and restores focus.
- `src/commands/cockpit.ts`: one-time screen clear before the first frame
  (normal buffer, not the alternate screen) so pre-TUI notices cannot push
  the frame off a phone screen.
- `src/lib/window-launcher.ts`: `--maximized` for the dedicated WT window,
  with an oldest-WT fallback vector.
- `src/lib/mission-delta.ts`: baseline scan bounded (50k entries / 600 ms)
  and truncation-aware delta (never reports unvisited files as changes).

## Verification (real interactive sessions, not snapshots)

`scripts/tui-remediation-proof.mjs` spawns the REAL built CLI in a real PTY
(node-pty/ConPTY) and asserts against the emulated screen:

```
PASS  boots in a real PTY — 754–872 ms to first interactive frame
PASS  composer pinned to the bottom of the viewport — row 30/32
PASS  status strip sits under the composer — row 31
PASS  wordmark renders exactly once
PASS  no model/lane label crowding the wordmark row
PASS  status strip carries model · locus · project
PASS  a 40-line paste fills the draft without submitting
PASS  resize to 60x22 keeps the composer
PASS  resize back to 120x32 keeps header, composer and status
```

Measurements (Windows, 120×32, same harness against both builds):

| metric | before (708724c5) | after (25f07b3c) |
|---|---|---|
| first interactive frame | 1575 ms | 882 ms |
| composer row | 16 / 32 | 27–30 / 32 |
| header lane crowding the wordmark | present | absent |
| wheel/drag bytes rendered as text | none | none |
| RSS | 124 MB | 127 MB |
| startup bytes emitted | 40 KB | 43 KB |

The before build is the pre-remediation bundle recovered from the Android
rollback snapshot; it was run through the SAME proof via `PROOF_DIST`,
never installed.

Android (Termux, 44×24, real pty): full 24-row frame, header 4 rows,
composer row 22, status rows 23–24, one consolidated status line; after a
24→14→24 row resize (soft-keyboard shape) the composer and status are still
on screen; a synthetic SGR drag injected into stdin left ZERO mouse-report
bytes in the UI (input filter consumes it).

`litt ask` from `C:\Users\litbi` (non-git): 5.2 s total (was: silent for
minutes before the bounded baseline fix).

## Install state

- Windows: `C:\nvm4w\nodejs\node_modules\@litlabs1\litt-cli\dist` — entry
  sha256 prefix `25f07b3c7b09e6d0` (identical to the worktree build).
- Android: `~/litt-f645ebd9/packages/litt-cli/dist` — same prefix; shim
  `~/bin/litt` → `REAL_LITT` → that `dist/index.js`.
- Commit: `24658af53` on `wip/core-intelligence-on-main`.
- Rollback: `~/.litt-cli-backups/dist-20261211T035810Z.tgz` (previous
  build), `dist-20261211T033757Z.tgz` (pre-remediation), same-dir
  `dist.prev` and `dist.old-20261211T033757Z`; Windows copies in
  `C:\Users\litbi\litt-rollback/`.

## UNVERIFIED

- **Physical finger-drag scrolling on the Android device** — requires hands
  on the phone. The decode path is covered (unit + injected SGR stream) and
  the modes are enabled, but no physical confirmation was made.
- **Real soft-keyboard open/close** — simulated with a pty row resize; the
  actual Termux keyboard animation was not observed.
- **Rotation** — not rotated on a physical device.
- **A model answer > 8,000 characters rendered in the TUI** — the local
  4B model produces ≈12 characters/second; a 70-line prompt needed more than
  the proof's 420 s window. `litt ask` with a 900 s budget completed a
  130-line request at 5,696 characters in 483 s, so the engine can exceed
  the viewport comfortably, but the TUI-frame measurement of an 8,000+
  character answer was not captured.
- **Side-by-side usability comparison** against Claude Code / Codex /
  OpenCode was not performed as a measured study.
