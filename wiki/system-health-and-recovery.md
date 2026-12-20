# System Health & Recovery

The living record for LiTT backups, synchronization, verification, restore
tests, and failures. Created 2026-12-19 (America/Detroit) under Larry's
instruction. History is preserved: the log at the bottom is append-only, and
entries are never rewritten — a correction is a new entry. **No credentials
are ever stored in this record.** Owner data in this record stays isolated
from customer data; nothing customer-facing belongs here.

Related record: [LiTT CLI Stable Release 65284ccfa](litt-cli-stable-release-65284ccfa.md).

## Snapshot freshness vs. sync success

These are tracked **separately**, on purpose:

- **Snapshot freshness** = when the newest *verified* snapshot of a thing was
  taken. A snapshot counts only after its hash or manifest has been checked.
- **Sync success** = a sync or backup job reported that it ran. A green job
  does **not** prove a fresh snapshot exists — only verification does.

Current freshness, from the evidence on file (anything not on file is
"not recorded"):

| Area | Newest verified snapshot | Source of the fact |
| --- | --- | --- |
| LiTT CLI release 65284ccfa | 2026-12-19 23:25 ET (final recovery archive, round-trip verified) | History log below |
| Coding preservation copy (Canonical-2026) | 2026-12-18 (Drive checksum matched byte for byte) | `LITT-BACKUP-MAP-2026-12-18.md` |
| NEXUS V6 Android recovery | 2026-12-18 (manifest 472/472 pass) | `LITT-BACKUP-MAP-2026-12-18.md` |
| Brain master doc | Local copy refreshed 2026-12-18, matched the live doc | `LITT-BACKUP-MAP-2026-12-18.md` |
| PC daily backup (Stage2) | Last recorded run 2026-12-18 03:59 ET; later runs not recorded | `LITT-BACKUP-MAP-2026-12-18.md` |
| Supabase database contents | No export on record — **not covered** | `LITT-BACKUP-MAP-2026-12-18.md` |
| n8n workflows | Exported 2026-12-18; held off-Drive at that time | `LITT-BACKUP-MAP-2026-12-18.md` |
| Restore test | **No restore test on record anywhere found** | 2026-12-19 audit |

## Unified inventory (audit, 2026-12-19)

### Existing records

1. **`LITT-BACKUP-MAP-2026-12-18.md`** — Google Drive, `LiTT/Backups/`.
   Point-in-time backup map from the Dec 18 backup run: what is backed up,
   where each copy lives, hashes, and what is not covered. Read in full during
   this audit. This is the record the Dec 18 entries in the history log cite.
2. **Google Doc "LiTT Brain"** — Google Drive. The Brain master document
   (last modified 2026-12-19 18:42 ET per the Drive listing). Google holds it;
   restores and edits happen there, not in any zip.
3. **`LITT-BRAIN-MASTER-2026-12-18.md`** — local copy of the Brain master,
   5,904 bytes, SHA-256
   `d44ca8f2ba69edf47c4e4f41d58b7a09c8a99c23f64a7dc38897adb86bc3560f`
   (per the Dec 18 backup map). The map does not record where the copy lives;
   the audit addendum (see the 23:35 ET correction entry in the history log)
   located it with 89 at `~/workspace/your_files/` and verified the hash and
   size against the map exactly. An older master,
   `LITT-BRAIN-MASTER-2026-12-15.md` (SHA-256
   `c35773a38c3594d67fdc057c7650e3450dcece0468c9153f504375751fcab61e`), sits
   in two identical copies: `~/workspace/your_files/` and the Brain goal
   workspace below.
4. **`.devin/FINAL-BACKUP-VERIFICATION-612e5330f-2026-12-06.md`** — this repo.
   Backup verification for CLI release 612e5330f, including the encrypted
   offsite copy (`littcrypt:` rclone crypt remote → B2 `litt-disaster-recovery`)
   and its checks.
5. **`RELEASE-COMPLETION-LEDGER.md`** — this repo. Release ledger; last
   reconciled 2026-12-03 (see Outdated).
6. **`SECURITY_INVENTORY.md`** — this repo. Security fix inventory; last
   updated 2026-09-20 (see Outdated).
7. **Drive backup stores themselves** — Google Drive: `LiTT/Backups/` with
   `CLI/`, `N8N/`, `HeldCopies/`, `Preservation/`, `NEXUS/`; `LiTT/Backups/CLI/2026-12-19/`
   (integrated recovery zips `862d2ffa3`, `f490a7cff`); `LiTT/Backups/CLI/65284ccfa/`
   (the Dec 19 verified archives in the log below); and the older
   `LiTT Backups` folder (2026-11-14). Authoritative source for each artifact
   is the artifact plus its `.sha256` sidecar, where one exists.
8. **Live health surfaces** — `https://www.litlabs.net/api/health` (live site
   status and commit) and the in-repo system-health code
   (`src/lib/system-health.ts`, `src/app/api/system-health/route.ts`). These
   report live state; no historical health log is kept anywhere found.
9. **Brain goal workspace (89's files)** — `~/workspace/goals/litt-brain-shared-memory/files/`
   holds Brain working records, including
   `BUILDER-PASS-FAIL-CHECKLIST-AND-BRAIN-INDEX-2026-12-16.md` and a copy of
   the Dec 15 Brain master (item 3).
10. **This record and the release records beside it** — `wiki/` in this repo
   copy, indexed from [`BRAIN.md`](../BRAIN.md).

### Missing information

- **BRAIN.md + wiki/ corpus location: not recorded.** No `BRAIN.md` and no
  `wiki/` directory was found in this repo at `bb37ae5ad`, on GitHub `main`,
  in a Google Drive name search, or under `C:\LiTT` on the PC during this
  audit. Where that corpus physically lives is not written down anywhere
  found.
- **No Supabase database export exists on record** — projects, users, and
  files in the live database are not in any backup (per the Dec 18 map).
- **No restore test has ever been recorded** — backups are verified by hash,
  but no record shows one being restored end to end.
- **Sync/backup job history is not centrally recorded** — the PC Stage2 daily
  backup's runs are known only from the Dec 18 map's single note.
- **Clerk accounts and Railway settings/env values are in no backup**, by
  design (per the Dec 18 map); a rebuild re-enters them. Recorded here so the
  gap is a decision on file, not a surprise.
- **Off-PC backup copies are not encrypted** (per the Dec 18 map; encryption
  waits on Larry's passphrase through secure entry).

### Duplicates

- **Two Drive backup roots:** `LiTT Backups` (2026-11-14) and `LiTT/Backups/`
  (current). Same purpose, two homes — new backups go to `LiTT/Backups/`; the
  older folder is preserved history, not a second live store.
- **Two `system-brain` folders in Drive** (June 2026, different parents) —
  legacy duplicates, untouched by current systems as far as any record shows.
- **Backup map vs. this record:** the Dec 18 map is a point-in-time snapshot
  and stays as history. This page is the living record from 2026-12-19 on, so
  the two do not need duplicate upkeep.
- **Brain master copies:** the Dec 15 master exists as two byte-identical
  copies (89's `your_files/` and the Brain goal workspace); the Dec 18 master
  sits in `your_files/`. The Google Doc stays the master; the local copies
  are snapshots, and only the Dec 18 one is hash-verified against a record.

### Outdated records

- `RELEASE-COMPLETION-LEDGER.md` — last reconciled 2026-12-03; predates the
  December releases it should cover.
- `SECURITY_INVENTORY.md` — last updated 2026-09-20.
- `LITT-BACKUP-MAP-2026-12-18.md` — accurate for Dec 18; already missing the
  Dec 19 backups until this record picked them up. Its "about 2.2 GB of Drive
  space free" figure is also Dec 18's, not current.

### Missing update mechanisms

- **Nothing appends to any record automatically.** No hook, job, or workflow
  on file writes a backup, sync, verification, restore-test, or failure event
  into the backup map, the Brain master, or this record. Every update so far
  has been a person or agent editing by hand.
- **No freshness tracker existed before this page** — snapshot freshness and
  sync success were not written down separately anywhere.
- See the note for Devin at the bottom of this page.

## Update protocol

Agents update their assigned records when a meaningful change occurs.
An entry is required after **every**:

- backup (taken, moved, or deleted),
- synchronization run that changes what is stored where,
- verification (hash check, manifest check, round-trip download check),
- restore test (pass or fail),
- failure (a backup, sync, verification, or restore that did not complete),
- and on completed tasks, approvals, and releases that change the state this
  record tracks.

Each history entry carries:

- **Timestamp** with timezone (America/Detroit unless the source says
  otherwise),
- **Event type** (backup / sync / verification / restore test / failure /
  release / approval / task),
- **Artifact** (name, and commit or version where there is one),
- **SHA-256** and **size** where a file is involved,
- **Location(s)** — every copy's home (PC path, Drive path, repo path),
- **Verification** — method and result, or plainly "not verified",
- **Actor** — who or what did it.

Rules:

- Freshness is updated only by a **verified** snapshot, never by a job
  reporting success.
- Unknown stays **"not recorded."** Never invent a hash, date, location, or
  status.
- **No credentials, keys, tokens, or secret values — ever.** Credential
  *types* that need re-linking on a restore may be named (the Dec 18 map does
  this for n8n); values may not.
- Owner data stays in owner records, isolated from customer data.
- History is append-only. Corrections are new entries that name the entry
  they correct.
- No production changes without Larry's approval; this record documents
  production, it does not change it.

## History log (append-only)

### 2026-12-06 — Backup verification (CLI release 612e5330f)

Per `.devin/FINAL-BACKUP-VERIFICATION-612e5330f-2026-12-06.md` in this repo:
secrets scan pass, branch and tag `litt-cli-stable-612e5330f` pushed to the
private origin, and the encrypted offsite copy at
`littcrypt:/litt-cli-stable-612e5330f-20261206/` (B2 `litt-disaster-recovery`)
verified. Full detail lives in that file; this entry is the pointer.

### 2026-12-18 — Backup run (per LITT-BACKUP-MAP-2026-12-18.md, Drive `LiTT/Backups/`)

- **Preservation copy:** full git bundle of Canonical-2026 plus working-tree
  ZIP, 579,175,688 bytes, SHA-256
  `375e39325bee26e5e3e577e10bc71f4383aa2b54aabc34c20d62c6644f81cfd4`.
  Copies: PC `E:\LiTT-Backups\preservation-20261218-2942790f\`, with 89
  (`litt-offpc-backup-2026-12-18.zip`), and Drive `LiTT/Backups/Preservation/`.
  Drive checksum matched byte for byte. 20 log/ledger files were held out by
  the secret scan and remain only in the working repo.
- **Held copies' unique work:** 13 held copies, manifest verified 15/15,
  secret scan clean. PC `E:\LiTT-Backups\held-copies-20261218\` and with 89
  (`litt-held-copies-backup-2026-12-18.zip`, 333,896 bytes, SHA-256
  `4916f73ad29649c298049d25781c02d7c35b5bfc87a89720a766581cc5208bce`).
  Not in Drive at the time of the map.
- **n8n workflows:** all 22 exported as JSON, secret scan clean (credential
  references only). With 89 (`n8n-backup-2026-12-18.zip`, 60,095 bytes,
  SHA-256 `ef9ab01d3a0ea49b7d8164984f762e6cae338ae80e470202d287fe593d894ab6`).
  Not in Drive at the time of the map. On restore, credential types
  openRouterApi, httpHeaderAuth, googlePalmApi, googleDriveOAuth2Api, and
  twilioApi need re-linking.
- **NEXUS V6 Android recovery:** 472 files, manifest 472/472 pass. Drive
  `LiTT/Backups/NEXUS/` and with 89 (`NEXUS-V6-Android-Recovery-2026-12-18.zip`,
  566,190 bytes, SHA-256
  `7cfc90b6a1a935596b13316003912c06ab07a73d211f37786d179ca1880d7dac`).
  Two files with real secrets were removed before zipping; a restore needs a
  fresh sign-in and one recreated env file.
- **Brain master:** local copy `LITT-BRAIN-MASTER-2026-12-18.md` refreshed and
  checked against the live Google Doc (see inventory item 3).
- **PC daily backup (Stage2):** ran 2026-12-18 03:59 ET; home is
  `E:\LiTT\Backups` on the PC.

### 2026-12-19 23:23 ET — Backup + verification (CLI recovery archive, combined)

- **Artifact:** `litt-cli-recovery-20261220-combined-65284ccfa.zip`,
  3,978,474 bytes, SHA-256
  `faa67ca83b79afcdafbd7cc6bb539f8ac3b6ba4388277ac873cfc130894eeb74`.
- **Source:** PC `C:\Users\litbi\Downloads\`.
- **Stored:** Google Drive `LiTT/Backups/CLI/65284ccfa/`, with its `.sha256`
  sidecar. Private — not shared.
- **Verification:** the uploaded Drive copy was downloaded back and
  re-hashed — exact match; the sidecar came back byte-identical.
- **Actor:** 89 (Muse), on Larry's instruction.
- **Release:** LiTT CLI 65284ccfa — see
  [the promotion record](litt-cli-stable-release-65284ccfa.md).

### 2026-12-19 23:25 ET — Backup + verification (CLI recovery archive, final)

- **Artifact:** `litt-cli-recovery-20261220-final-65284ccfa.zip`,
  4,085,654 bytes, SHA-256
  `7ee6450e95110f7d2f444e927b66e229c4f89eccea919b154d786050f4fd4fe5`.
- **Source:** PC `C:\LiTT\Scratch\final-rc-qual-20261220\recovery\`.
- **Stored:** Google Drive `LiTT/Backups/CLI/65284ccfa/`, with its `.sha256`
  sidecar, beside the combined archive. Private — not shared.
- **Verification:** the uploaded Drive copy was downloaded back and
  re-hashed — exact match; the sidecar came back byte-identical.
- **Actor:** 89 (Muse), on Larry's instruction.

### 2026-12-19 23:27 ET — Release promotion (local only)

LiTT CLI `65284ccfa` promoted to stable on the Windows PC (23:27:38 ET) and
the Android/Termux phone (23:27:43 ET). No production deployment, merge,
push, or NEXUS change. Full record:
[LiTT CLI Stable Release 65284ccfa](litt-cli-stable-release-65284ccfa.md).

### 2026-12-19 23:35 ET — Correction (audit addendum)

The first audit pass reported the local Brain master copy
(`LITT-BRAIN-MASTER-2026-12-18.md`) as "not located on this machine." That
was wrong: a deeper search found it with 89 at `~/workspace/your_files/`,
5,904 bytes, SHA-256
`d44ca8f2ba69edf47c4e4f41d58b7a09c8a99c23f64a7dc38897adb86bc3560f` —
matching the Dec 18 backup map exactly. The inventory above (item 3, and the
index in `BRAIN.md`) is corrected, and the same search added the Brain goal
workspace as inventory item 9 and the duplicate Dec 15 master copies to the
Duplicates section. The "corpus location not recorded" finding is unchanged:
it is about the referenced `BRAIN.md` + `wiki/` file corpus, not the master
document copies.

### 2026-12-19 23:43 ET — Release freeze (CLI stable baseline)

- **Event type:** release / approval.
- **Artifact:** LiTT CLI `65284ccfa` (commit
  `65284ccfa62e70bd2bda7ffb4f9a31c55463fd73`, version `litt 0.1.1`).
- **Decision:** `65284ccfa` is **frozen as the stable baseline**. No further
  CLI modifications are made directly against stable; future CLI changes go
  through a separate candidate and a new promotion, the way this release was
  qualified.
- **Verification:** not applicable — this entry records Larry's decision,
  not a check.
- **Actor:** Larry (instruction), recorded by 89 (Muse).
- **Release record:** [LiTT CLI Stable Release 65284ccfa](litt-cli-stable-release-65284ccfa.md).

## For Devin — automation integration needed

This record is updated by hand today; the audit found **no mechanism that
appends an entry when a backup, sync, or verification happens**. What is
missing, for Devin's infrastructure lane to scope (not built here):

- A hook or small job that appends a structured history entry (the fields in
  the update protocol above) to this record after each backup, sync,
  verification, restore test, and failure — including the PC Stage2 daily
  backup, whose runs currently leave no central trace.
- A freshness stamp per area (newest verified snapshot time) maintained
  separately from job success, so a green sync can never stand in for a
  verified snapshot.
- The entry point should write to this record in the Brain's storage; if the
  Brain master (Google Doc "LiTT Brain") is to carry the log as well, the
  integration needs to name which store is authoritative so the two do not
  drift.
