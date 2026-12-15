/**
 * GET /api/business/leads — the Studio Leads inbox endpoint.
 *
 * Proves the endpoint's side of tenant isolation: the owner comes from
 * the authenticated session (never from a query param), an
 * unauthenticated request is refused, and one owner's inbox response
 * contains none of another owner's leads. The data-layer half of the
 * isolation proof lives in lead-inbox.test.ts (real listLeadsInbox
 * against a PostgREST-honouring stub).
 *
 * Run: npx vitest run src/app/api/business/leads/route.test.ts
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const session = vi.hoisted(() => ({ userId: "owner_a" as string | null }));

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(async () => ({ userId: session.userId })),
}));

vi.mock("@/lib/rate-limiter", () => ({
  withRateLimit: (handler: unknown) => handler,
}));

const TENANT_LEADS = [
  { id: "lead_a1", owner_id: "owner_a", name: "Ann" },
  { id: "lead_b1", owner_id: "owner_b", name: "Bob" },
];

vi.mock("@/lib/business-operations", () => ({
  listLeadsInbox: vi.fn(async (ownerId: string) => ({
    ok: true,
    status: 200,
    data: TENANT_LEADS.filter((l) => l.owner_id === ownerId),
  })),
}));

import { GET } from "./route";
import { listLeadsInbox } from "@/lib/business-operations";

function request(url = "https://example.com/api/business/leads") {
  return new NextRequest(url);
}

beforeEach(() => {
  session.userId = "owner_a";
  vi.mocked(listLeadsInbox).mockClear();
});

describe("GET /api/business/leads", () => {
  it("rejects an unauthenticated request", async () => {
    session.userId = null;
    const res = await GET(request());
    expect(res.status).toBe(401);
    expect(listLeadsInbox).not.toHaveBeenCalled();
  });

  it("queries with the session user id, never a client-supplied owner", async () => {
    const res = await GET(
      request("https://example.com/api/business/leads?owner_id=owner_b"),
    );
    expect(res.status).toBe(200);
    expect(listLeadsInbox).toHaveBeenCalledWith(
      "owner_a",
      expect.objectContaining({}),
    );
  });

  it("returns only the session owner's leads", async () => {
    const res = await GET(request());
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data.map((l: { id: string }) => l.id)).toEqual(["lead_a1"]);
    expect(JSON.stringify(body)).not.toContain("lead_b1");
  });

  it("passes status/limit/offset filters through", async () => {
    await GET(
      request(
        "https://example.com/api/business/leads?status=new&limit=10&offset=5",
      ),
    );
    expect(listLeadsInbox).toHaveBeenCalledWith("owner_a", {
      status: "new",
      limit: 10,
      offset: 5,
    });
  });
});
