# Workspace Registry — LiTT Agent Worktrees

Authoritative inventory and routing for all coding-agent worktrees of
`LabsConnected/litlabs-website`. Updated by `.devin/workspace-audit.ps1`
(weekly scheduled task `LiTT-WorkspaceAudit`) and manually after cleanup.

## Policy & Permanent Architecture (effective 2026-11-25)

- **Max 3 active feature worktrees by default.** Exceptions require a stated
  reason (parallel PRs in flight, long-running verification).
- **Centralized Workspaces:** All coding-agent feature worktrees reside under `C:\LiTT\Worktrees\<name>` (outside `Canonical-2026`) to prevent nesting and internal file bloat.
- **Shared Maintenance Utility:** `.devin/scripts/litt-agent-maintenance.ps1` provides modes: `Audit`, `Plan`, `Archive`, `Cleanup`, and `Verify`.
- **Shared Maintenance Lock:** `.devin/maintenance.lock` prevents overlapping audit/maintenance executions across concurrent agents.
- **Reuse before create:** check `git worktree list` and this registry; if a
  worktree exists for the same task/branch, work there instead of spawning a
  new one.
- **After PR merge/close:** the worktree becomes a cleanup candidate. Remove
  with `git worktree remove` once the branch is merged or its commits are
  preserved (`backup/wip-*` branches or pushed).
- **Never delete:** worktrees with uncommitted changes (commit a `wip:`
  snapshot or `backup/wip-*` branch first), worktrees with open PRs, locked
  worktrees owned by a live agent session, or anything under active use.
- Agent configs/credentials/session history live in the user profile
  (`~/.claude`, `~/.codex`, `~/.qwen`, `~/.config/devin`) — NEVER inside
  worktrees; they are out of scope for cleanup.
- pnpm uses the shared store `C:\LiTT\pnpm-store` — do not run installs with
  per-project stores; do not delete the store to "free space" (orphans are
  handled by `pnpm store prune`).

## Protected locations

| Path | Role |
|------|------|
| `C:\LiTT\Canonical-2026` | Canonical checkout (owns :3001 / :4001 dev stack) |
| `C:\LiTT\pnpm-store` | Shared pnpm content-addressable store |
| `C:\LiTT\Archives\worktree-preservation-20261125` | WIP backup archive (patches + excluded secrets) |
| `C:\LiTT\Backups`, `Snapshots`, `Releases`, `Transfers` | User data — review before any deletion |

## Cleanup eligibility (checked by audit script)

A worktree is a CANDIDATE when ALL of: no open PR for its branch, last commit
older than `MaxAgeDays` (default 7), not locked by a live process. DIRTY
worktrees are never auto-removed — they get a `wip:` commit or
`backup/wip-YYYYMMDD/*` branch plus a patch archive first.

## 2026-11-25 cleanup record (historical — do not treat as current state)

- Removed 89 stale worktrees (all agents' dirs + Temp claude scratchpads).
- Preserved 44 dirty worktrees: `backup/wip-20261125/NNN-*` branches +
  verified patch archives in `C:\LiTT\Archives\worktree-preservation-20261125`.
- Remaining: canonical + 37 open-PR worktrees + 12 recent (<7d) worktrees.
- Deleted `Canonical-2026\.next` build cache; ran `pnpm store prune`.
- Branches were NOT deleted — all commits remain reachable.

This section is a log entry, not a live table — it was already stale by
2026-11-27 (55 worktrees existed by then, not the post-cleanup count above).
See the live inventory below for current state; this section stays for history.

## Live inventory (refreshed 2026-11-27, from `git worktree list` + `gh pr list` evidence)

Built by: `git worktree list --porcelain` for path/branch/HEAD, `git log -1`
per HEAD for last-commit date/author, `gh pr list --state open --limit 200`
cross-referenced by head branch, then `gh pr list --state merged|all --head
<branch>` for every branch with no open-PR match. Author shown is the git
identity on the last commit, not necessarily the agent brand that authored it
(several agents commit under the same account) — branch-name prefix
(`agent/`, `codex/`, `feat/`, qwen's and Devin's own emails) is the more
reliable ownership signal where the two disagree.

| Worktree | Branch | Last commit | Author | Status (git+PR evidence) |
|---|---|---|---|---|
| `CANONICAL` | `main` | 2026-11-26 | highlife4real1989 | CANONICAL — main |
| `CANONICAL/.claude/worktrees/pr1028-fix` | `feat/local-project-bridge-studio-integration` | 2026-11-17 | highlife4real1989 | ACTIVE — open PR #1028 |
| `CANONICAL/.claude/worktrees/studio-live-lookup` | `worktree-studio-live-lookup` | 2026-11-17 | highlife4real1989 | ACTIVE — open PR #1020 |
| `CANONICAL/.claude/worktrees/symlink-sandbox-fix` | `fix/symlink-sandbox-bypass` | 2026-10-26 | highlife4real1989 | ACTIVE — open PR #723 |
| `CANONICAL/.worktrees/bridge-pairing-repair-20261120` | `fix/cloud-bridge-pairing-owner-bound-20261120` | 2026-11-20 | highlife4real1989 | ACTIVE — open PR #1078 |
| `CANONICAL/.worktrees/provider-reliability-p0-20261122` | `fix/provider-reliability-p0-20261122` | 2026-11-22 | highlife4real1989 | REVIEW — PR #1096 CLOSED (not merged) |
| `CANONICAL/.worktrees/staging-rc-provider-reliability-20261122` | `release/staging-rc-provider-reliability-20261122` | 2026-11-22 | highlife4real1989 | ACTIVE (local-only, not pushed) — leave alone |
| `CANONICAL/.worktrees/studio-release-candidate-20261123` | `codex/studio-release-candidate-20261123` | 2026-11-23 | highlife4real1989 | ACTIVE (local-only, not pushed) — leave alone |
| `e2e-worktrees/dex-stage1a` | `feat/dex-stage1a` | 2026-10-26 | highlife4real1989 | ACTIVE — open PR #739 |
| `e2e-worktrees/dex-stage1b` | `feat/dex-stage1b` | 2026-10-26 | highlife4real1989 | ACTIVE — open PR #741 |
| `e2e-worktrees/rc-onboarding-fix` | `rc/studio-release` | 2026-10-26 | highlife4real1989 | ACTIVE — open PR #738 |
| `Worktrees/acc-09-rebase` | `fix/clerk-auth-sanitizer-20261127` | 2026-11-26 | highlife4real1989 | CLEANUP CANDIDATE — PR #1136 MERGED |
| `Worktrees/acceptance-journey-fix` | `fix/acceptance-journey-order` | 2026-11-11 | qwen-code | ACTIVE — open PR #896 |
| `Worktrees/android-adb-control` | `feat/android-adb-control` | 2026-10-21 | highlife4real1989 | ACTIVE — open PR #720 |
| `Worktrees/beta-blockers-fix` | `fix/studio-beta-blockers` | 2026-11-19 | highlife4real1989 | ACTIVE (local-only, not pushed) — leave alone |
| `Worktrees/beta-builder-truth` | `fix/beta-builder-truth` | 2026-11-05 | qwen-code | ACTIVE — open PR #801 |
| `Worktrees/beta-gallery-assets` | `fix/gallery-assets` | 2026-11-05 | devin-ai-integration[bot] | ACTIVE — open PR #804 |
| `Worktrees/beta-merge-train` | `release/beta-merge-train` | 2026-11-05 | qwen-code | ACTIVE — open PR #805 |
| `Worktrees/beta-nondestructive-edit` | `fix/nondestructive-edit` | 2026-11-05 | devin-ai-integration[bot] | ACTIVE — open PR #803 |
| `Worktrees/billing-db-recovery-20261124` | `fix/billing-db-release-recovery-20261124` | 2026-11-24 | devin-ai-integration[bot] | ACTIVE — open PR #1112 |
| `Worktrees/canvas-sync-flush` | `fix/canvas-sync-pending-write` | 2026-10-29 | devin-ai-integration[bot] | ACTIVE — open PR #751 |
| `Worktrees/cli-hardening-20261125` | `agent/cli-hardening-20261125` | 2026-11-26 | highlife4real1989 | CLEANUP CANDIDATE — PR #1126 MERGED |
| `Worktrees/cli-next-audit-20261126` | `codex/cli-next-audit-20261126` | 2026-11-27 | highlife4real1989 | ACTIVE (local-only, not pushed) — leave alone |
| `Worktrees/deps-critical-audit` | `fix/deps-critical-audit` | 2026-10-29 | devin-ai-integration[bot] | ACTIVE — open PR #755 |
| `Worktrees/docs-environments-refresh-20261122` | `docs/environments-refresh-20261122` | 2026-11-22 | highlife4real1989 | ACTIVE — open PR #1094 |
| `Worktrees/kimi-cli-diagnosis` | `agent/kimi-cli-diagnosis` | 2026-11-25 | highlife4real1989 | ACTIVE (local-only, not pushed) — leave alone |
| `Worktrees/litt-cli-visibility` | `fix/cli-final-answer-visibility` | 2026-11-10 | qwen-code | ACTIVE — open PR #879 |
| `Worktrees/litt-looks-20261125` | `agent/litt-looks-2026-11-25` | 2026-11-26 | highlife4real1989 | CLEANUP CANDIDATE — PR #1124 MERGED |
| `Worktrees/local-project-bridge` | `feat/local-project-bridge` | 2026-11-19 | highlife4real1989 | ACTIVE (local-only, not pushed) — leave alone |
| `Worktrees/n8n-staging-hmac` | `repair/n8n-webhook-hmac-20261023` | 2026-10-23 | highlife4real1989 | ACTIVE — open PR #733 |
| `Worktrees/node24-actions-audit` | `ci/node24-actions-upgrade` | 2026-10-29 | devin-ai-integration[bot] | ACTIVE — open PR #750 |
| `Worktrees/paid-beta-blockers-20261126` | `fix/paid-beta-blockers-20261126` | 2026-11-26 | highlife4real1989 | CLEANUP CANDIDATE — PR #1127 MERGED |
| `Worktrees/pocket-phase2` | `feat/pocket-phase2` | 2026-11-26 | highlife4real1989 | ACTIVE (local-only, not pushed) — leave alone |
| `Worktrees/pocket-stable` | `feat/pocket-pc-integration-20261126-134417` | 2026-11-26 | highlife4real1989 | ACTIVE (local-only, not pushed) — leave alone |
| `Worktrees/pr726-release-prep` | `cursor/684-studio-littbits-debit` | 2026-10-23 | highlife4real1989 | ACTIVE — open PR #726 |
| `Worktrees/pr761-ollama-route` | `feat/ollama-route-order` | 2026-10-31 | devin-ai-integration[bot] | ACTIVE — open PR #761 |
| `Worktrees/premature-stop-recovery` | `fix/agent-premature-stop-recovery` | 2026-11-10 | qwen-code | ACTIVE — open PR #864 |
| `Worktrees/public-site-walk-fixes-20261116` | `fix/public-site-walk-fixes-20261116` | 2026-11-16 | highlife4real1989 | ACTIVE — open PR #1019 |
| `Worktrees/run-settlement-deploy-gate-20261127` | `fix/run-settlement-deploy-gate-20261127` | 2026-11-27 | highlife4real1989 | ACTIVE (local-only, not pushed) — this session's hardening worktree |
| `Worktrees/sentinel-browser-probe` | `feat/sentinel-browser-security-probe` | 2026-11-25 | highlife4real1989 | ACTIVE — open PR #1118 |
| `Worktrees/sentinel-reliability` | `feat/sentinel-platform-health` | 2026-11-25 | highlife4real1989 | ACTIVE — open PR #1117 |
| `Worktrees/studio-browser-security-fix` | `fix/studio-browser-phishing-false-positive` | 2026-11-25 | highlife4real1989 | ACTIVE — open PR #1115 |
| `Worktrees/studio-canvas-file-ssot` | `studio/canvas-file-ssot` | 2026-10-26 | highlife4real1989 | ACTIVE — open PR #744 |
| `Worktrees/studio-command-palette` | `feat/studio-command-palette` | 2026-11-10 | qwen-code | ACTIVE — open PR #885 |
| `Worktrees/studio-dead-code` | `chore/studio-dead-components` | 2026-11-10 | qwen-code | ACTIVE — open PR #884 |
| `Worktrees/studio-dockable` | `feat/studio-dockable-workspace` | 2026-11-01 | devin-ai-integration[bot] | ACTIVE — open PR #764 |
| `Worktrees/studio-integration` | `integration/studio-final-20261119` | 2026-11-19 | highlife4real1989 | ACTIVE (local-only, not pushed) — leave alone |
| `Worktrees/studio-modernization-20261120` | `fix/studio-deploy-execute-verify-evidence-20261120` | 2026-11-20 | highlife4real1989 | ACTIVE — open PR #1088 |
| `Worktrees/studio-route-handoffs` | `fix/studio-route-handoffs` | 2026-11-10 | qwen-code | ACTIVE — open PR #888 |
| `Worktrees/supabase-prod-guards` | `fix/supabase-prod-target-guards` | 2026-10-29 | devin-ai-integration[bot] | ACTIVE — open PR #756 |
| `Worktrees/supermemory-v5` | `fix/supermemory-v5-api` | 2026-11-16 | highlife4real1989 | ACTIVE — open PR #1025 |
| `Worktrees/umami-analytics` | `feat/umami-analytics` | 2026-11-06 | qwen-code | ACTIVE — open PR #817 |
| `~/.codex/worktrees/2600/Canonical-2026` | `fix/staging-followup-provider-timeout-20261121` | 2026-11-21 | highlife4real1989 | REVIEW — pushed, no PR ever opened |
| `~/.codex/worktrees/8805/Canonical-2026` | `release/studio-readiness-gates-20261124` | 2026-11-24 | highlife4real1989 | ACTIVE — open PR #1111 |
| `~/.codex/worktrees/codex-looks-2026-11-25/Canonical-2026` | `agent/codex-looks-2026-11-25` | 2026-11-25 | highlife4real1989 | ACTIVE (local-only, not pushed) — leave alone |

**4 cleanup candidates** (branch merged, worktree not yet removed):
`Worktrees/acc-09-rebase` (#1136), `Worktrees/cli-hardening-20261125` (#1126),
`Worktrees/litt-looks-20261125` (#1124), `Worktrees/paid-beta-blockers-20261126`
(#1127). Not removed by this pass — per AGENTS.md, this audit does not take
destructive cleanup action; routing only. Verify no uncommitted work before
removing (`git -C <path> status`).

**2 need manual review, not auto-cleanup:** `fix/provider-reliability-p0-20261122`
(PR #1096 closed without merging — confirm whether superseded or abandoned
before touching) and `fix/staging-followup-provider-timeout-20261121` (pushed
to origin, no PR ever opened — confirm intent before touching).

**11 local-only worktrees** (branch never pushed to origin) are presumed
active in-progress agent work and were left untouched by this refresh.

## 2026-11-27 LiTT CLI final ownership transfer

- Worktree: `C:\LiTT\Worktrees\cli-final-qualification-20261127`
- Branch: `codex/cli-final-qualification-20261127`
- Status: FINAL QUALIFICATION COMPLETE — retained as-is, not pushed or merged
- Owner: **Devin**
- Codex: ownership released; development stopped

## 2026-11-29 PR #1162 ownership transfer — Codex

- PR: #1162 "CLI unification: account sync, ask execution-host fix, event projection, workspace hygiene"
- Worktree: `C:\LiTT\Worktrees\cli-unification-20261129`
- Branch: `fix/cli-unification-20261129`
- HEAD SHA: `cbe6130c3` (final documentation-aligned PR head; executable candidate `ec540fcfad59230e6c1d393ad49053ff7a99aea0`; targeted source repair `ffeb7b884e20a9ab8b76327972c65287eb043006`; supersedes Claude checkpoint `ed346899770dd3047b3c0da6fd4be99bbc339799`).
- CI: fresh checks must complete for final HEAD `cbe6130c3`; earlier 12/12 green evidence applies only to `ed3468997`. PR state OPEN, draft, mergeable, **not merged**.
- Status: implementation frozen and pushed for Devin's exact-SHA Windows and Termux delta acceptance. No merge, canonical rebuild/relink, runtime promotion, reboot, or deployment performed. Canonical runtime and all rollback/worktree state preserved.
- Outstanding (acceptance/process gaps, not CI defects): Devin must qualify the changed model-resolution, approval-denial, and non-Git receipt paths at `ec540fcfa`; physical Termux acceptance remains blocked with no attached device. Canonical rebuild/relink/merge/promotion require separate explicit approval. Full detail: `.devin/codex-pr1162-final-acceptance-handoff-20261129.md`, `docs/litt-cli-next/pr1162-release-closeout-2026-11-29.md`, and `.devin/cli-unification-termux-handoff-20261129.md`.
- Owner: **Codex**
- Claude: ownership released; development stopped per user instruction 2026-11-29.

## 2026-11-30 PR #1162 acceptance update — Devin

- Fresh CI at frozen HEAD `cbe6130c3`: 12/12 required checks PASS.
- Windows delta acceptance at `cbe6130c3` (rebuilt worktree dist): all Codex
  repair surfaces PASS — stored-model block (both branches), fresh-profile
  Builder 8K + LiTT identity, approval-denial single receipt/no retry,
  non-Git human receipt, doctor/ask alignment, timeout/orphan hygiene.
- New combined Pocket candidate built this session:
  `C:\LiTT\Worktrees\unified-acceptance-r2`, branch
  `test/unified-acceptance-20261129-r2` (pushed), HEAD `395c1a0ec` —
  `ed11d4a9` + merge of `cbe6130c3` (one ask.ts conflict resolved; see
  `.devin/pr1162-final-acceptance-results-20261129.md`). Spot checks PASS.
- Termux/Android physical acceptance: **BLOCKED — no device attached**
  (`adb devices` empty). All device sections remain unqualified.
- Canonical/global link/rollback runtimes verified untouched. No merge,
  relink, promotion, or deploy performed.
- Full evidence: `.devin/pr1162-final-acceptance-results-20261129.md`.

## 2026-11-30 PocketOS + LiTT CLI â€” FINAL COMPLETE, maintenance-only

- **Scope closed:** PocketOS phone-to-PC inference bridge + LiTT CLI unified
  acceptance. PR #1166 merged -> main @`4bf46ebe`; canonical main now
  @`8d605f59` on all three checkouts (phone `~/litt-canonical`, PC
  `C:\LiTT\Canonical-2026`, WSL `~/litt-canonical`) â€” all fast-forwarded,
  no local work lost.
- **Frozen qualified runtime:** active pointer
  `~/.config/pocket/runtime-root` (Termux) = `C:\LiTT\pocket-rc-4bf46ebe`
  (detached @`4bf46ebe`, dist sourceSha exact). Tree-identical to tested
  candidate `d00f3b87`; `packages/`+`tools/` identical to `8d605f59`.
- **Rollback artifacts preserved:** PC runtime dirs `C:\LiTT\pocket-rc*`
  all intact (@dd39bf58, @4bf46ebe, @e8d87cd1, @6e23ee33, @d00f3b87,
  @62a1698f x2, @be1e4bff); phone `~/.config/pocket/runtime-root.bak-*`
  (6 backups). Rollback = repoint runtime-root to any .bak target.
- **Maintenance-only mode:** defect fixes require reproducible regression
  evidence. Do NOT reopen completed development, rerun qualification, or
  merge/deploy without explicit owner authorization.
- **Worktree ownership RELEASED** (branches preserved on origin):
  - Phone `~/litt-worktrees/`: `pocket-integration-20261126-133843`,
    `pocket-integration-20261128`, `pocket-phase2`,
    `pocket-release-20261126-145932`, `unified-acceptance`,
    `cli-unification-acceptance` - PocketOS lanes complete. 2026-11-30:
    5 clean worktrees REMOVED (branches preserved); `pocket-integration-20261126-133843`
    retained - 7 uncommitted source edits (agent-loop/ask/ollama-route + tests),
    owner decision needed (wip commit or abandon).
  - PC `C:\LiTT\Worktrees\`: `cli-combined-20261129`,
    `cli-unification-20261129`, `unified-acceptance-r2`, `acceptance-ws`,
    `acceptance-persistent` â€” acceptance complete; `acceptance-persistent`
    keep until promotion window fully closes, then cleanup per policy.
- **Coordination â€” website release agent:** PocketOS/CLI lane is closed.
  Production deployment remains FROZEN pending explicit authorization.
  Supabase credentialed schema verification remains an open URGENT item
  for the deploy lane only (PR #1166 added no migrations - N/A to CLI).
  PC canonical dist remains built @`4bf46ebe` (packages-identical to
  `8d605f59`; rebuild only if packages change).
- **Evidence:** Termux `~/POCKET-HANDOFF.md` (final sections),
  `C:\LiTT\Handoffs\POCKET-OS-COMPLETE-20261130.md`,
  `POCKET-FINAL-{ACCEPTANCE,COMPLETION}-D00F3B-20261130.md`.
- Owner: Devin (acceptance lane). All prior owners released.

## 2026-11-30 Studio/CLI remediation — ownership and Task 5 closeout

- Worktree: `C:\LiTT\Worktrees\studio-cli-remediation-20261130`
- Branch: `fix/studio-cli-remediation-20261130`, HEAD `04f51eb93` (unchanged by
  Task 5 — verification only, nothing required a fix).
- Plan: `docs/superpowers/plans/2026-11-30-studio-cli-remediation.md`; ledger:
  `.superpowers/sdd/2026-11-30-studio-cli-remediation/progress.md` (gitignored,
  local to this worktree). Tasks 1-4 (ACC-06 verifier evidence, bounded lazy
  tool loading, Studio reasoning isolation, CLI welcome/16-command slash
  panel) were already complete before this session, each committed
  individually with passing focused tests.
- Owner: **Claude** (this session), taking over Task 5 (branch verification
  and evidence) only. No prior agent handoff doc, Docker/PostgreSQL issue, or
  "Codex session" was found anywhere in this worktree or `.devin/` — a request
  framed around those did not match this worktree's actual (clean, already-
  green) state; verified directly against `git status`/`git log`/the SDD
  ledger before proceeding, per owner instruction after the mismatch was
  flagged.
- Task 5 result: all targeted regressions (223/223), root+CLI typecheck
  (clean), root+CLI build (clean), full CLI Vitest (3448 passed/6 skipped/0
  failed), full root Vitest (11109 passed/89 skipped/**1 failed**) — the one
  failure (`src/lib/projects/preview-asset-manifest.test.ts`, a
  `toBeLessThan(180ms)` timing assertion) is unmodified by this branch (zero
  diff vs `main`) and passed 17/17 in isolation; treated as a pre-existing
  CPU-contention flake from concurrent full-suite runs, not a regression — not
  fixed, reported here by name per the plan's own instruction.
- No deploy, no merge, no protected-system file touched (billing, Chatterbox,
  bridge, capability-gate/approval-policy, provider selection, model config
  all absent from `git diff main...HEAD`).
- **Closeout (SHA `94d0b8937`):** pushed, PR #1172 opened. GitHub Actions CI
  caught a real environment-specific defect local runs missed: a brand-new
  Task-4 test full-Ink-rendered `<Header>` and read it synchronously —
  reliable on Windows, never resolved on the Linux runner (confirmed genuine
  by a timeout, not just slow). Root-caused and fixed by extracting the
  header's lane-text derivation into an exported `formatHeaderLaneText`
  (matching `header-badge.test.ts`'s existing documented rationale for
  avoiding a full Ink render harness for this component) and asserting on it
  directly — no behavior change. All 8 required CI checks green on
  `94d0b8937`: Build and Type Check (19m24s, full root+CLI suites),
  Companion typecheck, Diagnose RAILWAY_TOKEN scope, J2b Studio Hue Gate,
  LiTT Shell Type Check and Frontend Build, Lighthouse, Terminal Server
  Tests, gitleaks. Devin Review passed trivially (no credits, did not
  review).
- **MERGED** (owner-authorized 2026-11-30 20:38 ET): synced twice more with
  fast-moving `main` (28 commits, then 1 more) via clean 3-way merges — no
  textual conflicts on either sync; both re-verified with full root+CLI
  regression suites (clean in isolation; two apparent failures under
  concurrent-suite CPU contention were confirmed pre-existing/unrelated —
  `preview-asset-manifest.test.ts` timing assertion and
  `publishing-integrity.test.ts`'s borderline 5s timeout, neither touched by
  this branch) and green CI on each synced SHA. Merge commit
  `e4fd31ae2ca774e40fa729bc0d03095b93ad225c`, mergedAt 2026-12-01T02:44:58Z.
  Confirmed no auto-deploy workflow fired on the merge (only Build and Type
  Check / Secret scanning / Companion ran, same as every other main commit);
  `staging-deploy.yml` remains `workflow_dispatch`-only; no production
  deploy workflow exists in `.github/workflows`. **Production deployment
  was NOT performed or triggered.** PR:
  https://github.com/LabsConnected/litlabs-website/pull/1172

## 2026-12-01 Production governance incident — root-caused and fixed, PR #1176

Unrelated to #1172: Claude found production `litt-shell` auto-redeploying
every 5-30 min starting ~15:31 UTC (same SHA each time), traced to
`deploy.execute` (self-infra-redeploy tool, NOT customer publishing) firing
during the automated staging acceptance run's publishing-integrity journey
— staging has `LITT_ENABLE_INFRA_DEPLOY=1` + Railway creds pointing at
litt-shell's own production IDs, and the acceptance harness auto-approves
mutations. Third occurrence of this bug class (golden runs `35056919596`,
`41505296694`). Full timeline/evidence: `.devin/INCIDENT-PRODUCTION-GOVERNANCE-20261201.md`
(local only, not committed). Fix: `resolveDeployConfig()` now requires a
freshly-set exact-match confirmation + a second opt-in for known production
targets — fails closed against today's actual (unconfirmed) staging config.
PR (open, not merged): https://github.com/LabsConnected/litlabs-website/pull/1176.
Also prepared (not deployed) an owner-only live Gemini probe
(`/api/admin/gemini-probe`) to verify billing/availability with real
evidence without touching `GEMINI_DISABLED`. Owner approval still needed
to merge #1176, to confirm whether today's two manual production deploys
(`36aa9ec5` 11/30, this incident 12/01) were otherwise authorized, and to
decide on Railway-side permanent fixes (environment deployment protection,
staging/production credential separation) that are dashboard-only and
outside this session's tool access.

**UPDATE 2026-12-01 ~18:32 UTC — PR #1176 MERGED, coding assignment
closed.** Final main SHA `6bd816de7c0a7dd3686bbefef0fbd4f610f04e60`.
Verified directly: the merge's push webhook attempted a deploy against
litt-shell production, status SKIPPED (freeze held) — no production
deployment resulted. 3 commits, all CI green, 0 commits behind main
throughout. Full fix: fail-closed target-confirmation gate in
resolveDeployConfig, owner-only execution AND owner-only discovery for
deploy.execute (mirrors the existing terminal.execute owner-gate pattern),
the admin `/api/deploy/trigger` route routed through the same gate, and
the actual auto-approval mechanism (`prod-mobile-golden.mjs` treating
deploy.execute as an interchangeable delegate of project.deploy) fixed at
the source. **Incident stays OPEN**, pending two things outside this
session's access: (1) independent Supabase/Stripe verification — queries
prepared in `.devin/SUPABASE-STRIPE-VERIFICATION-QUERIES-20261201.md`,
not run; (2) Railway credential-scope separation — checklist prepared in
`.devin/RAILWAY-CREDENTIAL-SEPARATION-CHECKLIST-20261201.md`, not
executed. Also unconfirmed: whether staging picking up this fix on its
next redeploy actually stops the recurring "Staging Builder Acceptance"
loop from ever reaching Railway again (staging was still on the pre-fix
commit as of this update).

**UPDATE 2026-12-01 ~18:40 UTC — containment extended to all 5 production
services; acceptance workflow disabled.** `web` and `litt-voice-worker` had
NO deploy freeze at all (auto-deploying on every push, unprotected the
whole time — `web` auto-deployed `194654f8f` at 16:37 UTC with no manual
trigger). `litlabs-voice-proxy` had only a normal build-path scope, not the
freeze marker. All three now carry `__release-frozen_2026-11-27__/**`,
applied live via Railway's update-service (confirmed config-only, does not
redeploy/restart — verified no new deployment or health-check regression
resulted). All 5 production services are now equally protected. The
"Staging Builder Acceptance" GitHub Actions workflow (id 408941302) is
disabled (`disabled_manually`) pending credential isolation — re-enable
with `gh workflow enable 408941302`. Current integrated staging candidate:
main tip `6bd816de7` (confirmed ancestor of `origin/main`, includes PR
#1176 in full). Supabase verification queries consolidated into one
runnable file: `.devin/SUPABASE-VERIFICATION-PACKAGE-20261201.sql`.
Railway checklist extended with a disposable-environment negative-test
design (Step 4.5) that never touches real production. Incident remains
OPEN pending: Supabase/Stripe query results, Railway token-scope
determination, and staging's first run against the fixed commit.


**UPDATE 2026-12-01 ~21:00 UTC — LiTT CLI interactive remediation merged + promoted.** PR #1177 merged as `cc290f6e3` (all CI green on `5a3c3cc5d`). Global `litt` now links to `C:\LiTT\Worktrees\litt-cli-release-cc290f6e\packages\litt-cli` (detached @ `cc290f6e3`, clean build) — **KEEP that worktree, it is the installed CLI target.** Rollback: `pnpm link --global` from `Canonical-2026\packages\litt-cli`. Source worktree `Worktrees/litt-cli-interactive-remediation-20261201` (branch merged) is a cleanup candidate after review; it holds untracked probe scratch files. Full handoff: `.devin/CLI-INTERACTIVE-REMEDIATION-RELEASE-2026-12-01.md`. Physical ConPTY verification on installed build: acceptance proof all PASS, failure-view proof 13/13 PASS.

## 2026-12-06 LiTT CLI stable release `612e5330f` — MAINTENANCE-ONLY

- **Accepted stable release:** `612e5330f9f473fbfbac3509c91f975c53a751d0`
  (branch `agent/cli-fusion-branding-20261206`). Owner accepted per
  `.devin/STABLE-RELEASE-612e5330f-2026-12-06.md`; qualification +
  install-completion evidence in the sibling `.devin/FINAL-QUALIFICATION-*`
  and `.devin/INSTALL-COMPLETION-*` docs.
- **Frozen installs (do not rebuild/relink without demonstrated defect +
  owner approval):** global `litt` → `C:\LiTT\Runtime\CLI\litt\packages\litt-cli`;
  `C:\LiTT\Install\litt\packages\{litt-cli,litt-agent-core}`; Android
  `~/bin/litt` → `~/litt-rc` (Termux). All `dist/.build-meta.json` verified
  `sourceSha=612e5330f…` on 2026-12-06. `litt-models` untouched @ `8cf342257`.
- **Rollback:** 8 `dist.prev-*` snapshots per Windows package tree
  (incl. `dist.prev-457d9574b` pre-release baseline); Android
  `dist.prev-8cf342257`+. Functionally verified both platforms.
- **Worktree:** `C:\LiTT\Worktrees\cli-fusion-branding-20261206` @ `612e5330f`
  — RETAINED (build source for installed dist). Branch PUSHED to origin
  2026-12-06 (gitleaks-clean, no workflows triggered — deploys are
  dispatch-only) with annotated tag `litt-cli-stable-612e5330f`. Fresh-clone
  recovery verified. Also preserved via boundary-limited bundle in
  `E:\LiTT\Backups\litt-cli-stable-612e5330f-20261206\` (supplementary only —
  canonical repo is shallow; origin is the authoritative offsite copy).
- **Encrypted offsite:** full package (bundle + docs + rollback manifest)
  uploaded to `littcrypt:/litt-cli-stable-612e5330f-20261206/` (B2 crypt
  remote) and verified — docs byte-checked, bundle size-checked.
- **Recurring backup restored:** `LiTT-BackupDaily` + `LiTT-BackupVerify`
  re-enabled post-audit (next runs 2026-12-07 02:30 / 2026-12-13 05:00).
  `LiTT-BackupSupervisor` still disabled — needs elevated enable (owner).
  No duplicate jobs across Windows/Android (disjoint scopes, verified).
- **Mode:** maintenance-only. No new features, model downloads, paid
  services, production deploys, or migrations. Inference stays Ollama-first,
  $0 budget; REMOTE cloud remains owner-blocked.
- **Open owner item:** physical Android reboot verification (only remaining
  qualification test). Known accepted issues: small-model arithmetic errors,
  cosmetic `Files changed` noise in non-git dirs, residual model path
  mangling (fails truthfully).
- **Backup caveat (resolved):** tasks had been disabled since the 2026-11-13
  incident; `LiTT-BackupDaily`/`LiTT-BackupVerify` re-enabled 2026-12-06,
  `LiTT-BackupSupervisor` pending elevated enable. See bullets above.

## 2026-12-28 Studio staging qualification — Studio AI on Cloudflare, Brain pending

- **Worktree:** `C:\LiTT\Worktrees\studio-port-shell-20261227`
- **Branch:** `agent/studio-port-shell-20261226-rebase` (pushed)
- **HEAD:** `2c3bea8c5` (docs); verified staging build is
  `fa6a554577b5f94afb61acf3c5783328ee135fae` (commits `40e2477f9`,
  `6190a63cc`, `fa6a55457`, docs `e2ce59045`, `2c3bea8c5`).
- **Status:** ACTIVE — staging qualification and Brain coordination lane.
  Staging only; no merge, no production promotion/deploy.
- **Verified on staging (2026-12-28 17:20 UTC):** `/api/health` is `ok` with
  build `fa6a55457`; simple chat, streaming Studio SSE, and buffered Studio
  regenerate all completed with `provider: cloudflare` on the free Workers AI
  lane. No paid fallback was used. Cloudflare account is Workers Free
  (10,000 Neurons/day); usage was 170.37 Neurons at 17:12 UTC. E2B and hosted
  terminal execution remain disabled.
- **Shared Brain:** blocked on the staging-only `LITT_BRAIN_KEY`. The webhook
  path fails safe to no Shared Brain context and logs
  `brain_context_unavailable reason="key_unset"`. `LITT_BRAIN_V1_STUDIO_BLOCK`
  is off. Handoff and exact Windows path for Freebuff Master:
  `C:\LiTT\Worktrees\studio-port-shell-20261227\docs\qa\freebuff-master-brain-handoff-20261228.md`.
- **Coordination rule:** setting `LITT_BRAIN_KEY` is an environment-only change.
  It needs no rebuild or code change and does not alter the verified Studio
  build; the Brain fetch is fail-safe. Keep `LITT_BRAIN_V1_STUDIO_BLOCK` off
  until Freebuff Master confirms and the Brain migrations are approved. After
  the key is set in staging, re-check `/api/health`, send one Studio chat turn,
  confirm logs no longer show `reason="key_unset"`, clean up the test project,
  and never commit or print the key.
- **Owner:** Freebuff (Buffy) — staging qualification. Retain this worktree
  while staging qualification and Brain coordination continue.
