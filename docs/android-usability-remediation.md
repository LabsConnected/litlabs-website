# Android real-world usability remediation

**Baseline (rollback, do not touch):** `e9fcfee5` — installed on the phone as
`~/bin/litt` with frozen source `~/litt-candidate-e9fcfee5`. It passed the
automated 12/12 qualification and remains the known-good install.

**Repair branch:** `agent/cli-android-usability-20261207`, tagged
`candidate-20261207-android-u1`, created from `e9fcfee5` in an isolated
worktree. Repairs landed in `2adc4bcc`; this document and its qualification
tests are in `3143f9d4`. Nothing here is merged, deployed, migrated or
promoted. Candidate refs (`agent/cli-candidate-20261207`, tag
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

### 3. The composer while a long answer streams

A single message taller than the content region used to switch the shell to
"natural flow": the frame grew past the terminal, Ink scrolled it, and on a
narrow terminal the composer left the screen (and there is no scrollback in
the alternate screen to bring it back). On a narrow (phone) column the frame
is now always owned by the shell: the oversized message is tail-clipped to
the region — newest rows first, with an `… earlier text clipped …` marker —
and the composer stays painted at the bottom. Desktop columns keep the
long-standing natural-flow fallback because they have real scrollback.

### 4. Scroll position during streaming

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
| Composer stays painted while streaming at 40×24/14/12 and 32×10 | `composer-visibility.test.tsx` | Proven (renderer) |
| Composer survives a mid-stream 40×24 → 40×12 resize | `composer-visibility.test.tsx` | Proven (renderer) |
| Identity is identical in CHAT, CODE and the agent loop (full + compact) | `android-usability.test.ts` + agent-core | Proven (unit) |
| Desktop enables 1000/1002/1006; mobile writes the disable set | `android-usability.test.ts` | Proven (unit) |
| Keys reach the composer and a keyboard-sized resize is survived | qualifier group 13 (PTY) | Requires the device run |
| **Soft keyboard reopens after dismissal** | qualifier group 14 (manual) | **Manual only** |
| Long-press selection, paste, tap focus | qualifier group 14 (manual) | **Manual only** |
| Portrait and landscape stay clean | qualifier group 14 (manual) | **Manual only** |

No automated renderer test in this repository proves Android keyboard
behaviour. Read group 13 as "the input path and reflow work", never as "the
keyboard works".

---

## Device qualification (14/14, zero FAIL, zero SKIP)

Install the repaired build as a **separate** candidate. This block never
writes `~/bin/litt`, `$PREFIX/bin/litt-candidate` or
`~/litt-candidate-e9fcfee5`.

```bash
# ─────────────── one block, inside Termux ───────────────
set -eu

SRC="$HOME/litt-cli-android-usability"   # separate candidate directory
BIN="$PREFIX/bin/litt-usability"         # separate candidate launcher

# 1. exact commit on the isolated branch
if [ -d "$SRC/.git" ]; then
  git -C "$SRC" fetch origin --tags
  git -C "$SRC" checkout candidate-20261207-android-u1
else
  git clone https://github.com/LabsConnected/litlabs-website.git "$SRC"
  git -C "$SRC" checkout candidate-20261207-android-u1
fi

# 2. dependencies (once)
cd "$SRC" && pnpm install --frozen-lockfile

# 3. BUILD ORDER — models → agent-core → cli (never the reverse)
(cd packages/litt-models     && npm run build)
(cd packages/litt-agent-core && npm run build)
(cd packages/litt-cli        && npm run build)

# 4. candidate launcher (the built entry already has its node shebang)
printf '#!%s\nexec node "%s/packages/litt-cli/dist/index.js" "$@"\n' \
  "$PREFIX/bin/bash" "$SRC" > "$BIN"
chmod +x "$BIN"

# 5. provenance before qualification
"$BIN" --version
"$BIN" doctor --paths | grep -E 'Build SHA|Launcher state'
```

The `Build SHA` line must show the SHA you checked out, reported `fresh`
(`git -C "$SRC" rev-parse --short=8 HEAD` prints the same 8 characters).
The qualifier fails group 2 otherwise.

### Record the manual checklist (honestly, by hand)

Run the candidate interactively first, then create the evidence file. Replace
each `TODO` with `PASS` **only after you actually observed it**. `FAIL`,
`TODO` or `SKIP` anywhere disqualifies the run — never pre-fill `PASS`.

```bash
# Template for candidate abb9bf2ba (`candidate-20261207-u2`). These are the
# exact strings group 14 greps for — keep the wording, replace only TODO.
cat > "$HOME/litt-android-manual-evidence.md" <<'EOF'
Device: TODO (phone model, Android version, Termux version, commit abb9bf2ba)
Keyboard hide/show cycles: TODO    (3 cycles: dismiss, tap to reopen, draft intact, typing works)
Focus after cancellation: TODO     (Esc mid-run, then type immediately without tapping)
Cancellation recovery: TODO        (after Esc, "25 multiplied by 16" answers 400; composer live)
Focus after completed response: TODO (answer finished, then type without tapping)
Touch selection: TODO              (long-press selects, handles appear, copy works)
Paste: TODO                        (multi-line paste lands as one draft, not N submits)
Portrait: TODO                     (composer visible, scroll works, no duplicate rows)
Landscape: TODO                    (same, and typing still works)
EOF

# open the file and replace TODO with PASS (or FAIL if it is broken), then:
grep -vE ': TODO' "$HOME/litt-android-manual-evidence.md" || true
```

### Run the qualifier

```bash
cd "$SRC"
LITT_BIN="$PREFIX/bin/litt-usability" \
LITT_MANUAL_EVIDENCE="$HOME/litt-android-manual-evidence.md" \
  bash packages/litt-cli/scripts/termux-qualify.sh
```

The final lines must read exactly:

```
groups:     14/14 passed, 0 not passed
assertions: N passed, 0 failed, 0 skipped
QUALIFIED on this device: 14/14 groups, 0 failed, 0 skipped.
```

Exit code is 0 only for that outcome. Group 14 is a SKIP (and the run is NOT
QUALIFIED) when the manual file is missing, malformed, or contains any
non-PASS entry. Group 13 only proves the input path and reflow in a PTY — it
is never evidence of the Android keyboard UI.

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
