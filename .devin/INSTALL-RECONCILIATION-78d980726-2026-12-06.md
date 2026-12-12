# LiTT CLI — Installation Reconciliation Procedure (PENDING OWNER APPROVAL)

Date: 2026-12-06 · Author: Devin (qualification lane)
Candidate: `78d9807267d84d2c90ceae509810ecf73fcfe461`
Branch: `agent/cli-presentation-polish-20261205`
Worktree: `C:\LiTT\Worktrees\cli-presentation-polish-20261205` (clean, build-meta verified)

DO NOT EXECUTE without Larry's explicit approval. Current stable install is
FROZEN at `8cf342257` and must not be touched until then.

## Current verified state (2026-12-06)

| Surface | Path | sourceSha | State |
|---|---|---|---|
| Global `litt` | `C:\nvm4w\nodejs\litt` → junction `@litlabs1/litt-cli` → `C:\LiTT\Runtime\CLI\litt\packages\litt-cli` | `8cf342257864e282947b820ae1791654f8f60aa9` | frozen, read-only dist |
| Runtime tree | `C:\LiTT\Runtime\CLI\litt\packages\litt-cli\dist` | same | frozen |
| Install tree | `C:\LiTT\Install\litt\packages\litt-cli\dist` | same | frozen |
| Rollback snapshots | `dist.prev-{09eeba1c,175a92ec,20261205,abd8bbae,bf6bccd0,df1d662bb}` + `dist.rollback-c8b71764-dirty` in BOTH trees | various | preserved |
| Android | `~/litt-rc` detached | `8cf342257` (per Addendum 3/4) | UNVERIFIED this session — device offline |

## Preferred path (recommended)

1. Codex/owner opens PR for `agent/cli-presentation-polish-20261205` → `main`.
   Requires merge with current `origin/main` (local canonical `main` is ~20
   commits behind; the branch is based on `8cf342257`). Check for conflicts —
   the candidate touches only `packages/litt-cli`, Toad's FR-* PRs touch `src/`
   mostly, but verify before merge.
2. After merge, note the merge SHA `M`.
3. Build in canonical repo on `main` @ `M`:
   ```
   cd C:\LiTT\Canonical-2026\packages\litt-models && pnpm build
   cd ..\litt-agent-core && pnpm build   # if changed
   cd ..\litt-cli && pnpm build
   ```
4. Unfreeze, install, refreeze:
   ```
   # unfreeze (dist dirs were marked read-only at freeze)
   C:\LiTT\Runtime\CLI\litt\packages\litt-cli\dist        → remove ReadOnly attrs
   C:\LiTT\Install\litt\packages\litt-cli\dist            → same
   # snapshot current as rollback FIRST:
   copy dist → dist.prev-8cf342257   (both trees)
   # sync new dist into both trees
   robocopy /MIR candidate\packages\litt-cli\dist → each tree\dist
   # also sync litt-models + litt-agent-core dists if their sources changed
   # verify:
   type each dist\.build-meta.json   # sourceSha must equal M (or candidate SHA if unmerged path)
   litt --version && litt whoami
   ```
5. Refreeze dist dirs (same mechanism used at Addendum 4 freeze).

## Fallback path (candidate SHA directly, no merge)

Only if owner approves installing the unmerged candidate:

1. Worktree dist already built: `C:\LiTT\Worktrees\cli-presentation-polish-20261205\packages\litt-cli\dist` (`.build-meta.json` sourceSha = `78d9807267…`, verified 2026-12-06).
2. Snapshot current `dist` → `dist.prev-8cf342257` in both `C:\LiTT\Runtime\CLI\litt\packages\litt-cli` and `C:\LiTT\Install\litt\packages\litt-cli`.
3. `robocopy /MIR` worktree `dist` → both trees' `dist` (also `litt-models`/`litt-agent-core` dists — check whether candidate changed them; `git diff 8cf342257..HEAD --stat` shows ONLY `packages/litt-cli` changed, so models/agent-core dists can be copied from current install or rebuilt identically).
4. Verify `.build-meta.json` sourceSha = `78d9807267d84d2c90ceae509810ecf73fcfe461` in both trees; `litt --version`; smoke `litt ask "What is 2+2?"`.
5. Refreeze.

## Android install (after device returns)

```
# on device, in ~/litt-rc worktree:
git fetch && git checkout <accepted SHA>     # detached, as before
cd packages/litt-models && pnpm build
cd ../litt-agent-core && pnpm build
cd ../litt-cli && pnpm build
# snapshot: cp -r dist dist.prev-8cf342257 per package first
# verify .build-meta.json sourceSha matches Windows install
chmod +x dist/index.js (shim ~/bin/litt → dist/index.js)
```

## Rollback procedure (any point after install)

```
# Windows — per package, in BOTH Runtime and Install trees:
cd C:\LiTT\Runtime\CLI\litt\packages\litt-cli
mv dist dist.failed-<date> ; cp -r dist.prev-8cf342257 dist
# (or restore dist.rollback-c8b71764-dirty / older prev-* as needed)
# remove ReadOnly attrs first if frozen:
#   attrib -R dist /S   (on the tree being restored/written)

# Android:
cd ~/litt-rc/packages/litt-cli && mv dist dist.failed && cp -r dist.prev-<sha> dist
```

Current frozen `8cf342257` remains fully intact until step 4 executes —
rollback before install = do nothing.

## Verification gates before declaring installed

- [ ] `.build-meta.json` sourceSha matches approved SHA in Runtime + Install (+ Android)
- [ ] `litt --version` → 0.1.1; `litt whoami` behaves (signed-in state per auth lane)
- [ ] `litt ask "What is 2+2?"` → chat answer, exit 0
- [ ] `litt ask --yes "Create z.txt containing ok then run type z.txt"` in disposable dir → file + output
- [ ] Interactive cockpit spot-check (welcome, composer, approval card)
