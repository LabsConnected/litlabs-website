# Project resolution contract (Studio + Freebuff Universal Core)

One behavior everywhere. The user never selects a project
before talking.

## Outcomes
- `none` — just talk; no project needed or created.
- `existing:<id>` — a named/known owned project; state the
  target in plain words before any write.
- `new` — mint a clean isolated workspace; blueprint first;
  never inherit files/chat/media/settings from any other project.
- `ambiguous` — ask once, naming the candidates. Never guess
  a write target.

## Precedence
Explicit target (named, pointed-at, URL, manual switcher) →
conversation stamp → on-screen project → persisted last-active
(context only) → name/context match with score+margin →
intent class (none/existing/new).

## Rules
- Restore last project/workspace/conversation as labeled
  context only. Nothing executes on restore. The remembered
  project shows as a small, dismissible indicator; dismissing
  hides only the indicator for that session — it never deletes
  the project or clears last-active.
- Starting something new is natural language, no menus:
  "start something new", "from scratch", or describing a new
  build mints a clean isolated workspace. Remembered context
  never contaminates it — no files, images, chat, instructions,
  media, or settings carry over.
- Wrong-project guard: a request naming a different owned
  project than the resolved one stops and names both.
- System/generic rows never match by name.
- Account and project isolation always; stale/foreign ids
  resolve to the starter state silently.
- Last-active persists server-side per user, written on
  explicit switch/send/create, last-writer-wins across
  devices; drafts stay device-local.
- Publish/delete/spend/deploy keep the owner's one-tap gates.
- Deterministic first; model intent only as a named free-lane
  fallback.

Studio implements this in `src/lib/projects/project-resolution.ts`
+ `/api/project/resolve`. Freebuff's CLI candidate implements
the same contract; accepted runtime stays frozen until Larry
accepts a candidate.
