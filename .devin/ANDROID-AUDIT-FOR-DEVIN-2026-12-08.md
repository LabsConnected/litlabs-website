# Android audit hand-off — for PC Devin (2026-12-08, final)

Purpose: so device work is not duplicated and the phone is not loaded twice at once.

## Phone state right now

| Item | Value |
|---|---|
| Host | `ssh litt-phone` over Tailscale (100.96.125.123; PC 100.107.123.73) |
| Installed runtime | `litt 0.1.1` at `~/bin/litt` — **unchanged, never replaced** |
| Candidate under test | `~/litt-candidate-run-20261208/` — self-contained bundle, run side-by-side |
| Candidate SHA | **`5dddc3b8`** (bundle `dist/.build-meta.json`), declared via `LITT_EXPECT_SHA` |
| Previous bundle | kept at `dist.bak-44b65b52` for revert |
| Routing file | `~/.config/litt/ollama-routing.sh` — PC default now `ollama:litt-builder:8k`; backup `.bak-20261208T090123Z` |
| Battery / thermal | 35–36 °C, limit 40 °C, charging, 78 % |
| Ollama on phone | daemon down (on-demand); PC inference used instead |

## What was run (do not re-run while coordinating)

`~/termux-qualify-candidate.sh` (identical to
`packages/litt-cli/scripts/termux-qualify.sh`),
evidence `~/termux-qualify-evidence-20261208T090226Z.txt`, archived on the PC at
`C:\LiTT\Diagnostics\android-20261208\`.

Result at `5dddc3b8`: **13/14 groups, 38 assertions passed, 0 failed, 1 skipped.**

## Coordination: recovery transfers take priority

At 08:56Z–08:59Z SSH stalled at banner exchange because `litt-backup run gitsnap`
(→ `git pack-objects`, two concurrent jobs) held the device at load average 16–18.
Nothing was killed; the harness waited for the pack to finish before starting.

- If a backup/gitsnap job is running, **wait** — do not run the harness or any
  `litt ask` loop concurrently.
- Do not kill `litt-backup-sched`, `litt-devin-janitor`, or `litt-amp backup-gate`.
- No build, install, or `pkg` operation on the phone is needed or wanted.

## The one open item

Group 14 (keyboard + touch) is **UNPROVEN for `5dddc3b8`**: the only manual record on
the device (`~/litt-android-manual-evidence.md`) was observed on build `58f35b03`, and
the harness rejects evidence that does not name the build under test.

Closing it needs physical interaction on the device, recorded with a `Build: 5dddc3b8`
line — see §6 of `docs/canonical-release-acceptance-2026-12-08.md` for the exact
seven cycles and the final command. `adb` wireless debugging is disabled, so touch
cannot be injected from the PC.
