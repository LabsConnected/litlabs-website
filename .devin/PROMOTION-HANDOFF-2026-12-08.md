# Promotion handoff — candidate `5dddc3b80` (2026-12-08)

Handoff note for Devin and any operator picking this up. **Code promotion is complete
and verified. Nothing is deployed. Runtime installation is not authorized.**

## Where things stand

| Item | State |
|---|---|
| `main` | **`05231e762b56f95e3405943acd3799d64aedc8cf`** — merge of PR #1253 |
| Qualified candidate | tag `candidate-5dddc3b80-20261208` → `5dddc3b80`, on `origin` |
| Merged tree | `f3e63bb7…`, byte-identical to the qualified docs tip `578eebc8a` |
| Required checks | 5/5 pass (13/13 total) on the PR; post-merge `Build and Type Check` on `main` runs the same tree |
| Production | still `194654f8` (2026-12-01) — **untouched**, no deploy workflow ran |
| Migrations | none in the promotion; none applied |
| Windows runtime | `C:\LiTT\Install\litt-u8-58f35b03`, `litt 0.1.1`, unchanged |
| Android runtime | `~/bin/litt` → `~/litt-rc-u8`, `litt 0.1.1`, unchanged |
| Nexus V5 | untouched |
| Backups | `litt-backup-sched supervise` still running; never interrupted |

## What is authorized and done

- Branch + annotated tag pushed non-force.
- PR #1253 opened against protected `main`; all required checks green; merged with a
  normal merge commit.
- Post-merge verification: tree equality, code equality with the frozen SHA,
  `git fsck` exit 0, no deploy/migration triggered, canonical worktree clean.
- Records: `docs/promotion-record-05231e762-2026-12-08.md` and a verification comment on
  PR #1253. Both also copied to `C:\LiTT\Diagnostics\`.

## What is NOT authorized

- Runtime installation on Windows or Android — plan is ready in
  `docs/runtime-install-plan-05231e762-2026-12-08.md`, awaiting separate authorization.
- Production or staging deployment (all deploy workflows are `workflow_dispatch` only and
  require a human with write access).
- npm publishing, database migration, paid services, forced git operations.
- Cloudflare Access provisioning for `brain.litlabs.net` (owner-gated; blocks only the
  remote n8n → bridge path).

## Verification commands

```bash
git fetch origin && git rev-parse origin/main        # 05231e762…
git rev-list --parents -n1 05231e762                 # 8e796b5cc + 578eebc8a
git diff --stat 578eebc8a 05231e762                  # empty
git diff --stat 5dddc3b80 05231e762 -- ':!docs' ':!.devin'   # empty
git fsck --no-progress                               # exit 0
curl -s https://www.litlabs.net/api/health           # commit 194654f8 (unchanged)
```

## Rollback

```bash
git switch -c revert/promotion-05231e762 origin/main
git revert -m 1 05231e762b56f95e3405943acd3799d64aedc8cf
git diff --stat 8e796b5cc HEAD          # expect empty
git push -u origin revert/promotion-05231e762   # then a PR through the protected workflow
```

Nothing was deleted, re-tagged or force-pushed; the promoted commits stay reachable from
the tag and from `origin/integration/canonical-reconcile-20261208`.

## Standing rules for whoever picks this up

- Do not force-push `main`; branch protection blocks it and it must stay blocked.
- Do not interrupt `litt-backup` / `litt-amp backup-gate` jobs on the phone.
- Do not overwrite the installed runtimes without authorization; stage side-by-side and
  keep the previous directory for rollback.
