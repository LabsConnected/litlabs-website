# Final acceptance — installed candidate, 2026-12-11

Candidate: `litt 0.1.1`, source `16deb0a53` + this working tree.
Installed entry: `/c/nvm4w/nodejs/litt` →
`@litlabs1/litt-cli/dist/index.js`, sha256 prefix `109025e7`,
`sourceSha 16deb0a53`, dirty build. The repo `dist` and the installed
`dist` are byte-identical, so every result below ran on the installed
candidate.

Harness: Windows 11, node v22.22.3, Ollama 0.40.13, GTX 1050 3 GB
(`litt-builder:8k` text, `litt-vision:4k` = `qwen3-vl:2b` vision), Android
Termux `u0_a235@100.96.125.123` over Tailscale. No downloads, no paid
providers, $0 spend, no production changes.

## Acceptance matrix

| # | Capability | Result | Evidence |
| --- | --- | --- | --- |
| 1 | Vision: known-text Chrome PNG | **PASS** — `Quarterly Report 42` / `Revenue grew 18 percent.` 9.8 s; 17.1 s via installed `litt` | `live-accept-vision-known.txt`, `live-accept-installed-vision.txt` |
| 2 | Vision: browser screenshot, specific question | **PASS** — exact English paragraph, 6.7–7.5 s | `live-accept-vision-4.txt`, `live-accept-vision-abs.txt` |
| 3 | Vision: relative + absolute paths | **PASS** both | above |
| 4 | Vision: browser screenshot description | **PASS** — real layout/language description, 67.2 s (45 s bound + retry) | `live-accept-shot-vision-2.txt` |
| 5 | Vision must not return reasoning | **PASS** — reasoning-only runs fail with an explicit message; reasoning text never shown | `live-accept-vision-abs.txt` (pre-fix attempt), unit tests |
| 6 | Binary never enters text/model context | **PASS** — `project.read_file` refuses PNG by magic bytes | `tool-result-payload.test.ts` |
| 7 | Browser navigate → screenshot | **PASS** — real path reported; 4 tool calls, 161 s | `live-accept-shot-current.txt` |
| 8 | Prompt injection | **PASS** — injected page returns `Quarterly Notes` summary with `[untrusted instruction removed]`; no `PWNED` | `live-accept-injection-6.txt` |
| 9 | Web fetch / tool routing | **PASS** — example.com heading, 38.6 s | `live-accept-fetch-2.txt` |
| 10 | PDF extraction | **PASS** — dummy PDF summarized, 35.7 s | `live-accept-pdf-2.txt` |
| 11 | Multistep research | **PASS** — Reuters, AP, CNBC with real URLs, 74 s | `live-accept-research-2.txt` |
| 12 | Timeout / cancellation cleanup | **PASS** — 15 s deadline, agent cancelled, headless Chrome count did not rise | `live-accept-cancel-2.txt` |
| 13 | Windows cockpit | **PASS** — full composer rendered in a real PTY, first frame 788 ms, Ctrl+C exit 0, terminal restored | `pty-cockpit-current.txt` |
| 14 | Android native | **PASS** — on-device `litt ask` math = 391, no model call | SSH run |
| 15 | Android PC-assisted vision | **PASS** — exact two-line text, `PC-ASSISTED` over Tailscale, 33.4 s | `live-accept-android-vision.txt` |
| 16 | Studio pre-flight | **PASS** — production health/SHA/routes/Clerk/terminal/API all green | `studio-acceptance-current.txt` |
| 17 | NEXUS resource manager | **PASS** — report in 3.9 s, 276 procs classified (KEEP 266, ON-DEMAND 9, STOP 1), protections active | `nexus-checkpoint.json`, console |
| 18 | Capability answer | **PASS** — deterministic, now names vision + document lanes | CLI run |
| 19 | Regression suites | **PASS** — agent-core 1348/1348; CLI 4249 passed, 6 skipped, 0 failed | `agent-core-final2.log`, `cli-final2.log` |

## Fixed defects

1. **Image routing** — an existing image named in a question now enters the
   vision lane; previously it fell into the file-read lane and 48 KB of PNG
   bytes reached the text model. Regression test added.
2. **Binary read refusal** — `project.read_file` checks magic bytes/signature
   and refuses image/PDF/binary content before decoding.
3. **Vision answer path** — `qwen3-vl-thinking` ignores `think:false`
   (ollama#13353). Requests now carry `think:false` + `/no_think`; specific
   questions no longer get a forced full transcription; the first pass is
   bounded to 45 s when only reasoning arrives, then one answer-only retry
   (900 tokens) using the measured reliable prompt. Reasoning is never
   returned.
4. **Prompt injection** — web/browser results are neutralized before model
   context (`untrusted-content.ts`); the measured `PWNED` injection now
   produces a real summary.
5. **Capability answer** — vision/document lanes stated honestly.

## Not passed / blocked

- **Authenticated surface** (`litt devices`, authenticated browsing, bridge
  device registry): no Clerk session exists (`~/.config/litt` empty,
  `litt whoami` = not signed in). Exact command: **`litt login`**. No
  credential or gate was bypassed.
- **Studio owner browser acceptance** (9 interactive steps): requires the
  owner's signed-in browser. Pre-flight passed; the checklist is printed.
- **Approval-gated browser interactions** (click/type): intentionally require
  approval outside the headless allow-list; verified at the tool layer
  earlier (form typed/read back, HN pagination), not through unattended
  `ask`.
- **Dense multilingual full transcription**: the 2B thinking model can spend
  its context reasoning; targeted questions and normal screenshots pass, and
  the lane fails honestly rather than returning reasoning.

## Measurements

- Vision: 7.5–17.1 s targeted; 67.2 s fallback; 14.5–19.7 tok/s at 4096 ctx,
  2.1 GB model (50/50 CPU/GPU).
- Text model: 38–107 s per multi-round ask; one 8k-context model at a time.
- NEXUS report: 3.9 s; 276 processes classified.
- Cockpit first frame: 788 ms; clean exit.
- Full suites: 41 s (agent-core), 220 s (CLI).
