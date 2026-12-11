# Existing-model benchmark (2026-12-11T13:41Z, corrected probes)

All local Ollama, no downloads, no cloud calls. `scripts/bench-models.mjs --repeat 3`.

## Probe correction

The previous run (2026-12-11T05:27Z) measured thinking models through `/api/chat`
without `think:false`. `litt-tools:4k` and `litt-hermes-fast:4k` put their whole
answer in `message.thinking` and leave `message.content` empty, so every probe
scored them 0% — a probe mismatch, not a capability limit. The runtime already
sends `reasoning_effort:"none"` through the OpenAI bridge, which restores
`content`. The benchmark now sends the native equivalent (`think:false`), so its
numbers describe the requests LiTT actually makes.

## Capability (3 repeats, temperature 0)

| model | instruction | tool call | reasoning | instr ms | tool ms |
| --- | --- | --- | --- | --- | --- |
| litt-hermes:64k | 100% | 100% (native) | 100% | 592 | 3069 |
| litt-opencode:8k | 100% | 100% (native) | 100% | 422 | 1814 |
| litt-builder:8k | 100% | 100% (native) | 100% | 415 | 1805 |
| litt-tools:4k | 100% | 100% (native) | 33% | 114 | 515 |
| litt-hermes-fast:4k | 100% | 100% (native) | 100% | 111 | 537 |
| litt-coder:32k | 100% | 0% | 100% | 119 | 820 |
| litt-coder:16k | 100% | 0% | 100% | 111 | 530 |
| litt-coder:8k | 100% | 0% | 100% | 110 | 524 |

Context: hermes 64k · opencode/builder/tools/coder:8k 8k · coder:16k 16k ·
hermes-fast 4k. VRAM/placement and tok/s from the 05:27 run still apply:
coder builds ~43 tok/s at 100% GPU; builder/opencode ~10-12 tok/s at 57%/43%
CPU/GPU; hermes:64k measured ~3.1 s per tool-selection turn.

Coders score 0% tool use because they are completion builds, not agent builds.
They remain correct for the tool-free fast/chat lane.

## Real isolated missions

Each run is its own git repository (LiTT anchors `project.*` at the git root;
a plain subdirectory of this worktree made the agent write into the worktree
root and run the repo's pnpm suite). Verification is an independent
`node greet.js` / `node --test`, never the model's claim.

### Bounded mission — write one file, run it, report stdout

| model | wall | files | independent run | termination |
| --- | --- | --- | --- | --- |
| litt-hermes-fast:4k | 50 s | greet.js | `hello from litt` exit 0 | complete |
| litt-opencode:8k | 63 s | greet.js | `hello from litt` exit 0 | complete |
| litt-builder:8k | 73 s | greet.js | `hello from litt` exit 0 | complete |
| litt-tools:4k | 78 s | greet.js | `hello from litt` exit 0 | complete |
| litt-hermes:64k | 117–128 s | greet.js | SyntaxError (bare text, no `console.log`) | first run: **complete (false)**; after the deferred-repair guard: fails honestly or repairs |

### Multi-file mission — calc.js + calc.test.js, run the suite

Every model wrote both files and ran the real suite; every model's test failed
(ESM `export` in a CommonJS project, or a test that never imports the module)
and none repaired it within the round budget. The loop reported `failed` with
the real failure, not success. This is the current capability ceiling: a
2-file repair loop is beyond the installed 4k–64k builds.

## Routing conclusion

- Simple tool missions: `litt-tools:4k` is justified — fastest instruction/tool
  probe and a verified end-to-end mission. The existing mission default stands.
- Complex missions: `litt-opencode:8k` stays first in
  `MISSION_STRONG_LOCAL_PREFERENCE` (100% on all probes, fastest verified
  multi-step candidate at equal accuracy to builder).
- `litt-hermes:64k` is capable on probes but was the least reliable executor
  (invalid JS, refusal to create the test file, deferred repair) and is the
  slowest. It stays behind builder in the strong list.
- Fast/chat lane: coder builds lead and remain tool-free. No change.
- Mission completion now cannot report `complete` when the last tool call
  failed and the answer only promises the repair
  (`deferred-repair-is-not-complete.test.ts`).

## Capability ceiling (2026-12-11)

- No installed model repaired a two-file test failure within its round budget.
  Every run ended `failed` with the real failure; none claimed success.
- One default-route run rewrote a file after a failed execution and reported
  `complete` without re-running it. The artifact happened to be correct, but
  runtime success was never proven. `reverify-after-corrective-write.test.ts`
  now requires a fresh successful execution after a corrective write and ends
  `verification_failed` when there is none — artifact correctness is reported
  separately from runtime success.
- `litt-hermes:64k` is the least reliable executor: invalid JS on a one-file
  task, refusal to create a test file, and a deferred repair (now blocked).

Artifact: `.litt/scratch/model-benchmark-2026-12-11T13-41-00-447Z.json`
