# LiTT CLI + NEXUS — maintenance-only mode

Effective: 2026-12-12. Owner-approved maintenance freeze.

LiTT CLI and NEXUS V6 are **frozen for daily use**. No feature development,
refactors, model downloads, provider spending, production deployments, or
configuration migrations are planned.

Allowed work from this point:

- security fixes, data-loss fixes and crash fixes;
- compatibility fixes required for the owner's daily environment;
- documentation of observed problems and rollback actions.

Every allowed change must preserve authentication, NEXUS V6 interfaces, running
session formats and existing configuration. Changes require focused regression
tests and a new candidate hash before installation.

Frozen local runtime: `ae93c1da…` (sourceSha `ab09b7baf`), installed on Windows
and Android. NEXUS V6 configuration and sessions were not modified by this
release. Studio is a separate track and remains blocked (see
`evidence/release-20261212/STUDIO-BLOCKERS.md`); it is not part of the local
runtime maintenance commitment.
