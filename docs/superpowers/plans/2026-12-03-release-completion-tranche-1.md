# LiTT Release Completion Tranche 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Establish authoritative release truth and close the reproduced Windows CLI session-persistence gap without crossing production approval boundaries.

**Architecture:** Use a dedicated worktree at live main, a repository-level completion ledger for durable status, and small test-first changes to the existing session store. Keep the session store synchronous and dependency-free; add bounded Windows replacement retry and structured failure evidence rather than introducing a second persistence path.

**Tech Stack:** TypeScript, Node.js `fs`, React/Ink, Vitest, pnpm workspaces, GitHub CLI.

**Spec:** `docs/superpowers/specs/2026-12-03-release-completion-design.md`

## Global Constraints

- Do not merge, deploy production, migrate production, rotate/revoke production credentials, create live charges, or perform irreversible cleanup without explicit owner approval.
- Preserve local-model routing, LOCAL/REMOTE behavior, capability gates, auth behavior, approval safety, Railway transport, provider selection, and destructive-command protections.
- Never print, log, commit, or expose secret values.
- Preserve canonical untracked evidence and every other worktree's uncommitted changes.
- Implement behavior changes test-first and run the complete affected package suite before completion.

## Review Focus

- Windows temporarily denies replacement of `sessions.json`; saving retries briefly and does not lose the prior file.
- Windows permanently denies replacement; the error names the exact target and explicitly states whether the current turn was saved.
- A save failure remains inspectable at narrow terminal widths through expandable activity detail.
- Retry never applies to non-transient errors and never loops without a bound.
- Existing cross-process lock, atomic-write, and interrupted-write guarantees remain intact.

---

### Task 1: Authoritative completion ledger

**Files:**
- Create: `RELEASE-COMPLETION-LEDGER.md`

**Interfaces:**
- Consumes: repository/GitHub/worktree/security evidence gathered on 2026-12-03.
- Produces: the status vocabulary and durable next-action record used by every later release tranche.

- [ ] **Step 1: Create the ledger with the exact required columns and status vocabulary**

Include Task, Priority, Status, Files affected, Git commit, Test evidence, Remaining blocker, Required approval, and Next action. Record live main/canonical divergence, active open PRs, security batches, CLI issue #1189, and the release gates without claiming unrun checks.

- [ ] **Step 2: Verify the ledger contains no secret-value patterns**

Run: `pnpm exec gitleaks detect --no-git --source RELEASE-COMPLETION-LEDGER.md --config .gitleaks.toml`
Expected: no leak finding.

- [ ] **Step 3: Commit**

Run: `git add RELEASE-COMPLETION-LEDGER.md docs/superpowers/specs/2026-12-03-release-completion-design.md docs/superpowers/plans/2026-12-03-release-completion-tranche-1.md && git commit -m "docs(release): establish completion ledger and tranche plan"`
Expected: one documentation commit; no source files changed.

### Task 2: Retry transient Windows session-file replacement failures

**Files:**
- Modify: `packages/litt-cli/src/__tests__/session-store-reliability.test.ts`
- Modify: `packages/litt-cli/src/lib/session-store.ts`

**Interfaces:**
- Consumes: existing synchronous `saveSession(input: SaveSessionInput): SessionSnapshot` and atomic sibling-temp-file write.
- Produces: unchanged public save API with bounded retries for `EPERM`, `EACCES`, and `EBUSY`, and a final error that names the target and preservation outcome.

- [ ] **Step 1: Write the failing transient-replacement regression test**

Add `retries a transient Windows rename denial and persists the session` using the real temp directory and mocked `renameSync`: first call throws an `EPERM` error, second delegates to the real function. Assert `saveSession` succeeds, the saved ID is present, and rename was attempted exactly twice.

- [ ] **Step 2: Run the focused test to verify RED**

Run: `pnpm --filter @litlabs1/litt-cli exec vitest run src/__tests__/session-store-reliability.test.ts`
Expected: FAIL because `renameSync` is attempted once and `saveSession` throws.

- [ ] **Step 3: Add the permanent-failure regression test**

Add `reports the exact sessions path and preservation outcome after bounded rename denial`: make every `renameSync` call throw `EPERM`, then assert the thrown message contains the literal temp `sessions.json` path, `EPERM`, and `current turn was not saved; previously saved sessions were preserved`.

- [ ] **Step 4: Implement bounded replacement retry**

In `session-store.ts`, add a private synchronous helper used only for the final temp-to-target rename. Retry only `EPERM`, `EACCES`, and `EBUSY` with a short fixed bounded schedule; throw immediately for every other error. After exhaustion, throw an error containing the exact target path, original code/message, and the preservation statement. Keep temp cleanup and the existing lock/atomic-write behavior.

- [ ] **Step 5: Run the focused reliability tests to verify GREEN**

Run: `pnpm --filter @litlabs1/litt-cli exec vitest run src/__tests__/session-store-reliability.test.ts`
Expected: all tests pass.

- [ ] **Step 6: Commit**

Run: `git add packages/litt-cli/src/lib/session-store.ts packages/litt-cli/src/__tests__/session-store-reliability.test.ts && git commit -m "fix(cli): retry transient Windows session saves"`
Expected: one focused source/test commit.

### Task 3: Preserve full session-save failure detail in the CLI

**Files:**
- Create: `packages/litt-cli/src/ink/session-persistence-status.ts`
- Create: `packages/litt-cli/src/__tests__/session-persistence-status.test.ts`
- Modify: `packages/litt-cli/src/ink/controller.ts`

**Interfaces:**
- Consumes: a thrown session-store error whose message includes the exact path and preservation outcome.
- Produces: `sessionPersistenceFailure(error: unknown): Pick<ActivityEntry, "type" | "tag" | "semantic" | "text" | "fullText">`, used by the controller so the summary stays short and Ctrl+O/Ctrl+G reveals the full error.

- [ ] **Step 1: Write the failing activity-evidence test**

Assert the wished-for `sessionPersistenceFailure` output uses `type: "error"`, `tag: "SAVE"`, `semantic: "failed"`, a short `text` that states the current turn was not saved and directs the user to details, and `fullText` containing the complete literal Windows path and reason.

- [ ] **Step 2: Run the focused test to verify RED**

Run: `pnpm --filter @litlabs1/litt-cli exec vitest run src/__tests__/session-persistence-status.test.ts`
Expected: FAIL because the module/function does not exist.

- [ ] **Step 3: Implement the pure activity formatter and wire the controller**

Create the formatter with the exact signature above. Replace the session-save catch's generic `act(...)` call with `store.actions.addActivity(...)`, adding only `id` and `ts` around the formatter output. Preserve the existing 60-second warning throttle.

- [ ] **Step 4: Run focused persistence and activity tests to verify GREEN**

Run: `pnpm --filter @litlabs1/litt-cli exec vitest run src/__tests__/session-persistence-status.test.ts src/__tests__/session-store-reliability.test.ts src/__tests__/activity-stream-stage1.test.tsx`
Expected: all tests pass.

- [ ] **Step 5: Commit**

Run: `git add packages/litt-cli/src/ink/session-persistence-status.ts packages/litt-cli/src/__tests__/session-persistence-status.test.ts packages/litt-cli/src/ink/controller.ts && git commit -m "fix(cli): expose complete session-save failure details"`
Expected: one focused source/test commit.

### Task 4: Tranche verification and CLI PR reconciliation

**Files:**
- Modify: `RELEASE-COMPLETION-LEDGER.md`

**Interfaces:**
- Consumes: Tasks 1–3 commits plus live GitHub state for issue #1189 and PRs #1188/#1153.
- Produces: current exact-SHA evidence and explicit owner decisions without merging or closing anything.

- [ ] **Step 1: Run CLI qualification**

Run: `pnpm --filter @litlabs1/litt-cli exec tsc --noEmit`
Expected: exit 0.

Run: `pnpm --filter @litlabs1/litt-cli exec vitest run`
Expected: all non-skipped tests pass.

Run: `pnpm --filter @litlabs1/litt-cli build`
Expected: exit 0.

- [ ] **Step 2: Run root compatibility checks**

Run: `pnpm type-check`
Expected: exit 0.

Run: `pnpm test`
Expected: all non-skipped tests pass; report every failure by name if the baseline is not green.

- [ ] **Step 3: Reconcile the named issue and PRs in the ledger**

Record: #1189 completion-state/timer work already landed in #1177; this tranche closes the session-save acceptance gap; #1188 remains an open, mergeable draft with green CI at `3d326cc6d`; #1153 remains open/mergeable with green CI and a one-file cookie-store polling fix. Do not merge, close, rebase, or push without owner approval.

- [ ] **Step 4: Commit**

Run: `git add RELEASE-COMPLETION-LEDGER.md && git commit -m "docs(release): record tranche one verification"`
Expected: ledger points to exact commands, results, and commits.
