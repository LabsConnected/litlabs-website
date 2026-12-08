# Canonical reconciliation — rollback procedure (2026-12-08)

The candidate **has since been promoted** (PR #1253 → `main` at
`05231e762b56f95e3405943acd3799d64aedc8cf`). Post-promotion rollback is a single revert
of that merge commit, recorded in `docs/promotion-record-05231e762-2026-12-08.md` §5.

The local procedures below remain valid and are what would have been used before
promotion. None of them requires `--force`, `reset --hard`, or a rewrite of `origin/main`;
`main` is protected and cannot be force-pushed.

## 0. State you are rolling back

| Item | Value |
|---|---|
| Candidate branch | `integration/canonical-reconcile-20261208` |
| Candidate code tip | `5dddc3b80` |
| Candidate documentation tip | this commit (docs only on top of `5dddc3b80`) |
| Candidate worktree | `C:\LiTT\Worktrees\canonical-reconcile-20261208` |
| Base | `origin/main` @ `8e796b5cc` |
| Preserved stabilization | tag `stabilization/6e92dcec8-20261208` → `6e92dcec8` |
| Canonical worktree | `C:\LiTT\Canonical-2026` @ `6e92dcec8` (untouched, clean tracked tree) |

## 1. Discard the candidate entirely (never promoted)

```bash
cd /c/LiTT/Canonical-2026
git worktree remove "C:/LiTT/Worktrees/canonical-reconcile-20261208"   # no --force
git branch -D integration/canonical-reconcile-20261208
git tag -d candidate-5dddc3b80-20261208   # local freeze marker only
```

Every commit stays reachable from the preserved tag and from the merged branch refs,
so nothing is lost and no branch that existed before this phase is deleted.

## 2. Keep the candidate but undo this phase only

Revert newest first:

```bash
cd /c/LiTT/Worktrees/canonical-reconcile-20261208
git log --oneline -6      # confirm the documentation commit hash, then:
git revert <this-docs-commit>   # docs only; changes no behaviour
git revert 5dddc3b80            # teardown-race fixes + builder default
git revert 7912ac1dc            # phase-2 documentation
git revert c4f7a6740            # phase-2 repairs
```

## 3. Keep the candidate but undo one merge (reverse order)

```bash
cd /c/LiTT/Worktrees/canonical-reconcile-20261208
git revert -m 1 6eef6c10d   # brain-bridge
git revert -m 1 027580a34   # stabilization head (6e92dcec8)
git revert -m 1 747796f75   # android-usability (and its ancestors)
```

`-m 1` keeps the mainline side. Revert individually, run the suites after each one,
and stop at the last state that passes:

```bash
cd packages/litt-agent-core && node --test --import tsx src/__tests__/*.test.ts
cd ../litt-cli && npx vitest run
```

## 4. Restore the canonical worktree exactly as it was

It was never permanently modified, so there is nothing to undo — verify instead:

```bash
cd /c/LiTT/Canonical-2026
git rev-parse HEAD                      # expect 6e92dcec827e5cfed3b615d3240ef43ffa626d9d
git status --porcelain | grep -v '^??'  # expect no output
```

If a later phase did promote the candidate, move the branch pointer back without
touching the working tree:

```bash
git branch -f agent/cli-qualification-record-20261207 6e92dcec8   # local only
```

## 5. Restore untracked artifacts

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

This rewinds *all* stabilization work, including the fixes that took the model lane
from 2/10 to 10/10. Use it only when the stabilized tree itself is suspect.

## 7. Undo the host-side environment changes (this phase)

| Change | How to undo |
|---|---|
| Stopped the stray duplicate `ollama serve` on `127.0.0.1:11435` (PID 14624, launched by hand with `set OLLAMA_HOST=127.0.0.1:11435`) | `cmd /c "set OLLAMA_HOST=127.0.0.1:11435&& %LOCALAPPDATA%\Programs\Ollama\ollama.exe serve"` — but it will collide with the bridge again |
| Started Docker Desktop for the Postgres suites | Quit Docker Desktop; no containers exist (`docker ps -a` empty) |
| Nothing else | Ollama on `127.0.0.1:11434` was never stopped or reconfigured |

## 8. Undo the phone-side changes (this phase)

Only the routing file changed, and the candidate bundle was replaced inside its own
side-by-side directory. The installed `litt` was not touched.

```bash
# 8a. routing: restore the pre-change file (backup taken before the edit)
ssh litt-phone 'cp -a ~/.config/litt/ollama-routing.sh.bak-20261208T090123Z ~/.config/litt/ollama-routing.sh'
# expect: LITT_MODEL="ollama:litt-coder:8k" in PC mode again
ssh litt-phone 'grep -n LITT_MODEL ~/.config/litt/ollama-routing.sh'

# 8b. bundle: roll back to the previously qualified dist, if needed
ssh litt-phone 'cd ~/litt-candidate-run-20261208 && rm -rf dist && mv dist.bak-44b65b52 dist'
# expect: .build-meta.json sourceSha 44b65b52…
ssh litt-phone 'cat ~/litt-candidate-run-20261208/dist/.build-meta.json'

# 8c. remove the side-by-side run entirely (not an installation)
ssh litt-phone 'rm -rf ~/litt-candidate-run-20261208 ~/termux-qualify-candidate.sh ~/run-final-qualify.sh'
```

The backup file `~/.config/litt/ollama-routing.sh.bak-20261208T090123Z` can be deleted
once the new default is accepted:

```bash
ssh litt-phone 'rm -f ~/.config/litt/ollama-routing.sh.bak-20261208T090123Z'
```

## 9. Verification after any rollback

| Check | Expected |
|---|---|
| `git -C C:/LiTT/Canonical-2026 rev-parse HEAD` | `6e92dcec8…` unless deliberately promoted |
| `git tag --list 'stabilization/*'` | `stabilization/6e92dcec8-20261208` still present |
| canonical tracked tree | no modified/added/deleted entries |
| `origin/main` | still `8e796b5cc` — nothing pushed |
| installed runtime `/c/nvm4w/nodejs/litt` | unchanged (`litt 0.1.1`), never overwritten |
| phone runtime | unchanged (`litt 0.1.1` at `~/bin/litt`) |
| `netstat` on the PC | `127.0.0.1:11434` only (plus the Tailscale listener); `11435` free unless the bridge runs |
| `docker ps -a` | no qualification containers |

## 10. What must NOT be done

- No `git push --force`, no `git reset --hard`, no branch deletion of `agent/cli-*`
  or `agent/brain-bridge-20261206`.
- No `git worktree remove --force`.
- No overwrite of `/c/nvm4w/nodejs/litt` or of the phone's installed runtime.
- No change to LiTT Nexus V5.
- No interruption of `litt-backup` / `litt-amp backup-gate` jobs on the phone: they are
  Devin's recovery transfers. Wait for them; do not kill them.
