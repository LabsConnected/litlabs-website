# LiTT local runtime release — provenance and rollback

Release date: 2026-12-12
Candidate: `packages/litt-cli/dist/index.js`
sha256 `ae93c1daf222a16ef309e9065c184c60ba063344027dac3b82790642e7eec141`
sourceSha `ab09b7baf` · version 0.1.1 · build 2026-12-12T01:03:38Z

## Installed provenance

| Device | Entry | Candidate hash |
| --- | --- | --- |
| Windows PC | global `litt` junction → `packages/litt-cli`; pnpm launcher executes its `dist` | `ae93c1da…` |
| Android | `~/litt-f645ebd9/packages/litt-cli/dist` via `~/bin/litt` | `ae93c1da…` |

Both devices also carry the same `.build-meta.json` (sourceSha
`3d050668d` docs HEAD; the runtime source is `ab09b7baf`). The `dirty: true`
flag reflects untracked acceptance logs, not tracked source changes.

Authentication was preserved: `whoami` stayed signed in through sync, the full
test suite, benchmarks and a locked-screen test. Config/session hashes were
unchanged (`config.json 19ddb248…`, `sessions.json e2d722db…`). NEXUS V6
configuration, running-session formats and SSH keys were not touched.

## Rollback

- Windows: rebuild at tag `perf-p0-verified-20261212` (or
  `litt-local-v0.1.1-20261212`) with
  `npx tsc && node scripts/bundle.mjs && node scripts/write-build-meta.mjs`;
  the global launcher is a junction, so no reinstall is needed.
- Android backups (preserved on device):
  `dist.prev-final2-20261211T195645Z`,
  `dist.old-final-20261211T195645Z`,
  `dist.prev-perf-p0-20261211T193539Z`, plus older `dist.prev*` trees.
- Restore a backup, run `hash -r`, and verify `sha256sum dist/index.js`.
- Rollback does not delete or restore Clerk credentials; do not run `litt login`
  unless the session is actually invalid.

## Acceptance consolidation

The consolidated PR contains the runtime/docs/evidence changes from the
qualification branch, excluding unrelated user-site assets and
`.workspaces.json`. The original branch and per-commit history are retained.

- Full CLI suite: **4266 passed, 6 skipped, 0 failed**.
- Deterministic, inference, vision, typing, browser, connectivity, locked-screen,
  watchdog and cleanup results: `evidence/nexus-20261212/FINAL-PERF-QUALIFICATION.md`.
- Android background limitation: `ANDROID-BACKGROUND.md`.
- Studio out-of-scope blockers: `STUDIO-BLOCKERS.md`.
- Maintenance policy: `docs/MAINTENANCE.md`.

No deployment, push of production branches, paid provider call, model download
or production migration was performed for this release.
