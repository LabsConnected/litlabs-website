# Restore `litt devices`, isolate test credentials, and qualify the installed runtime

## Summary

- Adds the missing top-level `litt devices` command (text + `--json`), reporting
  connection, execution, filesystem and inference independently for PC and phone.
- Fixes a test-suite defect that deleted the developer's real Clerk session:
  `remote-fail-closed` simulated `auth_expired` and `executeCommand` called the
  real `getAuthSession().logout()`. Credential clearing is now injected.
- Hardens test isolation: temp HOME, test-only keychain namespace, ambient
  tokens cleared. Chrome gets the real `USERPROFILE` for remote debugging only.
- Fixes Chrome live-browser launch under the sandbox and adds a controlled
  local-origin test for authenticated navigation and approval-gated type/click.
- Fixes the cockpit proof to dismiss the intentional full-screen `/help` overlay.
- Carries the prior vision/binary/injection repairs and their tests.

## Verification

- CLI 4256 passed, 6 skipped; agent-core 1348 passed.
- Windows and Android run the same bundle: `65f05d7…` (sourceSha `7177b4c`).
- Windows cockpit 13/13 (ConPTY); Android cockpit 7/7 (SSH PTY, installed launcher).
- Controlled browser test: denied click does not navigate; approved login form
  sets a cookie and renders authenticated content.
- Session survived the full suite, re-verified with `litt whoami`.
- No secrets, `.env`, credential files or dist artifacts staged.

## Deployment gate

Do **not** deploy yet. The nine Studio owner steps were not run (isolated E2E
assets and Clerk dev secrets are absent), and production is on an older SHA.
Merge is safe; deployment needs the Studio acceptance against the deployed SHA.

## Rollback

Revert the five commits or reset the branch to `16deb0a53`. Phone runtime
backups: `dist.prev-final`, `dist.bak-20261211`.
