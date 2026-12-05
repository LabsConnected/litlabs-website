## Summary

Finishes the LiTT CLI remediation: the cockpit UI, evidence-backed
completion, deterministic execution, real token accounting, and a release
candidate verified on Windows and Android (Termux).

**UI (frozen):** pixel LiTT Tree (25×13 / 15×7 / 5×2, ASCII fallback, cells
painted so blocks stay solid), near-black surface with purple + lime, 4-row
header, responsive welcome, right/middle-click paste, multi-line clipboard,
`Ctrl+Shift+V`, served-model tags shown verbatim.

**Execution integrity:** no result is claimed without tool evidence.
- `detectExecRequest` recognises directly named programs ("run `node
  --version`"), and `ask` routes execution to the agent lane, not the
  zero-tool chat lane.
- Final answers are checked for observed-result claims (exit codes, stdout,
  versions, "tests pass"); verification questions require an exit code.
- Direct ops take delimited commands verbatim and refuse prose-derived argv.
- Fully-specified steps (including pure report clauses) execute
  deterministically; report steps answer from captured stdout.
- Gates classify the step instruction, not injected prior-step history.
- Repeated failing side-calls and denied unrequested tools no longer discard
  work that already landed, while required-and-missing execution still fails.

**Token usage:** the adapter requests `stream_options.include_usage`, reports
the provider's real counts (Ollama returns them), and reports
`{total_tokens: null, available: false}` when none were sent instead of a
fabricated zero or estimate.

## Verification

| Check | Result |
|---|---|
| `@litt/agent-core` | 1205 passed / 0 failed |
| `@litlabs1/litt-cli` full suite | 3628 passed / 6 skipped / 0 failed |
| E2E missions, Windows | 10/10 (installed `e01d7ca6`) |
| E2E missions, Android | 10/10 (installed `e01d7ca6`) |
| LOCAL route | `ollama`, real token counts, correct answers |
| REMOTE route | no cloud credential present; refuses honestly instead of falling back |
| Artifact destination | "create calc.js" now lands at the project root |
| Repo inspection | deterministic status + listing, no model call |

Missions: conversation, repository inspection, file creation, modification,
command execution, test execution, multi-step coding, cancellation +
recovery, failed-task reporting, local inference.

Latency (Windows, installed): cold 8.4 s model time 6.1 s; warm ~1.8 s model
~0.16 s; direct exec no model call; inspection ~15 s over 3 rounds. Peak RSS
73–74 MB, CPU ~0.3 s for a 15 s inspection. Phone: PC-backed inference 9.35 s
(324 tokens), phone-local 10.6 s, peak sampled RSS 4.9 MB (Termux /proc
VmHWM undercounts).

## Rollback

Both installations keep `dist.prev-abd8bbae` alongside the new `dist`
(`e01d7ca6`). Revert = restore that directory.

## Known limits

- Remote inference was not exercised live (no cloud credential in this
  environment); routing logic is unit-tested and the CLI refuses rather than
  silently going local.
- Free-form requests without a literal payload still depend on the local
  model (e.g. "create calc.js that prints 2+3" may be written to `src/`;
  the artifact gate rejects the wrong path).
- One CLI test failed once in an earlier run and never reproduced in four
  subsequent full runs; the flake-prone TUI files also passed three
  consecutive instrumented repeats.

Generated with Codebuff 🤖
Co-Authored-By: Codebuff <noreply@codebuff.com>
