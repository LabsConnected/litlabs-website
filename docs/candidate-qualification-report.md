# LiTT CLI candidate qualification report

Date: 2026-12-06. Branch: `agent/cli-remediation-20261206`.
Candidate tag: `candidate-20261206` (this branch's HEAD; resolve with
`git rev-parse candidate-20261206`). Provenance: `node dist/index.js doctor --paths`
prints `Build SHA: <first 8 of that commit>` and `fresh`.

**Overall: WINDOWS PASS — ANDROID PENDING. The candidate is therefore not
fully qualified.**

No merge, deployment, migration, paid call, new model or stable-install change
was performed. The existing Brain Bridge, Ollama, authentication, backups and
`litt` executable are untouched.

## Windows — PASS/FAIL

| Requirement | Verdict | Evidence |
|---|---|---|
| Build provenance | **PASS** | dist rebuilt from candidate HEAD; `doctor --paths` → fresh SHA matching `git rev-parse`; `Launcher state: dev` (linked worktree, expected) |
| Regression — agent-core | **PASS** | `node --test --import tsx src/__tests__/*.test.ts` → 0 failures |
| Regression — CLI | **PASS** | `npx vitest run` → 218 files passed, 4 skipped; 3863 tests passed, 6 skipped, 0 failed |
| Typecheck | **PASS** | `npx tsc --noEmit -p tsconfig.json` exit 0 |
| Real Ollama execution | **PASS** | greetings + calculator never reach a model (349 ms / 348 ms, `51`); metadata answer 954 ms via 1 tool call, 0 model tokens; model lane still resolves `litt-coder:16k` when needed |
| Deterministic file edit | **PASS** | "change the greeting … Hello to Hi" 377 ms, target changed; "add a second line …" 404 ms append |
| Multi-file create | **PASS** | 390 ms, both files present, unrelated file sha256 unchanged |
| Refactor + references | **PASS** | "rename greet to sayHello in app.js and update its call" 486 ms, 3 tool calls, 2 references updated, line count preserved |
| Refactor file-target safety | **PASS** | missing symbol → exit failed, file byte-identical; missing file → refused before any write, no file created |
| No corruption of unrelated files | **PASS** | `unrelated.json` sha256 unchanged across every edit/refactor/cancel case |
| Cancellation | **PASS** | CLI SIGINT at 1.5 s → exit, all files byte-identical; harness: HTTP and process modes both exit 130, 1 model request, fixture PIDs reaped (88 ms / 222 ms) |
| Cockpit — approvals/edit/verify | **PASS** | `qualify-runtime.mjs files` → `HARNESS COMPLETE`, approval PASS |
| Cockpit — error recovery / Esc / failure view | **PASS** | `tui-failure-view-proof.mjs` 13/13 |
| Cockpit — scroll matrix | **PASS** | `tui-interactive-proof.mjs` 11/11: boot, workspace header, 12 seeded missions, PgUp ×2, **submission while scrolled completes**, returns to live, PgDn, Ctrl+End |
| Cockpit — persistent history | **PASS** | 6 session-persistence tests (multi-turn, errored turn, /clear, /exit, Ctrl+D, idle SIGINT) |
| Cockpit — layout/rendering | **PASS** | overlay/header/shell visual harnesses exit 0 at 80×24 and 118×36 |
| MCP | **PASS** | 13 tests + live fixture round-trip; registered in `litt ask` and cockpit |
| n8n | **BLOCKED (external)** | CLI reports configured/reachable/unreachable, operational never claimed; needs `N8N_WEBHOOK_URL`, `LITT_N8N_BRIDGE_SECRET`, n8n-side authorization; activation disabled |
| Android/Termux | **PENDING** | script ready; no device attached here |

Known limitation carried forward: one flaky cockpit timing test failed once
under full-suite load and passed 8/8 in isolation; it passed in the final full
run. Nothing was weakened to make it pass.

## Android — PASS/FAIL (to be filled by Larry)

`scripts/termux-qualify.sh` prints one `PASS`/`FAIL` line per check plus
`EVIDENCE file: …`. The candidate is qualified on Android only when that file
shows **12 PASS, 0 FAIL, 0 SKIP**. A missing `script(1)` yields `SKIP` for
cockpit rendering, which the script counts as NOT QUALIFIED — it must not be
reported as a pass.

| Check | Verdict |
|---|---|
| binary/version/provenance (`doctor --paths`) | PENDING |
| capability truth (workspace, MCP, bridge, n8n, auth) | PENDING |
| authentication state | PENDING |
| route inference (real Ollama, `TERMUX_OK`) | PENDING |
| deterministic calculator (51, no model) | PENDING |
| file read | PENDING |
| append / insert / replace + unrelated sha256 | PENDING |
| command execution (`TERMUX_RUN_OK`) | PENDING |
| SIGINT cancellation, files unchanged | PENDING |
| session persistence | PENDING |
| build provenance match | PENDING |
| 40-column cockpit rendering | PENDING |

The script binds `LITT_BIN` (explicit → `litt-candidate` → `litt`) and runs
every command through it, logging the binary path and version first, so it
cannot silently test the stable executable.

## Android retrieval, build, install, qualify (one copy-paste block)

The candidate is retrievable **without merging**: branch
`agent/cli-remediation-20261206` + tag `candidate-20261206`, pushed to
`origin` (no merge, no force, no history rewrite), and as a verified Git
bundle at `.litt/candidate-20261206.bundle` for offline transfer over
Tailscale/scp. Fetching the tag is enough; `main` is never involved.

The block below (a) checks out the tag, (b) proves the built binary's
provenance, (c) installs **only** `litt-candidate`, and (d) runs the
qualifier with `LITT_BIN` pinned to it. The script refuses to fall back to
the stable `litt`.

```bash
set -euo pipefail
# 1. Retrieve the candidate (branch, tag or local bundle) — no merge.
mkdir -p ~/litt-candidate && cd ~/litt-candidate
rm -rf src
if [ -f /sdcard/Download/candidate-20261206.bundle ]; then
  git clone /sdcard/Download/candidate-20261206.bundle src
else
  git clone --branch candidate-20261206 https://github.com/LabsConnected/litlabs-website.git src
fi
cd src
git checkout candidate-20261206
CANDIDATE_SHA="$(git rev-parse HEAD)"
echo "candidate commit: $CANDIDATE_SHA"          # must match tag candidate-20261206
# 2. Build in place (no global installs, no model downloads, no auth change).
cd packages/litt-agent-core && pnpm install --frozen-lockfile && pnpm build
cd ../litt-cli && pnpm install --frozen-lockfile && pnpm build
# 3. Install ONLY as litt-candidate; stable `litt` is not read or written.
cat > "$PREFIX/bin/litt-candidate" <<WRAP
#!/data/data/com.termux/files/usr/bin/bash
exec node "$HOME/litt-candidate/src/packages/litt-cli/dist/index.js" "\$@"
WRAP
chmod +x "$PREFIX/bin/litt-candidate"
# 4. Prove provenance BEFORE any qualification check, then qualify with the
#    candidate binary pinned explicitly (no stable fallback possible).
LITT_BIN="$PREFIX/bin/litt-candidate"
echo "LITT_BIN=$LITT_BIN"
"$LITT_BIN" doctor --paths | grep -E "Build SHA|Launcher state"
BUILT_SHA="$("$LITT_BIN" doctor --paths | grep -i 'Build SHA' | grep -oE '[0-9a-f]{8}')"
case "$CANDIDATE_SHA" in
  "$BUILT_SHA"*) echo "provenance OK: built $BUILT_SHA = checkout $CANDIDATE_SHA" ;;
  *) echo "PROVENANCE MISMATCH: built ${BUILT_SHA:-none}, checkout $CANDIDATE_SHA"; exit 1 ;;
esac
# 5. Qualification. Full qualification requires 12 PASS, 0 FAIL, 0 SKIP.
cd ~/litt-candidate/src/packages/litt-cli
LITT_BIN="$PREFIX/bin/litt-candidate" bash scripts/termux-qualify.sh
```

Expected on success: `SUMMARY: 12 passed, 0 failed, 0 skipped` and
`QUALIFIED on this device`; the script exits non-zero on any FAIL, any SKIP,
or fewer than 12 PASS. Send back the printed `Evidence file: …`.

## Stable executable swap (prepared, NOT executed)

Do this only after the phone evidence shows 12/0/0. It preserves the old
executable as a timestamped backup and is reversible in one step.

```bash
# On the phone, after qualification PASS:
cp -p "$PREFIX/bin/litt" "$PREFIX/bin/litt.pre-candidate-$(date -u +%Y%m%dT%H%M%SZ)"
mv -f "$PREFIX/bin/litt-candidate" "$PREFIX/bin/litt"
hash -r
litt --version && litt doctor --paths        # must show the candidate SHA
```

## Rollback (restores the previous executable; no Git changes)

```bash
# If the swap was NOT executed (default): remove the isolated candidate.
rm -f "$PREFIX/bin/litt-candidate"

# If the swap WAS executed: restore the newest backup, keep the candidate aside.
BACKUP="$(ls -1t "$PREFIX/bin"/litt.pre-candidate-* 2>/dev/null | head -1)"
[ -n "$BACKUP" ] && mv -f "$BACKUP" "$PREFIX/bin/litt"
hash -r && command -v litt && litt --version

# Repository history is never touched: no revert, reset, force-push or merge.
```
