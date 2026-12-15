# LiTT CLI Program — Final Backup Verification Report

**Date:** 2026-12-06 · **Release:** `612e5330f9f473fbfbac3509c91f975c53a751d0`
(tag `litt-cli-stable-612e5330f`) · **Mode:** maintenance-only — CLI program closed.

## 1. Secrets scan — PASS

`gitleaks git --log-opts="457d9574b..612e5330f"` — 5 commits, ~62 KB scanned,
**no leaks found**. Branch pushed to private origin only after this gate.

## 2. Push & tag safety — PASS

- Push triggers exist only for `branches: [main]` (build, companion,
  secret-scan). All deploy workflows (`deploy-terminal`, `staging-deploy*`,
  `staging-acceptance`, etc.) are `workflow_dispatch`-only; production deploy
  is manual-gated. `gh run list --branch agent/cli-fusion-branding-20261206`
  → zero runs. Tag push matched no `on:` trigger (no tag triggers exist).
- **Not merged** into `main` — branch and tag only, per instruction.

## 3. Pushed artifacts — VERIFIED

- `origin/agent/cli-fusion-branding-20261206` @ `612e5330f`
- `origin/litt-cli-stable-612e5330f` (annotated tag → `612e5330f`)

## 4. Encrypted offsite coverage — VERIFIED

`littcrypt:` (rclone crypt remote → B2 `litt-disaster-recovery`) at
`littcrypt:/litt-cli-stable-612e5330f-20261206/`:

| Item | Verification |
|---|---|
| Release bundle (152 MB) + `.sha256` | present, size-matched (crypt remotes carry no hashes) |
| `docs/` — qualification, install-completion, stable-release reports | `rclone check --download`: **3/3 byte-identical, 0 differences** |
| `rollback-snapshots.txt` manifest | present, size-matched |

## 5. Recovery test (non-destructive) — PASS via origin; bundle limitation found

- **PASS:** `git clone --depth 1 --branch agent/cli-fusion-branding-20261206`
  from origin → HEAD `612e5330f`, tag attached. This is the authoritative
  recovery path.
- **LIMITATION (documented, not hidden):** the local bundle in
  `E:\LiTT\Backups\…` is **boundary-limited** — canonical repo is shallow
  (`--is-shallow-repository` = true), so `git clone`/`fetch` from the bundle
  fails on missing pre-boundary objects. It is retained as a supplementary
  artifact only; recovery must use the origin branch/tag. Test clones were
  deleted after verification.

## 6. Windows backup tasks — audited, partially restored

Disabled since the 2026-11-13 CRITICAL incident. Audit: scripts sound
(lockfiles, BelowNormal priority, isolated restore-test, verified-package
selection), all deps present (7-Zip, `E:\LiTT\Secrets\stage2-pass.txt`,
`E:\LiTT\repo.git`), phone snapshots healthy again (daily through today).

| Task | Schedule | Result |
|---|---|---|
| `LiTT-BackupDaily` | daily 02:30 | **RE-ENABLED** (next run 2026-12-07) |
| `LiTT-BackupVerify` | Sun 05:00 | **RE-ENABLED** (next run 2026-12-13) |
| `LiTT-BackupSupervisor` | every 30 min | **STILL DISABLED** — `schtasks /change /enable` returned Access denied (needs elevated shell). Owner action: run `schtasks /change /tn LiTT-BackupSupervisor /enable` from an admin prompt. Not blocking: daily task self-verifies inline. |
| `LiTTDriveBackup20261023` | one-off | left disabled (superseded, last run terminated) |

## 7. Cross-platform duplicate check — PASS (no duplicates)

- Android `litt-backup-sched` (Termux daemon): phone-side tiers only
  (incremental/git-snap/daily/verify) → snapshots land on PC
  `litt-phone-backups\daily` (current through 2026-12-06).
- `LittPhoneCloudSync` (enabled, 30 min): pushes those phone snapshots to
  `littcrypt:` — phone scope only.
- `LiTT-BackupDaily`/stage2: PC canonical repo + worktrees → `E:\LiTT\Backups`
  — PC scope only. Disjoint; no overlap.

## 8. Maintenance-only discoverability — in place

- `.devin/rules/litt-cli-stable-release.md` — frozen SHAs, install paths,
  maintenance-only rules, known accepted issues, open owner item. Lives in
  `.devin/rules/` alongside the other agent rules, so future sessions see it.
- `.devin/STABLE-RELEASE-612e5330f-2026-12-06.md` — full acceptance record.
- `.devin/workspace-registry.md` — dated entry with worktree retention,
  backup status, and owner items.

## 9. Owner items still open

1. Physical Android reboot verification (only remaining qualification test).
2. `LiTT-BackupSupervisor` re-enable from elevated shell (see §6).
3. Known accepted issues (non-blocking): small-model arithmetic errors,
   cosmetic `Files changed` noise in non-git dirs, residual model path
   mangelling (fails truthfully).

**Program status: CLOSED — maintenance-only.** Frozen installs untouched;
no merges, no deploys, no migrations, no paid services, no new model
downloads.
