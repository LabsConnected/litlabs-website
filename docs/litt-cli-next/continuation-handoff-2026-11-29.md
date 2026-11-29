# LiTT CLI unification — continuation handoff (2026-11-29)

## Durable checkpoint

- Worktree: `C:\LiTT\Worktrees\cli-unification-20261129`
- Branch: `fix/cli-unification-20261129`
- Base: `e307af3a67b76ddb269a30f8265bb067241b6172`
- Current implementation HEAD before this handoff document: `343ff89e6`
- Canonical `C:\LiTT\Canonical-2026` was inspected but not modified.
- No merge, push, deploy, production promotion, or global relink was performed.
- The two pre-existing uncommitted design documents in
  `C:\LiTT\Worktrees\cli-default-model-20261129` were not modified.

## Completed implementation

### Launcher and build provenance

Commits:

- `926bb5709` — `fix(cli): report authoritative launcher provenance`
- `3c2bd1eeb` — `fix(cli): resolve npm launcher junctions`

Implemented:

- Parses pnpm/npm Windows CMD, PowerShell and POSIX shims.
- Resolves junction-backed targets to the real entry.
- Compares the Node entry actually executing with the package's authoritative
  `dist/index.js` and all file-backed launchers.
- `litt doctor --paths` now reports the authoritative entry, every launcher
  target and a canonical/conflict/unresolved state.
- A shell function that executes another checkout cannot make the process look
  healthy: the executing `argv[1]` differs and the diagnostic fails.

Finding: the apparent nvm4w and pnpm launcher conflict is multiple shim formats,
not multiple package sources. Both global package directories are junctions to
canonical `packages/litt-cli`. The actual stale behavior comes from canonical
`dist/.build-meta.json` recording `82b02064...` while source HEAD is
`e307af3a...`. The global launcher was deliberately not changed from this
feature worktree.

### Shared model default

Commit:

- `343ff89e6` — `fix(cli): share truthful builder model default`

Implemented:

- Mandatory Larry fixture for `routingMode: "fixed"` plus
  `selectedModel: null`.
- `loadModelPrefs()` normalizes that invalid state to `auto/null` and atomically
  re-saves it.
- One resolver now defines precedence:
  1. explicit one-run environment override;
  2. account-synced local cache;
  3. local preference cache;
  4. built-in `ollama:litt-builder:8k`.
- `litt ask`, the TUI's initial state, startup status and doctor consume this
  resolver instead of independently inventing defaults.
- Ask prints the configured default and its source before provider/model truth.
- Startup and TUI header display the default source (`account`, `prefs`,
  `environment`, or `built-in`).
- Explicit selections remain strict; automatic provider switching was not
  enabled.

Important limitation: account-cache reading and precedence are implemented,
but authenticated network synchronization and account writes are not. The
account cache is therefore not yet populated by this branch. Do not describe
account sync as complete.

## Captured verification

Baseline before edits (fresh isolated worktree, after sequential dependency
builds):

- CLI test files: 182 passed, 4 skipped, 0 failed.
- CLI tests: 3,326 passed, 6 skipped, 0 failed.
- Exit: 0; duration: 147.09 seconds.

Earlier Vitest status 1 was recovered and explained:

- One run began before workspace packages were built and failed module
  resolution.
- One later run was interrupted with Ctrl+C after task scope changed.
- No named product regression remained; the clean baseline above passed.

Launcher tranche:

- `launcher-provenance.test.ts`, `path-integrity.test.ts`,
  `p0-stale-build.test.ts`: 28/28 passed.
- CLI typecheck: exit 0.
- CLI build: exit 0; build metadata recorded `926bb570...` at that checkpoint.
- Read-only worktree `doctor --paths` correctly returned exit 1 because global
  launchers still point to canonical main rather than the isolated worktree.
  This is expected and proves conflict detection; it is not a relink failure.

Shared-default tranche after final patch:

- `model-default.test.ts`, `ask-model-selection.test.ts`,
  `header-badge.test.ts`, `p0-startup-status.test.ts`, and
  `provider-registry.test.ts`: 105/105 passed.
- CLI typecheck (`pnpm exec tsc --noEmit`): exit 0.
- Full suite has not been rerun after `343ff89e6`.

The executing-plans `task-done` helper could not append its ledger because the
available Bash process used WSL Git, which cannot interpret this Windows linked
worktree's `.git` metadata. Focused tests were run directly and passed; this was
a local bookkeeping-tool failure, not a product failure.

## Root causes established (do not repeat)

1. Canonical global launchers execute the same canonical package through
   several shims; canonical compiled output is stale.
2. Ask and TUI previously resolved models independently.
3. Ask created a `RuntimeSession` and then constructed a second store, shell,
   executor, tool registry and gateway instead of using the session-owned host.
4. Startup/doctor independently guessed provider/model identity.
5. Local lane preference order can choose weaker models when no exact model is
   requested.
6. PocketOS-qualified mode/session/probe improvements are not all present on
   main; port behavior narrowly with tests, do not cherry-pick the divergent
   commits wholesale.

## Remaining implementation, in priority order

1. Complete account synchronization without changing auth semantics:
   - Add a bearer-authenticated account-default GET/PUT using the existing
     `user_preferences.agent_settings` JSONB merge pattern (no new auth bypass
     and no database migration if that field is reused).
   - Add CLI pull/write-through cache with atomic persistence.
   - Hydrate the TUI after auth resolution without allowing initial local state
     to overwrite the account value.
   - Tests: signed-in pull, offline cache fallback, signed-out prefs fallback,
     account update, malformed/foreign cache refusal.
2. Make ask use the `RuntimeSession`'s existing store/shell/gateway/tools. Remove
   the second execution host. Preserve PLAN/ACT approval behavior.
3. Replace ask's hand-authored event strings with the same semantic event
   projection used by the TUI. Add plain-language live steps and terminal
   failure receipts including `files changed: none` when appropriate.
4. Run the full CLI suite, typecheck and build. Repair only demonstrated
   regressions.
5. In a non-global invocation of the worktree build, prove actual Windows
   inference sends `litt-builder:8k` to Ollama and reports Ollama consistently
   in ask/doctor/header. Do not relink the global launcher until explicitly
   authorized.
6. Qualify cancellation/subprocess cleanup, network interruption/reconnection,
   PC restart/sleep and Android service termination using the existing secured
   Tailscale/SSH device connection. Do not expose Ollama publicly and do not
   enable automatic provider switching.
7. Perform physical Termux semantic-event parity and 30-minute mixed-workload
   stability. Until this passes, the final verdict cannot be FULLY VERIFIED.
8. Only after core CLI work: implement the workspace-hygiene tool and archive
   flow. The canonical 73 untracked entries remain untouched.

## Workspace hygiene evidence already gathered

- Canonical top-level untracked entries: 73.
- Active dependencies that must not be archived:
  - `.workspaces.json` (terminal workspace registry);
  - `.devin/workspace-registry.md` (authoritative agent/worktree registry);
  - PocketOS acceptance handoffs, runbooks and recovery evidence.
- Likely generated groups include root/package `__RUNTIME__` Node compile
  caches and `.devin/tmp-*` diagnostics.
- Path-only secret-signature scan flagged 14 files for quarantine/review. No
  secret values were printed. Classes included assigned-secret patterns,
  provider-token patterns and one JWT-shaped diagnostic.
- Root `missions/` and `autonomous-missions/` appear stale but must not be moved
  until the archive tool and dependency tests exist.

Do not use `git clean`, destructive reset or indiscriminate deletion. The safe
archive design must validate absolute paths, write hashes/manifests, use
`Move-Item -LiteralPath`, preserve active/unclassified files, and target an
explicit archive outside canonical.

## Unresolved failures and qualification gaps

- Account network sync/write-through: not implemented.
- One session-owned ask execution host: not implemented.
- Unified semantic event renderer and failure receipts: not implemented.
- Full post-change suite/build: not yet run.
- Actual builder inference from the new worktree: not yet run.
- Physical Windows final acceptance: not run on this checkpoint.
- Physical Termux final acceptance: not run.
- Benchmarks, recovery matrix, memory/orphan scan, 30-minute stability and
  rollback/config restoration: not run.
- Canonical stale build remains intentionally unrepaired pending review/merge.
- Canonical untracked artifacts remain intentionally preserved.

## Continuation commands

```powershell
Set-Location 'C:\LiTT\Worktrees\cli-unification-20261129'
git status --short
git log -4 --oneline

Set-Location 'C:\LiTT\Worktrees\cli-unification-20261129\packages\litt-cli'
pnpm exec vitest run src/__tests__/model-default.test.ts src/__tests__/ask-model-selection.test.ts src/__tests__/p0-startup-status.test.ts src/__tests__/header-badge.test.ts src/__tests__/provider-registry.test.ts
pnpm exec tsc --noEmit
```

Then resume at remaining task 1 above. Do not redo launcher diagnostics, baseline
recovery, PocketOS evidence inspection, global-link tracing or the canonical
untracked inventory.

## Rollback

Nothing from this branch is active in canonical or globally linked runtime.
The safest rollback is to leave the isolated branch unused. If these commits
are later merged and must be undone, use reviewed `git revert` commits for
`343ff89e6`, `3c2bd1eeb`, and `926bb5709` in reverse order; do not reset or
delete workspace evidence.

## Completion estimate at handoff

- Entire requested implementation + physical qualification: **24% complete**.
- Core CLI repair only (launcher/default resolution/ask-runtime/events/account
  sync): **43% complete**.

These percentages count finished, tested requirements only. Inspection and
design findings are not counted as implementation completion.
