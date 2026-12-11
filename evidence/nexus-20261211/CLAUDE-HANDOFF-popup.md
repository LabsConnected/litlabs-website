# Handoff — Node.js console popup (2:35 PM)

Claude: this is the popup/focus regression, separate from the Windows Terminal
settings regression you own. **No Windows Terminal setting was read or
changed by this work.**

## Cause

`litt nexus restart` used `spawn(command, { shell: true, detached: true,
windowsHide: true })`. The detached `cmd.exe` has no console, so its console
child (`node.exe`) received a new visible, maximized console. Timestamp match:
orphan E2E ran 14:35:18, the window appeared at 2:35 PM.

## Fix

- `packages/litt-cli/src/lib/restart-spawn.ts` parses the recorded command line
  and spawns the executable directly. No detached shell.
- `.cmd`/`.bat` targets run through `cmd.exe` **attached** and hidden.
- The orphan test fixture now sets `windowsHide: true`.
- Regression tests: `src/__tests__/restart-spawn.test.ts` (9 tests), including a
  static guard that `commands/nexus.ts` contains no `shell: true`.

## What is not verified

No live restart was re-run after the fix (live process-management testing is
frozen). Verification is unit + full-suite only. If you see another popup,
capture the process's parent chain before closing it.
