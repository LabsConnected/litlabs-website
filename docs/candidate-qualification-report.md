# LiTT CLI candidate qualification report — 2026-12-07

Branch: `agent/cli-candidate-20261207` (branched from
`agent/cli-remediation-20261206` at `51a4b851f`).
Candidate tag: **`candidate-20261207`**. Resolve the exact commit with
`git rev-parse candidate-20261207`; the tag is new and did not replace
`candidate-20261206`. Nothing was merged, deployed, migrated, purchased or
installed over the stable `litt`.

**Overall: QUALIFIED — WINDOWS PASS, ANDROID PASS.** Android hardware run at
this SHA: **12/12 groups, 31 assertions passed, 0 failed, 0 skipped**.
File reading, SIGINT cancellation and 40-column cockpit rendering all passed
on the device. Candidate source is frozen at `e9fcfee5`; later documentation
lives on `agent/cli-qualification-record-20261207` and does not alter it.

Fix commit set on this branch (no Brain Bridge changes imported):

- runtime: deterministic named-file reads (including content questions and
  "read X and tell me …" tails), real file contents printed in text mode,
  second signal exits immediately and a single signal is bounded at 3 s;
- harness: 12-group/assertion accounting, real 40-column PTY with readiness
  polling, SIGINT sent to the node pid with exit-130/reaping/unchanged-file
  requirements, launcher-chain-aware stable swap;
- build order: `litt-models` → `litt-agent-core` → `litt-cli`.

## Android failure classification (candidate `51a4b851f`)

Three failures were reported by the Android run. They are not one class of
defect, and only two require CLI code changes.

| Failure | Class | Root cause | Fix |
|---|---|---|---|
| File reading: "read notes.md and tell me what it says" did not return `seed line` | **Runtime defect** | `planReadFile` only accepted a read clause ending in the path or in a narrow confirm tail; the question tail fell through to the model, which answered without opening the file. Text mode also printed only `N chars from …`, never the bytes. | Tail is accepted when it only asks about the content (`READ_TAIL_RE`), refused when it introduces work (`READ_TAIL_DENY_RE`); content questions (`what's in X?`, `what does X contain?`) plan a read; text mode prints the read content (bounded 4000 chars). |
| SIGINT cancellation appeared to be ignored | **Runtime defect (partly masked by harness)** | Only one handler existed: it aborted and set a 5 s exit, so a repeated Ctrl-C restarted the grace window and a slow step could outlive the check. The harness also signalled the launcher pid, not node, and accepted any exit code. | Runtime: first signal aborts with a 3 s bound; second signal prints "Force exit" and exits 130 immediately. Harness: resolve the node pid, require 130, reaped descendants and byte-identical files. |
| 40-column cockpit showed no composer | **Harness defect** | `timeout 6 script -q -c "$LITT_BIN"` never set the PTY size (it stayed 80 columns) and killed the app 6 s after launch, which a cold phone start exceeds. The renderer was never proven or disproven. | Harness: `stty cols 40 rows 24` inside the PTY, records `stty size`, polls up to 30 s for "Ask LiTT", and fails with "PTY was not 40 columns" if sizing failed. Renderer now has a 40×20 Ink test. |
| Report said "12 PASS" but 17 assertion lines were printed | **Report/harness defect** | Group passes and assertion lines were conflated; the old gate could not distinguish 9/12 groups from 12/12. | Qualifier counts 12 groups and every assertion separately; a group with zero assertions fails; gate is 12 groups passed, 0 FAIL, 0 SKIP. |
| Build order / launcher swap instructions wrong | **Report defect** | Block built agent-core before models (stale types: `tsc` failed with missing `@litt/agent-core` members) and the swap rewrote `$PREFIX/bin/litt` without resolving the actual launcher chain. | Build order fixed in `scripts/install-termux.sh` and below; swap resolves `command -v litt` and its symlink target, backs up both, and updates the pinned install path. |

No Android failure was an environment failure: no missing capability,
permission or network route was observed in the evidence.

## Windows regression evidence

Measured on this branch after building in the required order
(models → agent-core → CLI):

| Check | Result |
|---|---|
| `tsc --noEmit` (litt-cli) | **PASS**, exit 0 (had failed with 7 errors against a stale agent-core build; clean after ordered rebuild — this is the build-order defect reproduced and fixed) |
| Agent Core suite (`node --test --import tsx src/__tests__/*.test.ts`) | **PASS** — 1280 tests, 1280 pass, 0 fail, 0 skip |
| CLI suite (`npx vitest run`) | **PASS** — 218 files passed / 4 skipped (222); 3868 tests passed, 6 skipped, 0 failed (baseline 3863 + 5 new regression tests) |
| New regression tests | `direct-ops` (tail/content-question/refusal), `ask-sequential-steps` (real bytes, no model call), `shell-ansi-grid` 40×20 composer + keystroke — 50/50 in the three files |
| Live read proof | `read notes.md and tell me what it says` → `Local deterministic execution — no model call`, `seed line: cedar-4417` printed, exit 0, fixture sha256 unchanged |
| SIGINT cancellation | CLI suite cancellation/persistence tests (harness mode: exit 130, requests stopped, PIDs reaped); device proof stays in the qualifier |
| Brain Bridge preserved | **PASS** — 122/122 on `agent/brain-bridge-20261206`, run from a separate worktree; this branch contains no `tools/brain-bridge` changes |
| Build provenance | `doctor --paths` reports the branch SHA and `dirty-build` before commit; after commit the rebuild reports the tagged SHA with no dirty marker |

Known limitation: one cockpit timing test has been flaky once under full-suite
load in earlier runs; it passed in this full run. Nothing was weakened.

## Android qualification — result at `e9fcfee5`

Device run: **12/12 groups passed; 31 assertions passed, 0 failed, 0
skipped.** The three previously failing areas passed on hardware:

| Area | Device result |
|---|---|
| File reading | `seed line` surfaced from a deterministic read (no model call) |
| SIGINT cancellation | exit 130, no surviving children, files byte-identical |
| 40-column cockpit | PTY measured 40 columns and the composer rendered |

### What counts

The qualifier emits one `PASS`/`FAIL`/`SKIP` line per **assertion** and one
`GROUP <name>: PASS|FAIL` line per **group**. Pass requires:

- 12 of 12 groups passed (a SKIP makes the group UNPROVEN and the run fail),
- 0 failed assertions and 0 skipped assertions,
- every group executed at least one assertion (vacuity is a failure).

`script(1)` missing → cockpit group SKIP → not qualified, never reported as
a pass. The qualifier is candidate-only: it refuses to fall back to the
stable `litt`.

| # | Group | Device result at `e9fcfee5` |
|---|---|---|
| 1 | environment | PASS — node and `~/bin/litt` launcher logged |
| 2 | build provenance | PASS — `Build SHA` matched checkout, fresh |
| 3 | doctor capabilities | PASS — keys, runtime, workspace r/w, MCP, bridge, n8n, auth |
| 4 | authentication | PASS — signed in |
| 5 | route inference | PASS — `TERMUX_OK` over the active route |
| 6 | deterministic calculator | PASS — `51`, no file changes |
| 7 | file reading | PASS — `seed line` surfaced, no model call |
| 8 | isolated editing | PASS — append/insert/replace correct; unrelated sha256 unchanged |
| 9 | command execution | PASS — `runme.js` created, `TERMUX_RUN_OK` captured |
| 10 | cancellation | PASS — node pid, exit 130, no survivors, files identical |
| 11 | persistent history | PASS — `--session termux-qualify` listed |
| 12 | cockpit rendering | PASS — PTY 40 cols, composer rendered |

## Copy-paste Termux block — retrieve, build in order, qualify

```bash
set -euo pipefail
# 1. Retrieve the frozen candidate into its dedicated directory — no merge,
#    no force, no stable install.
CAND_DIR="$HOME/litt-candidate-e9fcfee5"
if [ -d "$CAND_DIR/.git" ]; then
  git -C "$CAND_DIR" fetch --tags origin
  git -C "$CAND_DIR" checkout -f candidate-20261207
else
  if [ -f /sdcard/Download/candidate-20261207.bundle ]; then
    git clone /sdcard/Download/candidate-20261207.bundle "$CAND_DIR"
  else
    git clone --branch candidate-20261207 https://github.com/LabsConnected/litlabs-website.git "$CAND_DIR"
  fi
fi
cd "$CAND_DIR"
TAG_SHA="$(git rev-parse HEAD)"
echo "candidate commit: $TAG_SHA"

# 2. Build in dependency order — models FIRST, or agent-core types are stale.
(cd packages/litt-models     && pnpm install --frozen-lockfile && pnpm build)
(cd packages/litt-agent-core && pnpm install --frozen-lockfile && pnpm build)
(cd packages/litt-cli        && pnpm install --frozen-lockfile && pnpm build)

# 3. Install ONLY litt-candidate (the stable `litt` is not read or written).
cat > "$PREFIX/bin/litt-candidate" <<WRAP
#!/data/data/com.termux/files/usr/bin/bash
exec node "$CAND_DIR/packages/litt-cli/dist/index.js" "\$@"
WRAP
chmod 755 "$PREFIX/bin/litt-candidate"

# 4. Prove provenance before qualifying; the qualifier refuses a stable path.
LITT_BIN="$PREFIX/bin/litt-candidate"
"$LITT_BIN" doctor --paths | grep -E "Build SHA|Launcher state"
BUILT_SHA="$("$LITT_BIN" doctor --paths | grep -i 'Build SHA' | grep -oE '[0-9a-f]{8}' | head -1)"
case "$TAG_SHA" in
  "$BUILT_SHA"*) echo "provenance OK: built $BUILT_SHA = tag $TAG_SHA" ;;
  *) echo "PROVENANCE MISMATCH: built ${BUILT_SHA:-none}, tag $TAG_SHA"; exit 1 ;;
esac

# 5. Qualify. Gate: 12/12 groups, 0 failed, 0 skipped.
cd "$CAND_DIR/packages/litt-cli"
LITT_BIN="$PREFIX/bin/litt-candidate" bash scripts/termux-qualify.sh | tee ~/candidate-20261207-qualify.log
```

Send back `~/candidate-20261207-qualify.log` (it names its own evidence
file). Success prints `groups: 12/12 passed`, `assertions: N passed,
0 failed, 0 skipped` and `QUALIFIED on this device`. Any other summary is a
failed qualification — do not report group counts as assertion counts.

## Stable promotion (prepared, NOT executed)

This reflects the actual Android layout: the launcher users run is
**`~/bin/litt`** (resolving ahead of `$PREFIX/bin/litt` on PATH), and the
qualified source is the frozen directory **`~/litt-candidate-e9fcfee5`**.
Do this only after the device evidence shows 12/12, 0 failed, 0 skipped
(already recorded), and only as an explicit, reversible step.

```bash
set -euo pipefail
TS="$(date -u +%Y%m%dT%H%M%SZ)"
STABLE="$HOME/bin/litt"
CAND="$HOME/litt-candidate-e9fcfee5"

# 1. Preconditions: the launcher we are about to replace must be the one in
#    use, and the frozen candidate must be the qualified SHA.
[ "$(command -v litt)" = "$STABLE" ] || { echo "ABORT: litt resolves to $(command -v litt), not $STABLE"; exit 1; }
[ "$(git -C "$CAND" rev-parse HEAD)" = "e9fcfee560939d59298a06f587e4c59c920ca1b4" ] || \
  { echo "ABORT: $CAND is not the frozen candidate SHA"; exit 1; }
ls -l "$STABLE"

# 2. Back up the launcher EXACTLY (cp -a preserves a symlink instead of
#    copying its target). Record what it was.
cp -a "$STABLE" "$STABLE.pre-candidate-$TS"
if [ -L "$STABLE" ]; then echo "original was a symlink -> $(readlink "$STABLE")"; fi

# 3. Remove the name first: writing through an existing symlink would edit
#    the stable install's file instead of replacing the launcher.
rm -f "$STABLE"
cat > "$STABLE" <<WRAP
#!/data/data/com.termux/files/usr/bin/bash
exec node "$CAND/packages/litt-cli/dist/index.js" "\$@"
WRAP
chmod 755 "$STABLE"

# 4. Repoint any pinned install path so a later update cannot silently
#    restore older code.
if [ -f "$HOME/.litt-install-path.sh" ]; then
  cp -a "$HOME/.litt-install-path.sh" "$HOME/.litt-install-path.sh.pre-candidate-$TS"
  sed -i "s#^export LITT_INSTALL_PATH=.*#export LITT_INSTALL_PATH=\"$CAND/packages/litt-cli\"#" \
    "$HOME/.litt-install-path.sh"
fi

hash -r
[ "$(command -v litt)" = "$STABLE" ] && echo "command name unchanged: $STABLE"
litt --version
litt doctor --paths | grep -E "Build SHA|Launcher state"
```

Pass condition: `command -v litt` is still `~/bin/litt` and `Build SHA` is
`e9fcfee5`. If either fails, run the rollback below. The candidate directory
is kept after promotion (needed for rollback and re-promotion).

## Rollback (no Git history changes)

```bash
set -euo pipefail
STABLE="$HOME/bin/litt"

# Before promotion: remove only the isolated candidate alias; `litt` is untouched.
rm -f "$PREFIX/bin/litt-candidate"

# After promotion: restore the newest backup of the ACTUAL launcher. The backup
# is a copy (cp -a), so restoring preserves a symlink launcher as a symlink.
BACKUP="$(ls -1t "$STABLE".pre-candidate-* 2>/dev/null | head -1 || true)"
if [ -n "$BACKUP" ]; then
  rm -f "$STABLE"
  mv -f "$BACKUP" "$STABLE"
fi

# Restore a repointed install path, if the promotion changed one.
if ls "$HOME"/.litt-install-path.sh.pre-candidate-* >/dev/null 2>&1; then
  rm -f "$HOME/.litt-install-path.sh"
  mv -f "$(ls -1t "$HOME"/.litt-install-path.sh.pre-candidate-* | head -1)" "$HOME/.litt-install-path.sh"
fi

hash -r
command -v litt && ls -l "$STABLE" && litt --version
litt doctor --paths | grep "Build SHA"
```

No revert, reset, force-push or merge is used at any point. The frozen
candidate directory (`~/litt-candidate-e9fcfee5`) is never deleted by
rollback; remove it only as a separate, explicit cleanup.

## Not done, by instruction

No merge to `main`, no production deployment, no migration, no stable
installation replacement (swap is prepared only), no paid service, no new
model download, no Brain Bridge provisioning. Brain Bridge stays blocked on
`Zone:DNS:Edit` (403/10000) and `Access: Apps and Policies:Edit`
(403/1010); Cloudflare credentials remain session-scoped and no token value
was printed or persisted.
