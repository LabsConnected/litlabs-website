# Qualification evidence — isolated Studio E2E suite expansion, PR #1204 (Claude, 2026-12-04)

Relay note, not a competing registry — same convention as the PR #1196
evidence file. For whoever reconciles `qualification/requirements.json`
next (Codex's lane is actively evolving the registry schema in
`C:\LiTT\Worktrees\codex-qualification-system-20261203` as of this writing —
deliberately not adding entries there to avoid colliding with in-progress
schema work; this is a standalone record instead).

PR under qualification: https://github.com/LabsConnected/litlabs-website/pull/1204
(draft, branch `claude/studio-e2e-expansion-20261204`)

## Scope

Tranche 1 of the master-qualification-system Studio E2E suite (owner-
authorized qualification engineering). Ports the isolated E2E harness
(fixtures/auth/SQL lockdown/Playwright config) from the long-diverged
`ci/studio-e2e-isolated` branch (1,210 commits behind main) onto current
main — rewritten against main's actual schema, not merged wholesale, since
that branch has substantial unreviewed divergence in core product files.
Adds a deterministic, double-gated LLM mock (`LITT_E2E_MOCK_LLM` + `CI`) so
conversational-generation specs run with no real AI credential. New spec
covers: plain chat generation + reload persistence, server-side duplicate-
clientRequestId idempotency, exactly-once credit debit, mid-stream
cancellation (settles cancelled/failed, never completed; credit released).

**Explicit distinction (as required):** this is MOCKED-AI acceptance of the
conversational chat lane's billing/persistence/cancellation logic — real
server code, fake model response. It is NOT real-provider-backed generation
acceptance, and is not claimed as such. Real-provider acceptance remains a
separate, not-yet-built tranche.

## Security review + fix (before any run)

Automated review flagged that replacing the workflow's old hardcoded
single-branch dispatch guard with an arbitrary `candidate_sha` checkout was
a CI/CD trust-boundary regression. Fixed in two rounds: first to "reachable
from any branch in the repo" (still flagged as too broad), then tightened
to an explicit, short, reviewed branch allowlist (`main`,
`ci/studio-e2e-isolated`, this tranche's own branch) checked via
`git merge-base --is-ancestor` before any checkout of untrusted code or any
secret reference. Owner-reviewed and confirmed.

## Environment policy change (owner-approved and executed)

The `e2e` GitHub Environment's branch-protection policy allowlisted only
`ci/studio-e2e-isolated`, independently rejecting any other branch
regardless of the in-workflow check. Per explicit owner approval (exact
change presented and confirmed before execution): added
`claude/studio-e2e-expansion-20261204` as a second, exact-name branch
policy entry via `POST /repos/.../environments/e2e/deployment-branch-policies`
— additive only, no wildcard, `ci/studio-e2e-isolated` preserved, required-
reviewer rule untouched. Confirmed via `GET` after the change: both entries
present. `prevent_self_review` (currently `false`) and `can_admins_bypass`
(already `false`) were reviewed but left as-is — the environment's only
reviewer is also the triggering identity, so enabling `prevent_self_review`
with a single reviewer would deadlock approval entirely rather than secure
it. Recorded here as an accepted temporary limitation of the single-
reviewer configuration, per explicit owner instruction, not a gap I filled
unilaterally.
**TODO when no longer needed:** remove the `claude/studio-e2e-expansion-20261204`
branch-policy entry once this tranche's work lands or the branch is
retired — `DELETE /repos/.../environments/e2e/deployment-branch-policies/{id}`
(policy id `69550805` as of this writing).

## Run #23 — FAIL, root-caused and fixed

`studio-e2e-isolated` run #23 (`47412219794`, SHA `f0fa8616e`) failed in
1m50s at "Apply E2E RPC lockdown": `Error response from daemon: No such
container: supabase_db_LiTTreeLabStudio_E2E`. `supabase start` itself had
already succeeded by that point (confirmed from the full job log) — the
failure was a container-naming assumption, not a Supabase startup failure.

**Root cause (confirmed by local reproduction with Docker + Supabase CLI
on this machine, not guessed):** the hardcoded container name
`supabase_db_LiTTreeLabStudio_E2E` and DB port 55322 in the ported
infrastructure were carried over from the `ci/studio-e2e-isolated` branch's
OWN `supabase/config.toml` (`project_id = "LiTTreeLabStudio_E2E"`). Current
main's `supabase/config.toml` has `project_id = "LiTTreeLabStudio_Prod"` and
the standard local-dev DB port 54322 — a config file I had not actually
diffed/verified before porting the dependent SQL-apply steps.

**Fix:** connect directly to the config.toml-declared DB port (54322) over
TCP with the Supabase CLI's own documented local-only default superuser
password, instead of `docker exec <assumed-container-name>` — correct
regardless of this repo's `project_id` now or in the future. Added
`postgresql-client` to the runner's apt-get install step.

**New permanent safeguard added** (addresses "confirm the Postgres endpoint
belongs exclusively to the disposable E2E environment" / "confirm no
production or persistent staging database is targeted"): a verification
step runs immediately after `supabase start`, before any `e2e/db/*.sql`
executes, checking (a) the container publishing port 54322 carries the
Supabase CLI's own `com.supabase.cli.workdir` label matching this exact
job's checkout path (`$GITHUB_WORKSPACE`) — proving it is this job's own
just-created container, not something reused or discovered — and (b)
`auth.users` has zero rows, i.e. is actually fresh. Either check failing
aborts before any lockdown/grant SQL runs. This is in addition to the
loopback-only host (127.0.0.1, structurally incapable of reaching a remote
staging/production database) and the pre-existing self-verifying `DO`
blocks inside the SQL files themselves.

**Local validation performed for real** (Docker Desktop + Supabase CLI on
this machine — not simulated, not assumed):
- `supabase start -x studio,mailpit,imgproxy,edge-runtime,vector,logflare,supavisor`
  succeeded; `docker inspect` confirmed the real container
  `supabase_db_LiTTreeLabStudio_Prod`, port 54322, labeled
  `com.supabase.cli.workdir` = this worktree's path.
- Confirmed fresh before touching it: `auth.users` = 0, `studio_projects` = 0.
- Applying `e2e/db/rpc-exec-lockdown.sql` as originally ported FAILED for a
  SEPARATE real reason this same local pass caught: `settle_bits`'s actual
  signature carries a trailing `boolean` (`p_allow_past_expiry`) the ported
  assumption lacked, and `action_runtime_create_run` has a second overload
  (trailing `p_idempotency_key text`) that was never targeted at all — it
  would have stayed exposed to anon/authenticated even after a signature-
  only fix, since Postgres treats each overload as an independent
  privilege-bearing object. Fixed both; re-applied against the live local
  stack — clean apply, the file's own self-verification `DO` block passed,
  and the independent exposed-function-count query returned 0.
- `e2e/db/api-table-grants.sql` applied clean against the real current
  schema, no corrections needed.
- Local stack stopped cleanly afterward (`supabase stop`) — no leftover
  containers.

**Outcome:** fix committed (`14f69874b`) and pushed. Re-dispatched run
(`47416898951`, SHA `14f69874bcbd36d9000f2c19c102d4143699f470`) — status at
time of writing: pending owner approval on the `e2e` environment gate, then
monitored to completion; full result to follow in this file once known.

## Qualification status (interim, until the re-dispatched run completes)

- `studio-e2e-isolated` run #23: **FAIL** — root cause: container-naming
  assumption ported from a diverged branch's own differently-configured
  Supabase project, not caught because the SQL-apply steps were never
  locally validated against this repo's actual `supabase/config.toml`
  before the first dispatch. Fixed and re-dispatched; not yet closed.
- No production or persistent staging database was ever reachable or
  targeted at any point in this failure — the loopback-only host, the
  now-explicit workdir/freshness verification, and the SQL files' own
  self-checks all independently confirm this.
