# LiTT — Final Interactive Qualification (2026-12-08)

Repo `C:\LiTT\Canonical-2026` @ `72263d728`, branch `agent/cli-qualification-record-20261207`.
Installed runtime untouched. No cleanup, downloads, deployments, migrations, or service restarts.
All results below were produced this session; nothing is carried over as a pass.

## Verdict

**Not complete.** Core terminal behavior, history, cancellation, model routing and command execution
pass. One acceptance target fails (typing during inference), and four areas are blocked or only
partially verified (model-generated test file, phone `litt` thermal guard, human copy/selection
gestures, render-frequency/idle-CPU profiling).

## Repairs made this round

1. **`ask --session` never persisted on `--json`** — the structured output branch returned before
   the persistence block. Moved persistence above both output branches in
   `packages/litt-cli/src/commands/ask.ts`. Proven: turn 1 stored `ORCHID-77`, turn 2 answered
   `ORCHID-77` in 227 ms; `ask --sessions` lists the session (2 turns).
2. **`litt run` had no approval surface** — it used the session's default gateway, so every command
   was denied ("Approval denied or not available"), and `--yes` was treated as the command itself.
   Repaired in `packages/litt-cli/src/commands/run.ts`: `--yes` parsed, TTY ApprovalBridge wired,
   non-TTY uses the tiered policy, and `--yes` marks the interaction as approvable (the SEC-4
   provider denies `headless` before any callback).
   Proven: `litt run --yes node hello.mjs` → `hello-iso42`, exit 0, 94 ms.

## Model matrix (all 7 installed models, identical prompt, 96-token cap)

Prompt: “List three practical uses of a terminal multiplexer. One short sentence each, no preamble.”
Each model stopped with `ollama stop` before its run, so load time and VRAM are per-model.

| Model | TTFT | Total | Load | Gen tok/s | Prompt tok/s | Tokens | VRAM | Runner RSS | RAM delta | GPU layers | Content |
|---|---|---|---|---|---|---|---|---|---|---|---|
| litt-builder:8k | 5,089 ms | 10.3 s | 4,326 ms | 10.6 | 34.6 | 55 | 2,015 MiB | 2,419 MiB | 2,368 MiB | 43% | 305 chars |
| litt-coder:16k | 2,604 ms | 4.3 s | 2,503 ms | 41.3 | 502.2 | 68 | 1,815 MiB | 659 MiB | 600 MiB | 100% | 339 |
| litt-coder:8k | 2,575 ms | 4.2 s | 2,491 ms | 42.3 | 606.1 | 68 | 1,759 MiB | 671 MiB | 627 MiB | 100% | 339 |
| litt-hermes-fast:4k | 2,700 ms | 3.5 s | 2,486 ms | 40.8 | 261.5 | 37 | 1,997 MiB | 659 MiB | 740 MiB | 100% | 180 |
| litt-hermes:64k | 6,639 ms | 12.9 s | 5,582 ms | 8.8 | 24.4 | 55 | 1,947 MiB | 7,222 MiB | 6,998 MiB | 17% | 313 |
| litt-opencode:8k | 5,132 ms | 10.2 s | 4,261 ms | 10.9 | 30.1 | 55 | 2,015 MiB | 2,420 MiB | 2,375 MiB | 43% | 305 |
| litt-tools:4k | 2,645 ms | 4.9 s | 2,476 ms | 40.8 | 260.4 | 96 | 1,997 MiB | 659 MiB | 753 MiB | 100% | **0** (reasoning only) |

Raw JSON: `C:\LiTT\Diagnostics\model-qualification-20261208.json`.

Observations (GTX 1050 3 GB, 32 GB RAM):
- Only the 986 MB coder models run 100% on GPU. The 2.5 GB models hold ~1.8–2.0 GB in VRAM
  (43% of layers) and decode at ~10 tok/s; `litt-hermes:64k` is 17% GPU and 8.8 tok/s.
- `litt-tools:4k` spent all 96 tokens on hidden reasoning and produced no visible answer under
  this cap. It parses and decodes at 40.8 tok/s, so this is an output-budget/behavior issue,
  not a performance one.
- Model load dominates cold turns (2.5–5.6 s); warm TTFT is 2.6 s including prompt eval.

## PASS / FAIL / BLOCKED matrix

| Area | Result | Evidence |
|---|---|---|
| Native scrollback (no alt screen) | **PASS** | Real ConPTY: default `alt=false`, `mouse=false`, `paste=true`; `LITT_ALT_SCREEN=1` restores `alt=true/mouse=true` |
| Mouse-wheel / selection availability | **PASS (mode)** | Mouse reporting is off, so the terminal owns drag-select and wheel. Human gesture NOT automated. |
| Multiline paste | **PASS** | Bracketed paste of 3 lines showed all 3 in the composer and did not submit |
| Terminal resize | **PASS** | 120x30 → 60x18 → 120x30, process alive and composer rendered at 60 cols |
| Continuous history / `/resume` | **PASS** | 5/5: picker opened, prior turn restored; `ask --session` recall fixed and proven |
| Markdown / code block rendering | **PASS** | PTY screen shows box-drawn code block with `console.log`, `litt-coder:8k · 8.8s` (literal ``` is consumed by the renderer) |
| Cancellation (Esc) | **PASS** | Busy frame → Esc → idle composer within 7 s; next prompt answered correctly |
| Error recovery | **PASS** | Dead endpoint times out cleanly; restored endpoint returns tags; cancellation path recovers |
| All 7 models benchmarked | **PASS** | Table above, per-model unload/load |
| Inference via Ollama, CPU/GPU split | **PASS** | `/api/ps` `size_vram/size` 17–100%; every `ask --json` reports `provider:"ollama"` |
| Model/provider identity | **PASS** | JSON `model` names match the loaded tag; cockpit header shows the pinned model |
| File creation / edit | **PASS (with caveat)** | `hello.mjs` created by the agent (26 bytes, `console.log('hello-iso42')`); edit step rewrote it. Caveat: first attempt sent tool args as an array and burned 5 rounds. |
| File read | **PASS** | `project.list_files` returned the file contents; answer cited the 26-byte file |
| Command execution | **PASS** | `litt run --yes node hello.mjs` → `hello-iso42`, exit 0, 94 ms (after repair) |
| Automated testing | **PARTIAL** | `litt run --yes node --test` executed the suite and honestly reported failure; the model-written test file was truncated (63 bytes), so 0/1 passed |
| Phone → PC inference | **PASS** | From Termux: `/api/generate` on `100.107.123.73:11434` returned `PHONE-OK`, model `litt-coder:8k`, 364 ms total |
| Phone connection recovery | **PASS** | Dead port times out; `/api/tags` succeeds immediately after |
| No paid/cloud fallback (tested lanes) | **PASS** | 5 API keys present; default and `LITT_LOCAL_ONLY=1` runs both report `provider:"ollama"`. No full packet capture. |
| Responsive typing during inference | **FAIL** | With `litt-builder:8k` mid-generation, typed `draft-xyz` never appeared and was not preserved after Esc |
| Duplicate tool calls | **PASS (guard)** | Duplicate-call refusal fired on repeated `project.write_file`/`project.status`; the model still attempted them |
| Near-idle CPU / render frequency | **NOT MEASURED** | No idle sampling or render counter this round |
| Android `litt` cockpit | **BLOCKED** | Phone thermal guard: battery 44.0 °C > 40 °C, workload terminated. Guard not bypassed. |
| Human Windows Terminal gesture test | **NOT VERIFIED** | PTY/ConPTY only; no human selection/copy session |

## Open defects / blockers

1. **Typing during inference is not surfaced** (the composer becomes “LiTT is working…Esc to stop”).
   This fails an explicit acceptance target and needs a UI change, not a timing fix.
2. **Model tool-argument formatting**: `litt-coder:16k` emitted `project.write_file` arguments as an
   array five times; a later run truncated file content. CLI validation is correct; the model is not.
3. **Successful write + later stall ends `verification_failed` (exit 1)** even though the file
   changed. The message is honest (“the requested change DID execute… no success claimed for
   further steps”), but a satisfied single-file request still exits non-zero.
4. **Phone thermal guard** blocks `litt` on Android at 44 °C; PC inference itself works.
5. **Render frequency, idle CPU, and keyboard latency** were not instrumented.
6. `lastUsedModel` in `~/.litt/model-prefs.json` is `gemini-3.5-flash-lite` (historical). No cloud
   call occurred in the tested lanes, but the preference is stale.

## Rollback

All changes are uncommitted; nothing was pushed.

```powershell
# product code (this round + prior native-terminal change)
git checkout -- packages/litt-cli/src/commands/ask.ts `
                packages/litt-cli/src/commands/run.ts `
                packages/litt-cli/src/commands/cockpit.ts
cd packages/litt-cli; pnpm build

# terminal behavior only (no code revert)
$env:LITT_ALT_SCREEN = "1"

# PowerShell profiles (PS7 duplicate-render fix)
Copy-Item "$HOME\Documents\PowerShell\Microsoft.PowerShell_profile.ps1.bak-20261207-234433" `
          "$HOME\Documents\PowerShell\Microsoft.PowerShell_profile.ps1"

# Android dashboard lines
# on the phone: cp ~/bin/litt-health.bak-20261208-parity ~/bin/litt-health
```

New files are additive and safe to leave: `scripts/qualify-models.mjs`,
`scripts/qualify-interactive*.mjs`, `scripts/qualify-cancel.mjs`, `scripts/qualify-run.mjs`,
`scripts/bench-inference.mjs`, this record.

## Reproduction

```powershell
cd packages/litt-cli
node scripts/qualify-models.mjs
node scripts/qualify-interactive2.mjs
node scripts/qualify-cancel.mjs
node dist/index.js run --yes node <file>.mjs
```
