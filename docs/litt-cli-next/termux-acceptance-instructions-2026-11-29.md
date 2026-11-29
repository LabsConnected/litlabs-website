# Physical Termux acceptance — CLI unification branch (2026-11-29)

For Devin, on a physical Android device via Termux. This is the one
qualification gap this continuation could not close itself — no
Android device was available in that environment.

Branch: `fix/cli-unification-20261129` on `LabsConnected/litlabs-website`.
Commit range to verify: `e307af3a6..24291885b` (12 commits — see
`docs/litt-cli-next/continuation-handoff-2026-11-29.md` for the full
list and what each one changed).

## 0. Setup

```sh
cd ~/litt-canonical   # or wherever your Termux checkout lives
git fetch origin fix/cli-unification-20261129
git checkout fix/cli-unification-20261129
git log -1 --oneline   # expect 24291885b

cd packages/litt-models && pnpm build
cd ../litt-agent-core && pnpm build && pnpm test   # expect 1082/1082
cd ../litt-cli && pnpm exec tsc --noEmit && pnpm exec vitest run   # expect 3383 passed, 6 skipped, 0 failed
pnpm build
```

Do NOT relink the global `litt` command until the checks above pass.

## 1. Semantic-event parity (item 7 — the core ask)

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
  the same way (built-in default `litt-builder:8k` when nothing else
  is configured, "Ollama" as provider only when a real endpoint
  answers — not just because the model string says `ollama:`).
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

## 2. Cancellation / orphan-process check (item 6, Android-specific)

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

Then start a real multi-tool-call `ask` (something that triggers
`project.status` + `project.search`, e.g. "what's the project status
and does it use TypeScript") and kill the Termux session (swipe away
the app / lock the device / background it per Android's actual
lifecycle, not just Ctrl+C) mid-run. Reopen and check:
- `ps aux` shows no orphaned child process from the killed run.
- A fresh `litt ask` still works normally afterward (no stuck lock
  file, no corrupted `~/.litt/*` state).

## 3. Android service termination

If LiTT runs anything as a background/foreground Android service
(check whatever the Termux-specific launcher wires up — this
continuation did not touch that layer and doesn't know its exact
shape), force-stop that service from Android's app settings and
confirm:
- No zombie Ollama-reachability probe left polling.
- The next `litt` launch recovers cleanly (same check as above).

## 4. 30-minute mixed-workload stability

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

## 5. Report back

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

Until this file (or its results doc) reports back, the branch's final
verdict stays "not FULLY VERIFIED" per this continuation's own handoff
— that's expected, not a regression; it's the one gap core CLI repair
work on Windows genuinely cannot close by itself.
