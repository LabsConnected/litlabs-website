# LiTT CLI release candidate — 2026-12-05

HEAD `4a8d52306` on `fix/litt-cli-lifecycle-20261205`; dist built from that SHA
(`build-meta.sourceSha 4a8d5230…`, builtAt `2026-12-05T06:34:26.800Z`).
Nothing installed, merged or pushed: PR #1210 still points at `abd8bbae`.

## What changed since the last verification

Candidates for the fabricated-result class were found and closed in the
existing execution-evidence guard rather than in a new subsystem:

1. **Detection** — `detectExecRequest` only recognised "run a command". A
   directly named program ("run `node --version`") now counts, and `ask`
   routes it to the agent lane instead of the zero-tool chat lane.
2. **Answer-level evidence** — the gate keyed on the request only. Final
   answers are now checked for observed-result claims (exit codes, stdout,
   versions, "tests pass"), and verification questions ("do the tests pass?")
   require an exit code even when the model honestly says it did not run them.
3. **Direct ops** — argv was built from prose ("node --version in the project
   and report…" executed `node` with the instruction as arguments and exited
   0). Delimited commands are now taken verbatim; undelimited prose is refused
   and left to the gated agent.
4. **Sequential steps** — a fully-specified clause ("run `node calc.js`") now
   executes deterministically through the gateway instead of asking the model
   to re-emit a tool call it kept answering with JSON prose.
5. **Gate scoping** — gates classify the step instruction, not the injected
   prior-step history (step 3 "tell me what it printed" was re-matched as a
   mutation because step 1 said "create …").
6. **Spiral handling** — a repeated failing side-call (`project.log` outside a
   git repo) no longer hard-stops a run whose requested write already landed;
   it still fails when execution or verification was required and never
   happened.

Regression coverage added in `exec-request-gate.test.ts` (16 cases):
fabricated version, claimed test success, nonzero exit still counting as
evidence, partial completion, cancellation, timeout, dead-end spirals with and
without required execution. Direct-op and ask-routing cases were extended.

## Verification (all measured on this candidate)

| Suite | Result |
|---|---|
| `@litt/agent-core` | **1204 passed / 0 failed** (333 suites) |
| `@litlabs1/litt-cli` (full) | **3628 passed / 6 skipped / 0 failed** (203 files) |
| E2E missions, Windows | **10 / 10** |
| E2E missions, Android (Termux) | **10 / 10** |

The CLI suite failed once (1 test of 3634) mid-session and did not reproduce in
three subsequent full runs, including the captured final run. It was not
identified before it stopped reproducing; treat the suite as green but not
proven flake-free.

### E2E scenarios (`e2e-windows.jsonl`, `e2e-android.jsonl`)

1 conversation — 7.4 s / 9.7 s, correct `391`
2 repository inspection — real `project.status`/list output
3 file creation — exact content on disk
4 file modification — replacement applied, rest preserved
5 command execution — `project.run`, exit 0, real runtime string (v22.22.3 /
  v24.18.0 on Termux)
6 test execution — `project.test`, exit code observed
7 multi-step coding — write + run, real stdout `5`, 1.7 s
8 cancellation + recovery — SIGTERM during a live model turn, process gone,
  next run completes
9 failed-task reporting — `node does-not-exist.js`, exit 1 reported truthfully
10 local inference — phone-local `litt-oc-phone:1.7b-4k` on Android; PC
  `litt-coder:16k` on Windows

### Latency / resources (`measure-windows.json`, `litt-coder:16k`)

| Run | Wall | Model | Rounds | Peak RSS |
|---|---|---|---|---|
| cold turn (model unloaded) | 8 447 ms | 6 083 ms | 1 | 72 MB |
| warm turn 1 | 1 859 ms | 164 ms | 1 | 72 MB |
| warm turn 2 | 1 995 ms | 158 ms | 1 | 65 MB |
| warm turn 3 | 1 822 ms | 158 ms | 1 | 71 MB |
| direct exec (no model call) | 2 756 ms | 272 ms (tool) | 1 | 69 MB |
| repository inspection | 15 192 ms | 13 292 ms | 3 | 74 MB |

Warm latency is dominated by process start + module load (~1.7 s); the model
turn itself is ~160 ms. Cold cost is the Ollama load (~6 s). Peak RSS 65–74 MB.
No `litt` child processes survived any run (checked after the inspection run).

Context usage: the local lane reports `usage.total_tokens = 0`, so context
consumption could not be measured from the CLI's own telemetry. This is a
reporting gap, not a claim of efficiency.

## Reconciliation

`origin/main` moved to `a21bd9b02` during this work. Read-only
`git merge-tree --write-tree HEAD origin/main` exits 0; the two sides share
**zero files** (main touches `src/` studio code, this branch touches
`packages/`). 9 commits ahead of merge base `a278fb257`; no merges performed.

## Step-by-step latency elimination

- Direct ops remove model calls entirely for fully-specified requests
  (command execution, file write, file replace, git state, test/build/check).
- Fully-specified clauses inside a compound request take the same path
  (multi-step scenario: 33 s/failed → 1.7 s/complete).
- No speculative warm-up or residency change was added; the earlier
  `keep_alive` attempt measured no effect and stays reverted.

## Remaining blockers before release

1. Nothing is installed: both devices still run `abd8bbae`. Installing the
   candidate requires explicit approval.
2. PR #1210 is not updated — the 9 local commits (including this candidate)
   are unpushed. Ready as a PR body (below); publishing needs approval.
3. Free-form multi-step requests remain model-dependent: "create calc.js that
   prints the sum of 2 and 3" (no literal content) had the model place the file
   in `src/calc.js`, which the artifact gate correctly rejected. Literal
   instructions are deterministic; descriptive ones are not.
4. Local-lane token usage is not reported (see above).
5. One unidentified intermittent CLI test failure (see suite table).

## PR #1210 body (ready to paste)

### Summary
- Restore the LiTT Tree identity and unify the cockpit surface; right/middle
  click paste, multi-line clipboard, Ctrl+Shift+V, truthful served-model tags.
- Require tool evidence before any execution claim: broadened execution
  detection, answer-level claim checks, verification questions gated on exit
  codes, prose-proof direct commands, deterministic fully-specified steps.
- Honest completion and bounded cancellation retained; sequential steps report
  partial progress instead of a silent stop.

### Verification
- agent-core 1204/1204; litt-cli 3628/3628 (6 skipped); E2E 10/10 on Windows
  and Android; cold 8.4 s / warm ~1.8 s, 65–74 MB RSS.
- Reconciliation vs `origin/main` `a21bd9b02`: no overlapping files, clean
  merge preview.
