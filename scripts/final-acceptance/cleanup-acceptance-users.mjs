/**
 * Delete disposable Clerk TEST-instance users created by the acceptance
 * harness — nothing else.
 *
 * Clerk development instances cap at 100 users; each acceptance iteration
 * permanently creates one (create-fresh-user.mjs), so a handful of
 * acceptance runs exhausts the instance and every following run fails at
 * user creation (HTTP 403 user_quota_exceeded — observed on staging
 * acceptance 42446254903).
 *
 * SAFETY CONTRACT — what this script may delete:
 *   ONLY users where public_metadata.littAcceptance === true. That flag
 *   is stamped by create-fresh-user.mjs and provision-golden-project.mjs;
 *   it is the single documented marker of a disposable acceptance
 *   identity. Every other user — owner test accounts, CLERK_TEST_USER_A/B,
 *   other agents' e2e identities, beta users — is left alone no matter
 *   how stale they look.
 *
 * Usage:
 *   CLERK_SECRET_KEY=sk_test_... node cleanup-acceptance-users.mjs [--dry]
 *   --dry   list what would be deleted; delete nothing.
 */

import { pathToFileURL } from "node:url";

const CLERK_API = "https://api.clerk.com/v1";

/** The ONLY deletion predicate. Exported for tests — never widen it to
 *  heuristics (email patterns, age, inactivity). The tag is the contract. */
export function isDisposableAcceptanceUser(user) {
  return user?.public_metadata?.littAcceptance === true;
}

export async function listAllUsers(secretKey, fetchFn = fetch) {
  const headers = {
    Authorization: `Bearer ${secretKey}`,
    "User-Agent": "LiTT-acceptance-cleanup/1.0",
  };
  const users = [];
  let offset = 0;
  for (;;) {
    const resp = await fetchFn(`${CLERK_API}/users?limit=100&offset=${offset}`, { headers });
    if (!resp.ok) {
      throw new Error(`Clerk user list failed: HTTP ${resp.status} ${(await resp.text()).slice(0, 200)}`);
    }
    const page = await resp.json();
    if (!Array.isArray(page) || page.length === 0) break;
    users.push(...page);
    offset += page.length;
    if (page.length < 100) break;
  }
  return { users, headers };
}


/** Creation time (ms epoch) of a Clerk user, or null if unknown.
 *  Prefers the harness-stamped public_metadata.createdAt, falls
 *  back to Clerk's own created_at. */
export function acceptanceUserCreatedAtMs(user) {
  const stamped = Date.parse(user?.public_metadata?.createdAt ?? "");
  if (Number.isFinite(stamped)) return stamped;
  return typeof user?.created_at === "number" ? user.created_at : null;
}

/**
 * Delete ONLY tagged disposable acceptance users (the predicate
 * above — never widened). Shared by this CLI and by
 * create-fresh-user.mjs quota self-heal. Returns counts; per-user
 * delete failures are collected, never swallowed.
 *
 * opts.minAgeMs > 0 additionally protects tagged users younger
 * than that (and users whose age is unknown): automatic quota
 * self-heal must never delete a user a concurrent acceptance run
 * just created and has not signed in as yet. The CLI keeps the
 * historical delete-all-tagged behavior (minAgeMs 0) because the
 * staging workflow runs it as explicit pre/post cleanup.
 */
export async function deleteDisposableAcceptanceUsers(secretKey, fetchFn = fetch, opts = {}) {
  const minAgeMs = opts.minAgeMs ?? 0;
  const nowMs = opts.nowMs ?? Date.now();
  const { users, headers } = await listAllUsers(secretKey, fetchFn);
  const tagged = users.filter(isDisposableAcceptanceUser);
  const disposable = minAgeMs > 0
    ? tagged.filter((u) => {
        const createdAtMs = acceptanceUserCreatedAtMs(u);
        return createdAtMs !== null && nowMs - createdAtMs >= minAgeMs;
      })
    : tagged;
  let deleted = 0;
  const failures = [];
  for (const u of disposable) {
    const resp = await fetchFn(`${CLERK_API}/users/${u.id}`, { method: "DELETE", headers });
    if (!resp.ok) {
      failures.push({ id: u.id, status: resp.status, body: (await resp.text()).slice(0, 200) });
      continue;
    }
    deleted += 1;
  }
  return { total: users.length, disposable: disposable.length, protectedRecent: tagged.length - disposable.length, deleted, failures };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const secretKey = process.env.CLERK_SECRET_KEY;
  if (!secretKey) throw new Error("CLERK_SECRET_KEY is required");
  const DRY = process.argv.includes("--dry");
  const { users, headers } = await listAllUsers(secretKey);
  const disposable = users.filter(isDisposableAcceptanceUser);
  console.log(`${users.length} user(s) total; ${disposable.length} tagged disposable acceptance user(s)`);
  let deleted = 0;
  for (const u of disposable) {
    const emails = (u.email_addresses ?? []).map((e) => e.email_address).join(",");
    if (DRY) {
      console.log(`[dry] would delete ${u.id} (${emails})`);
      continue;
    }
    const resp = await fetch(`${CLERK_API}/users/${u.id}`, { method: "DELETE", headers });
    if (!resp.ok) {
      console.error(`delete ${u.id}: HTTP ${resp.status} ${(await resp.text()).slice(0, 200)}`);
      continue;
    }
    deleted += 1;
    console.log(`deleted ${u.id} (${emails})`);
  }
  console.log(DRY ? `[dry] ${disposable.length} deletion(s) previewed` : `${deleted} disposable acceptance user(s) deleted`);
  if (!DRY && deleted < disposable.length) process.exitCode = 1;
}
