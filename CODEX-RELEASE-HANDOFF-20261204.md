# Codex release handoff — 2026-12-04

## 1. Current repository state

- Canonical `C:\LiTT\Canonical-2026`: branch `main`, working HEAD `0cb6bfc1dc307cc46cc0023631541915ecccf731`; `origin/main` and merged main are `10b735c540c39a0f722d0162caf8bcd087d3a3ac`. Canonical is 52 commits behind and has about 194 pre-existing untracked artifacts. It was not updated or cleaned.
- Qualification worktree: `C:\LiTT\Worktrees\codex-qualification-system-20261203`, branch `codex/qualification-system-20261203`, starting HEAD `517f10fa940794faf878eda8ad78463f296ba8e0`.
- Release worktree: `C:\LiTT\Worktrees\release-completion-20261203`, branch `codex/release-completion-20261203`, HEAD `2bf93c2393c779c91500118edfdc3bef7e835d43`; do not modify because #1194 is merged.
- Android: `litt-phone:~/litt-rc`, branch `codex/release-completion-20261203`, HEAD `10b735c...`; preserve untracked `packages/*/dist.prev-20261203/`, `rc-verify2.txt`, and `rc-verify3.txt`.
- Qualification checkpoint changes: modified `qualification/requirements.json`; this handoff is added. No product file changed; nothing was staged before this checkpoint.
- #1190: OPEN/draft, MERGEABLE/BEHIND, head `da4d24afb62c64d27d22fedf64191c2946df3aee`; recorded checks green on older base `cc4bb4a5`.
- #1196: OPEN, MERGEABLE/BEHIND, head `d5339098c0a83ca090eba5c8985bbb13b641c528`; required Build and Type Check failed; other recorded checks green.
- Integration order: qualify both in parallel; with owner approval integrate #1190 first, refresh #1196 on the resulting main, integrate only after required CI is green, then freeze the new SHA for acceptance. No merge is authorized from this branch.

## 2. Completed engineering work

- #1194 merged as `10b735c...`; PR head `2bf93c239...` and merge commit have identical tree `e34a0bbc4e8c57e572cb21d61a0ddfdc904f0595` and an empty diff.
- Inherited merged functionality: execution-evidence gating; deterministic sequential/direct operations; bounded argument recovery/dedupe; atomic turn settlement/stale callback guards; date/freshness routing; Termux non-interactive config/routing; greeting/fast-model latency routing; replace-text corruption repair.
- Independently verified this session: Git tree equivalence; final GitHub check set; Windows build metadata/doctor; CMD/direct launcher; PowerShell profile launcher failure; Android HEAD/tree/build metadata through authorized SSH; #1190/#1196 synthetic merge compatibility; #1196 failing assertions.
- Inherited, not rerun: Android 31/31 TUI at `5477e16db`; Windows/Android 10/10 direct operations on predecessor heads; earlier Studio/Stripe results in `RELEASE-COMPLETION-LEDGER.md` and `.devin/STAGING-ACCEPTANCE-CHECKLIST-2026-12-02.md`.
- Final #1194 checks green at `2bf93c239`: Build and Type Check, Terminal Server, Companion/Android export, Repair eval on Ubuntu/Windows/macOS, Lighthouse, Studio hue, LiTT Shell, token diagnostic, gitleaks, Devin Review.
- Artifacts: merged `QUALIFICATION-RESULTS.json`, `RELEASE-COMPLETION-LEDGER.md`; Windows `C:\LiTT\Install\litt\packages\litt-cli\dist\.build-meta.json`; Android `~/litt-rc/packages/litt-cli/dist/.build-meta.json`.

## 3. Canonical qualification registry

- Exact-SHA PASS recorded: CLI-INSTALL-002, CLI-AGENT-002/003/004/006/007, CLI-TYPE-001, CLI-CORE-001, CLI-TEST-001, CLI-BUILD-001.
- FAIL: none. The broken PowerShell profile function is a visible limitation, not hidden.
- Pending/UNVERIFIED: CLI-AGENT-001 dependency-plan journey; CLI-AGENT-005 checkpoint/resume; broad CLI auth/model/chat/code/git/tool/TUI/utility/security journeys; all Studio requirements; remaining infra/publish requirements.
- BLOCKED: CLI-MOBILE-001/002, owner/security infrastructure gates, publishing recovery, RELEASE-001..005. RELEASE-002 and RELEASE-004 name exact candidate without false PASS.
- Validate: `cd C:\LiTT\Worktrees\codex-qualification-system-20261203 && node --test qualification/tests/registry.test.mjs`.
- If the integrated SHA changes: `pnpm --dir packages/litt-cli build`; `pnpm --dir packages/litt-cli exec tsc --noEmit`; `pnpm --dir packages/litt-cli exec vitest run`; `pnpm --dir packages/litt-agent-core test`.
- Android identity: `ssh litt-phone 'cd ~/litt-rc && git rev-parse HEAD && git rev-parse HEAD^{tree} && cat packages/litt-cli/dist/.build-meta.json'`.

## 4. CLI qualification

- PR #1194 merged at `10b735c540c39a0f722d0162caf8bcd087d3a3ac`.
- Windows: build metadata `sourceSha=10b735c...`, version `0.1.1`; doctor reports Build Fresh. CMD `where litt && litt --version` passes; direct `C:\nvm4w\nodejs\litt.cmd --version` passes.
- Sandbox PATH lacked `litt`, which is separate. Normal-user PowerShell loads a function from `C:\Users\litbi\LiTTTools\litt-shell.ps1` that calls missing `%LOCALAPPDATA%\pnpm\litt.CMD`; it fails. Do not edit the profile without explicit scope.
- Android: exact HEAD `10b735c...`, tree `e34a0bbc...`, matching build metadata, Node `v24.18.0`, version `0.1.1`; dirty only from preserved untracked rollback/evidence artifacts.
- Direct SSH initially failed because it bypassed the configured identity. Existing alias `litt-phone` uses the authorized key and works. No replacement key or weakened auth.
- Owner still must run final-head TUI: date, weather, top-level directory listing without false COMPLETE/composer lock, create/read, Esc cancellation, scroll/resize, clean exit. Keep pending until observed.

## 5. Studio and security

- #1196 merges cleanly with `10b735c` (synthetic tree `2ad005484fe9566c39ce490c31b00657b24c4e42`). CI fails because legacy `tests/litt-health-labels.test.ts:34,66` expects `unknown`/immediate `offline`, while #1196 intentionally uses bounded `connecting` retries. Claude owns reconciliation, refresh, focused tests, and CI. Coordination: https://github.com/LabsConnected/litlabs-website/pull/1196#issuecomment-7399314795
- #1196 covers plan-route errors, wallet/health retries, visible send rejection, conversation/first-run reliability, and Supabase admin handling. It is not qualified.
- #1190 merges cleanly (synthetic tree `f3c05b299f8290584aacd7cf1024708b64ff1b29`) but is draft/behind. LiTT owns exact-base refresh and credential-isolation validation. Coordination: https://github.com/LabsConnected/litlabs-website/pull/1190#issuecomment-7399315337
- Conversation persistence, safe retries, visible errors, auth/account isolation, billing integrity, Stripe TEST, and integrated staging remain open at the final integrated SHA.
- After freeze and staging identity verification, use enabled safe workflows only: `gh workflow run staging-clerk-auth.yml -f expected_staging_sha=<40SHA>` and `gh workflow run staging-stripe-e2e.yml -f plan_id=creator_lite -f expected_staging_sha=<40SHA>`. Use `studio-e2e-isolated.yml` as configured. Do not enable/dispatch legacy Staging Builder Acceptance.

## 6. Infrastructure

- Staging was not freshly queried/deployed. Last documented staging SHA is historical `cc4bb4a56e65612d0c0ff70d176b7e555577c0f0`; recheck before use.
- Production SHA was not queried; no fresh claim. Production freezes remain untouched.
- Historical staging endpoints: `litlabslitt-shell-staging.up.railway.app`, `web-staging-544e.up.railway.app`, `litlabs-terminal-server-staging.up.railway.app`.
- Canonical owns `:3001` and terminal `:4001`; do not start duplicates. Historical bridge relay/router ports are `:4300`/`:4400`; not freshly probed.
- Android Devin processes were active in proot. Do not terminate them or remove rollback/evidence artifacts.
- Credential recovery status is in `.devin/SECURITY-RECOVERY-LEDGER-FINAL-20261202.md`. No value was exposed and no rotation, variable change, revocation, or migration occurred.

## 7. Next-agent execution plan

1. Qualification agent: validate, commit, and push this documentation-only branch.
2. Claude: reconcile #1196's two stale tests, refresh on main, run focused health tests and required CI, report exact head; no merge without approval.
3. LiTT: refresh #1190, validate credential isolation/environment scopes without changing credentials, report exact head/checks; no merge without approval.
4. Devin/Android: preserve `~/litt-rc`; provide sanitized automated evidence. Owner performs interactive TUI; record without inventing PASS.
5. After qualification and owner approval: integrate #1190, then refreshed #1196; freeze resulting main SHA; deploy only to isolated staging through approved staging-only path; run auth, Stripe TEST, isolated Studio, rollback against that exact SHA.
6. Qualification agent ingests those results and only then revisits RELEASE statuses.

## 8. Approval boundaries

- No unauthorized merges; no production deployments; no migrations; no credential rotations/revocations/variable changes; no worktree deletions; no SSH weakening/replacement keys; keep legacy acceptance disabled.

## 9. Final checkpoint

Commit only registry/handoff evidence on `codex/qualification-system-20261203`; push if authorized; do not merge. Product PR branches remain untouched.

Resume prompt:

> Continue from `C:\LiTT\Worktrees\codex-qualification-system-20261203\CODEX-RELEASE-HANDOFF-20261204.md`. Validate the registry commit, check exact #1196/#1190 heads and CI, preserve approval boundaries, and resume only the assigned lane without duplicating Claude, LiTT, or Devin.
