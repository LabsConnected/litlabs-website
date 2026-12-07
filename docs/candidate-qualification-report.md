# LiTT CLI candidate qualification — consolidated candidate (2026-12-07)

**Candidate tag: `candidate-20261207-u4`** on branch
`agent/cli-consolidated-20261207`. Resolve the exact commit with
`git rev-parse candidate-20261207-u4` (`2f52b3e24`). This is the only
candidate for the next phone run; `candidate-20261207-u2`,
`candidate-20261207-u3` and everything before them remain as history and
were not moved.

**Overall: WINDOWS PASS — ANDROID DEVICE QUALIFICATION PENDING.** The
candidate is not qualified, frozen or promoted until the phone run reports
**14/14 groups, 0 failed, 0 skipped**. Nothing was merged, deployed,
migrated, purchased or installed over the stable `litt`.

## Candidate u4 — run-scoped cancellation (current)

`candidate-20261207-u4` = `candidate-20261207-u3` + `2f52b3e24`.

### Defect found by the u3 physical run

On the device: "analyse the repository" was cancelled, but the shell kept
rendering THINKING with a live clock at **65.4s**; the next request
(calculator) answered **400** correctly yet the status bar still read
**Cancelled**; and `v View` blamed the cancellation on that successful
calculator request.

Root cause: cancellation was **shell-global, not run-global**.

- `cancelActiveWork()` set `holoState = IDLE` and cleared the mission, but
  the aborted lane kept running and re-applied `RUNNING` (direct
  `setHoloState` calls) — the thinking view and its clock came back.
- The terminal `CANCELLED` state / `lastFailure` record belonged to no run,
  so it outlived the cancelled run. The following request used a lane that
  never called `beginTurn()`, so it settled `IDLE` and the footer fell back
  to the stale `Cancelled` record.
- `TerminalFailure` stored only `{state, failedAt}`; the failure overlay
  took its task from `lastUserTask(messages)` — the **newest** message.

### Fix (`2f52b3e24`)

| Requirement | Change |
|---|---|
| isolate execution/cancellation by run id | `ink/run-fence.ts`: a fence carries the cancelled turn + run ids; `isExecutionFenced()` drops that run's lifecycle events; `shouldApplyHoloState()` rejects every live phase while fenced **or** after a terminal state |
| reset cancellation tokens per request | `beginTurn(task)` at the top of `submit()` (every lane — local-fast, machine, read, chat, mission) closes the fence and clears the previous failure record; `cancelRequestedRef` still resets per submit |
| stop animations when a run settles | cancel settles once through `settleTurn` (composer unlocked, `stopBusy`, workstream terminal, `holoState = CANCELLED`); status-bar 1s tick now runs only for live states |
| no failure contamination | a successful turn can no longer render a previous `Cancelled`; `COMPLETE`/`beginTurn` clear the record |
| diagnostics on the correct request | `TerminalFailure` now carries `task` + `runId`; `FailureView` scopes the activity log to that run and renders `failure.task` |
| cancellation never corrupts history | a cancelled turn may only settle `cancelled` (`settleTurnFor`), but the token is **not** settled on cancel — the lane still finalizes its assistant message, so no dangling `streaming` turn is persisted |

Regression tests: `src/__tests__/cancellation-lifecycle.test.ts` (8 tests:
fence semantics, post-IDLE resurrection, per-run event fencing, cancelled
turn settlement, cancel → successful request, failure attribution) plus the
updated `approval-cancel-wiring.test.ts` source contract.

Local verification (Windows, `2f52b3e24`): `tsc --noEmit` exit 0; CLI suite
**3921 passed, 6 skipped, 0 failed** (227 files), including the new tests.

### Device evidence (Celero3 5G+, Android 14 SDK 34, Termux 0.118.3)

- `litt doctor --paths` → `Build SHA: 2f52b3e2 fresh`.
- Automated qualifier: **13/14 groups, 39 assertions passed, 0 failed,
  0 skipped**; the only unpaid group is manual group 14 (template still
  `TODO`). Log: `~/litt-u4-automated.log`.
- Preservation: stable `~/bin/litt` sha256 `568b7381…e22383` and the u3
  dist sha256 `43f216d5…5bc7ec` were identical before and after;
  `~/.litt-install-path.sh` and model prefs also unchanged. Session history
  stayed append-only (12 records, earliest still present).
- Isolation: u3 remains at `dd7a326aa` in `~/litt-candidate-u2/src` with its
  `litt-candidate-u3` launcher; u4 lives only in `~/litt-candidate-u4/src`
  and `$PREFIX/bin/litt-candidate-u4`.

**Still PENDING:** the eight physical lines in
`~/litt-android-manual-evidence-u4.md`, with emphasis on
`Cancellation recovery`, `Focus after cancellation` and the two
post-cancel status/diagnostic checks. No promotion until 14/14.

## Candidate u3 — qualification-harness repair (superseded)

`candidate-20261207-u3` = `candidate-20261207-u2` + `86d1bef15`. **Product
source is identical to u2** (`sourceSha abb9bf2b`); only the Termux qualifier
and the manual-evidence template changed.

Running the automated groups on the actual phone (Celero3 5G+, Android 14,
Termux 0.118.3) found three harness defects, all repaired in `86d1bef15`:

| Defect | Cause | Fix |
|---|---|---|
| Group 13 could never pass | the cockpit started with `"$LITT_BIN" &` inside the PTY script; a background job in a non-interactive shell gets stdin from `/dev/null`, so the app correctly refused a non-TTY | start it with `exec`, resize through `/dev/tty`; verified on-device: `isTTY=true`, `stty size` 24×40 → 16×32 |
| Early PTY exit killed the whole run with exit 141 | writes to the fifo raised SIGPIPE before the summary | ignore SIGPIPE for the group, restore afterwards; a failure now prints FAIL and the summary always runs |
| Post-resize input falsely failed | the 32-column composer soft-wraps a long draft across lines, so a literal grep missed text that was rendered | match the drafted marker with whitespace stripped |

Automated device evidence for u2 product code with this harness:
**13/14 groups passed, 39 assertions passed, 0 failed, 1 group not passed** —
the single unpaid group is the manual group 14, whose evidence file still
holds `TODO`. That is the expected pre-physical state and is **not**
qualification.

Preservation on the phone: stable `~/bin/litt` stayed sha256
`568b7381…e22383`, and `~/.litt-install-path.sh` and model prefs were
unchanged across build and install. The candidate lives only in
`~/litt-candidate-u2/` and `$PREFIX/bin/litt-candidate-u2`; older candidate
directories were left untouched and nothing was deleted.

## What this candidate consolidates

Base: `e0d78818`, the tip of `agent/cli-android-usability-20261207`
(keyboard reattach, frame overflow, composer/mode identity, mouse gating and
the first 14-group qualifier). On top of it, the arithmetic and
file-grounding repair commit `72263d728` was cherry-picked clean onto
`agent/cli-consolidated-20261207` as `dd03112e0`.

| Area | Change | Where |
|---|---|---|
| Natural-language arithmetic | Word operators (`multiplied by`, `times`, `divided by`, `plus`, `minus`) normalize to the existing bounded parser. A turn is classified as arithmetic only when the **whole** string parses **and** computes; `25 multiplied by 16` → `400`, no model call | `src/lib/utility-lane.ts` |
| File grounding | `collectFileReadEvidence`, `missingReadPaths`, `verifyRepositoryFileRead` are a pure, evidence-based verifier — no `fs` access, so it cannot read anything the tools did not return | `src/lib/file-read-evidence.ts` |
| Grounded fallback read | When an answer claims file content that the turn never read, the fallback executes `project.read_file` **through `ExecutionGateway`**, preserving workspace confinement, protected-path denial, secret redaction, read permissions and approval policy | `src/commands/ask.ts` |
| Missing evidence | If the fallback read returns no evidence, the turn reports the answer as **unverified** and prints no bytes — never a fabricated or partially-read quote | `src/commands/ask.ts` |
| Tests | 5 end-to-end `askCommand` tests (invented quote, unread fallback, truthful answer, unreadable file, arithmetic with no model call) plus 12 evidence unit tests and arithmetic classification/execution tests | `src/__tests__/ask-grounding-e2e.test.ts`, `file-read-evidence.test.ts`, `utility-lane.test.ts` |

## Ancestry and overlap audit

- Merge-base of `agent/cli-qualification-record-20261207` and `e0d78818` is
  `e9fcfee5`; no file conflicts existed apart from an auto-merged `ask.ts`.
- `e0d78818` consists of `2adc4bcce` (keyboard reattach / frame overflow),
  `3143f9d46` (composer, mode-wide identity, mouse gating tests) and a docs
  commit. All of those behaviours are preserved: this candidate adds files
  and post-flight wiring and removes none of them.
- The repair touches only `utility-lane.ts`, the new `file-read-evidence.ts`
  and the post-flight section of `ask.ts`; the keyboard/mouse/composer/
  rendering/identity code paths are untouched.

## Regression evidence (consolidated branch, Windows)

Built in the required order — `litt-models` → `litt-agent-core` →
`litt-cli`, every step exit 0 — then checked:

| Check | Result |
|---|---|
| `tsc --noEmit` (litt-cli) | **PASS**, exit 0 |
| Agent Core suite (`node --test --import tsx src/__tests__/*.test.ts`) | **PASS** — 1281 tests, 1281 pass, 0 fail, 0 skip |
| CLI suite (`npx vitest run`) | **PASS** — 222 files passed / 4 skipped (226); 3913 tests passed, 6 skipped, 0 failed |
| Build provenance | `sourceSha: dd03112e`; the tagged commit adds only the qualifier, test-sync and docs — no product source changed after that build |
| Live smoke | `25 multiplied by 16` → `400`, exit 0, no model call; read of `notes.md` → `seed line: cedar-4417` |

Baselines: Agent Core 1280 at `e9fcfee5`; CLI 3868 passed / 6 skipped
(218 files). The higher CLI total is the consolidated candidate's new
grounding/arithmetic tests plus `e0d78818`'s rendering and composer tests.

### Defect found while running the full suites

The cockpit P0 test ("write a TypeScript function… answers directly …
composer stays usable") failed only under a full parallel run. It was not a
timing bound: the answer paints a moment before the turn settles, and while
a turn is processing the composer **intentionally** ignores input and renders
`processing...`. The test typed immediately after the answer marker, so the
first keystrokes were dropped mid-turn and the phrase could never appear
whole. The test now polls for the unlocked composer (`ANSWER_MARKER` present,
`processing...` gone), lets one paint cycle pass so the remounted input
handler is attached, and then asserts the same phrase. **No assertion was
weakened and no production code was changed**; the composer's
ignore-while-processing behaviour is unchanged. The file passes 3/3 in
isolation and in the full suite.

## Qualification gate — 14 groups

The qualifier emits one `PASS`/`FAIL`/`SKIP` line per assertion and one
`GROUP <name>: PASS|FAIL` line per group. Qualification requires all 14
groups passed, 0 failed assertions, 0 skipped assertions and at least one
assertion per group.

| # | Group | Proof |
|---|---|---|
| 1 | environment | node present, candidate launcher path logged |
| 2 | build provenance | `Build SHA` equals checkout, build `fresh` |
| 3 | doctor capabilities | providers, runtime, workspace r/w, MCP, bridge, n8n, auth |
| 4 | authentication | signed in (signed-out is a SKIP → fail) |
| 5 | route inference | `TERMUX_OK` over the active route |
| 6 | deterministic calculator | `51` and `25 multiplied by 16` → `400`, no model call, no file changes |
| 7 | file reading | real file bytes surfaced **and** no model call |
| 8 | isolated editing | append/insert/replace correct; unrelated sha256 unchanged |
| 9 | command execution | `runme.js` created, `TERMUX_RUN_OK` captured |
| 10 | cancellation | node pid signalled, exit 130 ≤ 8 s, no survivors, files identical, **and the same session recovers: `25 multiplied by 16 = 400` with exit 0 after the cancel** |
| 11 | persistent history | `--session termux-qualify` listed by `--sessions` |
| 12 | cockpit rendering | PTY actually 40 columns, composer rendered ≤ 30 s |
| 13 | interactive input and resize | **real PTY keystrokes** (typed characters echoed, Backspace corrects, Esc clears) and a keyboard-sized resize repaint — this proves the renderer/PTY path only |
| 14 | keyboard and touch — **manual device evidence REQUIRED** | `LITT_MANUAL_EVIDENCE` (default `~/litt-android-manual-evidence.md`) must contain `Device:`, `Keyboard hide/show cycles: PASS`, `Focus after cancellation: PASS`, `Cancellation recovery: PASS`, `Focus after completed response: PASS`, `Touch selection: PASS`, `Paste: PASS`, `Portrait: PASS`, `Landscape: PASS`, and no `FAIL`/`TODO`/`SKIP` entry |

Group 13 is **not** a substitute for physical testing: simulated PTY resizing
cannot prove the Android keyboard reopened. Group 14 is the mandatory human
record, and a missing file is a SKIP → NOT QUALIFIED. The manual checklist
this candidate added, `Cancellation recovery: PASS`, covers the phone case
where the keyboard dies after Esc and must be verified by a person on the
device.

## Copy-paste Termux block — retrieve, build, qualify `candidate-20261207-u2`

> Historical block for u2. For the current candidate, use the same commands
> with tag `candidate-20261207-u3` and the `…-u3` directory/launcher names.

```bash
set -euo pipefail
# 1. Retrieve the tagged candidate only. No merge, no force, no stable install.
mkdir -p ~/litt-candidate-u2 && cd ~/litt-candidate-u2
rm -rf src
if [ -f /sdcard/Download/candidate-20261207-u2.bundle ]; then
  git clone /sdcard/Download/candidate-20261207-u2.bundle src
else
  git clone --branch candidate-20261207-u2 https://github.com/LabsConnected/litlabs-website.git src
fi
cd src
TAG_SHA="$(git rev-parse HEAD)"
echo "candidate commit: $TAG_SHA"

# 2. Build in dependency order — models FIRST, or agent-core types are stale.
(cd packages/litt-models     && pnpm install --frozen-lockfile && pnpm build)
(cd packages/litt-agent-core && pnpm install --frozen-lockfile && pnpm build)
(cd packages/litt-cli        && pnpm install --frozen-lockfile && pnpm build)

# 3. Install ONLY litt-candidate-u2 (the stable `litt` is not read or written).
cat > "$PREFIX/bin/litt-candidate-u2" <<WRAP
#!/data/data/com.termux/files/usr/bin/bash
exec node "$HOME/litt-candidate-u2/src/packages/litt-cli/dist/index.js" "\$@"
WRAP
chmod 755 "$PREFIX/bin/litt-candidate-u2"

# 4. Prove provenance before qualifying; the qualifier refuses a stable path.
LITT_BIN="$PREFIX/bin/litt-candidate-u2"
"$LITT_BIN" doctor --paths | grep -E "Build SHA|Launcher state"
BUILT_SHA="$("$LITT_BIN" doctor --paths | grep -i 'Build SHA' | grep -oE '[0-9a-f]{8}' | head -1)"
case "$TAG_SHA" in
  "$BUILT_SHA"*) echo "provenance OK: built $BUILT_SHA = tag $TAG_SHA" ;;
  *) echo "PROVENANCE MISMATCH: built ${BUILT_SHA:-none}, tag $TAG_SHA"; exit 1 ;;
esac

# 5. Qualify. Gate: 14/14 groups, 0 failed, 0 skipped.
#    Group 14 reads the human device record; without it the run is NOT QUALIFIED.
cd ~/litt-candidate-u2/src/packages/litt-cli
LITT_BIN="$PREFIX/bin/litt-candidate-u2" \
LITT_MANUAL_EVIDENCE="$HOME/litt-android-manual-evidence.md" \
bash scripts/termux-qualify.sh | tee ~/candidate-20261207-u2-qualify.log
```

Send back `~/candidate-20261207-u2-qualify.log` and the manual evidence
file. Success prints `groups: 14/14 passed`, `assertions: N passed,
0 failed, 0 skipped` and `QUALIFIED on this device`. Any other summary is a
failed qualification — group counts are not assertion counts.

## Promotion status

- **Promotion is blocked** until the phone log shows 14/14, 0 failed,
  0 skipped, **and** the manual evidence file contains every PASS line.
- No stable-launcher swap is performed by this block. The documented swap
  procedure below remains available after qualification and is deliberately
  not executed here.
- The LiTT Agent Intelligence and Execution Parity program stays gated on
  this qualification. It will be developed in a separate worktree so this
  runtime remains the rollback baseline.

---

# Historical: candidate-20261207 (12-group gate, superseded)

Branch: `agent/cli-candidate-20261207` (branched from
`agent/cli-remediation-20261206` at `51a4b851f`).
Candidate tag: **`candidate-20261207`**. Resolve the exact commit with
`git rev-parse candidate-20261207`; the tag is new and did not replace
`candidate-20261206`. Nothing was merged, deployed, migrated, purchased or
installed over the stable `litt`.

Historical result: WINDOWS PASS — ANDROID RETEST REQUIRED under the 12/12
gate. Superseded by the 14-group gate above; retained for the defect
classification and the swap/rollback procedure.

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

## Android qualification — what counts

The qualifier emits one `PASS`/`FAIL`/`SKIP` line per **assertion** and one
`GROUP <name>: PASS|FAIL` line per **group**. Pass requires:

- 12 of 12 groups passed (a SKIP makes the group UNPROVEN and the run fail),
- 0 failed assertions and 0 skipped assertions,
- every group executed at least one assertion (vacuity is a failure).

`script(1)` missing → cockpit group SKIP → not qualified, never reported as
a pass. The qualifier is candidate-only: it refuses to fall back to the
stable `litt`.

| # | Group | PENDING evidence expectation |
|---|---|---|
| 1 | environment | node present, stable launcher path logged |
| 2 | build provenance | `Build SHA` matches checkout, `fresh` (not `stale`) |
| 3 | doctor capabilities | provider keys, runtime, workspace r/w, MCP, bridge, n8n, auth |
| 4 | authentication | signed in (signed-out is a SKIP → fail) |
| 5 | route inference | `TERMUX_OK` over the active route |
| 6 | deterministic calculator | `51`, no file changes |
| 7 | file reading | `seed line` surfaced **and** no model call |
| 8 | isolated editing | append/insert/replace correct; unrelated sha256 unchanged |
| 9 | command execution | `runme.js` created, `TERMUX_RUN_OK` captured |
| 10 | cancellation | node pid signalled, exit 130 ≤ 8 s, no survivors, files identical |
| 11 | persistent history | `--session termux-qualify` listed by `--sessions` |
| 12 | cockpit rendering | PTY actually 40 cols, composer rendered ≤ 30 s |

## Copy-paste Termux block — retrieve, build in order, qualify

```bash
set -euo pipefail
# 1. Retrieve the candidate tag only. No merge, no force, no stable install.
mkdir -p ~/litt-candidate && cd ~/litt-candidate
rm -rf src
if [ -f /sdcard/Download/candidate-20261207.bundle ]; then
  git clone /sdcard/Download/candidate-20261207.bundle src
else
  git clone --branch candidate-20261207 https://github.com/LabsConnected/litlabs-website.git src
fi
cd src
TAG_SHA="$(git rev-parse HEAD)"
echo "candidate commit: $TAG_SHA"

# 2. Build in dependency order — models FIRST, or agent-core types are stale.
(cd packages/litt-models     && pnpm install --frozen-lockfile && pnpm build)
(cd packages/litt-agent-core && pnpm install --frozen-lockfile && pnpm build)
(cd packages/litt-cli        && pnpm install --frozen-lockfile && pnpm build)

# 3. Install ONLY litt-candidate (the stable `litt` is not read or written).
cat > "$PREFIX/bin/litt-candidate" <<WRAP
#!/data/data/com.termux/files/usr/bin/bash
exec node "$HOME/litt-candidate/src/packages/litt-cli/dist/index.js" "\$@"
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
cd ~/litt-candidate/src/packages/litt-cli
LITT_BIN="$PREFIX/bin/litt-candidate" bash scripts/termux-qualify.sh | tee ~/candidate-20261207-qualify.log
```

Send back `~/candidate-20261207-qualify.log` (it names its own evidence
file). Success prints `groups: 12/12 passed`, `assertions: N passed,
0 failed, 0 skipped` and `QUALIFIED on this device`. Any other summary is a
failed qualification — do not report group counts as assertion counts.

## Stable launcher swap (only after 12/12, 0 failed, 0 skipped)

The previous procedure assumed the launcher was `$PREFIX/bin/litt`. Resolve
the real chain instead.

```bash
set -euo pipefail
TS="$(date -u +%Y%m%dT%H%M%SZ)"
STABLE="$(command -v litt)"                       # e.g. ~/bin/litt
TARGET="$(readlink -f "$STABLE" 2>/dev/null || echo "$STABLE")"
echo "stable=$STABLE target=$TARGET"
"$STABLE" --version

# Back up the launcher AND its target (they differ when a wrapper/symlink is used).
cp -p "$TARGET" "$TARGET.pre-candidate-$TS"
[ "$STABLE" = "$TARGET" ] || cp -p "$STABLE" "$STABLE.pre-candidate-$TS"

# Replace the resolved target with the qualified candidate wrapper; a symlink
# at STABLE now resolves to the candidate without changing the command name.
install -m 755 "$PREFIX/bin/litt-candidate" "$TARGET"

# If the old install pinned a source path for hot updates, repoint it at the
# candidate checkout so a later update cannot silently restore older code.
if [ -f "$HOME/.litt-install-path.sh" ]; then
  cp -p "$HOME/.litt-install-path.sh" "$HOME/.litt-install-path.sh.pre-candidate-$TS"
  sed -i "s#^export LITT_INSTALL_PATH=.*#export LITT_INSTALL_PATH=\"$HOME/litt-candidate/src/packages/litt-cli\"#" \
    "$HOME/.litt-install-path.sh"
fi

hash -r
[ "$(command -v litt)" = "$STABLE" ] && echo "command name unchanged: $STABLE"
litt --version
litt doctor --paths | grep -E "Build SHA|Launcher state"
```

Pass condition: `command -v litt` is unchanged and `Build SHA` equals
`git rev-parse candidate-20261207`. If either fails, run the rollback.

## Rollback (no Git history changes)

```bash
set -euo pipefail
# Before a swap: remove only the isolated candidate.
rm -f "$PREFIX/bin/litt-candidate"

# After a swap: restore the newest backups in place.
TS_BACKUP="$(ls -1t "$PREFIX"/bin/litt.pre-candidate-* 2>/dev/null | head -1 || true)"
for b in "$PREFIX"/bin/litt.pre-candidate-*; do
  [ -e "$b" ] || continue
  mv -f "$b" "${b%.pre-candidate-*}"
done
if ls "$HOME"/.litt-install-path.sh.pre-candidate-* >/dev/null 2>&1; then
  mv -f "$(ls -1t "$HOME"/.litt-install-path.sh.pre-candidate-* | head -1)" "$HOME/.litt-install-path.sh"
fi
hash -r && command -v litt && litt --version && litt doctor --paths | grep "Build SHA"
```

No revert, reset, force-push or merge is used at any point.

## Not done, by instruction

No merge to `main`, no production deployment, no migration, no stable
installation replacement (swap is prepared only), no paid service, no new
model download, no Brain Bridge provisioning. Brain Bridge stays blocked on
`Zone:DNS:Edit` (403/10000) and `Access: Apps and Policies:Edit`
(403/1010); Cloudflare credentials remain session-scoped and no token value
was printed or persisted.

## Candidate u5 — cancelled transcript lifecycle (2026-12-07)

`candidate-20261207-u5` = u4 + `272c4132a`. Supersedes u4 for cancellation
behavior; stable and u3/u4 installations are untouched.

**U4 physical retest (observed):** the calculator answered 400, the composer
worked, and the stale cancellation footer was gone. Remaining defect: the
cancelled repository analysis still rendered `Thinking · 20.1s` in the
conversation transcript.

**Root cause:** cancellation settled only the SHELL. The MISSION cancelled
branch updated mission state and settled the turn but never finalized
`missionAssistantMsgId`, which stayed `status: "streaming"` with empty
content — exactly the input that renders `ThinkingIndicator`. CHAT finalized
cancellation as an *error*, so it could not show an honest cancelled state,
and the u4 record's claim that the lane's finalize covers history was wrong
for the mission lane. Two further lifecycle holes were closed: a lane could
open a new streaming message after Esc, and a cancelled run's events could
pass once `beginTurn` cleared the open fence.

| Requirement | Status | Evidence |
|-------------|--------|----------|
| Replace cancelled Thinking with a settled message | **PASS (local)** | `ChatMessage.status: "cancelled"` is terminal; Esc calls `cancelAssistantMessage`; renderer body is `Cancelled by user · Ns` with no spinner/cursor |
| Finalize cancelled assistant records | **PASS** | `ChatTranscriptStore.cancel()` transitions only a still-streaming message; MISSION cancelled branch and CHAT cancelled termination finalize their records; `finalize()` refuses to rewrite a cancelled message |
| Delayed events cannot affect newer runs | **PASS** | Cancelled run ids are retired for the session (`retireRunIds`) and stay fenced after `beginTurn`; event bridge drops them; deltas/finalizes are id- and status-scoped |
| Cancelled runs cannot resume or execute tools | **PASS** | `agent-loop` refuses to dispatch once `abortSignal` is aborted; gateway checks the signal; machine lane stops between commands; CHAT/MISSION inherit a cancel that landed before their abort controller existed |
| Persistence across reloads | **PASS** | Session messages persist `status: "cancelled"`; `restoredStatus()` preserves it on /resume; renderer still shows the settled cancellation when a restored body is empty |
| Transcript regression coverage (not just controller) | **PASS** | New `cancellation-transcript.test.tsx` (12 tests: store finality, persistence round-trip, real Ink rendering); `cancellation-lifecycle.test.ts` +2 (retired run ids); `approval-cancel-wiring.test.ts` +1 source contract |
| Agent Core regression | **PASS** | 1282 passed, 0 failed, 0 skipped; `tsc --noEmit` exit 0 |
| CLI regression | **PASS** | 224 files passed / 4 skipped; 3935 passed, 6 skipped, 0 failed; `tsc --noEmit` exit 0 |
| Android automated qualification | **13/14** | 39 assertions passed, 9 failed, 0 skipped; only group 14 (manual template `TODO`); `Build SHA: 272c4132 fresh`; log `~/litt-u5-automated.log` |
| Android physical retest | **PENDING** | `~/litt-android-manual-evidence-u5.md` (8 device lines + 2 U5 transcript checks) |
| Stable / u3 / u4 preserved | **verified** | Before and after: stable `568b7381…`, u3 dist `43f216d5…`, install-path `d2f8b0a8…`, model-prefs `dcffba1f…` unchanged; u3/u4 dirs and launchers intact |
| Promotion | **blocked** | Only on 14/14, 0 failed, 0 skipped |

### The six skipped CLI tests (investigated)

The full CLI run reports 3935 passed, 6 skipped, 0 failed. None of the six
skips touches the cancellation path, and none is a disabled assertion hiding
a failure:

| Suite (count) | Gate | Why it skips here | Relevance to this fix |
|---------------|------|-------------------|-----------------------|
| `live-fail-repair` (1) | `LITT_RUN_LIVE_TESTS=1` + provider key | Requires a paid live model; budget is $0 by instruction | End-to-end live fail→repair; does not exercise cancel/transcript settlement |
| `live-provider-stream` (1) | same | same | Direct OpenRouter delta streaming; cancellation is covered deterministically by the new transcript tests |
| `live-render-proof` (1) | same | same | Real-model controller transcript path — the closest live analogue; its deterministic coverage is `cancellation-transcript.test.tsx` |
| `live-self-hosting` (1) | same | same | Model edits its own repo; no cancellation lifecycle |
| `live-ollama-repair` — solvable (1) | `LITT_RUN_LIVE_OLLAMA=1` + reachable local model | Runtime `context.skip()`: no live Ollama model at this moment | Live local repair; no cancellation lifecycle |
| `live-ollama-repair` — unfixable (1) | same | same | Live rollback proof; no cancellation lifecycle |

## Candidate u5.1 — cancelled READ synthesis (2026-12-07)

`candidate-20261207-u5.1` = u5 + `f037bdf82`. The published u5 tag was not
moved. This closes the last lane-level resume hole: the READ lane's local
synthesis stream had no abort signal and could finalize its late answer as
`complete` after Esc.

| Requirement | Status | Evidence |
|-------------|--------|----------|
| READ lane stops on cancel | **PASS** | `adapter.stream(..., activeRunAbortRef.current?.signal)`; success path finalizes `cancelled` when `turn.cancelled`/`cancelRequestedRef`; deterministic fallback and terminal activity settle cancelled |
| Regression | **PASS** | CLI 224 files passed / 4 skipped; 3936 passed, 6 skipped, 0 failed; `tsc --noEmit` exit 0; Agent Core 1282/1282 unchanged |
| Android automated | **13/14** | 39 assertions passed, 9 failed, 0 skipped; only manual group 14 `TODO`; `Build SHA: f037bdf8 fresh`; log `~/litt-u51-automated.log` |
| Stable / u3 / u4 preserved | **verified** | stable `568b7381…`, u3 dist `43f216d5…`, install-path `d2f8b0a8…`, model-prefs `dcffba1f…` unchanged before/after |
| Android physical retest | **PENDING** | `~/litt-android-manual-evidence-u5.1.md` |
| Promotion | **blocked** | Only on 14/14, 0 failed, 0 skipped |

## Candidate u6 — session history navigation and restore (2026-12-07)

`candidate-20261207-u6` = u5.1 + `7674a427e`. Supersedes u5.1 for session
behavior; the u5.1 tag is unchanged and stable/u3/u4/u5/u5.1 installations
are untouched.

**U5.1 physical retest (observed):** PASS for keyboard functionality,
cancellation lifecycle, cancelled transcript rendering, calculator recovery
and stale-cancellation-warning removal. FAIL for session history navigation
and reliable conversation selection/restoration.

**Root cause (navigation/selection):** the picker kept the highlighted row
only in React state and read it from the key handler's closure. SSH/Termux
coalesce keystrokes, and Ink dispatches every key in a chunk before React
re-renders — so Down,Down,Enter moved the highlight with functional updates
but Enter still saw index 0 and restored the FIRST conversation. Confirmed
by driving the real picker with one coalesced chunk: the pre-fix handler
fails, the ref-based handler passes.

**Root cause (history/ordering):** the store coalesced any two saves sharing
project+cwd+summary within 10 minutes, so conversations that opened with the
same opening line merged into one record; identical titles were rendered
indistinguishable; ids minted in the same millisecond could collide; a
user+assistant pair produced in one tick carried identical timestamps; records
were capped at 30 messages / 12 conversations (the phone already held 12, so
new conversations evicted old ones); and restore persisted the snapshot
rendered when the overlay opened, which could overwrite newer turns written
by another process.

| Requirement | Status | Evidence |
|-------------|--------|----------|
| Arrow-key navigation and selection on Android | **PASS (local)** | Selection lives in a ref written synchronously on every move; Enter reads it, so coalesced `Down Down Enter` restores the third row. Regression proven: reverting to the closure read fails the same test |
| Enter restores the highlighted conversation | **PASS** | `session-resume-integration.test.tsx`: coalesced chunk, separate keys, Up/Down clamping, Esc with no restore |
| Unique session ids | **PASS** | `newSessionId()` adds a per-process counter; 50 ids minted in one ms are all distinct |
| Accurate timestamps | **PASS** | `normalizeMessageTimes()` makes same-tick user/assistant pairs strictly increasing; `updatedAt` never moves backwards on clock skew |
| Most recent conversations first | **PASS** | `listSessions()` sorts by `updatedAt` with deterministic `createdAt`/id tie-breaks, so the list cannot reorder under the cursor |
| Identical titles distinguished | **PASS** | `resumeLabels()` appends `· <short id>` only to collided rows; `/resume <id>` restores directly |
| Complete history preserved | **PASS** | Bounds raised to 120 messages / 200 conversations; 80-message conversation and 20-conversation store round-trip |
| Cancellation states preserved | **PASS** | `restoredStatus()` keeps `cancelled`; save/load restores body `Cancelled by user · 3.6s` with status `cancelled` |
| Composer focus after selection | **PASS (device PTY)** | Qualifier group 13 types into the PTY immediately after the restore and requires the marker to render |
| Persistence across restarts | **PASS** | Qualifier re-parses `sessions.json` after the PTY ends (3 records intact, restored conversation present); store round-trip tests |
| Accidental history overwrites prevented | **PASS** | `restoreSession` re-reads the record (`loadSession`) before restoring/persisting; controller always saves with its conversation id |
| Windows and Android parity | **PASS (local + device)** | Same test file runs on Windows (17 tests) and in Termux on the phone; qualifier drives the real PTY flow on device |
| Regression | **PASS** | CLI 225 files passed / 4 skipped; 3953 passed, 6 skipped, 0 failed; `tsc --noEmit` exit 0 |
| Android physical retest | **PENDING** | `~/litt-android-manual-evidence-u6.md` (8 device lines + 2 transcript checks) |
| Promotion | **blocked** | Only on 14/14, 0 failed, 0 skipped |
