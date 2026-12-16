# Supabase project map — one authoritative DB (2026-12-16)

No deletes, migrations, merges, or deploys in this held fix.

| Project | Ref | Role | State 2026-12-16 |
|---|---|---|---|
| supabase-sky-candle | rokbfvuoqildggnhappy | **www production authoritative** | ACTIVE NANO, 11 studio_projects, updated today |
| litlabs-preview | txsalzljvglbrnldikco | staging/preview only, never www | ACTIVE NANO, 41 studio_projects (28 Global LiTT + 8 LiTT Chat duplicates) |
| litlabs-pr547-preview | vlbwesmokpthkqucggde | old PR preview | PAUSED, $0 |
| litlabs-pr551-preview | fxtdzkykmjzzlnwiagjq | old PR preview | PAUSED, $0 |

Orgs: LiTTree LabStudios Pro (2 active above); Litree-Ceo Free (2 paused, $0, no card);
Larry's projects Free/Vercel-managed (0 projects, grace ended 2026-12-01, no Supabase invoice).

## Billing guard
- Pro cycle 2026-11-29 to 2026-12-29; projected **$33.73 due 2026-12-29** ($25 plan + compute).
- Spend cap ENABLED (usage limited to included quota) — keep on; alert if projected total rises
  above $35 or a third NANO instance appears. Two active NANOs are the cost driver: staging
  litlabs-preview should be paused by Larry's explicit approval when not in use (not done here).
- Health `/api/health` now degrades with an authority-mismatch alert if production www
  `NEXT_PUBLIC_SUPABASE_URL` does not point at supabase-sky-candle.

## Studio clean default
- Owner history is complete and partitioned: normal projects and legacy-only
  projects are selectable; system workspaces (Global LiTT) list separately,
  labeled and non-selectable, and never count as normal projects. Generic,
  system, legacy, and real history never auto-opens.
- Studio entry without explicit project is empty clean start. Explicit history selection and reload of that selection restore only that project.
- `GET /api/project/active` resolves only a caller-named project; a stored
  active-project row never resurrects history into a clean start.
- Every explicit new build mints a fresh project; untouched blanks are never reused.
- Project media excludes unbound account Library uploads. Model choice,
  provider health, agent selection, and execution (approval) mode are
  user+project scoped; scope change and clean start inherit none of them.
  Execution state resets on user or project scope change.
- Every image slot requires a project-scoped blueprint before placement.
- Blueprint enforcement is wired, not just declared: site-compose stamps
  page/section/purpose/aspect/focal/query/source on every emitted slot and
  rejects declared duplicate/foreign blueprints; site-enrich refuses to
  materialize a duplicate/foreign page (named in `blueprintErrors`); the
  visual judge fails its verdict without desktop+mobile rendered screenshot
  checks per slot; the publish gate re-validates the artifact. Contract:
  `src/lib/studio/image-blueprint.ts`; integration proof:
  `src/lib/site-enrich/image-blueprint.integration.test.ts`.
