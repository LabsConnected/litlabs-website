# Android real-world usability remediation

**Baseline (rollback, do not touch):** `e9fcfee5` — installed on the phone as
`~/bin/litt` with frozen source `~/litt-candidate-e9fcfee5`. It passed the
automated 12/12 qualification and remains the known-good install.

**Repair branch:** `agent/cli-android-usability-20261207`, created from
`e9fcfee5` in an isolated worktree. Nothing here is merged, tagged, deployed,
migrated or promoted. Candidate refs (`agent/cli-candidate-20261207`, tag
`candidate-20261207`) and the stable install are unchanged.

Automated qualification passed on that candidate, but using it on the phone
found defects that no renderer assertion could see.

> `docs/candidate-qualification-report.md` documents the frozen `e9fcfee5`
> build and its **12**-group qualifier. That report is history and stays as
> written; this harness is now **14** groups (13 = interactive input/resize,
> 14 = manual keyboard/touch evidence). This document records
what changed, what the change is based on, and — explicitly — which claims
are still unproven until a human records a device session.

---

## P0 — mobile keyboard and input

### 1. The soft keyboard did not reopen after dismissal

**Cause.** The cockpit enabled terminal mouse reporting at startup
(`?1000h ?1002h ?1006h`). While reporting is active, a tap on the Termux
terminal is delivered to the application as a mouse report instead of
focusing the terminal view; focus is what makes Termux show the soft
keyboard. So once the keyboard was dismissed, tapping the screen could never
bring it back, and a long-press never started native text selection either.

**Fix.**
- `lib/mouse-input.ts` — `shouldEnableMouseTracking()`: **off** in Termux /
  on Android, **on** elsewhere, overridable with `LITT_MOUSE=1|0`.
- `commands/cockpit.ts` — writes the enable sequence only when tracking is
  on; on mobile it writes the *disable* sequences instead, which also cleans
  up modes leaked by an earlier crashed run. The filtered stdin wrapper is
  still installed, so bracketed paste, paste injection and mouse-sequence
  stripping behave exactly as before.
- `lib/terminal-platform.ts` — one Termux/Android detector shared by mouse
  handling and reduced-motion so the two can never disagree.

**Trade-off.** Phone users lose wheel-drag scrolling inside the transcript;
PgUp/PgDn/Home/End still scroll it, and paste keeps working. Desktop
terminals are unaffected.

### 2. Focus after cancellation and after a completed response

Cancellation already routes through `settleTurn()`/`cancelActiveWork()`,
which clears `isProcessing`, stops the busy clock and bumps the focus epoch
exactly once. The repair here is to stop the *frame* from fighting the
composer: when the keyboard shrinks the terminal, the composer used to be
pushed off the bottom (see P1.1), which looked exactly like "focus was lost".

### 3. Touch interaction, selection and paste

Disabling mouse reporting restores the terminal's own tap-to-focus,
long-press selection and copy/paste gestures. Paste still arrives through
bracketed paste and is inserted as one draft, never as a burst of Enters.

## P1 — terminal rendering

### 1. The frame could be taller than the terminal

`contentRows = Math.max(6, rows - header - 5)`. On a 24-row phone with the
keyboard open (≈12 visible rows) the shell rendered more rows than existed;
Ink does not clip, so every frame scrolled the alternate screen — the
"jumping / duplicated rows / composer walking away" report.

**Fix.** `ink/shell/frame-budget.ts` (`computeFrameBudget`) enforces
`header + content + chrome <= rows`: content gives up rows first, the status
bar is dropped before the composer, and the composer line is never dropped.
`shell.tsx` renders the status bar only when the budget allows it. Covered by
a property test over every height 8–80.

### 2. Flicker and unnecessary repaints

- Full-frame repaints are capped at 15 fps on mobile (30 on desktop,
  `LITT_FPS=5..60` to override) — `ink/render-options.ts`.
- A resize event that repeats the current size no longer triggers a redraw
  (`use-terminal-size.ts`).

### 3. Scroll position during streaming

Unchanged by intent: the transcript viewport is anchored when scrolled and
only auto-returns to live when the anchor genuinely reaches the bottom. The
1.1 frame fix removes the reflow that previously looked like a scroll jump.

## P1 — AI intelligence

### Identity

Every prompt surface now interpolates one shared block
(`packages/litt-agent-core/src/litt-identity.ts`):

> LiTT is an AI development operating system made by LiTTree Lab Studios …
> You are not a browser, not a Chromium-based product, and not a generic chat
> website …

Used by the agent loop (full + compact), the CHAT prompt and the CODE prompt.
The capability answer (`/capabilities`) also opens by naming LiTT and states
that the serving model is the engine, not the product.

### Honest answers

The same block carries the answer rules: answer in the first line; no plan
for a one-line request; text and code are **generated, not executed** and
must be labelled `generated — not run` unless a tool result proves execution;
never invent results, edits or completed actions; capabilities = registered
tools and routes only.

### Less planning for straightforward requests

`classifyMissionComplexity()` now treats a single-answer ask ("what is my git
branch", "where is the build config", "list the files in src") as simple, so
it skips the ~2 s planning round. Compound requests and architecture-scale
work still plan (complex signals and the sequential decomposer are checked
first).

---

## What is proven and what is not

| Claim | Evidence | Status |
| --- | --- | --- |
| Mouse reporting is off on Termux/Android | `android-usability.test.ts` | Proven (unit) |
| Frame never exceeds the viewport (8–80 rows) | `android-usability.test.ts` property test | Proven (unit) |
| Mobile paint cap 15 fps, desktop 30 | `android-usability.test.ts` | Proven (unit) |
| Identity/honesty rules reach every prompt | CLI + agent-core tests | Proven (unit) |
| Straightforward asks skip planning | `android-usability.test.ts` | Proven (unit) |
| Keys reach the composer and a keyboard-sized resize is survived | qualifier group 13 (PTY) | Requires the device run |
| **Soft keyboard reopens after dismissal** | qualifier group 14 (manual) | **Manual only** |
| Long-press selection, paste, tap focus | qualifier group 14 (manual) | **Manual only** |
| Portrait and landscape stay clean | qualifier group 14 (manual) | **Manual only** |

No automated renderer test in this repository proves Android keyboard
behaviour. Read group 13 as "the input path and reflow work", never as "the
keyboard works".

---

## Device qualification

Install the repaired build as a *separate* candidate (never replace
`~/bin/litt`), then run the qualifier from the checkout:

```bash
# 1. build in dependency order
cd packages/litt-models   && pnpm build
cd ../litt-agent-core     && pnpm build
cd ../litt-cli            && pnpm build

# 2. freeze this source next to the old candidate, not over it
cp -a "$PWD" "$HOME/litt-usability-$(git rev-parse --short=8 HEAD)"
ln -sf "$HOME/litt-usability-$(git rev-parse --short=8 HEAD)/packages/litt-cli/bin/litt.js" \
       "$PREFIX/bin/litt-usability"

# 3. qualifier (candidate-only; falls back to litt-candidate or LITT_BIN)
LITT_BIN="$PREFIX/bin/litt-usability" \
LITT_MANUAL_EVIDENCE="$HOME/litt-android-manual-evidence.md" \
  bash packages/litt-cli/scripts/termux-qualify.sh
```

The run is QUALIFIED only at **14/14 groups, 0 FAIL, 0 SKIP**. Group 14 is a
skip — and therefore not qualified — until the manual file exists.

### Manual evidence template

Record this by hand on the phone, then save it as
`~/litt-android-manual-evidence.md`. The qualifier matches these exact lines.

```markdown
Device: <phone model>, Android <version>, Termux <version>

## Keyboard cycles (dismiss with the Termux keyboard button, reopen by tapping)
Keyboard hide/show cycles: PASS   (record how many cycles, e.g. "PASS (5 cycles)")

## Focus after a turn
Focus after cancellation: PASS    (Esc mid-run, then type immediately)
Focus after completed response: PASS

## Touch
Touch selection: PASS             (long-press selects, handles appear, copy works)
Paste: PASS                       (paste a multi-line block; it lands in the draft, not as N submits)

## Orientation
Portrait: PASS                    (composer visible, transcript scrolls, no duplicate rows)
Landscape: PASS
```

Any `FAIL`, `TODO` or `SKIP` line in that file disqualifies the run.

---

## Rollback

The baseline is untouched. To go back to it:

```bash
cp -a "$HOME/bin/litt" "$HOME/bin/litt.repaired.$(date -u +%Y%m%dT%H%M%SZ)"
cp -a "$HOME/litt-candidate-e9fcfee5/packages/litt-cli/bin/litt.js" "$HOME/bin/litt"
"$HOME/bin/litt" --version
```

Nothing in this repair changes the launcher, the frozen `e9fcfee5` source
directory, or the `litt-candidate` alias.
