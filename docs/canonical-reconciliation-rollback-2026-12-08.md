# Canonical reconciliation — rollback procedure (2026-12-08)

Nothing here has been pushed, deployed or promoted. Every step below is local
and reversible; none requires `--force`, `reset --hard`, or touching
`origin/main`.

## 0. State you are rolling back

| Item | Value |
|---|---|
| Candidate branch | `integration/canonical-reconcile-20261208` |
| Candidate tip | `c4f7a6740` (+ this phase documentation commit on top) |
| Candidate worktree | `C:\LiTT\Worktrees\canonical-reconcile-20261208` |
| Base | `origin/main` @ `8e796b5cc` |
| Preserved stabilization | tag `stabilization/6e92dcec8-20261208` → `6e92dcec8` |
| Canonical worktree | `C:\LiTT\Canonical-2026` @ `6e92dcec8` (untouched, clean tracked tree) |

## 1. Discard the candidate entirely (never promoted)

```bash
cd /c/LiTT/Canonical-2026
git worktree remove "C:/LiTT/Worktrees/canonical-reconcile-20261208"   # no --force
git branch -D integration/canonical-reconcile-20261208
```

That removes the worktree and the local branch. Every commit stays reachable
from the preserved tag and from the merged branch refs (`agent/cli-*`,
`agent/brain-bridge-20261206`), so nothing is lost and no branch that existed
before this phase is deleted.

## 2. Keep the candidate but undo this phase only

```bash
cd /c/LiTT/Worktrees/canonical-reconcile-20261208
git revert c4f7a6740   # phase-2 repairs: root-typecheck fix, Termux harness, Studio History tab, lane sync
```

## 3. Keep the candidate but undo one merge (reverse order)

Merges must be reverted newest-first, because they build on each other:

```bash
cd /c/LiTT/Worktrees/canonical-reconcile-20261208
git revert -m 1 6eef6c10d   # brain-bridge
git revert -m 1 027580a34   # stabilization head (6e92dcec8)
git revert -m 1 747796f75   # android-usability (and its ancestors)
```

`-m 1` keeps the mainline (base) side. Revert individually, run the suites after
each one, and stop at the last state that passes:

```bash
cd packages/litt-agent-core && node --test --import tsx src/__tests__/*.test.ts
cd ../litt-cli && npx vitest run
```

## 4. Restore the canonical worktree exactly as it was

It was never modified, so there is nothing to undo — verify instead:

```bash
cd /c/LiTT/Canonical-2026
git rev-parse HEAD                      # expect 6e92dcec827e5cfed3b615d3240ef43ffa626d9d
git status --porcelain | grep -v '^??'  # expect no output
```

If a later phase did promote the candidate into the canonical branch, move the
branch pointer back without touching the working tree:

```bash
git branch -f agent/cli-qualification-record-20261207 6e92dcec8   # local only
```

## 5. Restore untracked artifacts (if they were ever needed in place)

The archive is authoritative and was taken before any integration:

```bash
cd /c/LiTT/Canonical-2026
tar -xzf /c/LiTT/Diagnostics/untracked-20261208/untracked-canonical-6e92dcec8.tgz
# paths are listed in .../paths.txt (47 entries)
```

## 6. Restore the pre-stabilization worktree (last resort)

```bash
cd /c/LiTT/Canonical-2026
git stash apply 7a42b903a9928a6c2d333b3fb2ad70ce13644408
# or: git apply C:/LiTT/Diagnostics/preserve-20261208/worktree.patch
cd packages/litt-agent-core && pnpm build
cd ../litt-cli && pnpm build
```

This rewinds *all* stabilization work, including the fixes that took the model
lane from 2/10 to 10/10. Use it only when the stabilized tree itself is suspect.

## 7. Remove the phone side-by-side artifacts (optional)

The phone only ever received a read-only script and a self-contained copy of
the candidate bundle under a dedicated directory; the installed `litt` was not
touched.

```bash
ssh litt-phone 'rm -rf ~/litt-candidate-run-20261208 ~/termux-qualify-candidate.sh'
```

## 8. Verification after any rollback

| Check | Expected |
|---|---|
| `git -C C:/LiTT/Canonical-2026 rev-parse HEAD` | `6e92dcec8…` unless deliberately promoted |
| `git tag --list 'stabilization/*'` | `stabilization/6e92dcec8-20261208` still present |
| canonical tracked tree | no modified/added/deleted entries |
| `origin/main` | still `8e796b5cc` — nothing pushed |
| installed runtime `/c/nvm4w/nodejs/litt` | unchanged (`litt 0.1.1`), never overwritten |
| phone runtime | unchanged (`litt 0.1.1` at `~/bin/litt`); the candidate ran side-by-side from `~/litt-candidate-run-20261208` and was never installed |

## 9. What must NOT be done

- No `git push --force`, no `git reset --hard`, no branch deletion of
  `agent/cli-*` or `agent/brain-bridge-20261206`.
- No `git worktree remove --force`.
- No overwrite of `/c/nvm4w/nodejs/litt` or of the phone's installed runtime.
- No change to LiTT Nexus V5.
