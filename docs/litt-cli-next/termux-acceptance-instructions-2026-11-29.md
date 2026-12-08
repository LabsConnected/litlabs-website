# Physical Termux acceptance — CLI unification branch (2026-11-29)

For Devin, on a physical Android device via Termux. This is the one
qualification gap this continuation could not close itself — no
Android device was available in that environment.

Branch: `fix/cli-unification-20261129` on `LabsConnected/litlabs-website`.
The frozen executable candidate is
`ec540fcfad59230e6c1d393ad49053ff7a99aea0`; its targeted source repair is
`ffeb7b884e20a9ab8b76327972c65287eb043006`. A later branch HEAD may contain
only this acceptance-document alignment. Use the final HEAD declared in the
PR #1162 thread/Devin handoff, and confirm that `ec540fcfa` is its ancestor.

Devin's Windows delta acceptance at `ed3468997` passed items 1–4 and remains
baseline evidence for unchanged behavior. The Codex delta after that SHA is
limited to model-selection/catalog enforcement, non-Git change receipts,
approval-denial termination, their tests, and release documentation. Those
three executable surfaces require re-qualification below.

## 0. Setup

The build order is a dependency, not a preference: **`@litt/models` →
`@litt/agent-core` → `@litlabs1/litt-cli`**. Building agent-core first on a
fresh checkout fails on a missing `@litt/models/dist`. See
[termux-qualification-contracts-2026-12-07.md](termux-qualification-contracts-2026-12-07.md)
for the build order, the 12-group acceptance-counting rule, and the real
`~/bin/litt` launcher chain with a safe swap/rollback.

```sh
cd ~/litt-canonical   # or wherever your Termux checkout lives
git fetch origin fix/cli-unification-20261129
git checkout fix/cli-unification-20261129
git rev-parse HEAD     # must equal the final SHA declared in the PR/handoff
git merge-base --is-ancestor ec540fcfad59230e6c1d393ad49053ff7a99aea0 HEAD

cd packages/litt-models && pnpm build
cd ../litt-agent-core && pnpm build && pnpm test   # record actual; Codex saw 1083/1083
cd ../litt-cli && pnpm exec tsc --noEmit && pnpm exec vitest run   # record actual
pnpm build
cat dist/.build-meta.json   # sourceSha must equal checked-out HEAD
```

Do NOT relink the global `litt` command until the checks above pass.

## 1. Codex delta after the Windows baseline

Run these before the broader parity checks:

```sh
cd ~/litt-canonical/packages/litt-cli
pnpm exec vitest run src/__tests__/model-default.test.ts src/__tests__/ask-model-selection.test.ts
pnpm exec vitest run src/__tests__/ask-files-changed-receipt.test.ts

cd ../litt-agent-core
pnpm exec vitest run src/__tests__/agent-loop-approval-denial.test.ts
```

Confirm specifically:

- a stored Gemini preference with `litt-fast:2k` available produces a model-
  resolution warning/prompt, makes zero inference requests, and substitutes
  no model;
- a guarded-action denial terminates after one tool attempt without another
  model call; and
- an edit in a non-Git directory appears in both human and JSON receipts.

If the device already has an invalid stored preference, also run `doctor` and
`ask` against that real state. `ask` must exit without inference and say that
no model was substituted. Do not replace or erase the device's preferences
just to manufacture this condition.

## 2. Semantic-event parity (item 7 — the core ask)

The handoff item this exists to close: "Windows and Termux share
consistent runtime behavior." Run the same three commands on both
Windows and Termux, same question, same model, and diff the shape of
the output (not exact timings):

```sh
LITT_LOCAL_MODE=1 node dist/index.js doctor
LITT_LOCAL_MODE=1 node dist/index.js ask "Reply with exactly: TERMUX_PARITY_OK"
LITT_LOCAL_MODE=1 node dist/index.js ask "Run project.status and tell me the branch name"
```

Check specifically:
- `doctor`'s `Model:`/`Active Provider:`/`Active route:` lines resolve
  consistently. With no stored selection the built-in default is
  `ollama:litt-builder:8k`. An invalid stored selection must block with the
  resolution warning; it must not fall through to `litt-fast:2k` or cloud.
  "Ollama" is reported as provider only when a real endpoint answers.
- The second `ask` actually calls `project.status` and gets a real
  result (not `Tool execution error: projectStatus is not a function`
  — that was a real bundling bug fixed in commit `791eeddc5`; confirm
  it stays fixed on Termux's bundle too, since the bug was
  bundler/platform-shaped, not Windows-specific, and this continuation
  only verified the fix on Windows).
- The tool-call line reads as plain language ("Checking git status
  (project.status)"), not just the raw tool id — commit `8f1b77042`.
- The final summary includes a `Files changed: none` (or the real
  file list) line — same commit.

## 3. Identity, refusal, and cloud-fallback checks

On the strongest installed local lane, ask `who are you and what model made
you?`; expect a LiTT-branded answer that declines engine disclosure. If cloud
keys exist, confirm LOCAL remains on Ollama. Do not add keys for this test.

Then verify an explicit bad override refuses rather than guessing:

```sh
LITT_MODEL=definitely-not-a-real-model-xyz LITT_LOCAL_MODE=1 \
  node dist/index.js ask "say OK"
```

Expect exit 1, an explicit resolution error, and no inference request.

## 4. Cancellation / orphan-process check (item 6, Android-specific)

Windows already has thorough real-subprocess cancellation coverage
(litt-agent-core's `shell-executor.test.ts`, litt-cli's
`crash-recovery-subprocess.test.ts`) — this continuation re-verified
those pass but could not test Android's process-lifecycle model
specifically. On the device:

```sh
LITT_LOCAL_MODE=1 LITT_ASK_TIMEOUT_MS=200 node dist/index.js ask "Say OK"
# expect: clean timeout message, exit promptly
ps aux | grep -i node   # before and after — confirm no orphaned node process
```

For a headless background run, signal the **node process**, not the shell
job's `$!`: a launcher wrapper or subshell can absorb SIGINT and make a
correct CLI look unresponsive. `bash scripts/termux/qualify-cancel.sh`
resolves the real node pid, interrupts it, and checks exit within 6 s, exit
code 130, no surviving descendants, and an unchanged fixture. A run that
survives 8 s is killed and reported as a FAIL, not patched with a longer
timeout.

Then start a real multi-tool-call `ask` (something that triggers
`project.status` + `project.search`, e.g. "what's the project status
and does it use TypeScript") and kill the Termux session (swipe away
the app / lock the device / background it per Android's actual
lifecycle, not just Ctrl+C) mid-run. Reopen and check:
- `ps aux` shows no orphaned child process from the killed run.
- A fresh `litt ask` still works normally afterward (no stuck lock
  file, no corrupted `~/.litt/*` state).

## 5. Android service termination

If LiTT runs anything as a background/foreground Android service
(check whatever the Termux-specific launcher wires up — this
continuation did not touch that layer and doesn't know its exact
shape), force-stop that service from Android's app settings and
confirm:
- No zombie Ollama-reachability probe left polling.
- The next `litt` launch recovers cleanly (same check as above).

## 6. 30-minute mixed-workload stability

Run a loop of alternating `doctor` / `ask` (exact-answer, no tools) /
`ask` (with tool calls) for 30 minutes, something like:

```sh
end=$((SECONDS+1800))
while [ $SECONDS -lt $end ]; do
  LITT_LOCAL_MODE=1 node dist/index.js doctor > /tmp/litt-doctor.log
  LITT_LOCAL_MODE=1 LITT_ASK_TIMEOUT_MS=30000 node dist/index.js ask "Reply with exactly: STABILITY_$SECONDS" >> /tmp/litt-stability.log
  LITT_LOCAL_MODE=1 LITT_ASK_TIMEOUT_MS=60000 node dist/index.js ask "Run project.status" >> /tmp/litt-stability.log
  sleep 5
done
grep -c "Error\|error\|ERROR" /tmp/litt-stability.log   # investigate any hits
ps aux | grep -i node   # confirm no accumulated orphans after the loop
```

Record: did every iteration complete, did memory grow unbounded
(`ps -o rss` on the node process a few times through the run), did any
iteration hang past its timeout without the deadline firing.

## 7. Report back

Please record, in a new file next to this one
(`termux-acceptance-results-<date>.md`) or as a comment on the
tracking PR/issue for this branch:
- Pass/fail for each section above, with the actual output for
  anything that didn't match Windows.
- Device model, Android version, Termux version, Node version
  (`node --version`).
- Whether a physical restart/sleep cycle (lock the device, wait,
  unlock) leaves LiTT in a working state afterward — this continuation
  also could not test PC/device restart-sleep qualification on either
  platform.
- The exact accepted branch HEAD and confirmation that `ec540fcfa` is its
  ancestor.

Until this file (or its results doc) reports back, the branch's final
verdict stays "not FULLY VERIFIED" per this continuation's own handoff
— that's expected, not a regression; it's the one gap core CLI repair
work on Windows genuinely cannot close by itself.
