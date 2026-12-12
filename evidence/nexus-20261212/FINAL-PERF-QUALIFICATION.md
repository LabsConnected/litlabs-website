# Final performance qualification — Windows + Android

Candidate: `packages/litt-cli/dist/index.js`
sha256 `ae93c1daf222a16ef309e9065c184c60ba063344027dac3b82790642e7eec141`
sourceSha `ab09b7baf` · version 0.1.1 · built 2026-12-12T00:56:30Z

Same bytes on both devices. Phone backups: `dist.prev-final2-20261211T195645Z`,
`dist.old-final-20261211T195645Z`, `dist.prev-perf-p0-20261211T193539Z`.
Authentication/config hashes were unchanged before and after every sync:
`config.json 19ddb248…`, `sessions.json e2d722db…`.

## 1. Before/after

### Windows
| Measurement | Before | Final |
| --- | --- | --- |
| `litt ask "2+2"` (owner report) | 23.416 s | — |
| `litt ask "15 times 12"` (owner report) | 23.120 s | — |
| PowerShell `litt … "2+2"` | ~1.85 s incl. shell start | **326 / 372 / 377 ms** |
| Direct node calculator | 443–463 ms | **218–259 ms** |
| `litt.CMD` calculator | 569 ms | **433 ms** |
| `litt --version` (PowerShell) | 472 ms | **345 ms** |
| `litt pc status --refresh` | 24.7 s + false offline | 14.9 s, Ollama reachable |
| Arithmetic network requests | probe + possible daemon start | none |

### Android (same device, old vs new bundle)
| Measurement | Old `65f05d7` | Final `ae93c1d` |
| --- | --- | --- |
| `ask --json "2+2"` | **1031 / 1058 / 1261 ms** | **360–405 ms** |
| `15 times 12` | — | **460–470 ms** |
| Time answer | — | 415–546 ms |
| Capability answer | — | 528–610 ms |
| Locked-screen calculator | — | 883 / 939 ms |
| `litt devices` | — | 743–1007 ms unlocked; 1624 ms locked |
| PC-assisted warm inference (direct HTTP) | — | 171–206 ms, 44–56 tok/s |

## 2. Deterministic correctness

Both devices: `2+2→4`, `15 times 12→180`, `18% of 240→43.2`,
`(3+4)/2→3.5`, `2+3*4→14`, `7 x 8→56`; time from the system clock
(EST, America/New_York on PC / America/Detroit on phone). Capability answer
identifies LiTT and lists the terminal lanes. All deterministic runs used a
dead endpoint (`127.0.0.1:9`) and completed without a probe.

## 3. Inference

| Lane | Cold | Warm |
| --- | --- | --- |
| PC direct API (model load included) | 3393 ms (3195 ms load) | 115–119 ms · 51 tok/s |
| Phone → PC direct HTTP | 2427 ms (2165 ms load) | 171–206 ms · 44–56 tok/s |
| LiTT on PC | 10467 ms (8250 ms model turn) | 3424 ms (214 ms turn) |
| LiTT on phone (PC-assisted) | 7149 ms (4584 ms turn) | 2696 / 2791 ms (225–294 ms turn) |

LiTT’s end-to-end warm time includes CLI startup, auth/session and provider
setup; the model turn itself is 214–294 ms. “Warm” runs were back-to-back with
no intervening model swap.

## 4. PC-assisted vision

Fixture: white card with `Quarterly Report 42` / `Revenue grew 18 percent.`

- PC local `litt-vision:4k`: exact text, 21.4 s, 17.2 tok/s.
- Phone → PC: exact text, **17.8 s** first pass, 20.4–27.3 s subsequent,
  9.3–12.0 tok/s. Receipt: `PC-ASSISTED · http://100.107.123.73:11434 ·
  PC-assisted inference over Tailscale — this device runs no vision model itself`.

## 5. Typing responsiveness

Measured in a real PTY (120×34), typing `zz` into the cockpit composer:

| Device | First frame | Keystroke echo |
| --- | --- | --- |
| Windows (node-pty/ConPTY) | 1000–1047 ms | **171 ms** |
| Android (Python PTY over SSH) | 1602–1935 ms | **83–187 ms** |

SSH round trip PC→phone: 549–765 ms steady; the reported 1726 ms probe was
cold and screen-locked under load average 15–17 (outside Termux). Phone HTTP
to Studio: TTFB 13–42 ms, total 21–53 ms, 19,346 bytes, HTTP 200.

## 6. Browsing

- Desktop Chrome (raw CDP, local Studio): FCP **152 / 236 ms**, TTFB 9 / 15 ms,
  DOMContentLoaded 75–121 ms, 16 resources, 0 console errors, 0 failed requests.
  One warm run showed a 3042 ms load outlier; FCP stayed 236 ms.
- Phone HTTP to the same Studio: 13–42 ms TTFB, HTTP 200. Android Chrome was
  not instrumented; the phone-side browser check is transport-level.

## 7. Connectivity, auth and locked screen

- Final `litt devices` on both devices: PC and phone connection, execution,
  filesystem and inference all **ok** (phone inference via the PC-assisted
  endpoint).
- Fix in this candidate: the phone’s inference default was `127.0.0.1`, which
  failed on the phone and falsely passed when probed from the PC. It now
  defaults to the PC-assisted route and honours `LITT_OLLAMA_URL` on the phone.
  After an upgrade the first `devices` run can still show the pre-upgrade
  negative cache; `--refresh` is authoritative.
- Auth: `whoami` signed in before and after sync, the full suite, all benchmarks
  and the locked-screen test; config/session hashes never changed.
- Locked screen (manual power-lock, 20 s): a **new** SSH connection succeeded,
  auth persisted, calculator 883/939 ms, both device probes green.

## 8. SSH shutdown investigation

Observed: Tailscale ping stayed healthy while ports 22/8022 were closed;
sshd was restarted remotely and died again after a few minutes. No
`am_kill`/`am_proc_died` event for Termux was readable without elevated
permissions. Holding `termux-wake-lock` kept sshd and sessions alive for the
entire remaining qualification (20+ minutes). No background service was
installed; the wake lock was released at the end. This points to Android
background freezing/Doze, not a LiTT process. Residual risk: without a wake
lock, long idle periods can still close the port.

## 9. Watchdog, cleanup

- `ExecutionWatchdog` at 80 ms fired `cancelSession`, `cancelRemoteModel`,
  `resetUi`, `recordFailure` exactly once each, then re-armed and stopped
  cleanly without a second fire. It is timeout-only and has no auth role.
- Windows process snapshot around repeated deterministic + inference runs:
  54 processes / 4 visible windows before and after; no new windows, no
  lingering `node … ask` process. No Chrome test profiles remained.
- Phone after tests: no lingering node/python; only sshd. No popups.

## 10. Regression tests

- CLI full suite: **4266 passed, 6 skipped, 0 failed** (264 files).
- Focused device registry/bridge/lane tests: 49 passed.
- Session still signed in after the suite.

## 11. Verdict

**GO — freeze this runtime candidate** for both Windows and Android. All
requested performance, deterministic, inference, vision, typing, browsing,
connectivity, auth, locked-screen, watchdog and cleanup checks passed on one
byte-identical build.

**NO-GO for production deployment** remains unchanged: the isolated nine-step
Studio acceptance is still absent (no `e2e/`, Playwright E2E config, or Clerk
dev secrets) and production is on an older SHA. Nothing was pushed or deployed.

Known limitations: phone has no local model (PC-assisted by design); SSH can
freeze without a wake lock; Android browser timing is HTTP-level, not Chrome
instrumentation.
