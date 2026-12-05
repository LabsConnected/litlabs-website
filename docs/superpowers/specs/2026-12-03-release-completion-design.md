# LiTT Release Completion Design

## Intent

Finish LiTTree LabStudios through evidence-backed closure, not another broad audit cycle. The release program preserves verified work, fixes only reproduced gaps, and maintains one durable ledger that distinguishes complete, in-progress, blocked, and approval-gated work.

## Goals

- Reconcile repository, GitHub, worktree, security, infrastructure, and acceptance claims against current evidence.
- Close reproducible defects with regression tests and exact-SHA verification.
- Keep production credentials, deployments, migrations, merges, and irreversible actions behind explicit owner approval.
- Freeze one release-candidate SHA only after implementation and security recovery are complete enough to begin qualification.
- Produce a final GO/NO-GO report whose claims point to commands, artifacts, or provider evidence.

## Non-goals

- No new product scope, alternate Studio architecture, or duplicate execution systems.
- No opportunistic changes to protected routing, capability, auth, provider-selection, deployment, or destructive-action systems.
- No production deploy, migration, merge, charge, credential revocation, or irreversible cleanup without explicit approval.
- No cleanup of untracked canonical evidence or other agents' worktrees during implementation.

## Constraints

- Work occurs in `C:\LiTT\Worktrees\release-completion-20261203` from live main SHA `cc4bb4a56e65612d0c0ff70d176b7e555577c0f0`.
- `C:\LiTT\Canonical-2026` stays read-only because it is on merged PR #1176's branch, 55 commits behind main, with extensive untracked evidence.
- Local and staging work may proceed when reversible and authorized; all production boundaries remain explicit.
- Tests must be observed RED before implementation and GREEN afterward; final claims require fresh verification.
- Secrets are handled by name/status only and never printed, logged, committed, or copied into the ledger.

## Approaches

1. **Big-bang remediation:** change all subsystems before qualification. Rejected because it destroys causal evidence, creates merge conflicts with open PRs, and makes exact-SHA acceptance unmanageable.
2. **Audit-only release review:** inventory gaps without implementing them. Rejected because the directive requires closure rather than another report.
3. **Evidence-gated release train (selected):** maintain a single master ledger, execute bounded subsystem plans in priority order, and freeze the candidate only when implementation and security gates allow qualification. This preserves already-verified work and makes every remaining blocker explicit.

## Execution order

1. Establish current truth and the completion ledger.
2. Finish P0 security recovery preparations and stop at production approval boundaries.
3. Close reproduced CLI lifecycle/persistence gaps and reconcile open CLI PRs.
4. Reconcile Studio, AI, auth, data, billing, infrastructure, performance, website, and documentation streams with focused plans and tests.
5. Freeze one candidate SHA and run the required consecutive acceptance gates.
6. Produce the final release report and owner approval package.
