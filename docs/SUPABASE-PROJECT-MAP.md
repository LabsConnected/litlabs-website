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
- Normal project list hides Global LiTT and duplicate generic shells (LiTT Chat / Untitled /
  My First Project keep newest only). Rows are hidden, never deleted.
- Default project resolution skips generic shells and opens newest real project, else clean start.
