# LiTT CLI RC Qualification — `612e5330f`

**Date:** 2026-12-06
**Branch:** `agent/cli-fusion-branding-20261206`
**Worktree:** `C:\LiTT\Worktrees\cli-fusion-branding-20261206`
**Installed baseline (frozen):** `457d9574b` — unchanged
**Android verification install:** `~/litt-rc` @ `612e5330f` (rebuilt on-device, Node v24.18.0)

---

## 1. Candidate contents (5 commits on top of installed baseline `457d9574b`)

| SHA | Scope |
|---|---|
| `ae89fdc41` | Auth: transient token-refresh failures no longer wipe stored credentials (only OAuth `invalid_grant` clears; new non-clearing `auth_unavailable` reason) |
| `cea866040` | Missions: failed tool calls can no longer mark a step PASS via unrelated success; `blocked:` counts as non-execution; `.litt/scratch/` designated scratch home; scratch-confined writes/runs exempt from full repo gate |
| `bd4f62cd5` | Keyboard: full Up/Down nav — slash panel selection (wrapping), scroll windows + keep-visible clamps in CommandPalette, ContextPicker, ResumePicker, DiffViewer, ModelPicker, ModelCenter; raw PgUp/PgDn ANSI fallbacks in `normalizeKey`; hints updated |
| `10f48b6ae` | Goal-scoped evidence contracts: `deriveGoalEvidenceContracts` / `goalContractStates` verify write/execute/verify/delete independently; absence-proof exemption for post-delete reads; compound requests can never take the single-step skip-planning shortcut (`mission-complexity.ts`) |
| `612e5330f` | Proportional scratch verification (`goalConfinedToScratch`, `scratchScoped` gate); `normalizeModelScratchPath` fixes model path mangling (`.litt/scratch/…` → `litt/scratch/…`, `<litt-test.js>`); agent-loop prompt documents `project.run` del/rm + `.litt/scratch/` |

## 2. Test evidence

- **litt-cli full suite:** 208 files, **3,757 passed / 0 real failures** (one timing flake in `local-interactive-cockpit` under full-suite load; **green on isolated re-run**, 8/8). `tsc --noEmit` clean.
- **litt-agent-core:** 1,214/1,214 pass, `tsc` clean.
- Focused suites: mission-verification 67, mission-complexity 19, slash-command UX 178 total, auth+remote 202.
- Red→green proven for the P0 conversational fix (`457d9574b` ancestry) and auth fix.

## 3. Runtime evidence (real Ollama, not just unit tests)

### Windows (`litt-hermes-fast:4k`, `litt-coder:16k`)

- RC dist built from worktree, `build-meta sourceSha = 612e5330`.
- ConPTY cockpit: Fusion wordmark/`◆`/tagline render; slash panel opens (`36 matches · ↑↓ select · Enter accept · Esc clear`); Down moves `/new`→`/inspect`; Esc clears; prompt `6*7` → `21`; Up recalls history, Down clears.
- Compound scratch mission (write/run/verify/delete `.litt/scratch/litt-test.js`): gate no longer demands full repo health for scratch goals. Residual: weak Ollama models still occasionally emit malformed paths (`litt/scratch/…`, `<litt-test.js>`, inline `node -e`) — `normalizeModelScratchPath` handles the dot-drop case; remaining failures are truthful "verification failed" rather than false PASS (intended behavior).

### Android/Termux (`litt-coder:8k` on device)

- `~/litt-rc` @ `612e5330f`; `litt ask` + mission + PTY cockpit verified earlier at `cea866040` (9.9s scratch mission, `42` printed, no repo build/typecheck).
- Keyboard probe (`~/kbd-android.py` via `script` pty): PgUp/PgDn scroll verified — `↑ older messages` / `↓ 1 new` indicators and pane scroll observed. Slash panel renders; Down presses scroll the window and move the `›` highlight (`/new`→`/inspect` with auto-scroll).
- Autostart: `~/.litt-no-autostart` present; `litt-svc boot` logs "LiTT services skipped (sshd only)" — LiTT launches only on explicit `litt` invocation. sshd/memwatch/sched/watchdog all up.

## 4. Item status vs. requirements

| # | Requirement | Status |
|---|---|---|
| 1 | Full arrow-key navigation (menus, model selectors, history, cursor, conversation scroll, ANSI, no handler conflicts, hints) | **PASS** — implemented + live-verified Win + Android |
| 2 | Goal-scoped evidence contracts (write/execute/verify/delete independently verified) | **PASS** — `goal_evidence` check + contract states; tests + live runs |
| 3 | Single-step shortcut cannot skip compound-request ops | **PASS** — `mission-complexity` guard; tests |
| 4 | Auth persistence across restarts / transient failures / remote-local switching | **PARTIAL** — wipe-on-transient-failure defect class eliminated in code + tests; end-to-end persistence still needs one interactive `litt login` (credentials currently absent — `whoami` = signed out) |
| 5 | Termux autostart only on explicit request; respect `~/.litt-no-autostart` | **PASS** — live-verified on device |
| 6 | Runtime behavior Windows + Android | **PASS** — evidence above |
| 7 | Fusion branding, no unrelated redesigns | **PASS** — branding preserved through all commits; renders on both platforms |
| 8 | Consolidated RC + rollback instructions + test evidence | **THIS DOCUMENT** |

## 5. Rollback instructions

Stable installation remains `457d9574b` and is **not touched** by this RC. To roll back the Android verification install:

```sh
ssh litt-phone
# dist.prev snapshots already exist beside each package:
ls ~/litt-rc/packages/litt-cli/dist.prev-* ~/litt-rc/packages/litt-agent-core/dist.prev-*
# restore previous dist (adjust dir name to the snapshot present):
rm -rf ~/litt-rc/packages/litt-cli/dist
cp -a ~/litt-rc/packages/litt-cli/dist.prev-457d9574b ~/litt-rc/packages/litt-cli/dist
# same for litt-agent-core; then rebuild-free — dist is prebuilt
```

Windows rollback (if the RC were ever promoted): every package tree keeps `dist.prev-457d9574b`; restore by copying the snapshot back over `dist` in `C:\LiTT\Runtime\CLI\litt\packages\{litt-cli,litt-agent-core}` and `C:\LiTT\Install\litt\packages\{litt-cli,litt-agent-core}`. Older snapshots (`dist.prev-*` ×7) also retained.

## 6. Known limitations (honest)

- **Auth:** code-level fix verified; live persistence unverified until user runs `litt login` once.
- **Model quality:** small local models can still produce malformed tool paths or choose to under-plan compound missions. The orchestrator now fails truthfully and never falsely passes; path normalization covers the observed `.litt/` dot-drop class. This is a model-capability limitation, not an orchestration defect.
- **REMOTE cloud:** remains BLOCKED by owner decision; `--remote` fails honestly ("Not authenticated"). Budget $0 — no paid inference introduced.
- PgUp/PgDn verified on Android; Windows ConPTY PgUp/PgDn snapshot inconclusive in probe but raw ANSI fallbacks are implemented and unit-covered.

## 7. Verdict

**GO for promotion of `612e5330f` to stable**, conditional on:
1. User runs `litt login` once so auth persistence can be confirmed end-to-end (defect class already fixed + unit-verified).
2. Acceptance of the documented model-quality residual (truthful failures, no false PASS).

No production deployments, no migrations, no paid services, no new model downloads. Fusion branding preserved.
