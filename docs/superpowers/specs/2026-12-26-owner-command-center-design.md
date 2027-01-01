# LiTT Owner Command Center — Sub-project 1 Design

Status: approved 2026-12-26. Scope: dashboard shell + navigation, Overview,
Files & Documents, secure local bridge (empty allowlist). The other 8 sidebar
sections (Projects, AI Agents, Infrastructure, AI Models & Providers,
Releases & Approvals, Business & Analytics, Security & Backups, Settings)
are out of scope — each gets its own future spec/plan cycle.

## Context

`src/app/(app)/owner/` already exists: `layout.tsx` gates on
`requireOwnerAccess()`, `page.tsx` renders a single n8n-health widget. This
spec extends that same gated area rather than building new auth or a new
route tree from scratch.

## Routing & shell

- `owner/page.tsx` → **Overview**. The existing n8n widget becomes one tile
  among several (not deleted).
- `owner/files/page.tsx` → **Files & Documents**.
- `owner/_components/OwnerShell.tsx` → new collapsible sidebar, adapted from
  `src/app/(app)/docs/_components/DocsShell.tsx`'s pattern (desktop: sticky
  left sidebar grid; mobile: collapsible panel). Nav lists all 11 sections;
  the 9 out-of-scope ones render a shared `ComingSoon` placeholder — no fake
  data or metrics behind them.
- Theme: reuse the live `[data-dashboard-theme="dark"]` CSS vars
  (`--dash-accent` purple, `--dash-accent-green` lime, `--dash-accent-cyan`
  cyan) via `DashboardThemeProvider`. No new tokens.

## Auth

No new mechanism. Pages: `requireOwnerAccess()` in `owner/layout.tsx`
(unchanged, already covers new sibling pages). APIs: every new route under
`src/app/api/owner/*` repeats the existing manual pattern — `auth()` →
`isOwnerClerkId(userId)` → `403` on failure — matching
`src/app/api/owner/route.ts` exactly. No middleware, no new authz concept.

## Overview

Tiles backed only by APIs confirmed live and real: `/api/system-health`,
`/api/system/capabilities`, `/api/n8n/health`, `/api/deployments`,
`/api/approvals`, `/api/admin/metering-reconciliation`. Agent
status/activity/logs routes are excluded — audit confirmed they return
stubbed/seeded data, which would violate "no simulated metrics." Each tile
is a card that expands into a detail drawer.

## Files & Documents

- New table `owner_documents` (migration only, applied to local Supabase CLI
  stack, never production): `id, title, storage_path, mime_type, file_type,
  category, tags text[], is_favorite, project_id, agent_id, source, 
  content_hash, version_of, created_by, created_at, updated_at`.
- New **private** Storage bucket `owner-documents` (not the public `media`
  bucket — owner documents must not be publicly fetchable by URL).
- API family `src/app/api/owner/documents/*`: list (search/filter by
  category/tags/favorite), upload (reuses `/api/upload`'s size/MIME/
  classification logic, scoped to owner), download (signed URL, short TTL),
  delete. All owner-gated per above.
- Duplicate detection: SHA-256 `content_hash` computed on upload, compared
  against existing rows; flagged in the UI, never auto-blocked.
- Version history: `version_of` self-reference; UI shows the chain.
- Preview, sandboxed per type: markdown/HTML rendered with no script
  execution (sanitized, iframe `sandbox` attribute with no `allow-scripts`);
  PDF via native `<embed>`; images directly; JSON pretty-printed read-only;
  ZIP shows a file listing only — no server-side extraction.
- "Automatic organization of generated reports" = a manual "register this
  report" action for this round, not a filesystem watcher — avoids
  reintroducing the scattered-files problem via an uncontrolled auto-import.

## Secure local bridge

- New route `src/app/api/owner/local-bridge/index`, owner-gated like every
  other new route.
- Reads an explicit allowlist from `OWNER_BRIDGE_APPROVED_PATHS` (comma-
  separated env var), **empty by default**. Never accepts a path from the
  request. Read-only: list + hash + basic metadata only — no move, no
  delete, no write, ever, regardless of allowlist contents.
- With an empty allowlist the endpoint is live and owner-auth-tested but
  returns an empty result — proves the mechanism without granting any
  filesystem access yet.

## Dev/test database

Migration file is written and committed, but applied only to a local
Supabase CLI stack (`supabase start`, Dockerized Postgres) started inside
this worktree — never against the production or any shared Supabase
project. This is how the Files & Documents page gets a real (not mocked)
data layer without touching production data.

## Verification plan

- `pnpm exec tsc --noEmit`, `pnpm exec vitest run` for new/changed files.
- Local dev server; desktop and mobile Chrome screenshots of real,
  non-empty Overview and Files pages.
- Explicit non-owner access-denial test: unauthenticated/non-owner request
  against `/owner` (expect 404, matching `requireOwnerAccess()`'s existing
  behavior) and each new `/api/owner/*` route (expect 403).
- Private-bucket/file-isolation test: confirm an `owner-documents` object's
  URL is not publicly fetchable, and that a non-owner API call cannot list
  or read another owner's documents (single-owner app today, but the check
  is still exercised).

## Out of scope / explicitly not doing

No production DB changes, no merges, no deploys, no paid services, no
deletions of existing files, no filesystem watcher, no new design tokens,
no touching PR #1378 (`fix/brain-prompt-budget-20261226`, unrelated).
