import { test, expect } from "@playwright/test";
import path from "path";
import { existsSync } from "fs";

/**
 * Owner/customer permission isolation — TERMINAL_OWNER_CLERK_IDS.
 *
 * The only place this codebase actually distinguishes an "owner" Clerk
 * identity from a customer is the terminalRuntime feature-flag gate in
 * /api/terminal/token (see src/lib/terminal-owner.ts, src/config/feature-flags.ts).
 * That route also has a `trustedLocalRoute` bypass for any authenticated
 * loopback request with no proxy headers — which, hit directly from
 * localhost as this harness normally does, bypasses the gate for EVERY
 * identity regardless of owner status. To actually exercise the owner
 * allowlist, these requests carry a synthetic x-forwarded-for header so
 * isUntrustedLocalRequest() is true and the gate falls through to the real
 * isTerminalOwnerUser() check.
 */

const authDir = path.join(__dirname, "..", "tests", "playwright", ".clerk");
const ownerFile = path.join(authDir, "user-owner.json");
const customerFile = path.join(authDir, "user-a.json");

const filesExist = existsSync(ownerFile) && existsSync(customerFile);

const UNTRUST_HEADERS = { "x-forwarded-for": "203.0.113.5" };

test.describe("owner/customer terminal-gate isolation", () => {
  test.skip(!filesExist, "owner/customer Clerk fixtures not present — run auth-setup first");

  test("customer identity is denied the owner-only terminalRuntime bypass when not locally trusted", async ({ browser }) => {
    const context = await browser.newContext({ storageState: customerFile });
    const request = context.request;
    const res = await request.get("/api/terminal/token", { headers: UNTRUST_HEADERS });
    expect(res.status(), "token route should answer 200 with a coded refusal, not an HTTP error").toBe(200);
    const body = await res.json();
    expect(body.code, "customer (non-owner, non-local-trusted) must be refused").toBe("TERMINAL_DISABLED");
    expect(body.terminalAvailable).toBe(false);
    await context.close();
  });

  test("owner identity bypasses the terminalRuntime flag even when not locally trusted", async ({ browser }) => {
    const context = await browser.newContext({ storageState: ownerFile });
    const request = context.request;
    const res = await request.get("/api/terminal/token", { headers: UNTRUST_HEADERS });
    const body = await res.json();
    expect(body.code, `owner must bypass the flag, got: ${JSON.stringify(body)}`).not.toBe("TERMINAL_DISABLED");
    await context.close();
  });

  test("customer identity is NOT granted owner privileges via the allowlist", async ({ browser }) => {
    const context = await browser.newContext({ storageState: customerFile });
    const request = context.request;
    const res = await request.get("/api/terminal/token", { headers: UNTRUST_HEADERS });
    const body = await res.json();
    // Negative assertion: customer must never reach the owner-only bypass
    // path by virtue of being in the allowlist (it must not be).
    expect(body.code).toBe("TERMINAL_DISABLED");
  });
});
