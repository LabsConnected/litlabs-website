import { describe, it, expect } from "vitest";

import {
  isDisposableAcceptanceUser,
  deleteDisposableAcceptanceUsers,
} from "../scripts/final-acceptance/cleanup-acceptance-users.mjs";
import {
  createFreshUser,
  isUserQuotaExceeded,
  FreshUserCreateError,
} from "../scripts/final-acceptance/create-fresh-user.mjs";

/**
 * The Clerk TEST instance caps at 100 users; the staging acceptance
 * workflow permanently consumes ~10 per run. The cleanup script's
 * deletion predicate is the safety contract: ONLY users tagged
 * public_metadata.littAcceptance === true (stamped by
 * create-fresh-user.mjs) may be deleted — every other user is
 * hands-off, however disposable they look.
 */
describe("isDisposableAcceptanceUser", () => {
  it("selects only users carrying the littAcceptance tag", () => {
    expect(
      isDisposableAcceptanceUser({
        id: "user_1",
        public_metadata: { littAcceptance: true },
      }),
    ).toBe(true);
  });

  it.each([
    ["missing metadata", { id: "user_2" }],
    ["empty metadata", { id: "user_3", public_metadata: {} }],
    ["tag false", { id: "user_4", public_metadata: { littAcceptance: false } }],
    ["tag truthy non-boolean", { id: "user_5", public_metadata: { littAcceptance: "yes" } }],
    [
      "owner-style acceptance email, untagged",
      {
        id: "user_6",
        public_metadata: {},
        email_addresses: [{ email_address: "litt-acceptance-1@litlabs.net" }],
      },
    ],
    [
      "real test user",
      {
        id: "user_7",
        public_metadata: {},
        email_addresses: [{ email_address: "beta_stg+clerk_test@litlabs.net" }],
      },
    ],
  ])("never deletes %s", (_label, user) => {
    expect(isDisposableAcceptanceUser(user)).toBe(false);
  });
});

/**
 * Quota self-heal (2027-01-02 strict Golden on 21213dc1): the Clerk
 * TEST instance sat at exactly 100 users, attempts 11-20 failed at
 * fresh-user creation, and the wrapper discarded the Clerk 403
 * user_quota_exceeded body. createFreshUser must preserve the full
 * structured error, and ONLY on that exact quota error with a test
 * key delete tagged disposable users and retry exactly once.
 */
const QUOTA_BODY = JSON.stringify({
  errors: [{ code: "user_quota_exceeded", message: "User quota exceeded" }],
});

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    json: async () => body,
  } as any;
}

describe("createFreshUser quota self-heal", () => {
  it("on 403 user_quota_exceeded (test key) deletes ONLY tagged users and retries once", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    let creates = 0;
    const fetchFn = async (url: string, opts: any = {}) => {
      const method = opts.method ?? "GET";
      calls.push({ url, method });
      if (method === "POST") {
        creates += 1;
        return creates === 1
          ? jsonResponse(403, QUOTA_BODY)
          : jsonResponse(200, { id: "user_fresh123" });
      }
      if (method === "GET") {
        return jsonResponse(200, [
          { id: "user_tagged1", public_metadata: { littAcceptance: true, createdAt: "2026-12-01T00:00:00Z" } },
          { id: "user_owner", public_metadata: {} },
          { id: "user_qa", public_metadata: { littAcceptance: false } },
          { id: "user_tagged2", public_metadata: { littAcceptance: true, createdAt: "2026-12-01T00:00:00Z" } },
        ]);
      }
      return jsonResponse(200, {});
    };
    const logs: string[] = [];
    const result = await createFreshUser({
      secretKey: "sk_test_dummy",
      fetchFn: fetchFn as any,
      log: (line: string) => logs.push(line),
    });
    expect(result.id).toBe("user_fresh123");
    expect(creates).toBe(2); // first attempt + exactly one retry
    const deletes = calls.filter((c) => c.method === "DELETE").map((c) => c.url);
    expect(deletes).toEqual([
      "https://api.clerk.com/v1/users/user_tagged1",
      "https://api.clerk.com/v1/users/user_tagged2",
    ]); // untagged owner/QA users never deleted
    // Structured stderr preserves the quota error + cleanup counts.
    const events = logs.map((l) => JSON.parse(l));
    expect(events[0].event).toBe("create_fresh_user_failed");
    expect(events[0].status).toBe(403);
    expect(events[0].body).toContain("user_quota_exceeded");
    expect(events[1]).toMatchObject({
      event: "create_fresh_user_quota_cleanup",
      total: 4,
      disposable: 2,
      deleted: 2,
      failures: 0,
    });
  });

  it("non-quota error: preserved in full, no deletion, no retry", async () => {
    const calls: string[] = [];
    const fetchFn = async (_url: string, opts: any = {}) => {
      calls.push(opts.method ?? "GET");
      return jsonResponse(422, '{"errors":[{"code":"form_identifier_exists"}]}');
    };
    const logs: string[] = [];
    await expect(
      createFreshUser({
        secretKey: "sk_test_dummy",
        fetchFn: fetchFn as any,
        log: (line: string) => logs.push(line),
      }),
    ).rejects.toThrow(/HTTP 422.*form_identifier_exists/);
    expect(calls).toEqual(["POST"]); // no list, no delete, no retry
    const event = JSON.parse(logs[0]);
    expect(event).toMatchObject({ event: "create_fresh_user_failed", status: 422 });
    expect(event.body).toContain("form_identifier_exists");
  });

  it("quota error with a LIVE key never deletes and never retries", async () => {
    const calls: string[] = [];
    const fetchFn = async (_url: string, opts: any = {}) => {
      calls.push(opts.method ?? "GET");
      return jsonResponse(403, QUOTA_BODY);
    };
    await expect(
      createFreshUser({
        secretKey: "sk_live_dummy",
        fetchFn: fetchFn as any,
        log: () => {},
      }),
    ).rejects.toThrow(/user_quota_exceeded/);
    expect(calls).toEqual(["POST"]);
  });

  it("failed retry throws with first quota error, cleanup counts, and retry body", async () => {
    let creates = 0;
    const fetchFn = async (_url: string, opts: any = {}) => {
      const method = opts.method ?? "GET";
      if (method === "POST") {
        creates += 1;
        return jsonResponse(403, QUOTA_BODY);
      }
      if (method === "GET") {
        return jsonResponse(200, [
          { id: "user_tagged1", public_metadata: { littAcceptance: true, createdAt: "2026-12-01T00:00:00Z" } },
          { id: "user_owner", public_metadata: {} },
        ]);
      }
      return jsonResponse(200, {});
    };
    const logs: string[] = [];
    await expect(
      createFreshUser({
        secretKey: "sk_test_dummy",
        fetchFn: fetchFn as any,
        log: (line: string) => logs.push(line),
      }),
    ).rejects.toThrow(/after quota cleanup \(deleted 1\/1[\s\S]*first HTTP 403[\s\S]*user_quota_exceeded/);
    expect(creates).toBe(2); // never a second retry
    const last = JSON.parse(logs[logs.length - 1]);
    expect(last.event).toBe("create_fresh_user_failed_after_quota_cleanup");
    expect(last.firstStatus).toBe(403);
    expect(last.cleanupDeleted).toBe(1);
  });

  it("isUserQuotaExceeded matches only the exact 403 quota rejection", () => {
    expect(isUserQuotaExceeded(new FreshUserCreateError("x", { status: 403, body: QUOTA_BODY }))).toBe(true);
    expect(isUserQuotaExceeded(new FreshUserCreateError("x", { status: 403, body: "forbidden" }))).toBe(false);
    expect(isUserQuotaExceeded(new FreshUserCreateError("x", { status: 429, body: QUOTA_BODY }))).toBe(false);
    expect(isUserQuotaExceeded(new Error(QUOTA_BODY))).toBe(false);
  });
});

describe("deleteDisposableAcceptanceUsers", () => {
  it("collects per-user delete failures instead of swallowing them", async () => {
    const fetchFn = async (url: string, opts: any = {}) => {
      const method = opts.method ?? "GET";
      if (method === "GET") {
        return jsonResponse(200, [
          { id: "user_tagged1", public_metadata: { littAcceptance: true } },
          { id: "user_tagged2", public_metadata: { littAcceptance: true } },
          { id: "user_owner", public_metadata: {} },
        ]);
      }
      return url.endsWith("user_tagged2")
        ? jsonResponse(500, "boom")
        : jsonResponse(200, {});
    };
    const result = await deleteDisposableAcceptanceUsers("sk_test_dummy", fetchFn as any);
    expect(result).toMatchObject({ total: 3, disposable: 2, deleted: 1 });
    expect(result.failures).toEqual([{ id: "user_tagged2", status: 500, body: "boom" }]);
  });
});

describe("quota self-heal concurrency + error-preservation guards", () => {
  it("never deletes a just-created tagged user (concurrent run protection)", async () => {
    let creates = 0;
    const deletes: string[] = [];
    const fetchFn = async (url: string, opts: any = {}) => {
      const method = opts.method ?? "GET";
      if (method === "POST") {
        creates += 1;
        return creates === 1
          ? jsonResponse(403, QUOTA_BODY)
          : jsonResponse(200, { id: "user_fresh456" });
      }
      if (method === "GET") {
        return jsonResponse(200, [
          // Created seconds ago by a concurrent run: protected.
          { id: "user_recent", public_metadata: { littAcceptance: true, createdAt: new Date().toISOString() } },
          // Age unknown: protected in age-guarded mode.
          { id: "user_unknown_age", public_metadata: { littAcceptance: true } },
          { id: "user_old", public_metadata: { littAcceptance: true, createdAt: "2026-12-01T00:00:00Z" } },
        ]);
      }
      deletes.push(url);
      return jsonResponse(200, {});
    };
    const logs: string[] = [];
    const result = await createFreshUser({
      secretKey: "sk_test_dummy",
      fetchFn: fetchFn as any,
      log: (line: string) => logs.push(line),
    });
    expect(result.id).toBe("user_fresh456");
    expect(deletes).toEqual(["https://api.clerk.com/v1/users/user_old"]);
    const cleanup = logs.map((l) => JSON.parse(l)).find((e) => e.event === "create_fresh_user_quota_cleanup");
    expect(cleanup).toMatchObject({ disposable: 1, deleted: 1, protectedRecent: 2 });
  });

  it("CLI main catches failures so structured JSON is the final stderr line", async () => {
    const { readFileSync } = await import("fs");
    const path = await import("path");
    const script = readFileSync(
      path.resolve(__dirname, "../scripts/final-acceptance/create-fresh-user.mjs"),
      "utf-8",
    );
    // No uncaught top-level await: Node would append a multiline
    // report ending in "Node.js v…" and a last-line wrapper would
    // lose the Clerk error again (2027-01-02 attempts 11-20).
    expect(script).toContain("create_fresh_user_fatal");
    expect(script).toContain("process.exit(1)");
    expect(script).not.toContain("const { id, email } = await createFreshUser(");
  });
});
