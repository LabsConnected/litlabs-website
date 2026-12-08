# LiTT CLI — Consolidated Qualification Report (candidate 08f6b525b)

Date: 2026-12-06 · Author: Devin · Candidate: `08f6b525bf9b6dd296007d79e6164c27fb7d760b`
Branch/worktree: `agent/cli-fusion-branding-20261206` @ `C:\LiTT\Worktrees\cli-fusion-branding-20261206` (clean; `dist/.build-meta.json` sourceSha re-verified = HEAD after fresh `pnpm build`, builtAt regenerated this session)
Supersedes: `FINAL-QUALIFICATION-78d980726-2026-12-06.md` (same execution surface; this adds the approved Fusion branding on top).

## Diff surface vs qualified `78d980726`

`packages/litt-cli` only, ink/ + tests: Fusion ANSI wordmark (`fusion-brand.tsx`) replaces Tree mascot (`litt-tree.tsx` deleted), header passes real `holoState` activity to the `◆` diamond, header kept inside terminal viewport, `check-tree-art.mjs` removed. **Execution core, auth, remote, agent-loop, capability/approval paths: zero diff.** Prior live execution evidence carries over; key items re-verified live anyway (below).

## Acceptance matrix

| Item | Result | Evidence |
|---|---|---|
| Full regression suite | **PASS** | `tsc --noEmit` clean; `vitest run` **208 files / 3,730 tests passed / 6 skipped / 0 failed** (144.6s); `pnpm build` clean, bundle + build-meta regenerated |
| Windows startup | **PASS** | Real ConPTY 120×34: welcome screen renders Fusion lockup (FIGlet `LiTT`, `◆` diamond, `T H I N K . B U I L D .` tagline), `litt-builder:8k · Ollama · local`, `accept-ws / master · 1 untracked`, composer + `/menu /status /model /diff /help` — all inside viewport (header fix confirmed live) |
| LOCAL inference | **PASS** | `ask "What is 2+2?"` on candidate dist → `4`, 0 tool calls, 7.4s, `Served by: Ollama \| Model: litt-hermes-fast:4k`; `ollama ps` healthy |
| Android runtime | **BLOCKED** | `celero3-5g-2` offline on tailnet ~11h+; `adb devices` empty; `adb connect` to `celero3-5g-2:5555` and `100.96.125.123:5555` both timed out (10060). Prior Larry-verified Android evidence was against `8cf342257`, NOT this candidate — unverified for `08f6b525b` |
| Authentication persistence | **BLOCKED-pending-login** | `whoami` = signed out; `litt-cli-auth` keyring accounts `default:tokens`/`default:user` both empty; no `~/.config/litt`. Mechanism previously verified (keyring roundtrip OK). **Needs Larry's interactive `litt login`** — unchanged since yesterday |
| Tailscale connectivity | **PASS (PC side)** | sshd :2222 banner OK; Ollama `100.107.123.73:11434` → 200; bridge-relay :4300 health → 200; Funnel `https://litreeceo.tail04f279.ts.net:10000` → 401 unauth (fail-closed, as designed). Android/Termux leg BLOCKED with device |
| Stable installation metadata | **PASS (unchanged)** | Global `litt` → junction `C:\LiTT\Runtime\CLI\litt\packages\litt-cli`; Runtime + Install `dist` both `sourceSha=8cf342257…`, frozen (R attrs). **Stable install untouched** |
| Rollback readiness | **PASS** | `dist.prev-{09eeba1c,175a92ec,20261205,abd8bbae,bf6bccd0,df1d662bb}` + `dist.rollback-c8b71764-dirty` intact in BOTH trees (spot-checked `df1d662bb` meta). Pre-install rollback = do nothing |
| Fusion branding | **PASS** | Committed on candidate; `fusion-brand.test.ts` (14 tests) green in full suite; live ConPTY render verified wide; narrow-variant tests green |

## Carried-over evidence (unchanged surfaces, from 78d980726 report)

Natural conversation, typo tolerance, conversation memory, authorized/denied mutation, pre-approval code preview card, command execution, mission completion, cancellation/recovery (SIGTERM-mid-stream), streaming/scrolling, markdown rendering — all PASS on byte-identical execution core. Known pre-existing defects unchanged: plan-only answer-quality edge, duplicate-fence cosmetic bug in markdown output, prose-as-path tool-arg failure on read-only inspection (parity with stable, not a regression).

## Installation reconciliation — updated for `08f6b525b`

The procedure in `INSTALL-RECONCILIATION-78d980726-2026-12-06.md` applies with two substitutions:

- Candidate SHA: `78d9807267…` → **`08f6b525bf9b6dd296007d79e6164c27fb7d760b`**
- Worktree dist: `C:\LiTT\Worktrees\cli-fusion-branding-20261206\packages\litt-cli\dist` (fresh build, meta verified)

Diff surface vs stable `8cf342257` remains `packages/litt-cli` only → `litt-models`/`litt-agent-core` dists carry over unchanged. Before any install: snapshot current dist → `dist.prev-8cf342257` in both trees, unfreeze, `robocopy /MIR` candidate dist, verify `.build-meta.json`, `litt --version`/`whoami`/`ask` smoke, refreeze. Full steps in the referenced doc.

## GO / NO-GO

- **LOCAL CLI, Windows, candidate `08f6b525b`: GO** — full suite green, build reproducible, TUI + inference verified live, Fusion branding rendered and locked in.
- **Android: NO-GO for this candidate** — device unreachable; acceptance evidence is for `8cf342257` only.
- **Authentication persistence: UNVERIFIED** — signed out; requires Larry's interactive `litt login`.
- **REMOTE cloud: BLOCKED** (owner decision stands; prod vars + sign-in). Budget $0.
- **Install: NO-GO today** — same two structural blockers as the 78d980726 report (Android unverified, auth unverified). Everything within my control is green; the stable installation at `8cf342257` remains frozen and intact, rollback snapshots verified.

**Overall: NO-GO for replacing the stable installation** — pending (a) Android device online for candidate acceptance, (b) `litt login` for auth-persistence verification. Once both clear, install is a ~5-minute scripted operation per the reconciliation doc.
