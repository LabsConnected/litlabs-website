# LiTT Qualification System Design

## Intent

Create one durable, evidence-backed qualification system that Codex, Claude,
Devin, LiTT, and a human operator can run without depending on a working LiTT
CLI. The system indexes existing diagnostics and acceptance work, makes stale
evidence visible, and keeps every mutation behind an explicit repair class.

## Goals

- Make `qualification/requirements.json` the canonical machine-readable
  requirement registry for CLI, Studio, infrastructure, publishing, security,
  performance, mobile, and release gates.
- Provide an independent Node.js runner with PowerShell and POSIX entry points.
- Reuse the existing CLI Doctor, repair engine, test suites, acceptance
  harnesses, and CI workflows instead of replacing them.
- Expose consistent `doctor`, `verify`, `benchmark`, and `security audit`
  surfaces through the independent runner and LiTT CLI integration.
- Mark prior evidence stale when relevant implementation paths change.
- Emit reproducible, secret-safe JSON and Markdown reports.
- Maintain one owner-approval checklist and one release ledger.

## Non-goals

- No production deployment, migration, credential rotation, paid operation,
  merge, push, or recurring automation.
- No rewrite of LOCAL/REMOTE routing, capability gates, auth, provider
  selection, Railway transport, or destructive-command protections.
- No claim that mocks, unit counts, or an unavailable device prove real-world
  acceptance.
- No modification of Devin-owned branches or worktrees.

## Constraints

- Work only in `C:\LiTT\Worktrees\codex-qualification-system-20261203` on
  `codex/qualification-system-20261203`, based on release SHA `2e8df16e4`.
- The canonical checkout and release-completion worktree remain read-only.
- Node 22+ is the portable runtime; no new dependencies are required.
- Commands are argv arrays selected from an in-code allowlist; registry data is
  never interpreted as a shell command.
- Production checks are read-only and owner-only actions remain BLOCKED.
- Reports contain names, statuses, hashes, timings, and redacted excerpts only.

## Approaches

1. **Extend every existing diagnostic independently.** Rejected because it
   preserves fragmented truth and cannot invalidate evidence consistently.
2. **Replace Doctor, repair, and acceptance tooling.** Rejected because those
   systems already have substantial verified coverage and replacement would
   create release risk.
3. **Canonical registry plus orchestration layer (selected).** A small,
   dependency-free runner validates the registry, selects allowlisted checks,
   computes evidence freshness, and delegates to existing tools. CLI commands
   bridge to it when a registry is present; the standalone runner remains usable
   when CLI build or launch is broken.

## Architecture

- `qualification/requirements.json`: source of truth. Each item includes the
  required ID, ownership, acceptance, verification, evidence, status, commit,
  limitations, repair class, approval level, and relevant paths.
- `qualification/schemas/requirements.schema.json`: public registry contract.
- `qualification/lib/`: validation, selection, freshness, reporting, safe
  process execution, repair policy, and benchmark primitives.
- `qualification/runners/qualification.mjs`: independent command surface.
- `qualification/fixtures/acceptance-scenarios.json`: the 30 requested real
  journeys, including mutation isolation and platform requirements.
- `scripts/qualification/`: thin Windows and POSIX entry points.
- `packages/litt-cli`: bridge commands only; independent runner remains
  authoritative and default Doctor behavior stays backward compatible.
- `docs/qualification/`: generated and curated operator guidance.

## Command behavior

- `verify` selects requirements by profile and executes only catalogued local
  checks. It reports PASS, FAIL, BLOCKED, UNVERIFIED, or NOT_APPLICABLE.
- `doctor` is read-only by default and summarizes dependencies, configuration,
  providers, connectivity, repository state, stale evidence, and owner actions.
- `doctor --fix` may execute only catalog actions classified SAFE; APPROVAL
  REQUIRED and OWNER REQUIRED actions are refused with a machine-readable
  reason. `--dry-run` never mutates.
- `benchmark` records hardware/runtime identity and repeatable local timing
  samples; compare mode reads prior sanitized baselines.
- `security audit` runs local read-only checks only. Provider and production
  verification remains a documented owner-gated requirement.

## Evidence and staleness

Recorded PASS evidence is effective only when its commit is an ancestor of the
current commit and no file matching the requirement's `relevantPaths` changed
after that commit. Otherwise output becomes UNVERIFIED with `stale: true` while
preserving the historical recorded status. Working-tree changes matching those
paths also invalidate evidence. Live checks create new report evidence; they do
not silently rewrite the canonical registry.

## Repair policy

- SAFE: bounded, local, reversible, allowlisted actions only.
- APPROVAL_REQUIRED: source, dependency, service, or configuration changes.
- OWNER_REQUIRED: credentials, accounts, paid services, deploys, migrations,
  merges, and irreversible actions.

Classification is fail-closed: unknown classes and unknown repair IDs are
refused. A model recommendation is descriptive input, never authorization.

## Acceptance and release

Automated tests supplement real acceptance. Windows and Android/Termux journeys
record platform, binary path, model, commit, timestamps, and evidence artifacts.
Mutation cases run only in disposable fixtures. A release stays NO-GO until all
mandatory P0/P1 gates have fresh PASS evidence and required owner approvals are
recorded; no waiver is inferred from aggregate test counts.

