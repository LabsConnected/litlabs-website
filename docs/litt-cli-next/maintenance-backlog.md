# LiTT CLI maintenance backlog

Carried work for the installed CLI after the cockpit polish mission closed.
Nothing here is a pending code change for the frozen runtime; these are the
operational safeguards and human checks that must survive future packaging and
daily use.

## Freeze baseline

**Superseded 2026-12-09/10** — see "Daily-driver qualification" below. The
`6c98b8481` freeze below is kept for history; both runtimes now run
`3b6cac2eb` (Windows junction rebuilt in place; Android moved from the
intermediate `litt-core-20261209` candidate — SHA `340c27599`, itself a later
install than the `6c98b8481` this section originally froze — to a fresh
`~/litt-3b6cac2e/` directory). Every prior rollback tree is still preserved;
none were deleted.

Previously frozen at `6c98b8481` (see
`docs/litt-cockpit-android-acceptance-2026-12-08.md`):

| | Windows | Android (Termux) |
| --- | --- | --- |
| Entry | `C:\LiTT\Canonical-2026\packages\litt-cli\dist\index.js` (junction install) | `~/litt-6c98b8481/dist/index.js` via `~/bin/litt` |
| `sourceSha` | `6c98b8481942af23196e5312257254ee90b793ff` | same |
| `sha256(dist/index.js)` | `2743292f77e4b36510df662f0b7beab67c47bde375f8975a07d1098300c2251d` | same |

Documentation-only commits do not invalidate provenance by themselves: they
do not change `sourceSha`, `builtAt`, `version` or the entry hash, and do not
add `dirty`. A rebuild/re-stamp is still warranted — as it was here — when a
real, evidence-driven fix lands, not merely to "refresh" documentation.

## Daily-driver qualification (2026-12-09/10)

Local `main` and `origin/main` had diverged after `3438ea3cb` into two
independent repair lines: the cockpit scrolling/rendering work (frozen above
at `6c98b8481`) stayed local-only, while PR #1257 ("p0-runtime-repair",
21 commits) and PR #1258 ("probe-budget") — containing the Ctrl+C-races-Ink's-
own-exit fix, the dropped-first-keystroke fix, bounded Ollama-probe/repair-
loop fixes, the same-tool streak breaker port, and the idle-Welcome
full-height-reservation fix — were already merged on `origin/main` and never
reconciled back. Merged via `git merge origin/main` (commit `b5c27bde2`),
resolving 3 real conflicts (`agent-loop.ts`'s sequential-decompose filter
chain, `ask.ts`'s deterministic-lane print condition, `shell.tsx`'s fixed-
height ternary) by keeping both sides' fixes rather than picking one. Full
`litt-cli` suite green after (231 files, 3980+ passed, 0 failed) both before
and after two further fixes landed on top:

- **`fix(cli): correct --mode parsing when --local precedes it`** (commit
  `3b6cac2eb`) — `resolveDispatch()` computed `--mode`'s index against
  `argsWithoutLocal` but read/sliced `argsWithoutRemote`; whenever `--local`
  preceded `--mode` the index was off by one, silently defaulting mode to
  `act` and leaking the mode word into the question text. This also broke
  the deterministic-ops fast path, so `litt ask --local --mode auto "Create a
  file named hello.txt..."` took ~33s through a full model round trip instead
  of the <500ms deterministic path — the reported "30+ seconds planning for
  an exact file creation request." Reproduced live, fixed, reverified live
  (file written correctly in <500ms with `--yes`).
- Status bar's permanent `Plan`/`Act` badge dropped `bold`/brand styling (text
  unchanged) so the contextual runtime state stays the visually dominant
  element — the "no permanently dominant Act label" requirement.

**Superseded same day** by the PR #1259 integration below — `3b6cac2eb` was
briefly frozen (immediately above) before the release-consolidation pass
caught two more real, pre-existing issues during CI and folded their fixes
into the same release. Left here for the audit trail; see "Release
consolidation" for the actual final baseline.

**New freeze baseline — both platforms, `3b6cac2eb37ddf36a94752e90cdaa97a7b91b262`:**

| | Windows | Android (Termux) |
| --- | --- | --- |
| Entry | `C:\LiTT\Canonical-2026\packages\litt-cli\dist\index.js` (junction install, rebuilt in place) | `~/litt-3b6cac2e/dist/index.js` via `~/bin/litt` (fresh directory) |
| `sha256(dist/index.js)` | `473cf47b3f55bb3f011089cb87c3753a044a182d32f8a7fcbc8c101e018c5f1e` | same (verified via `sha256sum` on-device) |
| `node_modules/yoga-layout` | pnpm workspace symlink (fine on Windows) | 3.2.1, real directory, dereferenced from the pnpm store, `realpath` confirmed inside the package |

Android rollback added for this promotion (on top of every prior one, all
still preserved): `~/bin/litt.bak-3b6cac2e-20261210T011735Z`,
`~/.litt-install-path.sh.bak-3b6cac2e-20261210T011735Z`. Verified: `sha256sum`
match, `realpath` containment, `--version`, `doctor --paths` (`Build: fresh @
3b6cac2e`), and a real SSH-PTY cockpit boot through the live `litt` launcher
(clean single render, personalized greeting, composer, nav; Ctrl+C exited
cleanly with terminal modes fully restored).

## Release consolidation (2026-12-10) — PR #1259, merge `6f234e14d`

Larry authorized pushing the 10 local commits to `origin/main` subject to
explicit gates (secret review, non-destructive-integration check, no
production-deploy trigger, CI-green confirmation, provenance match,
preservation of rollbacks/Nexus V6/backup supervisors). All gates verified
before and through the push:

- **Secrets:** `gitleaks detect` across all 10 commits + a manual pattern
  sweep found nothing; CI's own `gitleaks` job later confirmed the same.
  Two pre-existing, non-secret items from Larry's own earlier `62b777a61`
  checkpoint commit were noted (harmless LiTT Studio blank-template
  `index.html` files under per-user session dirs; a `.workspaces.json` local
  executor cache mixing synthetic test fixtures with a handful of real Clerk
  user IDs and local paths) — flagged, not altered; not this session's to
  rewrite another author's commit.
- **Non-destructive / no production deploy:** `origin/main` was confirmed an
  ancestor of the push (clean fast-forward, nothing force-pushed). Checked
  live via the Railway MCP: all three real production services
  (`@litlabs/litt-shell`, `terminal-server` in `litlabs-website`, and
  `litlabs-terminal-server`) have Railway auto-deploy `watchPatterns` scoped
  to `__release-frozen_*__/**` — none of which this release touches, so the
  push could not and did not trigger a production redeploy. No
  `supabase/migrations/**` paths touched.
- **Integration workflow:** a direct push to `main` was correctly rejected by
  branch protection (5 required status checks) — opened PR #1259 instead,
  the actual approved path. CI caught two real, pre-existing bugs that only
  surfaced once both merged branches' code was linted/typechecked together:
  a stray, unreferenced, non-compiling `src/retry.ts` at the repo root (from
  `62b777a61`; deleted — commit `ff6524b3d`), and a `prefer-const` ESLint
  error in `agent-loop.ts`'s `canonicalPathForCompare` (one-line fix, no
  behavior change — commit `9a64758cc`). Both root-caused, fixed, reverified
  green before merge.
- **Post-integration CI, on `main`'s new HEAD `6f234e14d`:** Build and Type
  Check, Companion, and Secret scanning all green (confirmed directly via
  `gh run list`, not assumed from the PR).
- **Preserved, confirmed untouched:** every existing Windows and Android
  rollback tree (back through `862674fb`, `litt-rc-u8`, `05231e762`, and
  others); Nexus V6 (the startup fix removed only the duplicate legacy
  render, never Nexus itself); the Windows `LiTT-BackupSupervisor` scheduled
  task (confirmed running, last result `0`); the Android
  `litt-backup-sched supervise` process (confirmed alive, pid unchanged).

**Final freeze baseline — both platforms, `6f234e14d642d4a1d9df69ae0f0002dc6c12366f`:**

| | Windows | Android (Termux) |
| --- | --- | --- |
| Entry | `C:\LiTT\Canonical-2026\packages\litt-cli\dist\index.js` (junction, rebuilt in place) | `~/litt-6f234e14/dist/index.js` via `~/bin/litt` (fresh directory) |
| `sha256(dist/index.js)` | `f05bed46d18134fc127204b828aa1badb518988fe2f24fbbeb90d880eee26711` | same (verified via `sha256sum` on-device) |
| `node_modules/yoga-layout` | pnpm workspace symlink | 3.2.1, real directory, dereferenced, `realpath` confirmed inside the package |

Both platforms are now provenance-matched to the exact commit merged and
CI-verified on `origin/main` — not a commit behind it. Android rollback added
for this final promotion: `~/bin/litt.bak-6f234e14-<timestamp>`,
`~/.litt-install-path.sh.bak-6f234e14-<timestamp>`, on top of every prior one
(including the `3b6cac2e` backup from immediately before it), all preserved.
`litt-core-proof.mjs`: 12/12 after the final rebuild.

**Mission closed.** The six MB-2 human gesture tests below remain the only
outstanding item, and need Larry on the physical device.

**Known pre-existing `doctor --paths` false positive (both platforms, not
fixed here — out of scope for this pass):** reports `Launcher: ... differs`
on Windows (comparing the junction-relative invocation path against the
dereferenced canonical path as plain strings, not realpaths) and `Launcher:
... targets another entry` on Android (comparing the `~/bin/litt` dispatcher
shim's own path against itself). Both are cosmetic — confirmed via direct
`sha256sum`/`Get-FileHash` that the bytes actually executed are identical to
canonical in both cases — but worth a follow-up fix so the diagnostic itself
doesn't cry wolf.

## Core intelligence / performance / verification fixes (2026-12-10)

Live-usage defects reported after the scrolling acceptance (scrolling itself
unchanged — the candidate's row-granular viewport is untouched).

| Reported defect | Root cause | Fix |
| --- | --- | --- |
| "Read package.json verbatim" took 35.6s and returned a package summary | A qualifier after a named file ("verbatim", "in full", "full contents of") was not a recognized read, so the request could fall out of the read lane to a model answer | `read-lane` gains `isVerbatimReadRequest` + a named-file read catch-all; `direct-ops` accepts verbatim tails and rejects multi-word "paths"; `ask` replaces a summarized verbatim answer with the file's real bytes |
| "List directories inside packages" took 11.1s and answered "13 matches" | Two bugs: the location alternation matched `in` inside `inside` (target `"side packages"`), and `NON_WORKSPACE_FILE_LOCATION` treated a relative subdirectory as out-of-sandbox, sending the turn to the mission/model lane | longest-alternative-first parsing + one-token target cleanup in both planners; relative subdirectories are bounded reads (absolute/`..` still mission); listings requested as directories render directory names only |
| Models still repeated successful tool calls | The early stop on a duplicate (already-succeeded) call only applied to read-only turns | a duplicate of a read-only tool stops the loop in any turn; a re-read after a write is a new epoch and is unaffected |
| Correct calculator answer shown as FAILED / inspection not verified | Verification state was per SESSION for lanes that return early (utility/machine/read/local fast lane): only the chat lane called `beginTurn()` | `beginTurn()` runs at the start of every submitted request, so no turn inherits the previous turn's mission verdict or failure record |
| Footer permanently displayed `Act` | Static mode label on the status bar's left | left shows permission context only when it differs from the default (plan mode, or an approval actually waiting); idle hint names `Tab · mode` |
| Malformed / duplicated verification text | `Inspection verified: REQUESTED TASK VERIFIED — Evidence collected: …`; `Verification not proven: <same failure>`; empty `Collected: `; pending inspection steps stuck at `working` so a PROVEN inspection was reported incomplete | one normalizer for gate messages, reason text that does not repeat its own verdict, empty-detail clauses omitted, and `markInspectionStepsComplete` re-reads the step status after transition |

Measured locally with the built entry (`ask --local`, Windows, warm):

| Prompt | Result | Agent execution | Total wall clock |
| --- | --- | --- | --- |
| `Read package.json verbatim` | real 6329 bytes of package.json | 3ms | ~0.6s |
| `List directories inside packages` | the 5 package directory names | 3–5ms | ~0.5s |
| `What is 5000 + 1000` | `6000` (utility lane, no model) | ~0ms | ~0.4s |
| `git status` | real working-tree state | 107ms | ~0.6s |

Not claimed: model-lane latency (cold vs warm inference) was not
benchmarked in this pass, and no model routing was changed — the benchmark
scripts exist (`scripts/bench-models.mjs`) but running them loads every
installed model, so routing stays as-is until a measured comparison exists.

## Intelligence-layer remediation (2026-12-10, commit `130a33f27`)

Closes the routing gap the section above left open. Scrolling, Ctrl+C,
composer anchoring, contextual footer, deterministic lanes, Nexus V6,
backups and security controls are untouched.

**Benchmark** (`scripts/bench-models.mjs --repeat 1`, local Ollama, no
downloads; artifact `packages/litt-cli/.litt/scratch/model-benchmark-*.json`):

| model | instruction | tool choice | reasoning | instr latency |
| --- | --- | --- | --- | --- |
| `litt-tools:4k` | 0% | 0% | 0% | 5542ms |
| `litt-opencode:8k` | 100% | 100% | 100% | 6968ms |
| `litt-builder:8k` | 100% | 100% | 100% | 448ms |
| `litt-hermes:64k` | 100% | 100% | 100% | 11119ms |
| `litt-coder:16k` | 100% | 0% | 100% | 4928ms |

| Reported defect | Root cause | Fix |
| --- | --- | --- |
| Complex repository analysis routed to `litt-tools:4k` | `resolveMissionLocalModelRequest` always preferred the tool-churn build, regardless of goal complexity | complex missions select the strongest installed build (`MISSION_STRONG_LOCAL_PREFERENCE`); simple missions keep the tools default; the general local preference order now leads with the measured 100% builds |
| Analysis ended after a single tool result | The model called `project.status` once (or repeated it), and the duplicate stop returned the raw dump — no findings, no second file | analysis requests get a bounded multi-file read-only bundle (profile, status, real root listing, the manifest/README the listing proves exist, two source dirs) through the normal dispatch path, then ONE prose-only synthesis pass over that evidence, with the verification gate run before returning. Duplicates in analysis turns are refused instead of ending the turn |
| Failed read displayed as an empty successful block | `formatFileReadAnswer` returned null for a failure and the controller fallback printed only the label; the message was finalized `complete` | "File not found: `path`. Nothing was read…" (or the tool's real error), zero-byte files stated as empty, message finalized `error` when any read failed |
| `- a required mutation failed` on a failed read | `ask` printed one fixed mutation sentence for every `failed` termination, repeating the tool message | names the tool that failed, and stays quiet when the answer already printed it |
| "run the tests; if they fail, fix them" stopped after one run | `planDirectOps`/`decomposeSequentialRequest` claimed the conditional repair loop as a fixed operation list | `isConditionalRepairRequest()` keeps conditional repair on the agent lane; the loop now repairs and re-runs |
| Read-only mission reported "no successful tool evidence" when only the verdict was missing | controller fallback asserted no evidence for any loop return without a gate result | gate runs for the analysis return; the fallback now says the inspection ended without a verdict |

**Live verification** (Windows, built entry and installed launcher):

| Check | Result |
| --- | --- |
| Acceptance prompt (exact) | three improvements, each tied to `package.json` scripts / root listing; 6 real tool results; `complete` |
| `Read missing-acceptance-file.md verbatim` | `File not found: …` — one honest failure line, 3ms, exit 1 |
| `hello` | deterministic greeting, no model call, ~0.3s |
| multi-file coding | `alpha.mjs` + `beta.mjs` created with the requested bytes |
| editing | `append world to notes.md` → `hello\nworld` |
| testing | `run the tests` → fixture suite exit 0, ~0.5s |
| self-correction | failing assertion → `math.mjs` fixed (`a + b`) → suite green → `complete` (7 rounds, 165s) |

Automated: `litt-cli` suite 232 files / 3997 tests passed (4 files, 6 tests
skipped), both package typechecks clean, eslint clean on changed files.
`litt-agent-core`'s own vitest suite cannot load in this checkout
(`packages/litt-agent-core/tests/setup.ts` is absent — pre-existing).

**Windows install:** launcher junction `C:\nvm4w\nodejs\node_modules\@litlabs1\litt-cli`
repointed to `C:\LiTT\Canonical-2026\packages\litt-cli`; previous target
(`C:\LiTT\Worktrees\cockpit-scroll-reopen-20261210\packages\litt-cli`)
recorded in `packages/litt-cli/litt-cli.link-target-20261210T172452Z.txt`
and left intact on disk. Build `130a33f2` fresh (no `dirty`),
`sha256(dist/index.js)` = `83b83028f3466dccc45ffd343ea27ea9718a15e483d209850258b90513717988`,
identical through the launcher. `doctor --paths` still reports the known
cosmetic `conflict` (junction path compared to the dereferenced entry as
strings; both launcher candidates resolve to the same file).

**Android: NOT installed.** No device is attached to this machine
(`adb devices` empty) and no Termux host was reachable, so the matching
Android build was not deployed. The previous on-device build stays in place;
`scripts/install-termux.sh` (or the documented `~/litt-<sha>/` + `~/bin/litt`
procedure) installs `130a33f2` on the device when one is connected.

Still requiring Larry: interactive cockpit confirmation on his physical
Windows device, plus the Android install and MB-2 gesture rows.

## MB-1 — Packaging safeguards

Apply to every future Android/Termux package built from this tree.

| ID | Safeguard | Why it exists |
| --- | --- | --- |
| MB-1.1 | Package from a checkout whose `HEAD` equals the frozen commit, and confirm `dist/.build-meta.json` `sourceSha` matches it with `dirty` absent. Stop if either differs. | Prevents shipping a package whose documented SHA is not what runs. |
| MB-1.2 | Copy `node_modules/yoga-layout` as a **real directory**; resolve/dereference any pnpm workspace symlink (`realpath` must stay inside the package). | A copied symlink (`→ /c/LiTT/…`) yields `ERR_MODULE_NOT_FOUND` at cockpit boot while `litt --version` still succeeds. |
| MB-1.3 | After copying, verify `sha256(dist/index.js)` equals the recorded provenance hash. | Detects a truncated, partial or wrong-commit copy before it is installed. |
| MB-1.4 | Boot-test both surfaces: `litt --version` **and** a cockpit start. A version-only check does not exercise module resolution. | The yoga-layout failure is invisible to `--version`. |
| MB-1.5 | Install into a fresh `~/litt-<sha>/` directory; never overwrite the running tree in place. | Keeps the previous runtime intact for rollback. |
| MB-1.6 | Update `~/bin/litt` (`REAL_LITT=` line) and `~/.litt-install-path.sh` (`LITT_CLI_ENTRY`) in the same step, then `hash -r`; confirm both point at the same entry. | A launcher and env that disagree run different builds. |
| MB-1.7 | Confirm the Windows install is still the junction to the canonical package; do not replace it with a copy. | Preserves one source of truth for the Windows runtime. |
| MB-1.8 | Never delete or overwrite rollback artifacts (`*.backup-*`, `*.link-target-*.txt`, `*.bak-*`, `~/litt-862674fb/`, `~/litt-rc-u8/`, `~/litt-05231e762/`). | They are the only tested way back on the phone and PC. |
| MB-1.9 | Record the new entry path, `sourceSha`, `builtAt` and entry hash in the acceptance note **before** the docs-only commit, and do not rebuild afterwards. | Keeps the acceptance record and the installed bytes in agreement. |

Verification commands (run after packaging, before switching the launcher):

```bash
python -c "import json,hashlib,sys; m=json.load(open('dist/.build-meta.json')); print(m['sourceSha'], m.get('dirty')); print(hashlib.sha256(open('dist/index.js','rb').read()).hexdigest())"
realpath node_modules/yoga-layout            # must not escape the package tree
node dist/index.js --version                 # version only, not sufficient alone
node dist/index.js doctor --paths            # build SHA must match HEAD
```

## MB-2 — Human gesture tests (physical device, not automatable here)

Deferred from the 2026-12-08 cockpit acceptance and to be confirmed through daily
use on the phone. No code change is pending; if one fails, open a new scoped item
before touching the frozen runtime.

| ID | Gesture | Expected result | Status |
| --- | --- | --- | --- |
| MB-2.1 | Touch-drag transcript scroll in the Termux app | Frame does not tear, indicator updates; mouse tracking stays off so drag falls through to Termux scrollback | not run |
| MB-2.2 | Long-press selection / copy of output rows, including a row clipped near the `Ctrl+O` marker | Selected text copies exactly, marker row stays readable | not run |
| MB-2.3 | Shift+drag selection (Termux extra-keys) across wrapped indented lines, then paste into the composer | Continuation rows select and paste without losing indentation | not run |
| MB-2.4 | Soft keyboard show/hide while the composer holds a draft | Frame re-pins, draft and scroll indicator position preserved | not run |
| MB-2.5 | Landscape ↔ portrait rotation mid-scroll (40 ↔ 100 cols) | Position indicator and one-row blank spacing survive the resize | not run |
| MB-2.6 | Flicker / idle CPU during a live model stream | No full-frame repaint at idle; wheel/page during streaming stays live | not run |

Close each row with the date, device and what was observed; move it to a
documented failure item if the expectation does not hold.

## Scrolling reopen candidate install (2026-12-10, pre-acceptance)

Installed the row-granular scrolling candidate on both devices so Larry can run
his physical acceptance. Branch `fix/cockpit-scroll-reopen-20261210`, commit
`4891bed33560a842a6797cfd1b55c0ab81e118fe`, built `2026-12-10T18:33:09.903Z`.
This is an install record only: nothing was merged, the `6f234e14d` freeze is
unchanged, and no acceptance is claimed until Larry confirms on his devices.

| | Windows | Android (Termux) |
| --- | --- | --- |
| Entry | `C:\nvm4w\nodejs\litt` / `litt.cmd` / `litt.ps1` → junction `C:\nvm4w\nodejs\node_modules\@litlabs1\litt-cli` → `C:\LiTT\Worktrees\cockpit-scroll-reopen-20261210\packages\litt-cli\dist\index.js` | `~/litt-4891bed3/dist/index.js` via `~/bin/litt` (`REAL_LITT=`) and `~/.litt-install-path.sh` (`LITT_CLI_ENTRY=`) |
| `sha256(dist/index.js)` | `da57614f74e8bfedf1fee0add309c5f648de3dc3d5569b26a69f9b96c8159d12` | same (verified with `sha256sum` on-device) |
| `sourceSha` / build | `4891bed3`, fresh (no `dirty`) | same |
| Dependencies | `node_modules` resolves in place; `yoga-layout` realpath inside the worktree, WASM binary present | only `node_modules/yoga-layout` needed; copied dereferenced, `realpath` inside `~/litt-4891bed3`, `yoga-wasm-base64-esm.js` present |

**Rollbacks preserved (nothing deleted):**

- Windows: `litt-cli.backup-20261210-134344` → `C:\LiTT\Canonical-2026\packages\litt-cli`
  (the previous default, `6f234e14d`), plus
  `litt-cli.link-target-20261210-134344.txt`; the older
  `litt-cli.backup-20261208-205350` (`probe-budget`) is also intact. The
  canonical `dist` was not modified (`6f234e14d`,
  `f05bed46d18134fc127204b828aa1badb518988fe2f24fbbeb90d880eee26711`).
- Android: previous default `~/litt-6f234e14` untouched; new backups
  `~/bin/litt.bak-4891bed3-20261210T185347Z` and
  `~/.litt-install-path.sh.bak-4891bed3-20261210T185347Z`. All prior trees
  still present (`~/litt-6c98b8481`, `~/litt-3b6cac2e`, `~/litt-05231e762`,
  `~/litt-862674fb`, and older).

**`doctor --paths` launcher conflict — confirmed cosmetic, not a runtime
mismatch:**

- Windows reports `conflict` because the running entry is the junction path
  `C:\nvm4w\nodejs\node_modules\@litlabs1\litt-cli\dist\index.js` while the
  authoritative entry is the dereferenced worktree path. Both listed launcher
  candidates (`litt`, `litt.cmd`) resolve to the same worktree entry, and the
  executed bytes hash to `da57614f…`. Same string-vs-realpath comparison
  already recorded for `6f234e14d`.
- Android reports `conflict` because the dispatcher shim is compared with
  itself (`~/bin/litt -> ~/bin/litt`, `/usr/bin/litt -> ~/bin/litt`), also as
  recorded for `6f234e14d`. `CLI executable` is the candidate entry and
  `Build` is `fresh @ 4891bed3`.

**Smoke checks:** `litt --version` → `0.1.1` on both. Android cockpit booted
through the live `~/bin/litt` launcher over Tailscale SSH (welcome screen,
composer, `Ollama · local`; `/exit` accepted and the SSH session closed
cleanly). Windows cockpit booted from the installed entry under a real ConPTY
(welcome/composer rendered); its clean-exit keystroke is left to the physical
session. All MB-2 rows and Larry's ten P0 bullets remain **not run** — both
devices now point at the candidate and are ready for that test.
