# Local Project Bridge — Staging Acceptance Procedure

Scope: `feat/local-project-bridge` @ `b1300dd6c` (commits `8313ae27d` + `b1300dd6c`).
This procedure runs the bridge against an **isolated Supabase project** and an
**isolated terminal-server instance**. It must never point at production
Supabase, the production terminal server, or write into
`E:\VideoChat\videochat`.

## Safety invariants (verify before every run)

1. `NEXT_PUBLIC_SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` resolve to the
   **staging** project ref, not `LiTTreeLabStudio_Prod`.
2. `TERMINAL_SERVER_INTERNAL_URL` / `TERMINAL_SERVER_URL` point at
   `http://127.0.0.1:<isolated-port>` — never the canonical `:4001`.
3. `TERMINAL_WORKSPACE_ROOT` is a fresh temp directory, not the canonical root.
4. `LITT_LOCAL_PROJECT_ROOTS` contains only staging-authorized folders. For
   write tests use an isolated fixture; `E:\VideoChat\videochat` may be listed
   only for read-only checks (grants default OFF, verified live: 47/47 checks).
5. The three bridge migrations are applied **only** to the staging database.
6. Canonical dev stack (`:3001`/`:4001`) is stopped before starting the staging
   stack, per the one-dev-stack rule — or the staging stack uses alternate
   ports and the canonical stack stays untouched (preferred; see Step 5).

## Step 1 — Isolated Supabase

Option A (local, reproducible — recommended):

```powershell
cd C:\LiTT\Worktrees\local-project-bridge
npx supabase start          # Docker required; local Postgres + Auth + Studio
npx supabase status         # note API URL + keys (local defaults are fine)
```

Option B (dedicated cloud staging project): create a new Supabase project,
link it, and use its URL/keys. Do **not** link `LiTTreeLabStudio_Prod`.

## Step 2 — Apply the three bridge migrations (staging DB only)

```powershell
cd C:\LiTT\Worktrees\local-project-bridge
npx supabase db reset       # replays ALL migrations incl. the 3 bridge ones
# or, against a linked staging project:
npx supabase db push        # applies pending migrations to the LINKED project only
```

Verify the bridge objects exist:

```sql
-- in Supabase SQL editor or `npx supabase db diff`:
SELECT column_name FROM information_schema.columns
 WHERE table_schema='public' AND table_name='studio_projects'
   AND column_name LIKE 'local_%' ORDER BY 1;
-- expect: local_ai_consented, local_ai_consented_at, local_device_id,
--         local_exec_granted, local_exec_granted_at, local_path,
--         local_write_granted, local_write_granted_at
SELECT conname FROM pg_constraint
 WHERE conrelid='public.studio_projects'::regclass
   AND conname='studio_projects_source_type_check';
-- expect source_type IN ('github','blank','template','local')
SELECT tablename, policyname FROM pg_policies
 WHERE tablename='local_devices';
-- expect service_role_all_local_devices (service_role FOR ALL)
```

Migration files (all idempotent, `public.`-prefixed, BEGIN/COMMIT wrapped):

- `supabase/migrations/20261121000000_local_projects.sql`
- `supabase/migrations/20261122000000_local_ai_consent.sql`
- `supabase/migrations/20261123000000_local_exec_grant_and_device_key.sql`

## Step 3 — Environment variables (names only — set values locally, never commit)

Next.js app (`.env.local` in the worktree, or shell env):

- `NEXT_PUBLIC_SUPABASE_URL` — staging project URL
- `NEXT_PUBLIC_SUPABASE_ANON_KEY` — staging anon key
- `SUPABASE_SERVICE_ROLE_KEY` — staging service-role key
- `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` — Clerk **test/development** instance key
- `CLERK_SECRET_KEY` — matching Clerk secret
- `TERMINAL_SERVER_URL` — `http://127.0.0.1:4021` (public/fallback URL)
- `TERMINAL_SERVER_INTERNAL_URL` — `http://127.0.0.1:4021`
- `NEXT_PUBLIC_TERMINAL_HTTP_URL` — `http://127.0.0.1:4021`
- `NEXT_PUBLIC_TERMINAL_WS_URL` — `ws://127.0.0.1:4021` (if WS used)
- `LITT_LOCAL_PROJECT_ROOTS` — `;`-separated authorized folders, e.g.
  `E:\VideoChat\videochat;C:\LiTT\staging-fixture`
- `TERMINAL_AUTH_SECRET` — staging-only JWT secret (must match the
  terminal-server value; already used by `server.ts`)
- AI provider keys only if exercising the consent→provider path
  (`GEMINI_API_KEY` / `OLLAMA_MODEL` etc. as applicable)

Isolated terminal server (separate env, e.g. `terminal-server/.env.staging`):

- `PORT=4021`
- `TERMINAL_WORKSPACE_ROOT=C:\LiTT\staging-ws-root` (fresh dir)
- `TERMINAL_INTERNAL_SERVICE_KEY` — staging-only random secret
- `TERMINAL_AUTH_SECRET` — staging-only JWT secret (must match Next side)
- `TERMINAL_ALLOWED_ORIGIN=http://localhost:3100`
- `LITT_LOCAL_PROJECT_ROOTS` — same authorized roots as the Next side
- `PREVIEW_ACCESS_TOKEN`, `PREVIEW_PROXY_HOST` — if preview proxy is tested

Fixture for write tests: `C:\LiTT\staging-fixture\bridge-fixture` — a plain
folder with a `package.json` and `index.html`. Never use CHATTERBOX X for
writes.

## Step 4 — Start the isolated terminal server

```powershell
cd C:\LiTT\Worktrees\local-project-bridge\terminal-server
$env:PORT=4021; $env:TERMINAL_WORKSPACE_ROOT='C:\LiTT\staging-ws-root'; ...
pnpm exec tsx server.ts
# expect: server up on :4021
```

Sanity (no secrets printed):

```powershell
curl http://127.0.0.1:4021/internal/device-identity -H "X-Internal-Service-Key: $env:TERMINAL_INTERNAL_SERVICE_KEY"
# expect JSON { fingerprint, publicKey } — fingerprint = sha256("litt-local-device:"+publicKey)
```

## Step 5 — Start the staging Next.js app

```powershell
cd C:\LiTT\Worktrees\local-project-bridge
$env:PORT=3100   # non-canonical port; canonical :3001 stays untouched
pnpm dev
```

## Step 6 — Automated verification

Device/transport layer (no browser needed) — the same script used for the
47/47 live run:

```powershell
node C:\LiTT\verify-bridge-hardening.mjs
# boots its own isolated terminal-server on :4021-equivalent, exercises:
# identity, enrollment challenge, nonce replay, grants, CAS, revocation,
# junction/traversal, CHATTERBOX X read-only, restart persistence
```

Unit/integration suites:

```powershell
cd C:\LiTT\Worktrees\local-project-bridge
pnpm exec vitest run src/lib/projects/local-devices.test.ts `
  src/lib/projects/local-paths.test.ts src/lib/projects/project-source.test.ts `
  src/app/api/studio-projects/route.local.test.ts `
  src/lib/litt-intelligence/__tests__/workspace-transport-cas.test.ts
cd terminal-server
pnpm exec vitest run __tests__/local-workspace.test.ts `
  __tests__/device-identity.test.ts __tests__/pty-session-manager.test.ts
```

Browser acceptance (Clerk test users `CLERK_TEST_USER_A_EMAIL` /
`CLERK_TEST_USER_B_EMAIL`, `PLAYWRIGHT_BASE_URL=http://localhost:3100`):

```powershell
cd C:\LiTT\Worktrees\local-project-bridge
$env:PLAYWRIGHT_BASE_URL='http://localhost:3100'
pnpm exec playwright test tests/playwright/auth.setup.ts
pnpm exec playwright test tests/playwright/navigation-project-truth.spec.ts
pnpm exec playwright test tests/playwright/full-site-smoke.spec.ts
```

Manual bridge checklist (browser, User A):

1. `/projects` → Local project connect → pair device → select
   `C:\LiTT\staging-fixture\bridge-fixture` → register.
2. Project appears in My Projects with "Local folder" source label.
3. Open in Studio → file explorer lists fixture files (read, no grant).
4. Write/exec denied until grants enabled; enable "Allow file edits" →
   AI-proposed edit applies; verify bytes on disk.
5. Enable "Allow commands & preview" → terminal + preview start.
6. Revoke device in `/api/local-devices` UI → Studio file/exec calls fail
   immediately; re-pair restores.
7. Restart terminal server → workspace + grants persist (registry reload).
8. Repeat step 1 for `E:\VideoChat\videochat` read-only: files list, package.json
   readable, writes/exec denied, `git status` in CHATTERBOX X shows no LiTT
   changes.

## Step 7 — Isolation proof

After the run, confirm zero drift:

```powershell
cd E:\VideoChat\videochat; git status --porcelain   # must be empty/unchanged
git -C C:\LiTT\Canonical-2026 status --porcelain    # canonical untouched
# staging DB only: local_devices / studio_projects rows created under staging ref
```

## Owner approvals required before staging begins

1. **Supabase staging target** — approve creating/linking an isolated Supabase
   project (or local `supabase start`) and confirm it is NOT the production
   project ref.
2. **Clerk test instance** — approve using the Clerk development/test keys for
   `CLERK_TEST_USER_A/B` sign-in (shared Clerk prod keys must not be used).
3. **Second dev server** — approve running the worktree Next dev server on
   `:3100` alongside (or instead of) the canonical `:3001` stack; the
   one-dev-stack rule is respected by port separation, but the owner should
   confirm.
4. **CHATTERBOX X read-only access** — approve listing
   `E:\VideoChat\videochat` in `LITT_LOCAL_PROJECT_ROOTS` for read-only
   verification with all grants OFF.
5. **Fixture write tests** — approve `C:\LiTT\staging-fixture` as the only
   writable local root during staging.
6. **Merge/deploy** — NOT requested; branch stays unpushed. Any push, PR,
   merge, or production migration remains a separate explicit approval.


## Result — 2026-11-17

Executed against isolated stack (LocalBridge Supabase :56321, Next :3100, terminal :4299).
Playwright `playwright.local-bridge.config.ts` + `tests/playwright/local-bridge.spec.ts`: **10/10 passed (37.4s)** at commit `21052fe0c`.
Coverage: pair→discover→register(split grants)→My Projects→files+CAS write(fixture)→preview lifecycle→read-only denies(videochat)→AI consent→reconnect→cross-user isolation→revoke/re-pair.
Working tree clean at `b79e2fa5b`. See `.devin/WORKTREE-OWNERSHIP.md` for stack/env ownership.

