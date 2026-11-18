# Worktree Ownership — Local PC Bridge

As of 2026-11-17 ~20:45 local time, the Devin CLI session running the
"LOCAL PC BRIDGE STAGING PASSED: CONSOLIDATE AND SECURE" task is the sole
write authority for `C:\LiTT\Worktrees\local-project-bridge`
(branch `feat/local-project-bridge`).

Other agent sessions observed active in this worktree (second `devin.exe`,
Gemini CLI) must NOT:

- start additional dev servers or terminal-server instances;
- rewrite `.env.local` (two staging stacks exist — see below);
- run `git commit`/`git checkout`/`git reset` against this worktree;
- delete or revert uncommitted files (`src/app/(app)/projects/page.tsx`,
  `tests/playwright/projects-local-bridge.spec.ts`, `AGENTS.md`,
  `next-env.d.ts`).

Route additional work through the owning session or a new dedicated
worktree. Canonical registry entry:
`C:\LiTT\Canonical-2026\.devin\workspace-registry.md`.

## Staging stacks (do not confuse)

| Stack | Supabase API | Terminal | Owner session | Notes |
|-------|--------------|----------|---------------|-------|
| LocalBridge (Devin) | http://127.0.0.1:56321 | http://127.0.0.1:4299 | this session | 10/10 Playwright acceptance passed |
| Prod-named local (other) | http://127.0.0.1:54321 | http://127.0.0.1:4021 (+4011?) | other session | worktree `supabase/config.toml` project_id `LiTTreeLabStudio_Prod` — still a LOCAL Docker stack, not cloud prod |
| E2E (other) | http://127.0.0.1:55321? | — | other session | `supabase_*_E2E` containers |

`.env.local` currently holds the LocalBridge configuration. The other
session's configuration is preserved at `.env.local.alt-stack` (gitignored).
To switch stacks, swap the file deliberately — never run two configs at once.
