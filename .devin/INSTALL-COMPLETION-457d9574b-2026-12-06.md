# LiTT CLI — Installation Complete + Acceptance Report

Date: 2026-12-06 · Installed SHA: **`457d9574b25d9e12ffb14c3433a31f4d59b0ecc7`** (Fusion branding + P0 conversation fix, committed on `agent/cli-fusion-branding-20261206`)

## Installed surfaces

| Surface | Path | SHA | State |
|---|---|---|---|
| Global `litt` (Windows) | `C:\nvm4w\nodejs\litt` → `C:\LiTT\Runtime\CLI\litt\packages\litt-cli` | `457d9574b` (build-meta verified, clean) | **frozen** (ReadOnly attrs on dist) |
| Install tree | `C:\LiTT\Install\litt\packages\{litt-cli,litt-agent-core}\dist` | `457d9574b` | frozen |
| litt-agent-core (both trees) | `dist/agent-loop.js` contains `NON_ASSERTIVE_PREFIX_RE` + `seenInBatch` (P0 fix verified in artifact) | n/a (plain tsc, no meta) | frozen |
| litt-models | unchanged — not in candidate diff | `8cf342257` | untouched |
| Android | `~/bin/litt` shim → `~/litt-rc/packages/litt-cli/dist/index.js` | `457d9574b` (meta verified) | `dist.prev-8cf342257` snapshots in litt-cli AND litt-agent-core |

Promoted: `litt-cli/dist` + `litt-agent-core/dist` only (full diff surface vs `8cf342257`).

## Rollback locations

- Windows Runtime + Install: `dist.prev-8cf342257` (new, this install) plus existing `dist.prev-{09eeba1c,175a92ec,20261205,abd8bbae,bf6bccd0,df1d662bb}` + `dist.rollback-c8b71764-dirty`.
- Android: `~/litt-rc/packages/{litt-cli,litt-agent-core}/dist.prev-8cf342257`.
- Rollback = restore snapshot dir to `dist` (remove ReadOnly first on Windows). Pre-install state also recoverable via `git checkout 8cf342257` + rebuild.

## Acceptance results (installed build, real Ollama)

| Check | Result | Evidence |
|---|---|---|
| Conversation | **PASS** | `litt ask "17*23"` → `301`, 3.8s, `Served by: Ollama \| litt-hermes-fast:4k`; cockpit "hi" → greeting, `Local` |
| P0 conversational failure | **PASS (fixed)** | Capabilities prompt completes in real ConPTY cockpit (8.7s); gate no longer fires on capability phrasing; reason now surfaces in `v View` if a real failure occurs |
| Coding mission | **PASS** | `ask --yes "Create z.txt…run type z.txt"` → write + `type z.txt` exit 0 (35ms), `Files changed: 1`, file contents `ok` |
| Cancellation | **PASS** | ConPTY: Esc mid-stream → `Agent cancelled by user`, status `○ Cancelled v View` |
| Composer recovery | **PASS** | Post-cancel "hi" answered normally; single responses, no duplicates/stale popups |
| Project reading | **PASS** | `litt status` → correct root/name/git summary |
| Android default startup | **PASS** | `~/bin/litt` bare → cockpit path (`""|cockpit|shell|tui` → pocket-ai ensure + guard → REAL_LITT); PTY smoke rendered welcome + `T H I N K . B U I L D .` + composer + `litt-coder:8k · Ollama · local` |
| Android inference | **PASS** | `litt ask` conversational (7.4s) + write/run mission (`calc.js` → `42`) on `457d9574b` |
| Provider labels | **PASS** | `Provider: Ollama | Model: …` / `Served by: Ollama | Model: …` / header `litt-builder:8k · Ollama · local` — actual serving model shown everywhere observed |
| REMOTE cloud | **BLOCKED (as required)** | `litt ask --remote` → honest `Remote execution unavailable: Not authenticated` — no silent fallback, $0 budget intact |
| Auth persistence | **UNRESOLVED — see below** | |

## Unresolved failure: authentication signed out

- `litt whoami` (installed build AND worktree dist) → **Not signed in**.
- `litt-cli-auth` keyring accounts `default:tokens`/`default:user` are **empty**; `cmdkey /list` shows no `litt-cli-auth` target; `~/.config/litt` empty.
- These credentials WERE present and valid at ~14:05 local (whoami showed Larry Bol, Clerk OAuth, user_3GsAlPRx3ihYhftgAQ8Owr1uxzF). They disappeared between ~14:05 and ~14:30 — during that window I ran two full vitest suites and several ConPTY cockpit launches. I could not determine the cause: no test in the suite touches the real keyring (auth tests use tmpdir file stores), and auth behavior is a protected system I did not modify. Possibilities: an interactive `litt logout`, the strict token-refresh path clearing on a failed refresh during a probe launch, or OS credential-store removal.
- **Action needed:** Larry runs `litt login` once more, then we re-verify `whoami` after a restart. LOCAL mode is unaffected (all acceptance above ran signed-out where relevant).

## Preserved

- Fusion branding: committed, tested, rendered on Windows + Android. No redesigns.
- Ollama primary local engine; PC-as-phone-brain via Tailscale (Android routes through PC Ollama — verified live).
- No paid inference, no new subscriptions, no model downloads, no production changes, no migrations.
- Stable prior install `8cf342257` fully preserved in `dist.prev-8cf342257` snapshots.

## Verdict

**Installation COMPLETE and verified.** One open item: re-login (`litt login`) to restore authenticated state — everything else passes. No rollback was required; acceptance did not fail.
