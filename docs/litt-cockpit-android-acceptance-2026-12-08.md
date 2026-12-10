# LiTT Cockpit UI — Qualification and Android Install (2026-12-08)

Closes the cockpit scroll/render polish mission. Scope: the Ink cockpit only —
no model, provider, engine, Nexus V6, PowerShell profile or deployment changes.

## Freeze — 2026-12-09

Both installed runtimes are **accepted and frozen at `6c98b8481`**:

- Windows: junction install
  `C:\nvm4w\nodejs\node_modules\@litlabs1\litt-cli → C:\LiTT\Canonical-2026\packages\litt-cli`,
  `dist` built from `6c98b8481`.
- Android (Termux): `~/litt-6c98b8481/`, launcher `~/bin/litt` → the same entry.

Accepted identity is the build-provenance row below (`sourceSha`, `builtAt`,
`version`, `sha256(dist/index.js)`). It must not be rebuilt or re-stamped.
Documentation-only commits (this file, `docs/litt-cli-next/maintenance-backlog.md`)
do not change `sourceSha`, do not add `dirty`, and therefore do not invalidate
runtime build provenance.

**Mission closed.** No further UI change, optimization, runtime modification or
production deployment is pending. Physical scrolling and touch gestures are
verified through daily usage, not by further automated runs.

All rollback installations in the Rollback section are preserved; none may be
deleted.

## Source

| Item | Value |
| --- | --- |
| Commit | `6c98b8481942af23196e5312257254ee90b793ff` |
| Subject | `fix(cli): qualify cockpit terminal scrolling and rendering` |
| Files | 12 (CLI ink/commands/machine lane + test ANSI helper) |
| Pre-existing local change | `user_3ND2jenXMbwBsJY1q7FVcZJRiei/66a32008-…/index.html` — left untouched, not staged |

### What the patch fixes

- Desktop mouse-wheel reporting is enabled (still off on Termux, `LITT_MOUSE`
  overrides); one message per notch.
- PgUp pages from the top of the live viewport, not one past the end of history.
- A counted/percent position indicator (`↑ n older · ████ n% · Ctrl+End`) whose
  rows are reserved out of the live budget.
- Messages wrap at the painted width: tabs expanded, line indentation kept on
  continuation rows, blank runs collapsed, empty lines consume a row, and the
  two-column continuation prefix (which pushed rows past their box) removed.
- The fixed region holds at every width: an oversized message is tail-clipped
  live and head-clipped when scrolled, with at least six rows reserved for the
  answer.
- Machine-lane output is clipped to 18 inline rows (`… N more lines hidden ·
  Ctrl+O …`); the activity feed keeps the full text for `Ctrl+O`.
- Shared test ANSI emulator now implements CHA (`ESC[nG`) and VPA (`ESC[nd`).

## Verification (Windows, pre-install)

- `tsc --noEmit` clean; full CLI suite 3917 passed, 6 skipped (222 files).
- `pnpm build` clean.
- Render harness 21/21 (width, blank-row, indentation, fence, caret, composer).
- Real ConPTY cockpit proof 13/13; installed-launcher proof 12/12.
- Long output: `systeminfo` 74 → 19 inline rows, `tasklist` 405 → 19.

## Build provenance (matched)

Both platforms run the same build; the Android package is the Windows-built
`dist` plus `yoga-layout`, exactly as the previous package was produced.

| | Windows | Android (Termux) |
| --- | --- | --- |
| Entry | `…\@litlabs1\litt-cli\dist\index.js` | `~/litt-6c98b8481/dist/index.js` |
| `sourceSha` | `6c98b8481942af23196e5312257254ee90b793ff` | same |
| `builtAt` | `2026-12-09T02:17:34.209Z` | same |
| `version` | 0.1.1 | 0.1.1 |
| `dirty` | absent | absent |
| `sha256(dist/index.js)` | `2743292f77e4b36510df662f0b7beab67c47bde375f8975a07d1098300c2251d` | same |
| `node_modules/yoga-layout` | 3.2.1 | 3.2.1 (real dir, not a symlink) |

A packaged Android tree must contain a **dereferenced** `yoga-layout`: copying
the pnpm workspace symlink (`→ /c/LiTT/…`) produces `ERR_MODULE_NOT_FOUND` at
cockpit boot even though `litt --version` still works.

## Install

- Android package: `~/litt-6c98b8481/` = `dist/` + `node_modules/yoga-layout/`.
- Launcher: `~/bin/litt` (dispatcher shim, `REAL_LITT=` line) now points at the
  new entry; `~/.litt-install-path.sh` exports the same `LITT_CLI_ENTRY`.
- `litt --version` → `litt 0.1.1`; `litt doctor` on device reports Node v24.23.0,
  a clean `~/litt-canonical` tree.
- Windows install remains the junction
  `C:\nvm4w\nodejs\node_modules\@litlabs1\litt-cli → C:\LiTT\Canonical-2026\packages\litt-cli`.

## Rollback (all preserved, nothing deleted)

**Preserved by the freeze decision — do not delete or overwrite these trees.**

Windows:

- `C:\nvm4w\nodejs\node_modules\@litlabs1\litt-cli.backup-20261208-205350`
- `C:\nvm4w\nodejs\node_modules\@litlabs1\litt-cli.link-target-20261208-205350.txt`

Android:

- `~/bin/litt.bak-862674fb-20261208-211804` (9283 B shim, `REAL_LITT` → `~/litt-862674fb`)
- `~/.litt-install-path.sh.bak-862674fb-20261208-211804` (entry → `~/litt-rc-u8/packages/litt-cli/dist/index.js`)
- `~/litt-862674fb/` (packaged runtime, entry 29796 B), `~/litt-rc-u8/` and
  `~/litt-05231e762/` trees (entry at `packages/litt-cli/dist/index.js`) untouched.

To roll the phone back: restore both backups and `hash -r`.

## Device acceptance (real SSH PTY, installed launcher)

`ssh -tt litt-phone` running `cd ~/litt-canonical && exec litt`, driven at
100×30 and 40×20: **26/26 checks, exit 0 both runs.**

- Launcher boots the cockpit over SSH; composer (`› Ask LiTT anything...`) and
  status row present; no painted row exceeds the terminal width.
- Project inspection: `/local git rev-parse HEAD` (×3) returns real hashes
  (`Local Machine Lane · 0.1s`, 4 actions).
- Long output: `/local git log --oneline -25` → clip marker (`… N more lines
  hidden` at 100 cols, `◈ read the start clipped · PgUp` at 40 cols) and the
  `Ctrl+O` hint; composer stays pinned afterwards.
- Typing reaches the composer; `Esc` clears the draft without submitting.
- `PgUp` → `↑ n older · ████ 88%`; `PgDn` → 100%; `Ctrl+End` → live.
- `Ctrl+C` exits with code 0.

## Remaining human gesture tests (not automatable here — not run)

These need a person on the physical device; no code change is pending for them.
They are carried in `docs/litt-cli-next/maintenance-backlog.md` (MB-2) rather
than re-run automatically.

1. **Touch-drag transcript scroll** in the Termux app — confirm the frame does
   not tear and the indicator updates; mouse tracking is intentionally off here,
   so drag should fall through to Termux's own scrollback gesture.
2. **Long-press selection / copy** of output rows, including a clipped row near
   the `Ctrl+O` marker.
3. **Shift+drag selection** (Termux extra-keys) across wrapped indented lines,
   then paste into the composer.
4. **Soft keyboard show/hide** while the composer holds a draft — the frame must
   re-pin without losing the draft or the indicator position.
5. **Landscape ↔ portrait rotation** mid-scroll (40→100 cols) — position
   indicator and one-row blank spacing should survive the resize.
6. **Flicker / idle CPU** during a live model stream (needs an Ollama-backed
   turn): no full-frame repaint at idle, wheel/page during streaming stays live.

## Notes

- No paid services, no production deployment, no model/provider/engine edits.
- The cockpit's own proofs remain the source of truth; the device run above used
  the same installed entry point a user reaches via `litt`.
