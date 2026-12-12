# P0 performance and connectivity remediation — measured record

Candidate: `index.js` sha256 `5cf3b2ebf91f3bfb…`, sourceSha `3ae891f8b`,
built 2026-12-12T00:31:46Z (version 0.1.1).

## 1. Root cause of the 23-second calculator

Three separate startup costs were paid before `ask.ts` could route arithmetic:

1. **Provider probe + service ensure in the entrypoint.** `index.ts` probed
   the local Ollama lane for every `litt ask`. When the daemon was down,
   `ensureAutoServices()` started it and waited for health (default 20 s).
   The calculator answer itself was 1 ms; the 23.4 s was Ollama startup.
   `ask.ts` already skipped the probe for deterministic prompts, but that
   decision happened *after* the entrypoint had paid the cost.
2. **Entry-chunk inflation.** The first fix imported `utility-lane` (which
   pulls `@litt/agent-core`) into the entrypoint: `main:entry` moved from
   120 ms to 401 ms. Replaced with a dependency-free classifier/evaluator.
3. **Handler load.** Even after skipping the probe, loading the ask handler
   and agent-core cost ~90 ms. Pure arithmetic/clock answers now run before
   handler resolution, auth, project detection and session creation.

## 2. What changed

- `lib/fast-deterministic.ts` (new, zero imports): conservative arithmetic /
  clock / capability classifier and a bounded recursive-descent evaluator.
  Returns null on malformed input or code-generation intent, so the
  authoritative lane still decides everything else.
- `index.ts`: answers pure arithmetic/clock before auth/probe/session/handler;
  `modelFreeAsk` skips the eager probe, auto-service start and session for
  deterministic/capability prompts. Auth remains enforced for everything
  that can touch data.
- `ask.ts`: keeps a model-free utility branch before project detection for
  prompts the entrypoint declines (e.g. time-zone questions).
- `services/manager.ts`: `isRemoteOllamaEndpoint()` — a Tailscale/LAN Ollama
  endpoint never triggers a local daemon start (the Termux "ollama executable
  not found" path).
- `services/registry.ts` + `pc-probe.ts`: resolve `ollama` in standard install
  locations (`%LOCALAPPDATA%`, Program Files, `~/bin`, `$PREFIX/bin`,
  `/usr/local/bin`) so non-login SSH/task shells work without reinstalling.
- `pc-probe.ts` / `pc-status.ts`: `ollama ps` is async; the synchronous spawn
  blocked the event loop for ~1.2 s, expiring the parallel HTTP probe's 1.5 s
  AbortSignal and reporting a healthy daemon as offline. Probe budget raised
  to 5 s under load; version probe 2 s.

## 3. Measurements (same machine, identical prompts)

| Measurement | Before | After |
| --- | --- | --- |
| `litt ask "2+2"` (owner report) | 23.416 s | — |
| `litt ask "15 times 12"` (owner report) | 23.120 s | — |
| Warm `litt ask --json "2+2"` (Git Bash shim) | 620 ms (daemon up; ~20 s down) | 558–693 ms (shim fork overhead) |
| PowerShell interactive `litt ... "2+2"` | ~1.85 s incl. shell start | **322 / 390 / 428 ms** |
| Direct `node dist/index.js ... "2+2"` | 443–463 ms | **235–286 ms** |
| `litt.CMD` calculator | 569 ms | **433 ms** |
| `litt --version` (PowerShell) | 472 ms | **345 ms** |
| `litt pc status --refresh` | 24.7 s, **false** "Ollama not reachable" | 14.9 s, **reachable 0.40.13** |
| Arithmetic network calls | probe + possible daemon start | **none** (verified with dead and remote endpoints) |

Answers verified: `2+2=4`, `15 times 12=180`, `18% of 240=43.2`,
`(3+4)/2=3.5`, `2+3*4=14`, `7 x 8=56`, time from the system clock.
Dead local endpoint (`127.0.0.1:9`) and remote Tailscale endpoint both return
the same arithmetic result; the fast path is network-independent.

## 4. Remote inference / connectivity

- PC Ollama HTTP API verified: `/api/version` → `0.40.13`, `/api/ps` → loaded
  model, `/api/tags` reachable.
- `litt devices`: PC connection/execution/filesystem/inference all ok.
- `litt pc status`: Ollama reachable; Tailscale up (self `100.107.123.73`).
- Phone: Tailscale peer responds to ping, but **sshd on 8022 is down**
  (connection timed out/refused). Android sync and benchmarks could not run;
  the installed phone bundle remains the previous `65f05d7` candidate.

## 5. Watchdog / false-offline audit

- The only in-repo watchdog is `execution-watchdog.ts`: a single run timeout
  (default 10 min) with cancel-session, abort-remote-model, reset-UI and
  failure-record callbacks. It has no authentication role and no network
  probe, so it cannot itself report PC offline.
- The false "Ollama not reachable" indicator came from the blocked event loop
  + short timeout + a 30 s negative cache entry, not from the watchdog.
  Fixed at the probe; the cached negative no longer survives `--refresh`.
- Automatic recovery remains: service manager probes before starting, dedupes
  in-flight starts with a lock and cooldown, and never starts a local daemon
  when a remote Ollama endpoint is configured.
- Windows scheduled tasks present: `LiTT - Ollama 11434 Loopback/Startup`,
  `LiTT Bridge Agent/Starter/Terminal Staging`, `LiTT Agent HQ`,
  `LiTT - Weekly Worktree Audit`. No `LiTT Watchdog` task exists.

## 6. Regression tests

- CLI full suite after the changes: **4265 passed, 6 skipped, 0 failed**
  (264 files), session still signed in afterwards.
- Focused: 111 passed (fast classifier/evaluator, utility lane, remote
  endpoint guard, service manager, PC probes).
- `litt devices` honestly reports the phone's SSH failure (8.4 s banner
  timeout) instead of a stale success.

## 7. Limitations

1. Android could not be synced or benchmarked because its SSH daemon is not
   accepting connections; wake the phone / start Termux sshd, then install
   `5cf3b2eb…` with `dist.prev-final` backup and re-run the same prompts.
2. The Git Bash launcher shim adds ~200 ms of fork overhead; PowerShell,
   `.CMD` and direct-node invocations meet the <500 ms target.
3. `litt pc status` still takes ~15 s cold (Task Scheduler probe); cached runs
   are faster. This is separate from calculator routing.
4. Other deterministic commands (`version`, `whoami`) meet <1 s; commands that
   need a project or SSH (`devices`) retain their real probe cost by design.
