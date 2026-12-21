import { test as setup, expect } from "@playwright/test";
import { clerk, clerkSetup, setupClerkTestingToken } from "@clerk/testing/playwright";
import { createClerkClient } from "@clerk/backend";
import { randomBytes } from "crypto";
import path from "path";

/**
 * E2E auth setup — real Clerk DEVELOPMENT-instance sign-in via @clerk/testing.
 *
 * This file is an explicit unresolved gate, not a fabricated session:
 * - It only runs when the `e2e-auth-setup` project is enabled, which requires
 *   E2E_CLERK_AUTH=true (see playwright.e2e.config.ts).
 * - It performs a real sign-in: clerkSetup mints a testing token from the dev
 *   instance and clerk.signIn creates a genuine sign-in ticket via the Clerk
 *   Backend API (CLERK_SECRET_KEY, dev instance only).
 * - Required env (loaded by the runner, documented in e2e/env.e2e.example):
 *   NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY (pk_test_*), CLERK_SECRET_KEY (sk_test_*),
 *   CLERK_TEST_USER_E2E_EMAIL — a dedicated disposable user in the dev instance.
 * - Storage state is written ONLY to tests/playwright-e2e/.clerk/user-e2e.json.
 *   The existing tests/playwright/.clerk/user-*.json files are never touched.
 */

const DEPLOYMENT_URL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:3001";
const userEmail = process.env.CLERK_TEST_USER_E2E_EMAIL;
const configuredIsolationUserEmail = process.env.CLERK_TEST_USER_B_EMAIL?.trim();
const userAuthFile = path.join(__dirname, ".clerk", "user-e2e.json");
const userBAuthFile = path.join(__dirname, ".clerk", "user-e2e-b.json");

/**
 * Dedicated second dev-instance user for cross-account isolation tests.
 * In CI, CLERK_TEST_USER_B_EMAIL should reference the existing approved
 * dedicated test identity (the Clerk dev instance has a 100-user quota, so
 * creating a new user can hit `user_quota_exceeded`). A local fallback creates
 * a same-domain user only when CLERK_TEST_USER_B_EMAIL is not configured. It is
 * a DEV-instance user (sk_test_ only) and never touches production data. The
 * password is random and unused (sign-in is by Clerk testing ticket).
 */
function isolationUserEmail(): string {
  const base = userEmail ?? "";
  const at = base.lastIndexOf("@");
  const domain = at >= 0 ? base.slice(at + 1) : "example.com";
  return `e2e-isolation-b@${domain}`;
}

/**
 * The Clerk dev-instance API (testing-token mint, sign-in ticket) is an
 * external dependency and flakes on runner network hiccups. Retry ONLY
 * transient transport/5xx failures; auth/config errors still fail fast so a
 * broken setup can never masquerade as a pass.
 */
async function withClerkRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const transient = /failed to fetch|fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|\b5\d\d\b/i;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (!transient.test(msg) || attempt === 4) throw err;
      const backoff = 1000 * 2 ** (attempt - 1);
      console.warn(`[auth.setup] ${label} transient failure (attempt ${attempt}/4): ${msg}; retrying in ${backoff}ms`);
      await new Promise((r) => setTimeout(r, backoff));
    }
  }
  throw lastErr;
}

// @clerk/testing expects CLERK_PUBLISHABLE_KEY; the app uses the NEXT_PUBLIC_ name.
if (!process.env.CLERK_PUBLISHABLE_KEY && process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY) {
  process.env.CLERK_PUBLISHABLE_KEY = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
}

setup("clerk global setup (dev instance)", async () => {
  expect(
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ?? process.env.CLERK_PUBLISHABLE_KEY,
    "Clerk dev publishable key must be provided via e2e/env.e2e",
  ).toBeTruthy();
  expect(
    process.env.CLERK_SECRET_KEY,
    "Clerk dev secret key (sk_test_*) must be provided via e2e/env.e2e",
  ).toMatch(/^sk_test_/);
  await withClerkRetry("clerkSetup testing-token mint", () => clerkSetup());
});

setup("authenticate E2E user and save storage state", async ({ page, context }) => {
  expect(
    userEmail,
    "CLERK_TEST_USER_E2E_EMAIL must be set — a dedicated disposable user in the Clerk dev instance",
  ).toBeDefined();

  await withClerkRetry("setupClerkTestingToken", () => setupClerkTestingToken({ page }));
  await page.goto(DEPLOYMENT_URL, { waitUntil: "domcontentloaded", timeout: 90_000 });
  await page.waitForFunction(
    () => Boolean((window as Window & { Clerk?: { loaded?: boolean } }).Clerk?.loaded),
    undefined,
    { timeout: 30_000 },
  );
  await withClerkRetry("clerk.signIn", () => clerk.signIn({ page, emailAddress: userEmail! }));

  const clerkUserId = await page.evaluate(
    () => (window as Window & { Clerk?: { user?: { id?: string } | null } }).Clerk?.user?.id,
  );
  expect(clerkUserId, "Clerk client session should be active after sign-in").toBeTruthy();

  await context.storageState({ path: userAuthFile });
});

setup("create and authenticate isolation user B (dev instance)", async ({ page, context }) => {
  expect(
    process.env.CLERK_SECRET_KEY,
    "Clerk dev secret key (sk_test_*) must be provided via e2e/env.e2e",
  ).toMatch(/^sk_test_/);
  expect(userEmail, "CLERK_TEST_USER_E2E_EMAIL must be set for isolation tests").toBeDefined();
  const emailB = configuredIsolationUserEmail || isolationUserEmail();
  expect(
    emailB.toLowerCase(),
    "isolation user B must have a different email from primary test user A",
  ).not.toBe(userEmail!.toLowerCase());
  const clerkClient = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });

  const existing = await withClerkRetry("clerk users.getUserList (isolation B)", () =>
    clerkClient.users.getUserList({ emailAddress: [emailB], limit: 1 }),
  );
  let userB = existing.data?.[0];
  if (!userB) {
    if (configuredIsolationUserEmail) {
      throw new Error(
        `CLERK_TEST_USER_B_EMAIL (${emailB}) does not reference an existing Clerk dev user; create/provision the dedicated test identity in the dev instance instead of relying on the 100-user quota`,
      );
    }
    const password = `E2e!${randomBytes(18).toString("base64url")}9aA`;
    userB = await withClerkRetry("clerk users.createUser (isolation B)", () =>
      clerkClient.users.createUser({
        emailAddress: [emailB],
        password,
        skipPasswordChecks: true,
        firstName: "E2E",
        lastName: "Isolation B",
      }),
    );
  }
  expect(userB?.id, "second Clerk dev user must exist for isolation tests").toBeTruthy();

  await withClerkRetry("setupClerkTestingToken (isolation B)", () =>
    setupClerkTestingToken({ page }),
  );
  await page.goto(DEPLOYMENT_URL, { waitUntil: "domcontentloaded", timeout: 90_000 });
  await page.waitForFunction(
    () => Boolean((window as Window & { Clerk?: { loaded?: boolean } }).Clerk?.loaded),
    undefined,
    { timeout: 30_000 },
  );
  await withClerkRetry("clerk.signIn (isolation B)", () =>
    clerk.signIn({ page, emailAddress: emailB }),
  );
  const clerkUserIdB = await page.evaluate(
    () => (window as Window & { Clerk?: { user?: { id?: string } | null } }).Clerk?.user?.id,
  );
  expect(clerkUserIdB, "isolation user B Clerk session should be active").toBeTruthy();
  expect(
    clerkUserIdB,
    "isolation user B sign-in must match the dedicated Clerk user B",
  ).toBe(userB.id);
  const existingA = await withClerkRetry("clerk users.getUserList (user A)", () =>
    clerkClient.users.getUserList({ emailAddress: [userEmail!], limit: 1 }),
  );
  expect(
    clerkUserIdB,
    "isolation user B must be a different Clerk user from user A",
  ).not.toBe(existingA.data?.[0]?.id);
  await context.storageState({ path: userBAuthFile });
});
