# LiTT CLI — UI freeze and installed-build verification (2026-12-05)

Follow-up to `LITT-CLI-REMEDIATION-CHECKPOINT-2026-12-05.md`. UI/visual work is
FROZEN as of `4599c9cd8` + `d7a6ee188`. Everything below was measured on the
builds actually installed on the two devices, not on the canonical tree.

## 1. What shipped in the UI commit (frozen)

`4599c9cd8` — restored pixel LiTT Tree, removed the ◬ shard from the identity
bar, three art sizes (25×13 hero, 15×7 compact, 5×2 header mark, 7×2 phone
mark) plus an ASCII fallback, near-black product surface, lime accent on the
composer prompt, one shared content column.

Defects the visual verification itself caught and fixed before freezing:

| Defect | Cause |
|---|---|
| Trunk printed as `TTTTT`, canopy as `##o##` | authoring letters were rendered as glyphs |
| Canopy rendered as separated stripes | block glyphs do not fill the cell in every font — cells now paint their own background |
| Prompt line and part of the canopy vanished at 80×24 | panel was 2–3 rows taller than the reserved content region, so Ink dropped the overflow |
| Welcome showed the phone layout on a 120-column desktop | `useTerminalSize()` was called without the stdout stream and silently fell back to 80×24 |
| Header examples read `Litt Coder:8k` | local model tags were title-cased as if they were prose |

`d7a6ee188` — right-click / middle-click paste via the OS clipboard (PowerShell,
`termux-clipboard-get`, `pbpaste`, `wl-paste`/`xclip`/`xsel`), injected as one
bracketed paste so multi-line content fills the draft; Ctrl+Shift+V; model
center marks the served model; switching models clears the stale served label.

## 2. Screenshots (real PTY output, rendered through xterm.js)

Source: the actual TUI bytes from a real PTY (`node dist/index.js`), fed to
xterm.js and screenshotted in headless Chrome. Terminal, not mock renderer.

- `.devin/ui-2026-12-05/desktop-120x34.png` — hero tree, wordmark, nav, composer
- `.devin/ui-2026-12-05/standard-80x24.png` — compact tree, no clipping
- `.devin/ui-2026-12-05/termux-44x20.png` — real Termux session over ssh -tt
  (44×20), nano mark, `? help` footer

## 3. Installed builds verified

Both devices are running `abd8bbae` (`sourceSha abd8bbae…`, `builtAt
2026-12-05T04:37:54.899Z`, `litt 0.1.1`). The two newer commits are NOT
installed — installing requires approval.

| Check | Windows (installed) | Android (installed) |
|---|---|---|
| Create a file + read it back | PASS 2439 ms, `complete`, `write_file`+`read_file`, exact content | PASS 1713 ms, `complete`, same two tools, exact content |
| PC-first inference over Tailscale | PASS (`litt-coder:16k`, `391`) | PASS 10608 ms, `litt-coder:8k` (PC-only tag), `391` |
| Phone-local fallback | — | PASS 51952 ms, `litt-oc-phone:1.7b-4k`, `391`; mode file still `pc` |
| Cancellation (SIGTERM at 4 s) | PASS: gone in <1 s, no lock, next run 10976 ms `complete` | PASS: gone in 568 ms, 0 orphans, no lock, next run 7351 ms `complete` |

## 4. Blocker found: execution claims are not verified

`litt ask "Run \`node --version\` and report the output."` returned
**`complete`** with `rounds: 1`, **zero tool calls**, and the answer
`"node --version" outputs: v14.23.0`. The real runtime is Node v22.22.3 — the
answer was fabricated and still reported completion. This is the same
false-success class as the file-action defect fixed earlier, and it is the
reason execution should not be described as verified.

Two related, lower-severity defects:

- The direct-op planner builds commands from prose: "Run node --version in the
  project and report…" executed `node` with the trailing sentence as arguments
  (exit 0, so it looked successful); "Execute the existing script runme.js…"
  ran a command literally named `existing`. Evidence: `w2c.json`, `w2d.json`
  in `%TEMP%\verify-installed`.
- Without `--agent`, an explicit "run a command" request is classified into a
  zero-tool lane, so the model simply narrates.

Valid execution does work when the model emits a well-formed call: with
`--agent`, `project.run` executed and returned exit 0 for `node --version`
(`w2c`), but the fabricated-answer path above remains open.

## 5. Slow conversational responses — measured

| Measurement | Value |
|---|---|
| Cold turn after unloading the model (`litt-coder:16k`) | 7.9–8.8 s of model time, 9.8–11.1 s wall |
| Same turn with the model resident | 1.0–1.1 s model time, 3.7–5.8 s wall |
| Node start + module load per invocation | ~2.0–2.7 s |
| Ollama residency after a turn | daemon default 5 min, despite a 30 m warm-up |

Root cause of the complaint: a cold model load costs ~6–9 s and the OpenAI
compatibility bridge (`/v1/chat/completions`) drops `keep_alive`, so chat
requests reset residency to 5 minutes. I tried a `keep_alive` default plus a
post-turn native `/api/generate` refresh; measured residency was still 5
minutes, so the change did not work on the path in use and was **reverted**
rather than shipped unproven. Warming at cockpit open (existing
`warmLocalModel`) is what makes the first turn fast.

## 6. Git audit

- Branch `fix/litt-cli-lifecycle-20261205`, HEAD `d7a6ee188`.
- 6 commits ahead of `origin/main`'s merge base `a278fb257`; `origin/main` has
  moved 4 commits ahead (all studio photo routing: `63d363d5d`, `9a1896fc2`,
  `7e3fcd7e8`, `a67ef2332`).
- **Zero file overlap** between main's 8 changed files and our 29; read-only
  `git merge-tree --write-tree HEAD origin/main` exits 0 with no conflicts.
- PR #1210 is open and MERGEABLE at the published head `abd8bbae`; the two new
  commits are local only (no push, no force-push, no merge).
- 5 stashes and 80+ registered worktrees were listed and left untouched.
- Uncommitted and deliberately not absorbed: `GEMINI.md`,
  `e2e-live/results.json` (other lanes), plus many untracked `.devin/` notes.
- Removed one verified-stale artifact: `packages/__RUNTIME__` (1.6 MB Node
  compile cache for v22.23.4 while the runtime is v22.22.3). The root-level
  `__RUNTIME__/` was not touched (not verified as stale).

## 7. Release readiness

Ready for review as a PR: the CLI changes are committed, typecheck clean, and
the targeted suites pass (litt-tree 23, mouse-input 28, UI/regression 151).
Not ready to declare execution trustworthy on the installed build because of
§4. Not installed: the UI build is built and committed but neither device runs
it yet.
