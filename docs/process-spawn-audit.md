# Subprocess spawn audit

Regression: a maximized `C:\nvm4w\nodejs\node.exe` console appeared at 2:35 PM
during the NEXUS orphan-restart E2E.

## Root cause

`nexus restart` ran the recorded command with:

```ts
spawn(command, { shell: true, detached: true, windowsHide: true, stdio: "ignore" })
```

libuv starts a detached child with `DETACHED_PROCESS`, so the `cmd.exe` had no
console. When that shell then started `node.exe` (a console application),
Windows allocated a **new visible console** for the grandchild — titled with
the executable path and shown maximized. `windowsHide` applies to the shell,
not to the console its grandchild allocates.

The E2E fixture launcher also detached a node child without `windowsHide`
(second, smaller contributor).

## The rule

Background work:

1. Spawn the executable **directly** — never `shell: true` for a detached child.
2. `windowsHide: true` and `stdio: "ignore"` on every background spawn.
3. `.cmd` / `.bat` shims are the only shell case. They run **attached**
   (`detached: false`) so they inherit the CLI console instead of allocating a
   new one, still with `windowsHide: true`.
4. Interactive launches (a terminal window, a desktop app) may be visible on
   purpose; they must never be reused for background work.

## Audited paths

| Path | Spawn | Verdict |
| --- | --- | --- |
| `commands/nexus.ts` restart | was detached shell | **fixed** — direct spawn; `.cmd` shims attached+hidden |
| `lib/restart-spawn.ts` | new planner | direct, `shell:false`, `detached:true`, `windowsHide:true` |
| `commands/nexus.ts` `ollama serve` | direct, detached, hidden | safe |
| `lib/exec-async.ts` | direct, `windowsHide:true` | safe |
| `lib/utils.ts` `exec` | `spawnSync`, `windowsHide:true` | safe |
| `lib/services/registry.ts`, `manager.ts` | direct, detached, hidden, `shell:false` | safe |
| `lib/mcp/client.ts` | direct, hidden, `shell:false` | safe |
| `lib/browser/cdp.ts` | direct, hidden, stdio pipes | safe |
| `lib/device-bridge.ts` | direct, hidden | safe |
| `lib/clipboard.ts` | `execFile`, hidden | safe |
| `commands/desktop.ts` | `windowsHide:false` | **intentional** — launches the GUI app |
| `lib/window-launcher.ts` PowerShell fallback | `windowsHide:false` | **intentional** — the user asked for a terminal window |
| `lib/auth/browser-launcher.ts` | detached, no hide | Linux/macOS/Termux only; no Windows console |
| Test fixtures | mixed | fixture launcher now sets `windowsHide:true` |

## Regression protection

`src/__tests__/restart-spawn.test.ts`:

- parses Windows command lines (quoted paths, empty args, backslash-quote rule);
- asserts normal restarts are direct, detached and hidden;
- asserts `.cmd` shims are attached and hidden — never a detached shell;
- asserts `commands/nexus.ts` contains no `shell: true` at all.

No live stop/restart test was run after this change, per the freeze on live
process-management testing. The fix is verified by unit tests and full-suite
typecheck, not by re-triggering a restart.
