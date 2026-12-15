# LiTT storage reclamation — final verification (2026-12-07)

**Status: verification complete; cleanup program closed. No further deletions,
installs, production changes, paid services or model downloads were performed
during this verification.**

Resumed from the exact stopping point: Wave C completed
`stripe-webhook-rpc-v3` with `STRIPE_EXIT=0`. No completed Wave A, B or C
operation was repeated.

Sources read (not re-executed):

- `docs/litt-storage-manifest-2026-12-07.md` (baseline of 81 directories)
- `C:\LiTT\Diagnostics\wave-a-log-20261207.txt`
- `C:\LiTT\Diagnostics\wave-b-log-20261207.tsv`
- `C:\LiTT\Diagnostics\wave-c-log-20261207.tsv`
- `C:\LiTT\Diagnostics\final-archive-verify-20261207.tsv` (new, this run)
- `C:\LiTT\Diagnostics\final-archive-verify-20261207.log` (new, this run)

## 1. Archive inventory

| Metric | Result |
|---|---:|
| Encrypted archives in `E:\LiTT\Archives` | **33** |
| Matching `.sha256` sidecar files | **33 / 33** |
| Encrypted archive bytes | **8,724,089,779 B (8.12 GiB)** |
| Wave B ignored-file evidence tarballs | 4 (all `tar -tzf` OK, SHA-256 recorded) |

## 2. Per-archive verification (33 / 33, 0 failures)

Each archive was processed independently in an isolated temporary directory
(`E:\LiTT\Temp\litt-verify-*`, removed after each check):

| Check | Result |
|---|---|
| SHA-256 vs sidecar | **33 / 33 OK** |
| GPG decrypt + tar extract | **33 / 33 OK** |
| Internal `SHA256SUMS.txt` | **33 / 33 OK** |
| `git bundle verify` (where a bundle exists) | **all OK** |
| `tar -tzf source.tar.gz` | **33 / 33 OK** |

Full file-level restoration was additionally performed for the two named
archives:

| Archive | Restored files | Restored dirs | Result |
|---|---:|---:|---|
| `supermemory-v5-20261207.tar.gpg` | 3,721 | 812 | PASS |
| `stripe-webhook-rpc-v3-20261207.tar.gpg` | 7,509 | 1,492 | PASS |

### supermemory-v5

- Archive SHA-256 `43804245cc325310bff01800b57ab10b77be580428b7e8249bc1cb87d76e3dc9`
  matches its sidecar; decrypt, internal checksum and full source restore PASS.
- Git branch **`fix/supermemory-v5-api` still exists** in the canonical
  repository at **`62b492676`** (`fix(memory): migrate Supermemory integration
  from deprecated v4 API to v5`), which is the HEAD recorded during Wave C.
- **Caveat:** the final archive on disk is the fallback, source-only archive
  (`MANIFEST: git=N`). The earlier git-bundle archive was replaced by the
  second pass. No history is lost because the branch and commit remain in the
  canonical repository; the archive itself contains only the working tree.

### stripe-webhook-rpc-v3

- Source-only directory (NOGIT), as recorded in Wave C.
- Archive SHA-256 `198c4ce02c5662b814a52eb9e2abb4441361b7373753cc4591db297712ac4339`
  matches its sidecar; decrypt, internal checksum and full source restore PASS.

## 3. Worktrees: before → after

| Metric | Count |
|---|---:|
| Baseline directories (manifest) | 81 |
| Removed — Wave B (Safe, commits in `origin/main`) | 16 |
| Removed — Wave C (Archivable, archive verified then removed) | 33 |
| **Removed total** | **49** |
| **Remaining under `C:\LiTT\Worktrees`** | **32** |
| Registered worktrees (`git worktree list`) | 51 (all paths resolve) |

The 32 remaining are exactly the 8 ACTIVE + 23 PROTECTED directories plus
`agenthq-connector` (retained: ownership not established). Reconciliation
against the baseline produced **no unexpected removals** and **no unexpected
directories present**; `billing-db-recovery-20261124` is gone as authorized by
the SAFE manifest even though its row is missing from the Wave B log.

Wave A did **not** remove directories: the 16 originals it names still exist,
and their `.next` build caches are absent — it was the generated-cache wave.
The log's `REMOVED <dir>` label means the cache was removed, not the worktree.

## 4. Disk result (measured)

| Drive | Baseline free | Final free | Delta |
|---|---:|---:|---:|
| C: | 264.67 GiB | **310.76 GiB** | **+46.09 GiB** |
| E: | 1059.57 GiB | **1051.45 GiB** | **−8.12 GiB** (archives stored here) |
| **Net across both** | — | — | **+37.96 GiB** |

Reclaimed physical storage is the C: delta (46.09 GiB) less the 8.12 GiB of
encrypted archives now stored on E:. Net usable gain across the pair is
**37.96 GiB**.

## 5. Protected infrastructure

| Surface | Result |
|---|---|
| LiTT CLI | PASS — `litt 0.1.1` |
| Hermes | PASS — `Hermes Agent v0.23.1+2.gb3746e3` |
| OpenCode | PASS — `opencode v2.4.5` |
| Seven Ollama models | PASS — 7 installed; none loaded (idle) |
| Tailscale | PASS — self + Android peer online |
| SSH PC → Android | PASS — TCP 8022 and SSH commands |
| SSH Android → PC | PASS — `REVERSE_OK` on port 2222 |
| Android PocketOS | PASS — `pocket-pc status`: net/ssh/ollama all up |
| Bridge relay | PASS — `:3000` HTTP 200; `:4300/health` `{"ok":true}` |
| Staging router | PASS — `:4400/health` `{"ok":true}` |
| Command Center (Agent HQ) | PASS — PID 8988 on `100.107.123.73:8790`, HTTP 200 |
| Backup integrity | PASS — newest `stage2-20261207-023002`, restore test PASS |

## 6. Canonical repository integrity

- HEAD unchanged: `72263d7286650f6441ce29b4d7ebe1ac9de74c3f`
  (`agent/cli-qualification-record-20261207`).
- **32 dirty/untracked entries preserved**, identical to the session start.
- `git fsck --connectivity-only` exit 0 (dangling objects only, expected).
- All 28 archived git branches still resolve; 0 missing.
- 51 registered worktrees, every path present.

## 7. Unresolved issues / caveats

1. `supermemory-v5` archive is source-only; its git bundle was overwritten by
   the fallback pass. The branch is still in the canonical repo at `62b492676`.
2. `http://127.0.0.1:8790` returns no answer; Agent HQ binds only to
   `100.107.123.73:8790` by design. The Tailscale address returns HTTP 200.
3. `http://127.0.0.1:4400/` returns 502 while `:4400/health` returns 200 — the
   router is up, its default upstream root is failing. Not changed here.
4. Repository divergence remains visible: 32 changed, 63 ahead of
   `origin/main`. Nothing was merged, reset or pushed.
5. Android cockpit autostart is currently disabled by the persistent marker
   `~/.litt-no-autostart`. `litt 0.1.1` resolves on the phone and `litt-health`
   runs; startup enters a normal Termux shell instead of the cockpit.
6. Wave A's log wording (`REMOVED <dir>`) is ambiguous; the verified effect is
   cache removal, not directory removal.

## 8. Boundaries honored

No deletion, install, production change, paid service, model download, merge,
reset or force-push was executed during this verification. Temporary restore
directories were created only under `E:\LiTT\Temp` and removed after each
archive check.
