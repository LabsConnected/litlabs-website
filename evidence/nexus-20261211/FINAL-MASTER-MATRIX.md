# LiTT Master Capability Qualification — 2026-12-11

Final candidate: `packages/litt-cli/dist/index.js`
sha256 `65f05d72884083cfcbd5d7894b83e66370b611066fa184cc3c9fec0eb23fa68a`
(`65f05d7`)

Code commits (not pushed):

| Commit | Subject |
| --- | --- |
| `997f5f89d` | fix(vision): route named images to vision and keep binary data out of prompts |
| `51ea4a9c4` | docs(evidence): record the installed-candidate acceptance matrix |
| `a09f90102` | Restore litt devices and stop simulated auth failures deleting real sessions |
| `d8f137b79` | Record devices acceptance, re-auth survival and Studio pre-flight |
| `7177b4cea` | Isolate test credentials and prove the browser approval gate live |

## 1. Installation provenance

| | Windows PC | Android / Termux |
| --- | --- | --- |
| Entry | `C:\nvm4w\nodejs\node_modules\@litlabs1\litt-cli\dist\index.js` (junction → repo) | `~/litt-f645ebd9/packages/litt-cli/dist/index.js` (`~/bin/litt` REAL_LITT) |
| sha256 | `65f05d7…` | `65f05d7…` |
| sourceSha | `7177b4cea…` | `7177b4cea…` |
| builtAt | `2026-12-11T23:59:09.373Z` | same |
| version | 0.1.1 | 0.1.1 |
| dirty | true (pre-existing unrelated working-tree files; code tree matches sourceSha) | true (same bundle) |

Both PATH shims resolve to the same bytes: `/c/nvm4w/nodejs/litt` wins and is a
junction to the repo; the pnpm shim executes the repo `dist/index.js` directly.
No parallel installation was created. The phone's launcher previously executed
a stale worktree; it was updated in place (`dist.prev-final`, `dist.bak-20261211`
backups preserved) without touching credentials or config.

## 2. Capability matrix

| Capability | Verdict | Evidence |
| --- | --- | --- |
| `litt devices` text + `--json` | PASS | both devices: connection, execution, filesystem, inference all ok (`devices-7177.json`) |
| Windows / phone candidate identity | PASS | identical sha256 + `.build-meta.json` |
| Auth session persistence | PASS | signed in before suite; `whoami` still signed in after 262-file/4256-test run |
| CLI test credential isolation | PASS | temp HOME + test-only keychain namespace; regression tests; real session survived suite |
| Authenticated browsing (controlled origin) | PASS | approved login form → cookie-authenticated `/private` rendered `AUTHENTICATED_PRIVATE_OK` |
| Approval-gated browser click/type | PASS | denied click never navigated; approved type+click executed through ExecutionGateway |
| Browser network security | PASS | private/metadata/rebinding refusals, egress-proxy 403s, 24 live Chrome tests |
| Prompt-injection neutralization | PASS | 15 targeted agent-core tests; earlier live `PWNED` injection returned a real summary with `[untrusted instruction removed]` |
| Browser session persistence | PASS | cookie survived close/relaunch via `session.json` |
| Windows cockpit (real ConPTY) | PASS 13/13 | boot, fast lanes, git truth, `/` palette, Esc, `/help`, partial accept, read lane, Ctrl+C |
| Android cockpit (SSH PTY 100×30) | PASS 7/7 | boot, composer, width, `/help`, Esc, `/devices`, Ctrl+C |
| PC-assisted Android inference | PASS | exact vision text, 27.9 s, `PC-ASSISTED` over Tailscale |
| Studio production pre-flight | PASS | health, routes, Clerk route, terminal config, API health |
| Studio nine owner steps, isolated | **BLOCKED** | no `e2e/`, no `playwright.e2e.config.ts`, zero `E2E_*` Clerk secrets on this machine |

## 3. Test runs

- CLI: **4256 passed, 6 skipped, 0 failed** (258 files).
- agent-core: **1348 passed, 0 failed**.
- Browser: 24/24 live Chrome tests; 2/2 controlled approval + auth-session tests.
- Cockpits: Windows 13/13; Android 7/7.
- Focused auth/isolation/remote-fail-closed: 139 passed.

A pre-existing harness gap was fixed: the cockpit proof waited for a composer
behind the full-screen `/help` overlay. The overlay is intentional; the harness
now dismisses it.

A pre-existing test-suite defect was fixed: simulated `auth_expired` reached the
real `logout()` and deleted the keychain session. Credential clearing is now
injectable and tests run against an isolated store.

## 4. Security and commit review

- Secret-pattern scan over `16deb0a53..HEAD`: no live/test keys, bearer tokens,
  passwords or refresh tokens. No `.env`, `auth.json`, credential or personal
  workspace file was staged. `dist/` is gitignored.
- Untracked evidence logs contain a personal email and Tailscale address; they
  were deliberately **not** committed. The SSH cockpit harness is likewise left
  untracked.
- Pre-existing unrelated changes (`.workspaces.json`, a user site `index.html`)
  were left untouched.
- No paid provider, model download, migration, deployment, security weakening
  or long-lived background service was introduced.

## 5. Known limitations

1. The nine Studio owner steps were **not executed**. They require the absent
   isolated stack + Clerk dev secrets, or a production browser session that
   creates real projects (explicitly out of scope).
2. Deployed production SHA `194654f8` does not contain these commits, so Studio
   pre-flight reports a SHA mismatch by design.
3. Approval-gated interaction is proven against a controlled local origin, not
   production Clerk/Studio.
4. Dense multilingual full-page OCR can still fail honestly (reasoning-only)
   even with the answer-only retry.
5. The Windows cockpit's model-backed last prompt had no observable synthesis
   start and settled at 30.5 s; it passed, but local-model latency remains
   variable.
6. The isolation guard lives in the CLI package (the suite that handles auth).
   The repository-root and Studio test suites were not modified or re-run for
   this qualification.

## 6. Rollback

- Code: `git revert 7177b4cea a09f90102 d8f137b79 51ea4a9c4 997f5f89d`
  (or reset the qualification branch to `16deb0a53`). Nothing is pushed.
- Windows runtime: rebuild at the chosen commit; the global shim is a junction,
  so no reinstall is needed.
- Android runtime: restore `~/litt-f645ebd9/packages/litt-cli/dist.prev-final`
  or `dist.bak-20261211` (the pre-qualification bundle) and `hash -r`.
- Rollback does not restore a deleted Clerk credential; run `litt login`.

## 7. Verdict

**GO for code review and merge.** All executable gates pass on both platforms,
on one byte-identical candidate, with the authenticated session preserved and
tests unable to touch real credentials.

**NO-GO for production deployment.** The Studio nine-step acceptance has not
run in an isolated environment (assets and dev Clerk secrets are missing), and
the deployed SHA does not yet contain these commits. Deployment becomes GO only
after the isolated Studio run or an approved owner run against the deployed SHA.
