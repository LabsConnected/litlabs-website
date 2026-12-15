# LiTT — Final Runtime Stabilization and Qualification (2026-12-08)

Supersedes the FAIL entries in `docs/litt-interactive-qualification-2026-12-08.md`
(typing during inference, single-file completion, model-lane reliability,
unmeasured performance). Everything below is measured on this machine, with the
command that produced it named next to the number.

**Verdict: WINDOWS = PASS with listed limitations. ANDROID = BLOCKED (device
thermal guard). Full completion is NOT claimed.**

Repo `C:\LiTT\Canonical-2026`, branch `agent/cli-qualification-record-20261207`,
base commit `72263d728`. Working-tree snapshot taken before any edit:
`git stash create` → commit `7a42b903a` (+ `C:\LiTT\Diagnostics\preserve-20261208\`).

Target for this phase was **≥ 9/10 successful model-driven repetitions with the
installed models**. Result: **10/10** on `litt-builder:8k`, every run verified by
executing the produced file (§3). No model was downloaded, no paid endpoint used.

---

## 1. P0 — model execution reliability (what was broken, what changed)

### 1a. Earlier defects (fixed and still in place)

| # | Defect (measured) | Fix | Proof |
|---|---|---|---|
| 1 | Composer was locked during inference: typed text never rendered, Enter was dropped with "Submit ignored", Esc discarded the draft | Composer accepts input while a run is active; Enter queues; the hint shows `N queued · Esc to stop`; Esc stops the run and restores the queued text; queued text auto-sends when the run settles | PTY probe 8/8 (`packages/litt-cli/scripts/qualify-typing.mjs`, `C:\LiTT\Diagnostics\typing-probe3.log`) |
| 2 | A landed single-file write followed by stalled rounds returned `verification_failed` and exited 1 | Deterministic postcondition in both stagnation stops: mutation + requested artifacts present + no execution/verification demanded ⇒ `complete`; otherwise unchanged | `agent-loop-stagnation.test.ts` cases 2–3 |
| 3 | A fatal "no package.json" check taken on the model's own initiative failed work that was already proven | Same postcondition evaluated before the fatal-config stop returns | `agent-loop-stagnation.test.ts` case 4 |
| 4 | **False COMPLETE:** `.mjs`/`.cjs`/`.mts`/`.cts` were in no artifact or mutation pattern, so ESM creation requests ran no completion gate — 4 of 10 live runs reported `complete`/exit 0 with no file | One `ARTIFACT_EXT` list feeds `ARTIFACT_FILENAME_RE`, `ARTIFACT_PATH_TOKEN_RE` and `MUTATION_REQUEST_RES` | `mission-pipeline-p0.test.ts` (detection), `agent-loop-stagnation.test.ts` case 5 (loop) |
| 5 | Direct planner turned "Create hello.mjs that prints X with console.log" into a 0-byte file **named after the rest of the sentence** and reported complete | A captured path containing whitespace is refused; the model lane resolves the target | `direct-ops.test.ts` |
| 6 | Direct planner wrote the PROSE of "create x.mjs that prints <expression>" into the file | A `that/which prints\|outputs\|logs` target that the literal planner declined is refused outright | `direct-ops.test.ts` |
| 7 | Model transitions were invisible to machine surfaces | `run.result` carries `modelRequested` and `modelTransition` (e.g. `litt-coder:8k -> litt-coder:16k`) | live `ask --json` |
| 8 | `ask --session --json` never persisted the turn (the structured branch returned before the save) | Session persistence moved above every output branch | `session-persistence-status.test.ts`, `session-persistence.test.tsx` |

### 1b. P0 hardening added in this phase

| # | Brief requirement | Implementation | Proof |
|---|---|---|---|
| 9 | Enforce authorized file targets before dispatch; reject `.litt/`, `dist.js` and unrelated paths | `checkFileTargetAuthorization` extracts the paths the REQUEST names (`ARTIFACT_PATH_TOKEN_RE`) and, for a file that does not exist yet, refuses any target that is not one of them. A `.litt/…` write is refused with an explicit reason unless the request itself names a `.litt/` path. Basename match is accepted (`src/x.mjs` ≡ `x.mjs`), so a correct file in a subdirectory is not blocked. | `file-target-authorization.test.ts` (named-target containment, unrequested creation still allowed) |
| 10 | Prevent filenames from being interpreted as tool names | When an unknown tool id looks like a path (`/`, `\`, or a file extension), the correction prompt says **"`X` is a FILE PATH, not a tool name"** and gives the exact `project.write_file` call, instead of a generic "unknown tool" that the model repeated. Still bounded by `MAX_UNKNOWN_TOOL_RETRIES`, still never substituted. | `agent-loop-stagnation.test.ts` (filename-as-tool recovery) |
| 11 | Normalize recoverable malformed arguments safely | Arguments serialized as a JSON *string* (`{"inputs":"{\"path\":…}"}`) are parsed pre-dispatch instead of dropped (the old code emptied them and pre-dispatch validation failed for no recoverable reason). Unparseable input is left untouched for validation to reject — never guessed. | `agent-loop-stagnation.test.ts` (JSON-string args) |
| 12 | Display actual rerouting decisions within the session | `noteServedModel()` in the cockpit controller adds a `MODEL` activity line — "Model rerouted: requested X, served Y …" — once per distinct requested→served pair, on the chat lane and the read/synthesis lane | `controller.ts` (§6), live cockpit |
| 13 | Honest failure reporting; never substitute success | Every gate above refuses or reports; nothing maps a failed call to `complete`. Reps 1–10 and the earlier failing runs all show `termination` matching reality. | §3 |

Bounded correction: unknown-tool retries, repeated-failure bounds and stagnation
rounds are unchanged; the new messages give those bounds something actionable to
correct with. Rep 3 below used exactly that path (5 rounds, then success).

## 2. Interactive terminal — live PTY results (Windows, ConPTY)

`node packages/litt-cli/scripts/qualify-typing.mjs` → **8/8 PASS** (rerun after
the phase-2 edits; log `C:\LiTT\Diagnostics\typing-probe3.log`)

| Check | Result |
|---|---|
| A1 inference active | PASS — busy frame |
| A2 typing during inference rendered | PASS — `draft-xyz` appears in the post-keystroke delta |
| A3 Enter during inference queues | PASS — composer hint `1 queued · Esc to stop` |
| A4 Esc stops the run | PASS — status `Cancelled`, no busy frame |
| A5 queued draft survives interruption | PASS — frame shows `› draft-xyz▌`, nothing auto-sent |
| B1 first run active | PASS |
| B2 second message queued mid-run | PASS |
| B3 queued turn runs after the first settles | PASS — queued prompt sent, answered `8` |

Carried over and unchanged (earlier evidence, still valid): native scrolling
(no alt screen / no mouse capture unless `LITT_ALT_SCREEN=1`), multiline paste
into the composer, resize 120×30 → 60×18 → 120×30 with the process alive,
Markdown code block rendering, Esc cancel < 7 s, `/resume` restoring a prior
turn, session persistence turn 1 → turn 2.

Human gestures (mouse selection, OS copy/paste) remain **not machine-verified**;
mode-level proof only.

## 3. Acceptance repetitions

Command: `LITT_REP_MODE=model LITT_REP_MODEL=litt-builder:8k LITT_REPS=10 node packages/litt-cli/scripts/qualify-repetitions.mjs`

Each repetition runs in a fresh directory and PASSES only when **all four** hold:
exit 0, `termination:"complete"`, the named file exists, and *executing it*
prints `2N` (the check is the artifact's behaviour, never the model's summary).

| Suite | Result | Evidence |
|---|---|---|
| Deterministic lane (create → write → run → verify by executing) | **10/10 PASS**, median 5 ms | `C:\LiTT\Diagnostics\acceptance-repetitions-20261208.json` |
| Model lane, `litt-builder:8k` | **10/10 PASS**, median 47.7 s, rounds `2,2,5,2,2,2,2,2,2,2` | `C:\LiTT\Diagnostics\acceptance-repetitions-20261208-model.json`, `reps-builder8k.log` |

Every repetition wrote exactly `repN.mjs` — no `.litt/…` file, no `dist.js`, no
file named after the rest of the sentence. That is the named-target containment
(§1b #9) and the filename-as-tool correction (#10) taking effect: those were the
dominant failure modes of the earlier runs.

Model screening for this phase, 2 reps each, same task, all **2/2**:
`litt-builder:8k`, `litt-opencode:8k`, `litt-hermes-fast:4k`, `litt-hermes:64k`.
Weaker on this composite task: `litt-coder:8k` **3/10**, `litt-coder:16k`
**1–2/10** — every one of those failures honest (`termination:"failed"`,
exit 1). Model choice, not product behaviour, decides that lane; the harness and
the doc record both numbers rather than the best one.

## 4. Performance (measured, `packages/litt-cli/scripts/qualify-perf.mjs`)

| Metric | Value | Note |
|---|---|---|
| Idle CPU | **2.50 %** of one core | 15 s window, OS-reported CPU seconds of the cockpit process |
| Idle render rate | **5.47 writes/s** | blink + status clock |
| Keyboard latency | **44.3 ms avg / 49 ms max** (12/12) | keystroke → PTY byte carrying it |
| Streaming render rate | **5.40 writes/s**, 38 106 chars in 10 s | window opens only after the busy frame |

Idle rendering is not polled away: the interval is the existing blink/clock
tick, so typing latency is unchanged (the composer re-renders on its own input
path, not on the idle tick).

Model benchmarks from `C:\LiTT\Diagnostics\model-qualification-20261208.json`
(all 7 installed models, identical prompt, `ollama stop` between models):

| Model | TTFT | Total | tok/s | VRAM | RSS | GPU |
|---|---|---|---|---|---|---|
| builder:8k | 5 089 ms | 10.3 s | 10.6 | 2 015 MiB | 2 419 MiB | 43 % |
| coder:16k | 2 604 ms | 4.3 s | 41.3 | 1 815 MiB | 659 MiB | 100 % |
| coder:8k | 2 575 ms | 4.2 s | 42.3 | 1 759 MiB | 671 MiB | 100 % |
| hermes-fast:4k | 2 700 ms | 3.5 s | 40.8 | 1 997 MiB | 659 MiB | 100 % |
| hermes:64k | 6 639 ms | 12.9 s | 8.8 | 1 947 MiB | 7 222 MiB | 17 % |
| opencode:8k | 5 132 ms | 10.2 s | 10.9 | 2 015 MiB | 2 420 MiB | 43 % |
| tools:4k | 2 645 ms | 4.9 s | 40.8 | 1 997 MiB | 659 MiB | 100 % (0 visible content before the fix — see §5) |

Routing: `/api/ps` shows the real GPU split per model; `ask --json` always
reports `provider:"ollama"` with the served tag, under default settings and
under `LITT_LOCAL_ONLY=1`. Five API keys are present and none were used.

## 5. `litt-tools:4k` — root cause (P1)

Diagnosed directly against the daemon, not by reading templates:

```
curl /v1/chat/completions  model=litt-tools:4k, max_tokens=96          → content:""   reasoning:"…"  finish_reason:"length"
curl /v1/chat/completions  model=litt-tools:4k, reasoning_effort:"none" → content:"…"  reasoning:""   finish_reason:"stop"
```

`litt-tools:4k` is a thinking model: without `reasoning_effort` the whole token
budget is spent in `message.reasoning` and `message.content` stays empty. LiTT
already sends `reasoning_effort:"none"` by default, which restores visible
content; the browsable chat lane therefore showed nothing only when the request
was capped before the model left the reasoning phase, or when a daemon ignores
the field.

Fix (defensive, no template change, no model download): `model-provider.ts`
buffers `delta.reasoning` / `delta.reasoning_content` and, when the visible
channel is empty after the stream ends, surfaces the reasoning as content once.
Nothing is invented, and the emptiness is no longer reported as a silent
failure. Second cause in the agent lanes: a 4k window always exceeded the
context estimate and was rerouted away before it could answer — see §6.

## 6. Context reroute — eliminated, and visible when it happens

`estimateAskContextTokens` measured `JSON.stringify(tools.list())` — the full
JSON schemas — while the prompt actually renders the **compact** tool list. The
request therefore looked ~4× larger than it was and every agent turn on a
`*:8k` model demanded 16 384 tokens, so the runtime served `litt-coder:16k`.

`buildToolList` is now exported from `litt-agent-core` and used for the
estimate. Live `ask --json` after the change:

```
modelRequested: "litt-coder:8k"   model: "litt-coder:8k"
modelTransition: null             contextWindow: 8192
```

No reroute, and the 8k model is genuinely served. When a transition *does*
happen it is no longer silent: `run.result.modelTransition` carries it, the
footer shows the served tag, and the cockpit now prints an in-session `MODEL`
activity line ("Model rerouted: requested X, served Y — …"), once per distinct
pair (§1b #12).

## 7. Checks run (final state of the tree)

| Command | Result |
|---|---|
| `packages/litt-agent-core` `tsc --noEmit` | exit 0 |
| `packages/litt-cli` `tsc --noEmit` | exit 0 |
| `packages/litt-agent-core` `pnpm build` | exit 0 |
| `packages/litt-cli` `pnpm build` | exit 0 |
| `litt-agent-core` full suite (`node --test --import tsx src/__tests__/*.test.ts`) | **1288 / 1288 pass**, 0 fail (`C:\LiTT\Diagnostics\core-suite-final.log`) |
| `litt-cli` full suite (`npx vitest run`) | **3891 pass, 6 skipped, 0 fail** (220 files passed, 4 skipped; 152.6 s) (`C:\LiTT\Diagnostics\cli-suite-final.log`) |
| `qualify-typing.mjs` | 8/8 |
| `qualify-repetitions.mjs` (deterministic) | 10/10 |
| `qualify-repetitions.mjs` (model, builder:8k) | 10/10 |

The suites and the repetition runs use the same source tree; `dist/index.js`
was rebuilt from it after the last edit before the final repetition runs.

## 8. Remaining blockers and limitations (not fixed)

1. **Android `litt` cockpit — BLOCKED.** The device-side thermal guard terminated
   the workload at battery 44.0 °C against a 40 °C limit. The guard lives on the
   phone, not in this repo, and was **not** bypassed or disabled. Recovery:
   leave the phone idle/unplugged until the battery sensor reads ≤ 40 °C, then
   rerun `litt`; `litt-health` reports the sensor parity lines. PC inference over
   the Tailscale path is proven independently (Termux curl → `100.107.123.73:11434`
   returned `PHONE-OK` / `litt-coder:8k` in 364 ms, and `/api/tags` recovered
   immediately after a dead port timed out).
2. **Human gesture verification** (mouse selection, OS-level copy/paste inside
   Windows Terminal) cannot be automated with PTY tools; only the mode-level
   proof (no alt screen, no mouse capture, bracketed paste on) is recorded.
3. **Model-lane reliability is model-bound.** 10/10 on `litt-builder:8k` meets
   the phase target, but `litt-coder:8k` scores 3/10 and `litt-coder:16k` 1–2/10
   on the same task. Reporting is truthful in every case; the default model
   choice for coding work is a policy decision this phase did not take.
4. `litt-tools:4k` still answers only through the reasoning-channel fallback or
   `reasoning_effort:"none"`; a caller that caps it mid-reasoning sees an empty
   answer that LiTT now surfaces rather than hides.
5. The 4k-context models remain unsuitable for agent lanes (tool list + task
   exceed 4 096 tokens); they are not silently promoted any more, they simply
   cannot answer.

## 9. Rollback

The pre-change worktree is preserved; nothing was pushed.

```bash
# 1. Restore the exact pre-change worktree (uncommitted edits included)
cd /c/LiTT/Canonical-2026
git stash apply 7a42b903a9928a6c2d333b3fb2ad70ce13644408   # snapshot commit
# or: git apply C:/LiTT/Diagnostics/preserve-20261208/worktree.patch
```

Per-fix revert (each is independent, no `git checkout` of unrelated files):

| Fix | File(s) | Reverse |
|---|---|---|
| Live input + queue | `packages/litt-cli/src/ink/shell/composer.tsx`, `src/ink/app.tsx`, `src/ink/shell/shell.tsx` | snapshot commit |
| Deterministic completion | `packages/litt-agent-core/src/agent-loop.ts` (3 blocks) | snapshot commit |
| `.mjs` gate coverage | `agent-loop.ts` (`ARTIFACT_EXT`) | snapshot commit |
| Named-target containment | `agent-loop.ts` (`checkFileTargetAuthorization`) | snapshot commit |
| Filename-as-tool / JSON-string args | `agent-loop.ts` (`parseToolJson`, `normalizeToolCallArgs`, unknown-tool branch) | snapshot commit |
| Reasoning fallback | `packages/litt-cli/src/lib/model-provider.ts` | snapshot commit |
| Reroute elimination | `agent-loop.ts` (`buildToolList` export), `src/index.ts`, `src/commands/ask.ts` | snapshot commit |
| In-session transition line | `packages/litt-cli/src/ink/controller.ts` | snapshot commit |
| Direct-planner refusals | `packages/litt-cli/src/lib/direct-ops.ts` | snapshot commit |
| Structured-output session persistence | `packages/litt-cli/src/commands/ask.ts` | snapshot commit |

Rebuild after any revert:

```bash
cd /c/LiTT/Canonical-2026/packages/litt-agent-core && pnpm build
cd ../litt-cli && pnpm build
```

Escape hatches that remain from earlier work: `LITT_ALT_SCREEN=1` restores the
alt-screen/mouse cockpit if native scrolling misbehaves on a terminal;
`LITT_LOCAL_ONLY=1` keeps every request on Ollama; `LITT_MODEL=<tag>` pins the
requested model (a context reroute can still serve the next size up, and now
says so).

Installed runtime `/c/nvm4w/nodejs/litt` was not overwritten; every measurement
above used `packages/litt-cli/dist/index.js`.

## 10. Handoff

- Diagnostic evidence (logs, JSON, PTY captures, patches) is kept in
  `C:\LiTT\Diagnostics\`; this document and `packages/litt-cli/scripts/qualify-*.mjs`
  are the reproducibility layer inside the repo.
- Intended source changes are the 15 modified files under `packages/` plus the
  qualification docs and the four harnesses; everything else in the tree
  (`.devin/`, `artifacts/`, storage docs, `src/retry.ts`, `tui-proof-evidence.txt`)
  is unrelated to this phase and stays unstaged.
- Secrets: the diff was scanned for API keys, bearer tokens, JWTs and
  `password`/`secret` assignments before staging — no match.
- No production deploy, no migration, no paid inference, no new dependency, no
  destructive git operation, no change to LiTT Nexus V5.
