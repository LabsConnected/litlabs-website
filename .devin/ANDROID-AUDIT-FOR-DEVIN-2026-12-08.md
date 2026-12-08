# Android audit hand-off — for PC Devin (2026-12-08)

Purpose: so device work is not duplicated and the phone is not loaded twice at
once. Everything below already happened; nothing here is a request to re-run it.

## Phone state right now

| Item | Value |
|---|---|
| Host | `ssh litt-phone` over Tailscale (100.96.125.123; PC 100.107.123.73) |
| Installed runtime | `litt 0.1.1` at `~/bin/litt` — **unchanged, never replaced** |
| Behavioural build | `~/litt-canonical` @ `894c526b1` (main-based dev build, untouched) |
| Candidate under test | `~/litt-candidate-run-20261208/` — self-contained bundle, run side-by-side |
| Candidate SHA | `44b65b52` (bundle), declared via `LITT_EXPECT_SHA` |
| Battery / thermal | 38–39 °C, limit 40 °C, charging; checked before and after every run |
| Ollama on phone | daemon down (on-demand); PC inference used instead |

## What was run (do not re-run while coordinating)

`~/termux-qualify-candidate.sh` (copy of
`packages/litt-cli/scripts/termux-qualify.sh`), run 5,
evidence `~/termux-qualify-evidence-20261208T081457Z.txt`, archived on the PC at
`C:\LiTT\Diagnostics\android-20261208\`.

Result: **13/14 groups, 38 assertions passed, 0 failed, 1 skipped.**

Group 13 (interactive input + resize) now passes because the harness keeps the
binary in the PTY foreground — the old version backgrounded it, which gave it
`/dev/null` on stdin and made the cockpit refuse to start ("requires an
interactive terminal"). That was a harness defect, not a product defect.

## The one open item

Group 14 (keyboard + touch) is **UNPROVEN for this build**: the only manual
record on the device (`~/litt-android-manual-evidence.md`) was observed on build
`58f35b03` on 2026-12-07, and the harness now rejects evidence that does not name
the build under test. `adb` wireless debugging is disabled, so touch cannot be
injected from the PC.

Closing it needs physical interaction on the device, recorded with a
`Build: <sha>` line: keyboard hide/show ×3, focus after cancel, focus after a
completed response, touch selection, paste, portrait, landscape.

## Avoiding contention

- Do not run the qualification harness or any `litt ask` loop while another
  device run is in progress; the phone is at the thermal limit's edge.
- No build, install, or `pkg` operation on the phone is needed or wanted.
- If you add device work, use a separate evidence file and record the build SHA.
