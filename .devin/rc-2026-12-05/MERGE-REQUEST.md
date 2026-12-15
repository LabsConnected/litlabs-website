# LiTT CLI — final merge request (PR #1210)

> **MERGED 2026-12-05** as `09eeba1c1`. Follow-up defect fix PR #1223 (session-root mismatch) merged as `df1d662bb`. Final state: both devices + canonical main at `df1d662bb` — see QUALIFICATION-REPORT.md.

**Candidate:** `6a6a103ccd291f0b85b439482e8852bb1c3f42e3`
**Branch:** `fix/litt-cli-lifecycle-20261205` → `main`
**Installed on:** Windows (PATH + `C:\LiTT\Install\litt`) reporting `sourceSha 175a92ec`; the deterministic create-and-run build is verified from the worktree dist (`sourceSha c3e456fd` merge + `6a6a103cc` feature commit). Android install still reports `175a92ec` — new build not yet pushed to device (no device attached).
**Reconciled with main:** merge commit `c3e456fd5` (origin/main `1b956ca6d`) — no conflicts

## What changed in this round

| Blocker | Fix | Evidence |
|---|---|---|
| 44k tokens / 11 calls to learn a project has no tests | `runScript` marks missing package.json/script as `fatalConfig`; the loop ends on the first such result | Probe: 1 call, **0 model tokens**, 3–4 ms |
| "Do the tests pass?" in an empty dir burned 42,612 tokens | CLI preflight before the model loop reports the missing configuration immediately | Probe: 0 tokens, instant, exit 1 |
| Destination accuracy / pronoun steps ("then run it") | "then run it" resolves deterministically to the file this request wrote — see below | Probe: calc.js at project root on both devices; live run prints `42` |
| Repetitive tool calls after a successful change | three identical successful calls in a row end the run when a mutation already landed | Scoped to mutation runs so round-budget and stagnation tests keep their contracts |

## Deterministic create-and-run (new this round, `6a6a103cc`)

- New `src/lib/run-file.ts`: extension→runtime candidates (`.js/.mjs/.cjs`→node, `.py`→python/python3, `.sh`→sh), `resolveRunnableFile` (existence + `resolveSandboxedPath`), `firstAvailableRuntime` (`where`/`which` PATH probe).
- `planDirectOps` maps pronoun run clauses ("then run it", "execute the script") to a `run_file` op bound to the path written earlier in the same request; `runSequentialSteps` resolves the pronoun from the real tool-call ledger for model-authored writes.
- Executor: verify file exists → pick first available runtime → `execOne("project.run", {command, args})` through the **same ExecutionGateway** — capability policy, approval prompt, and path-safety guards are identical to a model-issued `project.run`. Nonzero exit or missing runtime/file is an honest failure (`Agent failed`, real exit code), never fabricated.

## Verification

- **agent-core:** 1206 pass / 0 fail (unchanged this round)
- **litt-cli:** **3646 pass / 6 skipped / 0 fail** across 204 files, including 10 new `run-file.test.ts` tests and a real `node calc.js` run through the gateway in `ask-sequential-steps.test.ts`
- **Typecheck/build:** `tsc --noEmit` clean; `pnpm build` clean (`dist` built, `sourceSha c3e456fd`)
- **Live Windows probes (built dist + Ollama `litt-coder:16k`):**
  - `create calc.js containing console.log(6 * 7) then run it` → wrote file, ran `node calc.js`, printed `42`, exit 0
  - `create hello.py containing print('hi from python') then run it` → ran `python hello.py`, printed `hi from python`, exit 0
  - `create fail.js containing process.exit(3) then run it` → honest `Agent failed`, exit 1, real exit 3 reported
- **Full device batteries on the prior build generation:** 10/10 Windows, 10/10 Android
- **CI on head `6a6a103cc`:** all 12 checks pass, including `Build and Type Check` (17m51s)

## Known limitations (reported, not hidden)

1. **REMOTE inference is unverified.** Provider keys are present, but remote catalogue and `--remote` dispatch require LiTT sign-in; no credential was available and none was hardcoded. LOCAL inference, cancellation and recovery are verified.
2. **Android/Termux re-verification pending.** `adb devices` shows no attached device; the deterministic path uses POSIX `which` and forward-slash relative paths so it should behave identically under Termux, but this is unproven on-device for this build.
3. One historical intermittent TUI failure was never reproduced (4 full suites green since).

## Rollback

Every install keeps the previous build:

```bash
# Windows (PATH install)
cd C:/nvm4w/nodejs/node_modules/@litlabs1/litt-cli
mv dist dist.failed && cp -r dist.prev-abd8bbae dist

# Windows runtime
cd C:/LiTT/Install/litt/packages/litt-cli && mv dist dist.failed && cp -r dist.prev-abd8bbae dist

# Android
cd ~/litt-rc/packages/litt-cli && mv dist dist.failed && cp -r dist.prev-abd8bbae dist
```

The rollback build reports `sourceSha abd8bbae`. On the branch side, `git revert 6a6a103cc` (or reset to `c3e456fd5`) removes the deterministic create-and-run feature.
