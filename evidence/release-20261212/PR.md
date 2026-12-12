# LiTT local runtime: P0 performance/connectivity release (maintenance freeze)

## Summary

Consolidates the qualified LiTT CLI repair work into one clean release branch
based on `main`, excluding unrelated user-site assets and workspace state.

- Answers arithmetic/clock questions before provider probes, auth, sessions or
  the handler: measured calculator **326–377 ms** on Windows PowerShell and
  **360–470 ms** on Android (old Android bundle: 1031–1261 ms).
- Fixes the false "Ollama offline" probe by making `ollama ps` async and giving
  the HTTP probe a realistic budget.
- Resolves Ollama executables in non-login SSH/task PATHs and avoids starting a
  local daemon for remote endpoints.
- Reports the phone's inference endpoint as its actual PC-assisted route,
  removing the phone-side false negative and the PC-side false positive.
- Adds `litt devices` independent connection/execution/filesystem/inference
  probes and keeps auth/session data untouched.

## Verification

- CLI suite: **4266 passed, 6 skipped, 0 failed**.
- Candidate `ae93c1d…` is byte-identical on Windows and Android; session signed
  in before/after; config/session hashes unchanged.
- Deterministic math/time/capability, cold/warm inference, PC-assisted vision,
  typing echo, Chrome Studio load, locked-screen connectivity and watchdog
  recovery all measured; details in
  `evidence/nexus-20261212/FINAL-PERF-QUALIFICATION.md`.
- Android background/sshd limitation and Studio blockers are documented
  separately in `evidence/release-20261212/`.

## Scope and safety

- No user-site assets, `.workspaces.json`, credentials, `.env` files or built
  `dist` artifacts are included.
- No production deployment, migration, paid provider call, model download or
  new background service.
- NEXUS V6 interfaces, running sessions, SSH keys and existing configuration are
  preserved.
- CLI and NEXUS are now maintenance-only (`docs/MAINTENANCE.md`).

## Deployment gate

**Do not deploy.** This PR is for review/merge of the local runtime only. Studio
remains NO-GO pending the isolated nine-step acceptance (missing E2E suite,
Playwright config and Clerk dev secrets) and a deployed-SHA check.

## Rollback

Rebuild at tag `litt-local-v0.1.1-20261212`; Android backups remain at
`dist.prev-final2-20261211T195645Z` and `dist.old-final-20261211T195645Z`.
See `evidence/release-20261212/README.md`.
