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
