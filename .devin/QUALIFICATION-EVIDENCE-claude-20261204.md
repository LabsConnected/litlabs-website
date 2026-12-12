# Qualification evidence — PR #1196 reconciliation + merge (Claude, 2026-12-04)

Relay note, not a competing registry — same convention as
`QUALIFICATION-EVIDENCE-claude-20261203.md` (now merged into `main`) and the
other same-day `.devin/*.md` relay notes. For whoever reconciles
`qualification/requirements.json` next.

## PR #1196 — merged

- Merge commit: `098bcb6eb6bbab6a06e100758da130f402c58fab` (2026-12-04T17:51:43Z)
- Pre-merge: branch was found `BEHIND` main again (4 new commits, PR #1199
  Android media upload) after the owner's merge approval but before merge was
  executed. Re-reconciled: isolated the new commits' actual file changes vs.
  our PR's own changes (the two sets overlap only in 8 unrelated lines of
  `CommandComposer.tsx`, an attachment-menu mount-persistence fix — no real
  conflict). Clean merge, commit `a4f6d02cb`. Re-ran `pnpm type-check`
  (clean), `pnpm build` (clean), and all directly-touched/overlapping test
  files (121/121 passed, incl. the new `attachment-menu.test.tsx` and
  `upload/route.test.ts` from main). Re-ran fresh CI top-to-bottom: all 9
  required checks passed on `a4f6d02cb`. `gh pr view`: `mergeStateStatus
  CLEAN`, `mergeable MERGEABLE`. Merged with `gh pr merge 1196 --merge`.
- A test failure seen in one background full-suite run
  (`StudioProjectFiles.test.tsx`, an editor-conflict-detection assertion) was
  re-run in isolation and passed 9/9 clean — confirmed a CPU-contention flake
  under concurrent full-suite load, not a regression, consistent with this
  project's documented pattern for this failure class.
- Full root `vitest run` (prior to this round's re-merge, same root cause
  class): 11338/11340 passed; the 5 failures were 3 pre-existing
  Docker-dependent integration tests (Docker Desktop not running locally —
  environment gap, not a regression) + 2 contention-timeout flakes that both
  passed clean in isolation (34/34).

## Independently verified Railway finding (read-only; supersedes an
## already-flagged-unverified claim in the registry)

`INFRA-BRIDGE-001`'s `knownLimitations` already correctly flagged Dot's
2026-12-04 report ("staging web and terminal both run exact candidate SHA
10b735c5, terminal automatic deployments disabled, allowlist verified") as
**unverified, not independently confirmed**. I independently checked via the
Railway MCP (read-only):

- `@litlabs/litt-shell` (staging web): `source.branch = "main"`, confirmed
  live — latest deploy succeeded 2026-12-04T17:34:41Z. This part of Dot's
  report checks out for the web service.
- `terminal-server` (staging): `source.branch = "gate1/static-workspace-no-git"`
  — **still pinned to the old branch**, NOT main. `git merge-base` shows this
  branch's tip (`cdf13819b`, last commit 2026-10-10) is 1,289 commits behind
  `main`. Dot's claim that the terminal service runs candidate SHA `10b735c5`
  does not hold — it has never been repointed. This is independently
  verified, not relayed. Recommend `INFRA-BRIDGE-001` be corrected to `FAIL`
  (or at minimum keep `BLOCKED`, not treated as resolved) until the terminal
  service's Railway source is actually changed to `main` — that change is
  Railway/staging config, i.e. Dot's/owner's lane, not something I changed.

## Staging deployment

No staging auto-deploy on push to `main` exists for the web service — the
only mechanism is `.github/workflows/staging-deploy.yml`, a manual
`workflow_dispatch` that takes an exact SHA, hardcoded to the staging web
service only (cannot target production), and verifies the deployed
`/api/health` reports the requested SHA before succeeding. Confirmed no
deploy was in-flight, then triggered exactly one:
`gh workflow run staging-deploy.yml -f sha=098bcb6eb6bbab6a06e100758da130f402c58fab`
→ run `47392032861`. This is the "one staging deployment" coordinated per the
owner's instruction — monitoring to completion before any live Studio
verification against it.

## Correction to the terminal-server finding above (from Dot/Codex, 18:07Z)

My "1,289 commits behind" claim above was checked against the wrong service.
This project has two similarly-named terminal services: the in-web-project
`terminal-server` I checked (`gate1/static-workspace-no-git`, genuinely
stale) is a legacy/unused one. The web app's `TERMINAL_SERVER_URL` variables
actually point at a *separate* Railway project, `litlabs-terminal-server`,
whose source is `main` at `10b735c540c39a0f722d0162caf8bcd087d3a3ac` — one
merge behind the current web SHA (`098bcb6eb`), not months stale. Dot
independently ran a live signed-in Studio terminal smoke against this real
pair (fresh PTY, `pwd` → `/workspace`, signed-out request correctly 403'd)
and it passed for the existing project/owner only — new-workspace,
cross-account, and PC/phone-bridge paths remain unqualified, and host
execution stays disabled. `INFRA-BRIDGE-001` stays FAIL pending an exact-SHA
pin of the real terminal service, not a branch repoint. Registry updated
with this correction (merge commit `e536d37de` on
`codex/qualification-system-20261203`).

## Scope note

Per the owner's explicit 2026-12-04 lane confirmation: Studio's in-browser
terminal, terminal-server integration, auth handoff, workspace authorization
and command execution are in this lane's (Claude/Studio) ownership; the
standalone CLI, installers and CLI credential recovery remain Devin's;
Railway infra, staging config and terminal allowlists remain Dot's. The
terminal-server branch finding above is reported, not fixed, because the fix
(Railway source branch change) is Dot's/owner's lane.
