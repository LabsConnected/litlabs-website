/**
 * Create a disposable Clerk user for a production acceptance run.
 *
 * The user is intentionally created by the CI job immediately before the
 * browser journey. No password, email delivery, or existing QA identity is
 * involved; the sign-in token endpoint authenticates this exact new user.
 *
 * Quota self-heal (2027-01-02 strict Golden on 21213dc1): the Clerk
 * TEST instance caps at 100 users. Attempts 1-10 created fresh users,
 * attempt 10's browser disconnected, and attempts 11-20 all failed at
 * user creation because the instance sat at exactly 100 users — the
 * PC runner never ran cleanup-acceptance-users.mjs, and the external
 * wrapper discarded all but the last stderr line, so the Clerk 403
 * user_quota_exceeded body never reached the attempt evidence.
 *
 * Fix, deliberately narrow:
 *   - Every failure is written to stderr as one structured JSON line
 *     (event/status/body) before throwing, so no wrapper that keeps
 *     stderr can lose the Clerk error again. stdout stays the bare
 *     user id on success and nothing on failure.
 *   - ONLY on HTTP 403 user_quota_exceeded AND ONLY with a test key
 *     (sk_test_): delete tagged disposable acceptance users via the
 *     shared predicate in cleanup-acceptance-users.mjs
 *     (public_metadata.littAcceptance === true — never widened,
 *     untagged/owner/QA users are never touched), then retry the
 *     create exactly ONCE. A live key never triggers deletion.
 *   - Any other error, or a failed retry, throws with the full
 *     preserved Clerk status/body (plus the first quota error and
 *     cleanup counts when self-heal ran). Nothing is retried twice,
 *     nothing is swallowed.
 */
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { deleteDisposableAcceptanceUsers } from "./cleanup-acceptance-users.mjs";

const CLERK_API = "https://api.clerk.com/v1";

export class FreshUserCreateError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number | null, body?: string }} [opts]
   */
  constructor(message, { status = null, body = "" } = {}) {
    super(message);
    this.name = "FreshUserCreateError";
    this.status = status;
    this.body = body;
  }
}

/** True only for Clerk's dev-instance user-cap rejection.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isUserQuotaExceeded(err) {
  return (
    err instanceof FreshUserCreateError &&
    err.status === 403 &&
    typeof err.body === "string" &&
    err.body.includes("user_quota_exceeded")
  );
}

async function attemptCreate(secretKey, fetchFn) {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const email = `litt-acceptance-${stamp}@litlabs.net`;
  const response = await fetchFn(`${CLERK_API}/users`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      email_address: [email],
      email_address_identification_status: ["reserved"],
      first_name: "LiTT",
      last_name: "Acceptance",
      public_metadata: { littAcceptance: true, createdAt: new Date().toISOString() },
      skip_password_requirement: true,
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new FreshUserCreateError(
      `Clerk fresh-user creation failed: HTTP ${response.status} ${body.slice(0, 500)}`,
      { status: response.status, body: body.slice(0, 500) },
    );
  }

  const user = await response.json();
  if (typeof user?.id !== "string" || !/^user_[A-Za-z0-9]+$/.test(user.id)) {
    throw new FreshUserCreateError(
      "Clerk fresh-user creation returned no valid user id",
      { status: response.status, body: JSON.stringify(user).slice(0, 500) },
    );
  }
  return { id: user.id, email };
}

/**
 * Create one fresh disposable user, self-healing the TEST-instance
 * quota exactly once as documented above. `log` receives structured
 * stderr lines (never stdout — stdout is the bare user id contract).
 * @param {{ secretKey?: string, fetchFn?: typeof fetch,
 *           log?: (line: string) => void }} [opts]
 * @returns {Promise<{ id: string, email: string }>}
 */
export async function createFreshUser({
  secretKey,
  fetchFn = fetch,
  log = (line) => { process.stderr.write(`${line}\n`); },
} = {}) {
  if (!secretKey) throw new Error("CLERK_SECRET_KEY is required");
  try {
    return await attemptCreate(secretKey, fetchFn);
  } catch (err) {
    const structured = {
      event: "create_fresh_user_failed",
      status: err instanceof FreshUserCreateError ? err.status : null,
      body: err instanceof FreshUserCreateError ? err.body : String(err?.message ?? err),
    };
    const canSelfHeal =
      isUserQuotaExceeded(err) && secretKey.startsWith("sk_test_");
    if (!canSelfHeal) {
      log(JSON.stringify(structured));
      throw err;
    }
    log(JSON.stringify({ ...structured, selfHeal: "deleting_tagged_disposable_users" }));
    // Age guard: never delete a tagged user a concurrent run may
    // have just created (30 min >> one attempt's lifetime).
    const cleanup = await deleteDisposableAcceptanceUsers(secretKey, fetchFn, {
      minAgeMs: 30 * 60_000,
    });
    log(JSON.stringify({
      event: "create_fresh_user_quota_cleanup",
      total: cleanup.total,
      disposable: cleanup.disposable,
      deleted: cleanup.deleted,
      failures: cleanup.failures.length,
      protectedRecent: cleanup.protectedRecent ?? 0,
    }));
    try {
      // Exactly one retry, with a fresh stamp/email.
      return await attemptCreate(secretKey, fetchFn);
    } catch (retryErr) {
      log(JSON.stringify({
        event: "create_fresh_user_failed_after_quota_cleanup",
        status: retryErr instanceof FreshUserCreateError ? retryErr.status : null,
        body: retryErr instanceof FreshUserCreateError
          ? retryErr.body
          : String(retryErr?.message ?? retryErr),
        firstStatus: err.status,
        firstBody: err.body,
        cleanupDeleted: cleanup.deleted,
        cleanupFailures: cleanup.failures.length,
      }));
      throw new FreshUserCreateError(
        `Clerk fresh-user creation failed after quota cleanup ` +
          `(deleted ${cleanup.deleted}/${cleanup.disposable} tagged disposable users): ` +
          `first HTTP ${err.status} ${err.body}; retry: ${retryErr.message}`,
        {
          status: retryErr instanceof FreshUserCreateError ? retryErr.status : null,
          body: retryErr instanceof FreshUserCreateError ? retryErr.body : "",
        },
      );
    }
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  let created;
  try {
    created = await createFreshUser({
      secretKey: process.env.CLERK_SECRET_KEY,
    });
  } catch (err) {
    // Caught on purpose: an uncaught top-level rejection makes Node
    // append a multiline report ending in "Node.js v…" — exactly
    // the last-line-only capture that hid the Clerk quota error on
    // 2027-01-02. The structured JSON must be the FINAL stderr
    // line so even a last-line wrapper preserves status/body.
    process.stderr.write(`${JSON.stringify({
      event: "create_fresh_user_fatal",
      status: err instanceof FreshUserCreateError ? err.status : null,
      body: err instanceof FreshUserCreateError ? err.body : "",
      message: err instanceof Error ? err.message : String(err),
    })}\n`);
    process.exit(1);
  }
  const { id, email } = created;
  // Also publish the generated address as a step output when running
  // under GitHub Actions, so the checkout script can fill Stripe's email
  // field with the SAME address this user was created with. stdout stays
  // the bare user id — the workflow's existing capture is unchanged.
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `email=${email}\n`);
  }
  // stdout is consumed by the workflow output and contains no credentials.
  process.stdout.write(id);
}
