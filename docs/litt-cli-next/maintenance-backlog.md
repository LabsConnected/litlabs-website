# LiTT CLI maintenance backlog

Carried work for the installed CLI after the cockpit polish mission closed.
Nothing here is a pending code change for the frozen runtime; these are the
operational safeguards and human checks that must survive future packaging and
daily use.

## Freeze baseline

Both installed runtimes are frozen at `6c98b8481` (see
`docs/litt-cockpit-android-acceptance-2026-12-08.md`):

| | Windows | Android (Termux) |
| --- | --- | --- |
| Entry | `C:\LiTT\Canonical-2026\packages\litt-cli\dist\index.js` (junction install) | `~/litt-6c98b8481/dist/index.js` via `~/bin/litt` |
| `sourceSha` | `6c98b8481942af23196e5312257254ee90b793ff` | same |
| `sha256(dist/index.js)` | `2743292f77e4b36510df662f0b7beab67c47bde375f8975a07d1098300c2251d` | same |

Documentation-only commits do not invalidate this provenance: they do not change
`sourceSha`, `builtAt`, `version` or the entry hash, and do not add `dirty`.
Do not rebuild or re-stamp the binaries to "refresh" documentation.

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
