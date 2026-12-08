# LiTT storage manifest — 2026-12-07

**Status: audit complete; 0 bytes deleted.** Every figure below was measured on
2026-12-07 from the live 81 directories under `C:\LiTT\Worktrees`. The
referenced prior manifest `docs/litt-storage-manifest-2026-12-07.md` did not
exist in this checkout or in any worktree, so the earlier 4/11/71/9
classification could not be inherited. This manifest re-derives it from live
state; that is the only repeated scan, and it was required to avoid inventing
measurements.

## 1. Measured totals

| Metric | Bytes | GiB |
|---|---:|---:|
| Logical file bytes, all 81 directories | 121502095437 | **113.16** |
| `node_modules` (pnpm hard links to `C:\LiTT\pnpm-store\v10`) | 82766745783 | 77.08 |
| `.next` build caches | 20234232107 | 18.84 |
| Non-hardlinked / reclaimable estimate | 38735349654 | **36.08** |

The earlier "≈135.1 GiB" is an allocated-size figure; robocopy reports logical
bytes (113.16 GiB). The difference is NTFS cluster rounding and directory
overhead, not missing data.

### pnpm hard-link accounting (why node_modules is not a saving)

A sampled dependency file has **79 hard links** and the pnpm store file has
**80**. All 50 `node_modules` trees are pnpm-linked to the single store at
`C:\LiTT\pnpm-store\v10`. Deleting a worktree removes one link; the store
keeps the last link, so **deleting `node_modules` frees approximately zero
physical bytes**. Reclaimable bytes are therefore computed as
`total − node_modules` for pnpm trees, not as total size. The shared store
itself is **2.19 GiB / 118,981 files**, so the physical footprint of all 77 GiB
of logical `node_modules` is ~2.19 GiB, and it stays on disk either way. The
three large "safe" directories with no `node_modules` still hold ~1 GiB
`.next` each; those caches are real, unique bytes and are fully reclaimable.

## 2. Classification (live)

| Class | Count | Logical GiB | node_modules GiB | .next GiB | Reclaimable GiB |
|---|---:|---:|---:|---:|---:|
| ACTIVE | 8 | 14.78 | 10.99 | 2.08 | 3.8 |
| PROTECTED | 23 | 45.27 | 28.29 | 11.3 | 16.98 |
| ARCHIVABLE | 34 | 47.09 | 37.8 | 2.46 | 9.28 |
| SAFE TO REMOVE | 16 | 6.02 | 0 | 3 | 6.02 |
| **Total** | **81** | **113.16** | **77.08** | **18.84** | **36.08** |

Classification rules applied:
- **ACTIVE** — referenced by a running process, scheduled task, installed
  launcher/qualification chain, n8n bridge, or current qualification work.
- **PROTECTED** — dirty/untracked work, credentials/config, audit evidence, or
  a unique unmerged branch that must not be disturbed.
- **ARCHIVABLE** — clean and unmerged (unique commits or open PR, including
  squash-merge candidates): snapshot, verify, then remove.
- **SAFE TO REMOVE** — clean, zero untracked, HEAD reachable from
  `origin/main` (`894c526b1`) or PR recorded MERGED (covers squash merges),
  no runtime/task dependency, and no unique commits.

### ACTIVE — do not touch (8)

| dir | t | rec | k | di | un | prs | inm | lc |
|---|---|---|---|---|---|---|---|---|
| `local-project-bridge` | 2.88 | 1.31 | pnpm | 1 | 0 |  | N | 2026-11-19 |
| `cli-remediation-20261206` | 1.94 | 0.37 | pnpm | 0 | 0 |  | N | 2026-12-06 |
| `cli-fusion-branding-20261206` | 1.78 | 0.21 | pnpm | 0 | 0 |  | N | 2026-12-06 |
| `cli-presentation-polish-20261205` | 1.77 | 0.20 | pnpm | 0 | 0 |  | N | 2026-12-06 |
| `codex-qualification-system-20261203` | 1.77 | 0.20 | pnpm | 5 | 1 |  | N | 2026-12-04 |
| `n8n-brain-bridge-20261206` | 1.75 | 0.18 | pnpm | 0 | 0 |  | N | 2026-12-06 |
| `bridge-agent-stabilize-20261129` | 1.74 | 0.17 | pnpm | 0 | 0 |  | N | 2026-11-30 |
| `claude-independent-audit-20261203` | 1.15 | 1.15 | - | 0 | 0 | MERGED | Y | 2026-12-04 |

### PROTECTED — do not touch (23)

| dir | t | rec | k | di | un | prs | inm | lc |
|---|---|---|---|---|---|---|---|---|
| `studio-integration` | 5.18 | 3.59 | pnpm | 15 | 7 |  | N | 2026-11-19 |
| `studio-clone` | 3.37 | 1.83 | pnpm | 18 | 6 |  | N | 2026-10-23 |
| `beta-blockers-fix` | 3.34 | 1.75 | pnpm | 8 | 0 |  | N | 2026-11-19 |
| `pr726-release-prep` | 2.85 | 1.31 | pnpm | 1 | 1 | OPEN | N | 2026-10-23 |
| `rc-5477e16db` | 2.74 | 1.17 | pnpm | 1 | 0 |  | Y | 2026-12-03 |
| `studio-dead-code` | 2.64 | 1.08 | pnpm | 1 | 0 | OPEN | N | 2026-11-10 |
| `cli-hardening-20261125` | 2.58 | 0.84 | pnpm | 2 | 2 | MERGED | Y | 2026-11-26 |
| `litt-cli-mission-regression-20261201` | 2.44 | 0.87 | pnpm | 2 | 2 | OPEN | N | 2026-12-01 |
| `beta-merge-train` | 2.20 | 0.66 | pnpm | 1 | 1 | OPEN | N | 2026-11-05 |
| `cli-next-audit-20261126` | 1.78 | 0.20 | pnpm | 3 | 3 | MERGED | Y | 2026-11-27 |
| `litt-cli-interactive-remediation-20261201` | 1.76 | 0.19 | pnpm | 1 | 1 | MERGED | Y | 2026-12-01 |
| `litt-cli-release-cc290f6e` | 1.76 | 0.19 | pnpm | 2 | 1 |  | Y | 2026-12-01 |
| `cli-combined-20261129` | 1.76 | 0.19 | pnpm | 1 | 1 | MERGED | Y | 2026-11-30 |
| `cli-default-model-20261129` | 1.76 | 0.19 | pnpm | 6 | 6 |  | Y | 2026-11-28 |
| `paid-beta-blockers-20261126` | 1.76 | 0.19 | pnpm | 30 | 30 | MERGED | Y | 2026-11-26 |
| `kimi-cli-diagnosis` | 1.75 | 0.18 | pnpm | 11 | 3 |  | Y | 2026-11-25 |
| `litt-cli-visibility` | 1.71 | 0.17 | pnpm | 9 | 9 | OPEN | N | 2026-11-10 |
| `android-adb-control` | 1.71 | 0.17 | pnpm | 1 | 1 | OPEN | N | 2026-10-21 |
| `release-completion-20261203` | 1.65 | 1.65 | - | 0 | 0 | MERGED | Y | 2026-12-03 |
| `opencode-local-repair-20261204` | 0.18 | 0.18 | - | 1 | 1 |  | Y | 2026-12-04 |
| `studio-canvas-file-ssot` | 0.18 | 0.18 | - | 1 | 1 | OPEN | N | 2026-10-26 |
| `studio-dockable` | 0.18 | 0.18 | - | 9 | 9 | OPEN | N | 2026-11-01 |
| `pr726-staging-backup` | 0.00 | 0.00 | - | 0 | 0 |  | - | - |

## 3. SAFE TO REMOVE — exact manifest (16)

All are registered worktrees, clean, zero untracked files, and fully contained
in `origin/main`. All 16 were revalidated together at 2026-12-07 21:5x:
0 modified, 0 untracked, HEAD in `origin/main`; no running process or scheduled
task references any of them (the only launcher references in the estate are
`bridge-agent-stabilize-20261129` and `local-project-bridge`). Removal is
`git worktree remove` **without** `--force`;
the branch ref and commits stay in the canonical repository. No branch is
deleted, no reset, no history rewrite.

| dir | h | b | prs | pm | t | x | rec |
|---|---|---|---|---|---|---|---|
| `fix-starter-grant-double-credit-20261201` | a76ba3b6e | fix/starter-grant-double-credit-20261201 | MERGED | 2026-12-01 | 1.21 | 1.02 | 1.21 |
| `fix-railway-token-auth-20261201` | 0c73125ae | fix/railway-token-auth-20261201 | MERGED | 2026-12-01 | 1.21 | 1.02 | 1.21 |
| `studio-cli-remediation-20261130` | b703c76f0 | fix/studio-cli-remediation-20261130 | MERGED | 2026-12-01 | 1.15 | 0.96 | 1.15 |
| `cli-unification-20261129` | cbe6130c3 | fix/cli-unification-20261129 | MERGED | 2026-11-30 | 0.19 | 0.00 | 0.19 |
| `cli-services-startup-20261204` | 49b63323c | feat/cli-services-startup-20261204 | MERGED | 2026-12-04 | 0.19 | 0.00 | 0.19 |
| `litt-ask-root-fix` | 21e9b7f17 | fix/ask-session-root-mismatch | MERGED | 2026-12-05 | 0.19 | 0.00 | 0.19 |
| `litt-cli-lifecycle-pr1210` | 6a6a103cc | fix/litt-cli-lifecycle-20261205 | MERGED | 2026-12-05 | 0.19 | 0.00 | 0.19 |
| `studio-defect-brief-20261204` | f6e4d7130 | claude/studio-defect-brief-20261204 | MERGED | 2026-12-04 | 0.19 | 0.00 | 0.19 |
| `fix-android-media-upload-20261204` | 674c4735f | fix/android-media-upload-20261204 | MERGED | 2026-12-04 | 0.19 | 0.00 | 0.19 |
| `final-security-remediation-20261128` | 3b4603709 | codex/final-security-remediation-20261128 | MERGED | 2026-11-30 | 0.19 | 0.00 | 0.19 |
| `fix-ws-folder-label` | 9cb78ce03 | fix/ws-listing-folder-label-20261128 | MERGED | 2026-11-28 | 0.19 | 0.00 | 0.19 |
| `terminal-file-service-reconcile-352083ee` | bfc436eba | HEAD |  |  | 0.18 | 0.00 | 0.18 |
| `studio-execution-contract-20261205` | c83b795a9 | fix/studio-execution-contract-20261205 | MERGED | 2026-12-05 | 0.18 | 0.00 | 0.18 |
| `studio-project-free-vision-20261205` | e703cebc0 | fix/studio-project-free-vision-20261205 | MERGED | 2026-12-05 | 0.18 | 0.00 | 0.18 |
| `cli-greenfield-mission-20261204` | a278fb257 | fix/cli-greenfield-mission-20261204 |  |  | 0.18 | 0.00 | 0.18 |
| `billing-db-recovery-20261124` | 381bb868d | fix/billing-db-release-recovery-20261124 | MERGED | 2026-11-30 | 0.18 | 0.00 | 0.18 |

**Expected physical saving: 6.02 GiB.**

Exact commands (execute only after approval):

```bash
git -C C:/LiTT/Canonical-2026 worktree remove "C:/LiTT/Worktrees/fix-starter-grant-double-credit-20261201"
git -C C:/LiTT/Canonical-2026 worktree remove "C:/LiTT/Worktrees/fix-railway-token-auth-20261201"
git -C C:/LiTT/Canonical-2026 worktree remove "C:/LiTT/Worktrees/studio-cli-remediation-20261130"
git -C C:/LiTT/Canonical-2026 worktree remove "C:/LiTT/Worktrees/cli-unification-20261129"
git -C C:/LiTT/Canonical-2026 worktree remove "C:/LiTT/Worktrees/cli-services-startup-20261204"
git -C C:/LiTT/Canonical-2026 worktree remove "C:/LiTT/Worktrees/litt-ask-root-fix"
git -C C:/LiTT/Canonical-2026 worktree remove "C:/LiTT/Worktrees/litt-cli-lifecycle-pr1210"
git -C C:/LiTT/Canonical-2026 worktree remove "C:/LiTT/Worktrees/studio-defect-brief-20261204"
git -C C:/LiTT/Canonical-2026 worktree remove "C:/LiTT/Worktrees/fix-android-media-upload-20261204"
git -C C:/LiTT/Canonical-2026 worktree remove "C:/LiTT/Worktrees/final-security-remediation-20261128"
git -C C:/LiTT/Canonical-2026 worktree remove "C:/LiTT/Worktrees/fix-ws-folder-label"
git -C C:/LiTT/Canonical-2026 worktree remove "C:/LiTT/Worktrees/terminal-file-service-reconcile-352083ee"
git -C C:/LiTT/Canonical-2026 worktree remove "C:/LiTT/Worktrees/studio-execution-contract-20261205"
git -C C:/LiTT/Canonical-2026 worktree remove "C:/LiTT/Worktrees/studio-project-free-vision-20261205"
git -C C:/LiTT/Canonical-2026 worktree remove "C:/LiTT/Worktrees/cli-greenfield-mission-20261204"
git -C C:/LiTT/Canonical-2026 worktree remove "C:/LiTT/Worktrees/billing-db-recovery-20261124"
```

## 4. ARCHIVABLE — 34 directories, archive then remove

| dir | h | b | prs | t | rec |
|---|---|---|---|---|---|
| `stripe-webhook-rpc-v3` | - | NOGIT |  | 3.06 | 1.61 |
| `umami-analytics` | ed20d6ba7 | feat/umami-analytics | OPEN | 3.00 | 1.46 |
| `public-site-walk-fixes-20261116` | dc38870cd | fix/public-site-walk-fixes-20261116 | OPEN | 2.92 | 1.35 |
| `deps-critical-audit` | ed5d39e14 | fix/deps-critical-audit | OPEN | 1.77 | 0.17 |
| `cli-final-qualification-20261127` | a30bad4b3 | codex/cli-final-qualification-20261127 |  | 1.77 | 0.20 |
| `acceptance-journey-fix` | 63017a00d | fix/acceptance-journey-order | OPEN | 1.76 | 0.20 |
| `studio-e2e-expansion-20261204` | 5dc5435fe | claude/studio-e2e-expansion-20261204 | OPEN | 1.76 | 0.19 |
| `unified-acceptance-r2` | 395c1a0ec | test/unified-acceptance-20261129-r2 |  | 1.76 | 0.19 |
| `supermemory-v5` | 62b492676 | fix/supermemory-v5-api | OPEN | 1.76 | 0.18 |
| `studio-browser-security-fix` | f103b0190 | fix/studio-browser-phishing-false-positive | OPEN | 1.76 | 0.19 |
| `studio-modernization-20261120` | f02e429cd | fix/studio-deploy-execute-verify-evidence-20261120 | OPEN | 1.76 | 0.19 |
| `sentinel-reliability` | 5d34ba2de | feat/sentinel-platform-health | OPEN | 1.75 | 0.19 |
| `sentinel-browser-probe` | 63f763a0f | feat/sentinel-browser-security-probe | OPEN | 1.75 | 0.19 |
| `pocket-stable` | 196a41725 | feat/pocket-pc-integration-20261126-134417 |  | 1.75 | 0.18 |
| `browser-session-flake-20261129` | f150983a7 | devin/browser-session-flake-20261129 | OPEN | 1.75 | 0.18 |
| `studio-command-palette` | 2e742205e | feat/studio-command-palette | OPEN | 1.73 | 0.18 |
| `studio-route-handoffs` | dd54220ed | fix/studio-route-handoffs | OPEN | 1.73 | 0.18 |
| `beta-nondestructive-edit` | 3c92b1ada | fix/nondestructive-edit | OPEN | 1.71 | 0.17 |
| `beta-gallery-assets` | a19b43b32 | fix/gallery-assets | OPEN | 1.71 | 0.17 |
| `beta-builder-truth` | e3e85d191 | fix/beta-builder-truth | OPEN | 1.71 | 0.17 |
| `canvas-sync-flush` | 41b37c0ee | fix/canvas-sync-pending-write | OPEN | 1.71 | 0.17 |
| `supabase-prod-guards` | 8198bdce8 | fix/supabase-prod-target-guards | OPEN | 1.70 | 0.16 |
| `n8n-staging-hmac` | 887015529 | repair/n8n-webhook-hmac-20261023 | OPEN | 1.70 | 0.16 |
| `pocket-phase2` | dd39bf58f | feat/pocket-phase2 |  | 1.28 | 0.19 |
| `android-integration-verify` | - | NOGIT |  | 1.13 | 0.16 |
| `cred-isolation-20261202` | da4d24afb | fix/railway-credential-isolation-20261202 | OPEN | 0.18 | 0.18 |
| `premature-stop-recovery` | 91b88d764 | fix/agent-premature-stop-recovery | OPEN | 0.18 | 0.18 |
| `docs-environments-refresh-20261122` | 25261a50e | docs/environments-refresh-20261122 | OPEN | 0.18 | 0.18 |
| `pr761-ollama-route` | fe6a54086 | feat/ollama-route-order | OPEN | 0.16 | 0.16 |
| `node24-actions-audit` | b0bb7581a | ci/node24-actions-upgrade | OPEN | 0.16 | 0.16 |
| `litt-mission-pipeline-artifacts` | - | NOGIT |  | 0.03 | 0.03 |
| `agenthq-connector` | ffbd056 | feature/universal-connector |  | 0.00 | 0.00 |
| `pr726-base-check` | - | NOGIT |  | 0.00 | 0.00 |
| `release-integration-20261123` | - | NOGIT |  | 0.00 | 0.00 |

Archive plan (per directory): `git bundle create` of the branch, a
`git diff` patch for any local diff, and a tar of untracked/ignored
configuration. Encrypt with GPG AES-256 using
`E:\LiTT\Backups\archive-key\pass.sec`, write to
`E:\LiTT\Archives\<name>-20261207.tar.gz.gpg`, then verify with
`gpg --decrypt | tar -tzf` and `git bundle verify` before removing source.
**Not executed — awaiting approval.** Expected saving if all are removed:
**9.28 GiB**.

## 5. Generated-dependency wave (recommended first, reversible)

`.next` caches are regenerable and contain no source. Deleting them from
non-ACTIVE worktrees releases real bytes without deleting a worktree:

- SAFE + ARCHIVABLE `.next`: **5.46 GiB**
- PROTECTED `.next` (source and dirty files untouched): **11.3 GiB**
- ACTIVE `.next` (excluded): 2.08 GiB

Deleting the six largest obsolete caches only
(`studio-integration`, `beta-blockers-fix`, `studio-clone`,
`release-completion-20261203`, `umami-analytics`,
`public-site-walk-fixes-20261116`) releases
**8.94 GiB** with zero source loss.

## 6. Backup coverage (verified)

- `E:\LiTT\Backups\stage2-20261207-023002` — AES-256 7z
  (`-mhe=on`), created 2026-12-07 03:50, 20 GiB, SHA-256 manifest and
  isolated restore-test results present.
  - `canonical-2026-git.7z` (1.1 GiB) holds the shared object store, so every
    worktree commit — including branches whose tips are not ancestors of main —
    is covered.
  - 613 linked-worktree entries cover dirty/unmerged worktrees by name,
    including `studio-integration`, `beta-blockers-fix`, `rc-5477e16db`,
    `local-project-bridge`, `paid-beta-blockers`, `pr726-release-prep`.
  - `node_modules` is excluded by design (regenerable via `pnpm install`).
- `C:\LiTT\Canonical-2026-post-cleanup-20261125.bundle` (356 MB) is an older
  full-ref bundle; it is not the current coverage source.
- SAFE candidates contain no untracked work; their commits are in
  `origin/main`, so removing the directory loses no unique object.

## 7. Runtime / dependency verification (pre-cleanup)

| Surface | Result |
|---|---|
| Bidirectional SSH | **PASS** — PC → phone `litt-phone` OK; phone → PC `litbi@100.107.123.73:2222` returned `REVERSE_OK` |
| Tailscale | **PASS** — `litreeceo` (100.107.123.73) online; phone `celero3-5g-2` idle; Funnel listed |
| Ollama | **PASS** — API on 127.0.0.1:11434; live generation on `litt-hermes:64k` returned `INFER_OK`, `done=true` (no download) |
| LiTT CLI | **PASS** — `litt 0.1.1` at `/c/nvm4w/nodejs/litt` |
| Hermes | **PASS** — `Hermes Agent v0.23.1+2.gb3746e3` (Python 3.11 interpreter; note printed about 3.14 package set) |
| OpenCode | **PASS** — `opencode v2.4.5` |
| Command Center | **PASS** — `LiTT Agent HQ` task Running (PID 8988), listening on `100.107.123.73:8790`, HTTP 200; bridge relay also 200 on :3000 |
| Bridge services | **PASS** — Bridge Agent, Terminal Staging, Watchdog, Starter Staging; relay on 3000; 12 launcher references to `bridge-agent-stabilize-20261129`, 1 to `local-project-bridge` |
| Backup integrity | **PASS** — AES-256 header confirmed; `sha256sum -c` OK for all three canonical archives; restore test reports `OVERALL: PASS — backup is encrypted, integral, and restorable byte-for-byte` |

## 8. Disk before

| Drive | Free bytes | Free GiB |
|---|---:|---:|
| C: | 284234539008 | **264.72** |
| E: | 1137705410560 | **1059.60** |

After-state cannot be reported until an approved deletion runs; this manifest
deliberately performs none.

## 9. Approval gates

1. **Wave A (recommended):** delete the 18 regenerable `.next` caches outside
   ACTIVE worktrees — ~16.77 GiB, no source/history loss, `.next` rebuilds.
2. **Wave B:** remove the 16 SAFE worktree directories —
   ~6.02 GiB; branches and commits retained.
3. **Wave C:** archive then remove the 34 ARCHIVABLE directories —
   ~9.28 GiB; requires archive verification first.

No worktree will be force-removed, no branch reset, no dirty file discarded,
and no ACTIVE/PROTECTED directory touched.
