# LiTT CLI — Final Installation Report · `612e5330f`

Date: 2026-12-06 · **Installed SHA: `612e5330f9f473fbfbac3509c91f975c53a751d0`**
Branch: `agent/cli-fusion-branding-20261206` · Prior baseline: `457d9574b` (preserved in snapshots)

## Installed surfaces (all verified by build-meta / artifact markers)

| Surface | Path | SHA | State |
|---|---|---|---|
| Global `litt` (Windows) | `C:\nvm4w\nodejs\litt` → `C:\LiTT\Runtime\CLI\litt\packages\litt-cli` | `612e5330f` | **frozen** (ReadOnly) |
| Install tree | `C:\LiTT\Install\litt\packages\{litt-cli,litt-agent-core}\dist` | `612e5330f` | frozen |
| litt-agent-core (both trees) | `dist/verification-gate.js` contains `goal_evidence`; `agent-loop.js` = worktree build | n/a (plain tsc) | frozen |
| litt-models | unchanged | `8cf342257` | untouched |
| Android | `~/bin/litt` shim → `~/litt-rc/packages/litt-cli/dist/index.js` | `612e5330f` (meta verified) | **frozen** (`chmod a-w`, dr-x) |

Artifact markers verified in promoted dists: `goalContractStates`, `goalConfinedToScratch`/`scratchScoped`, `auth_unavailable`/`token_refresh_unavailable`, `goal_evidence`, `normalizeModelScratchPath` path handling.

## Qualification evidence (all runtime, real Ollama)

### Authentication persistence — PASS

| Test | Windows RC | Android RC |
|---|---|---|
| Signed in (`whoami`) | Larry Bol, Clerk OAuth, `user_3GsAlPRx3ihYhftgAQ8Owr1uxzF` | same identity |
| Restart persistence | whoami across separate process invocations — persists (keyring `litt-cli-auth`) | whoami across separate SSH sessions — persists (file store `~/.config/litt/default.json`, mode 600) |
| **Transient failure never deletes creds** | Forced `expiresAt` past + `LITT_CLERK_ISSUER=https://127.0.0.1:9` → `--remote ask` → *"Stored credentials could not be verified — the sign-in service could not be reached… your saved login was kept."* → immediate `whoami` self-healed via real Clerk refresh | Token already expired + same unreachable issuer → identical `auth_unavailable` message → `whoami` self-healed |
| LOCAL/REMOTE switching | `--local` default → Ollama; `--remote ask` → `✓ ok` runId when reachable | same — `✓ ok` runId |

Code path: only OAuth `invalid_grant` maps to credential-clearing `auth_expired`; transient failures → non-clearing `auth_unavailable` (`ae89fdc41`).

### Inference routing — PASS

- `LITT_MODE=local`, `LITT_ALLOW_OPENROUTER_FALLBACK` unset, `model-prefs routingMode=fixed` → `ollama:litt-builder:8k`.
- Windows `litt ask "6*7"` → `42`, `Provider: Ollama | Model: litt-hermes-fast:4k`, `Served by: Ollama` — truthful labels, no silent cloud fallback. $0 budget intact; REMOTE cloud remains BLOCKED by owner decision.
- Android `litt ask "17*23"` → `391` (correct), `Served by: Ollama | litt-coder:8k`.

### Rollback — VERIFIED FUNCTIONALLY (both platforms)

- **Android:** swapped `~/litt-rc` litt-cli `dist` → `dist.prev-8cf342257` → `litt whoami` signed in + `litt --version` OK → restored `612e5330f` → whoami + ask PASS.
- **Windows:** swapped Runtime litt-cli `dist` → `dist.prev-457d9574b` → `litt whoami` signed in → restored `612e5330f` (meta verified) → refrozen.
- Snapshots: `dist.prev-457d9574b` created + frozen in all four Windows package trees; `dist.prev-8cf342257` + older snapshots preserved everywhere; Android `dist.prev-8cf342257` intact.

### Regression — PASS

litt-cli 3,757 tests / 0 real failures (one load-flake, green isolated); agent-core 1,214/1,214; tsc clean both packages.

## Honest residuals

- **Device reboot** not physically performed (requires owner); process/service-restart persistence verified on both platforms, and Android `litt-svc` boot already proven to respect `~/.litt-no-autostart`.
- Small-model arithmetic varies (`17*23` answered 301 once on Windows hermes, 391 on Android coder) — model quality, not infrastructure; provider labels stayed truthful.
- Android `ask` in `$HOME` reported `Files changed: 2` for pre-existing dirty files — cosmetic tracker noise in a non-git dir.
- REMOTE cloud stays BLOCKED; no paid inference anywhere.

## Verdict

**COMPLETE — `612e5330f` is the installed stable on Windows (Runtime + Install) and Android (`~/litt-rc` via `~/bin/litt` shim). All gates passed with runtime evidence. Rollback snapshots frozen and functionally verified.**
