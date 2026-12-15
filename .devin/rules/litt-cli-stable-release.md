# LiTT CLI — Stable Release & Maintenance-Only Mode

Effective 2026-12-06. Full record:
`.devin/STABLE-RELEASE-612e5330f-2026-12-06.md`.

## Frozen stable release

- **Stable SHA:** `612e5330f9f473fbfbac3509c91f975c53a751d0`
  (branch `agent/cli-fusion-branding-20261206`, worktree
  `C:\LiTT\Worktrees\cli-fusion-branding-20261206` — retained as build source).
- **Canonical workspace:** `C:\LiTT\Canonical-2026` (Windows) /
  `~/litt-canonical` (POSIX), `main` tracking `LabsConnected/litlabs-website`.
- **Frozen installs (verified `sourceSha=612e5330f` in `dist/.build-meta.json`):**
  - Global `litt` → `C:\LiTT\Runtime\CLI\litt\packages\litt-cli`
  - `C:\LiTT\Install\litt\packages\{litt-cli,litt-agent-core}\dist`
  - Android/Termux `~/bin/litt` → `~/litt-rc/packages/litt-cli/dist`
  - `litt-models` unchanged @ `8cf342257`
- **Rollback:** 8 `dist.prev-*` snapshots per Windows package tree (incl.
  `dist.prev-457d9574b` pre-release baseline); Android `dist.prev-8cf342257`+.
  Functionally verified on both platforms. Do not prune snapshots.

## Maintenance-only rules

- Do NOT rebuild, relink, or modify frozen installations without a
  demonstrated defect (reproduction evidence) AND explicit owner approval.
- No new features, model downloads, paid services, production deployments,
  or migrations.
- Inference stays Ollama-first, $0 budget. REMOTE cloud remains BLOCKED by
  owner decision; `--remote` must keep failing honestly when unauthenticated.
- Defect fixes only: reproduce → regression-red → approve → patch → verify →
  new `dist.prev-*` snapshot before any promotion.

## Known accepted issues (do not re-report as new defects)

- Small local models can produce inaccurate arithmetic (e.g. `17*23`→`301`
  once on `litt-hermes-fast:4k`) — model-capability limit, labels stay truthful.
- `litt ask` in a non-git dir can report cosmetic `Files changed: N` noise.
- Weak models may emit malformed paths (`litt/scratch/…`); normalized where
  possible, otherwise fails truthfully — never false PASS.

## Open owner item

- Physical Android/Termux reboot verification — the only remaining
  qualification test (process/service-restart persistence already verified;
  `~/.litt-no-autostart` honored by `litt-svc boot`).
