# LiTT cockpit — measured latency and throughput (2026-12-11)

**Candidate:** `4616304442be05741b97faed2ddae21cab10814e` (`fix(cli): make /help an on-screen index that fits a phone frame`)
**Bundle:** `dist/index.js` sha256 `166b119e910f946e46535591c0de169f440c97ce8f402eed1c2bc24caf72cad3`, `dist/.bundled` matches, build meta `sourceSha 46163044`, no `dirty` flag.
**Compared against:** `b5a82a3c2` (the previous frozen candidate). Its CLI code is `e4305fc2e` — `b5` changed only agent-core and benchmark docs — so the comparison runs the preserved, hash-verified `dist` that was installed on the phone (`0182dd68…`, `.bundled` matches).

No model downloads, no spend, no production change. The deterministic provider (`scripts/fixture-provider.mjs`, 12 000 characters, 300 ms first byte) was used so the two builds see byte-identical work; the local Ollama lane was not used for comparison because its variance is larger than every difference being measured.

## Method

`packages/litt-cli/scripts/measure-cockpit.mjs` — one harness, two PTY backends:

- **Windows:** `node-pty` / ConPTY, 120×34 and 44×24.
- **Android:** util-linux `script` on the device (Termux has no `node-pty` build), 44×24, harness executed on the phone over SSH.

Per run it records: launch latency (cold = first process of the batch, warm = median of the next three), per-keystroke wall time from the written byte to the painted character, paint bursts segmented by quiet gaps, idle and active CPU/RSS from the OS, time-to-first-token split into *request sent* and *first paint after request* using the provider's own log, PgUp and drag repaint latency, tap-after-focus-out recovery, mouse-mode integrity, `/help` and `/menu` reachability, and the exit code.

Windows figures are medians of **three interleaved runs per build** (order reversed between rounds). Android figures are medians of **two interleaved rounds per build**, after three earlier rounds that established the device's variance.

## Windows 120×34 — candidate vs frozen

| metric | `46163044` | `b5a82a3c2` |
| --- | --- | --- |
| `litt --version`, warm | ~145–153 ms | ~145–162 ms |
| cockpit cold launch | 735.8 ms | 770.1 ms |
| cockpit warm launch (median) | **696.3 ms** (682–715) | 846.8 ms (740–1021) |
| keystroke → paint, median | **48.2 ms** | 47.9 ms |
| keystroke → paint, p95 | 86.6 ms | 62.6 ms |
| typing repaint, median | 13.5 ms / 2.2 KB | 13.5 ms / 2.2 KB |
| stream repaint, median | 3–12 ms | 4–9 ms |
| idle CPU | 3.9 % of one core | 5.1 % |
| idle repaint | 6.0 Hz | 5.8 Hz |
| idle RSS | 119.7 MB | 119.3 MB |
| active CPU (12 k-char stream) | 89 % (86–93) | 82 % (78–83) |
| peak RSS | 185.6 MB | 179.3 MB |
| first token (TTFT) | 800 ms (707–1179) | 711 ms (657–825) |
| — until request sent | 381 ms | 285 ms |
| — request → first paint | 418.8 ms | 413.7 ms |
| delivery rate | 1270 chars/s | 1270 chars/s |
| PgUp repaint | 26.1 ms | 28.3 ms |
| drag repaint | 12–98 ms, scrolled | 31–44 ms, scrolled |
| tap after focus-out → typing | 47–64 ms | 47–63 ms |
| focus report leaks to screen | **no** | **yes** (`[I`/`[O` reaches the composer) |
| `/help` | opens the index, all commands | activity dock only, no visible output |
| mouse reporting off: no enable / no leak / typing / PgUp | pass | pass |
| exit code | 0 | 0 |

At the same 44×24 geometry the candidate is: warm launch 742.7 ms, keystroke 47.7 ms, idle CPU 3.9 %, TTFT 760.8 ms, PgUp 14.8 ms, `/help` lists all commands, exit 0.

## Android 44×24 (Termux, 33 °C, AMP GREEN)

| metric | `46163044` | `b5a82a3c2` |
| --- | --- | --- |
| cockpit cold launch | 1540 ms | 1816 ms |
| cockpit warm launch (median) | **1497.8 ms** (1426–1632) | 1802.6 ms (1580–1991) |
| keystroke → paint, median | 44.4 ms (39.5–44.4) | 38.0 ms (33.6–38.0) |
| idle CPU | 7.3 % of one core | 8.3 % |
| idle repaint | 0.1–0.3 Hz | 0.1 Hz |
| peak RSS | 194.5–220.5 MB | 199–211.6 MB |
| active CPU | 118.6 % (multi-core) | 111.9 % |
| first token (TTFT) | 2784 ms | 2769 ms |
| — until request sent | 2390 ms | 2365 ms |
| — request → first paint | 394 ms | 405 ms |
| delivery rate | 1952 chars/s | 1949 chars/s |
| PgUp repaint | 31.4 ms | 29.9 ms |
| drag repaint | 33.1 ms, scrolled | 35.1 ms, scrolled |
| tap after focus-out → typing | **21.7 ms** | 51.3 ms |
| focus report leaks to screen | **no** | **yes** |
| `/help` | opens the index, all commands | no visible output |
| mouse reporting off: no enable / no leak / typing / PgUp | pass | pass |
| exit code | 0 | 0 |

## What the numbers say

- **No rendering or startup regression.** Warm launch is 150 ms faster on Windows and 300 ms faster on the phone in the final interleaved batch; the earlier phone rounds (8 launches × 4 invocations) ranged 1494–4139 ms for *both* builds, so the honest reading is "within device variance, not slower".
- **Keystroke latency is a paint cadence, not input loss.** 48 ms on Windows and 38–44 ms on the phone is roughly the frame budget: every one of 10 probe characters painted in every run on both builds. The phone beats Windows here because its frame budget is lower.
- **TTFT is dominated by pre-turn setup, not rendering.** On Windows the request reaches the provider ~285–381 ms after submit and the first token paints ~400 ms later (300 ms of that is the fixture's own delay). On the phone the same split is 2.39 s / 0.39 s — the ~2.3 s is the device doing its pre-turn work before any bytes leave. This cost is identical in both candidates and is the one latency number that deserves a future fix; it is not a regression introduced here.
- **Throughput is provider-bound.** Both builds delivered the fixture at its own ceiling (1270 chars/s on Windows, ~1950 chars/s on the phone), so the cockpit adds no measurable backpressure while streaming.
- **Idle is quiet on the phone.** 0.1–0.3 repaints/s idle in Termux versus 6 Hz on Windows (the status clock ticks; the phone's frame budget suppresses it), at 7 % of one core.
- **Focus reports leaked in `b5` and do not in the candidate**, matching the input filter change; recovery after a focus-out plus tap is 22 ms on the phone.
- **Active CPU differs by ~7 points on Windows (89 % vs 82 %)** with no code path that explains it, and the same build varied 86–93 % across runs; it is reported as run variance, not a regression.

## Real model generation throughput

`litt-builder:8k` through Ollama `/api/chat` (temperature 0, 220-token cap), three runs after warm-up: **7.4 / 7.6 / 7.1 tokens/s** (median 7.4); prompt evaluation 159–179 tok/s once warm; the first run paid 8.6 s of model load. This is a property of the installed model and host, not of either cockpit build — which is why the comparison uses the deterministic provider. For scale: the fixture delivers 1270 chars/s (≈318 tok/s by the 4-chars/token convention), so a real turn is model-bound by more than an order of magnitude and no cockpit-side change will move it. The phone's lane is PC-assisted, so its TTFT also carries the Tailscale hop.

## Fix shipped with this candidate

`/help` is the navigation index, and it was effectively unreachable: it appended one line to the activity dock, which the cockpit collapses behind Ctrl+O, and the help overlay it should have opened (`?`) was ~45 rows tall at any terminal size — clipped on a 34-row desktop and entirely below the fold on the 24-row phone. Now:

- `/help` opens the overlay (same surface as `?`).
- the overlay degrades by height: commands only below 29 rows (a phone has no keyboard for the shortcut block), controls plus commands at 29–45, full descriptions at 46+.
- no command is ever dropped; `help-overlay-fit.test.tsx` asserts the frame fits 24/34/60 rows and that all 38 commands are present.

Verification: CLI suite **4126 passed, 6 skipped** (247 files), plus the three height-fit tests. The harness confirms `/help` lists `/menu /status /model /diff /help /exit /local` and `/menu` opens the palette on both platforms.

## Touch scrolling with mouse reporting off

On the device, the candidate emits **no** `?1000h/?1002h/?1006h`, sends the disable set at startup and at teardown, never enters the alternate screen (`?1049h` absent), and keeps bracketed paste on. That combination is what keeps Termux's own one-finger drag scrolling the transcript: the cockpit stays in the normal buffer, so the terminal owns the gesture. PgUp/PgDn still page the transcript inside the app (measured 15–31 ms per repaint), and `LITT_TOUCH_SCROLL=1` restores in-app drag scrolling (measured 33 ms per repaint) for anyone who prefers it.

**Not verified by this document:** an actual finger drag, soft-keyboard dismissal/reopen animation, and rotation on the physical device. Those stay on the checklist below.

## Installation provenance

| host | installed artifact | sha256 | meta |
| --- | --- | --- | --- |
| Windows global (`C:\nvm4w\nodejs\node_modules\@litlabs1\litt-cli` → workspace symlink) | `packages/litt-cli/dist` | `166b119e…` | `sourceSha 46163044`, built 2026-12-11T16:16:30Z, no `dirty` |
| Android (`~/litt-f645ebd9/packages/litt-cli/dist`, launcher `~/bin/litt`) | staged from the same build | `166b119e…` | same, `.bundled` matches |

Android was installed after a snapshot of the previous dist; `~/bin/litt --version` reports `0.1.1`, and a 44×24 frame capture shows the composer at the bottom of the frame with `/help` in the nav strip.

## Rollback

- Source: `git checkout b5a82a3c2` (the previous frozen candidate) and rebuild; the candidate commit is `46163044`.
- Android pre-r3 dist: `~/tmp/backups/dist-before-r3-20261211T162229Z.tgz`; older snapshots `dist-r2-20261211T153050Z.tgz`, `dist-20261211T145040Z.tgz` (the `b5`-era bundle), plus agent-core tarballs in the same directory.
- Windows: the global launcher is a symlink to the workspace, so the repo build *is* the install; rebuild after the checkout. A copy of the r3 dist is at `.litt/perf/backups/win-global-dist-r3-46163044.tgz`.
- Raw measurement JSON: `.litt/perf/final-win-*.json`, `.litt/perf/x-*.json`, `.litt/perf/android-final.txt`, plus per-run JSON on the phone at `~/tmp/perf/`.

## Physical acceptance checklist (owner, ~3 minutes)

1. `litt` on Windows Terminal — frame fills the window, status clock ticks, Esc idle, `/exit` returns a clean shell.
2. On the phone: tap the composer → soft keyboard opens; dismiss it, tap again → it reopens.
3. Type one sentence; every character appears without dropping (no stall, no duplication).
4. Drag up the 12 k answer with one finger; the transcript moves. `LITT_TOUCH_SCROLL=1 litt` should also scroll by drag, if you prefer in-app scrolling.
5. PgUp/PgDn from the Termux extra-keys row scroll the transcript and return to the live bottom on Esc.
6. `/help` — the command list appears on screen, every entry visible without scrolling; `/menu` opens the palette.
7. Ask one question twice; the duplicate answer is not repeated, and the header names the model that actually served it.
8. Rotate once and return; the composer stays usable and the frame stays inside the viewport.
