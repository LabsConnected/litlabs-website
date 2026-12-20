# LiTT CLI Stable Release — 65284ccfa

Promotion record for the LiTT CLI stable release `65284ccfa`, recorded
2026-12-19 (America/Detroit) under Larry's instruction. Source document:
`STABLE-PROMOTION-65284CCFA-20261220.md` (PC: `C:\LiTT\Handoffs\`). Hashes
that are truncated in the source stay truncated here — they are never
completed by guess.

Tracked in: [System Health & Recovery](system-health-and-recovery.md).

## Release identity

- **Commit:** `65284ccfa62e70bd2bda7ffb4f9a31c55463fd73`
- **Tree:** `287ada9180a0a3fa7c9e8968e66528e689f82395`
- **Branch:** `rc/litt-cli-final-fix-20261220`
- **Version:** `litt 0.1.1`
- **Status:** **PROMOTED locally** on the Windows PC and the Android/Termux
  phone. Promotion times: PC `2026-12-20T04:27:38Z`, phone
  `2026-12-20T04:27:43Z`. No production deployment, merge, push, or NEXUS
  change was made.

## Frozen baseline

As of 2026-12-19 23:43 ET, Larry froze `65284ccfa` as the stable baseline:
no further CLI modifications are made directly against stable. Future CLI
changes go through a separate candidate and a new promotion. Logged in
[System Health & Recovery](system-health-and-recovery.md).

## Runtime hashes (same on both devices)

- `dist/index.js` SHA-256:
  `c07bb42519432314b2f229ae743c5faf4ffdfd599a81f7e0168f47247a43f27c`
- `dist/.build-meta.json` SHA-256:
  `326e3e8236292907b1e2162d943d4277df7944abc8277d9a535c6f017513bacc`

The same runtime hash was verified on both devices.

## Installation paths

- **Windows:** `C:/LiTT/Runtime/CLI/litt-65284ccfa/`
- **Android:** `/data/data/com.termux/files/home/litt-stable-65284ccfa/`

## Launcher mapping

### Windows

- **Stable:** `litt` / `litt.cmd` / `litt.ps1` in `C:/nvm4w/nodejs` → the
  promoted runtime. All three hard-set `LITT_FREE_ONLY=1`, overriding
  inherited values.
- **Dev:** `litt-dev-cli` → the isolated worktree
  `C:/LiTT/Worktrees/cli-intel-rc-reconcile-20261219/packages/litt-cli/dist/index.js`.
- **Web wrapper:** renamed `litt-dev` → `litt-web`
  (`C:/Users/litbi/LiTTTools/litt-web.cmd` / `.ps1`).

### Android

- **Stable:** `~/bin/litt` (`REAL_LITT` → the promoted runtime);
  `/data/data/com.termux/files/usr/bin/litt` is a symlink to the same shim.
  `LITT_FREE_ONLY=1` hard-set.
- **Dev:** `~/bin/litt-dev-cli` →
  `litt-qual-scratch-20261219/next-candidate-e117794f` runtime, plus a
  `usr/bin` symlink.

### Retired names

The old `litt-dev` and `litt-go` names no longer resolve on either device.
Removed launchers are archived under
`C:/LiTT/Handoffs/ARCHIVE-LAUNCHERS-65284CCFA-20261220/` with `MOVED-FROM.txt`.

## Qualification evidence

- `SHA256SUMS.txt` verification passed (`MANIFEST_RC=0`).
- Archive manifest passed (`ARCHIVE_RC=0`).
- Phone backup manifest passed (`BACKUP_MANIFEST_RC=0`).
- `litt --version` prints `litt 0.1.1`, and `litt doctor` resolves to the
  promoted runtime in PC Git Bash, PC cmd.exe, PC PowerShell, and phone
  Termux.
- Both devices report `Build is fresh (SHA: 65284ccf)`.
- Free-only probe: a caller env of `LITT_FREE_ONLY=0` was overridden to `1`
  by the real launcher in all four shells.

## Rollback locations

- **PC `litt-stable` command — intact** →
  `C:\nvm4w\nodejs\node_modules\@litlabs1\litt-cli\dist\index.js`, SHA-256
  `1c8ce0b624c401fa1970f22670a30ea01632cb7cf24fac3a2ab9978d985e19ed`,
  unchanged.
- **Previous PC runtime** `C:/LiTT/Runtime/CLI/litt-candidate-0fb05f904-artifact-edit/`
  untouched (hash recorded in the source as `da08c6d6...b06`, truncated).
- **Pre-promotion PC launchers:** `C:/LiTT/Handoffs/PRE-PROMOTION-65284CCFA-20261220/launchers/`
  with `launcher-hashes.sha256`.
- **Phone old stable** `/data/data/com.termux/files/home/litt-stable-0eea0b5f/`
  untouched (hash `f02e22b3...29f29`, truncated in the source).
- **Phone rollback copy:** `~/stable-promotion-65284ccfa-20261220/ROLLBACK.txt`;
  PC copy at `C:/LiTT/Handoffs/PHONE-PROMOTION-65284CCFA-20261220/`.
- Evidence directories are listed in the source document.

### Phone rollback quick steps (from the source document)

```bash
cp ~/stable-promotion-65284ccfa-20261220/backup/bin/litt ~/bin/litt
cp ~/stable-promotion-65284ccfa-20261220/backup/bin/litt-dev ~/bin/litt-dev
cp ~/stable-promotion-65284ccfa-20261220/backup/usr-bin/litt-dev /data/data/com.termux/files/usr/bin/litt-dev
rm -f ~/bin/litt-dev-cli /data/data/com.termux/files/usr/bin/litt-dev-cli
```

## Verified cloud backup status

Verified by 89 on 2026-12-19 (America/Detroit). Google Drive
`LiTT/Backups/CLI/65284ccfa/` (private, not shared) holds, each with its
`.sha256` sidecar:

- `litt-cli-recovery-20261220-combined-65284ccfa.zip` — SHA-256
  `faa67ca83b79afcdafbd7cc6bb539f8ac3b6ba4388277ac873cfc130894eeb74`;
  round-trip download re-hash matched at 23:23 ET.
- `litt-cli-recovery-20261220-final-65284ccfa.zip` — SHA-256
  `7ee6450e95110f7d2f444e927b66e229c4f89eccea919b154d786050f4fd4fe5`;
  round-trip download re-hash matched at 23:25 ET.

Logged in [System Health & Recovery](system-health-and-recovery.md).

## Open reconciliation item — pending deletion (intentional)

The tracked canonical root file `litt-dev.cmd` in `C:/LiTT/Canonical-2026`
was moved out as approved during the promotion. `git status` there shows
` D litt-dev.cmd`. This is an **intentional pending deletion held for future
reconciliation**: no canonical commit, branch switch, or product source
change has been made. It stays open until a future reconciliation settles it.
Nothing in this record deletes or commits anything.

## Reference

- Source document: `STABLE-PROMOTION-65284CCFA-20261220.md`
  (PC: `C:\LiTT\Handoffs\`).
