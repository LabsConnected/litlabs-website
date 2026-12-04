# Worktree Classification — 2026-12-04

Snapshot of all 75 registered worktrees (`git worktree list`), classified by
merge status vs `origin/main` and `codex/release-completion-20261203`, dirty
state, and last commit. **No worktrees were deleted or modified.** Archive
candidates below require owner confirmation; dirty and unmerged worktrees are
preserved unconditionally.

## KEEP — active / owned by live agents

| Worktree | Branch | Why |
|---|---|---|
| `C:/LiTT/Worktrees/release-completion-20261203` | `codex/release-completion-20261203` @ `8b84c07da` | This integration branch; clean; PR #1194 |
| `C:/LiTT/Worktrees/claude-independent-audit-20261203` | `claude/independent-audit-20261203` | Claude audit session (2026-12-03) |
| `C:/LiTT/Worktrees/codex-qualification-system-20261203` | `codex/qualification-system-20261203` | Codex canonical requirement registry |
| `C:/LiTT/Canonical-2026` | `main` @ `0cb6bfc1d` | Canonical checkout (193 dirty files — owner/agent state, not touched) |
| Phone `~/litt-rc` | phone Devin agent `settleTurn` work | Active agent workspace on Termux — do not touch |
| Phone `~/litt-verify` | RC verification @ `8b84c07da` | On-device acceptance build |

## KEEP — unmerged work (commits not in main or release branch)

All `InMain=False, InRelease=False` worktrees with commits preserve
unmerged work — **do not archive without owner/agent review**:

- `.claude/worktrees/*` (3), `.worktrees/*` (4), `e2e-worktrees/*` (3)
- `acceptance-journey-fix`, `android-adb-control` (dirty), `beta-*` (5),
  `bridge-agent-stabilize-20261129`, `browser-session-flake-20261129`,
  `canvas-sync-flush`, `cli-final-qualification-20261127`,
  `litt-cli-mission-regression-20261201` (dirty), `litt-cli-visibility` (dirty),
  `local-project-bridge`, `n8n-staging-hmac` (dirty), `pocket-phase2`,
  `pocket-stable`, `pr726-release-prep`, `pr761-ollama-route`,
  `premature-stop-recovery`, `public-site-walk-fixes-20261116`,
  `sentinel-browser-probe`, `sentinel-reliability`,
  `studio-browser-security-fix`, `studio-canvas-file-ssot` (dirty),
  `studio-command-palette`, `studio-dead-code` (dirty), `studio-dockable` (dirty),
  `studio-integration` (dirty, 15 files), `studio-modernization-20261120`,
  `studio-route-handoffs`, `supabase-prod-guards`, `supermemory-v5`,
  `umami-analytics`, `unified-acceptance-r2`, codex worktrees (3),
  `E:/LiTT/Worktrees/*` (3 — `staging-reconcile` is merged but detached-clean)

## MERGED — archive candidates (clean, head reachable from main)

`InMain=True`, `Dirty=0` — contents fully integrated; safe to remove after
owner spot-check. Reclaim estimate: each worktree carries its own
`node_modules`; ~40–60 worktrees × ~1–2 GB ≈ **significant disk recovery**
(exact figure requires per-worktree `node_modules` sizing — not measured).

- `billing-db-recovery-20261124`, `final-security-remediation-20261128`,
  `fix-railway-token-auth-20261201`, `fix-starter-grant-double-credit-20261201`,
  `fix-ws-folder-label` (2 dirty — verify first), `kimi-cli-diagnosis` (11 dirty — verify),
  `litt-cli-interactive-remediation-20261201` (1 dirty),
  `litt-cli-release-cc290f6e` (detached, 2 dirty — was the stale pnpm-global
  target; pnpm link already retired), `paid-beta-blockers-20261126` (30 dirty — verify),
  `cli-combined-20261129` (1 dirty), `cli-default-model-20261129` (6 dirty),
  `cli-hardening-20261125` (2 dirty), `cli-next-audit-20261126` (3 dirty),
  `cli-unification-20261129`, `rc-5477e16db` (1 dirty),
  `studio-cli-remediation-20261130`, `E:/LiTT/Worktrees/staging-reconcile`

## OWNER-BLOCKED

- `C:/LiTT/Install/litt` — **not a worktree**; this is the authoritative
  installed build (@ `8b84c07d`). Do not remove.
- Any worktree tied to open PRs (#1188, #1190, #1194, #1153) — merge decision
  is owner-gated.

## Rules applied

- Nothing deleted; nothing with `Dirty>0` or `InMain=False/InRelease=False`
  is proposed for removal.
- `commit-msg.tmp` stray file removed from release worktree (was untracked,
  disposable).
- Before any `git worktree remove`, verify: `git status` clean,
  `git log origin/main..HEAD` empty (or owner-approved), no running agent
  process with cwd inside.
