// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  isOwnerClerkId: vi.fn(),
  isAdminSupabaseConfigured: vi.fn(),
  from: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/owner-identity", () => ({ isOwnerClerkId: mocks.isOwnerClerkId }));
vi.mock("@/lib/supabase-admin", () => ({
  getAdminSupabase: () => ({ from: mocks.from }),
  isAdminSupabaseConfigured: mocks.isAdminSupabaseConfigured,
}));

import { GET, PATCH } from "./route";

type Result = { data: unknown; error: { message: string } | null };

function chain(result: Result) {
  const q: Record<string, unknown> = {};
  for (const name of ["select", "eq", "order", "limit", "update"]) {
    q[name] = vi.fn(() => q);
  }
  q.maybeSingle = vi.fn(async () => result);
  q.then = (resolve: (value: Result) => unknown) => Promise.resolve(result).then(resolve);
  return q;
}

const pendingReconciliation = {
  id: "rec-1",
  idempotency_key: "run-1",
  agent_instance_id: "builtin:litt",
  credits_expected: 7,
  reason: "settle_rpc_error",
  error_message: "reservation=res-1; connection reset",
  status: "pending",
  created_at: "2026-12-30T00:00:00Z",
  resolved_at: null,
};

function getRequest(query = "") {
  return new NextRequest(`http://localhost/api/admin/billing-review${query}`);
}

function patchRequest(body: unknown) {
  return new NextRequest("http://localhost/api/admin/billing-review", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("/api/admin/billing-review", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({ userId: "owner-1" });
    mocks.isOwnerClerkId.mockReturnValue(true);
    mocks.isAdminSupabaseConfigured.mockReturnValue(true);
    mocks.from.mockImplementation((table: string) => {
      if (table === "billing_reconciliations") return chain({ data: [pendingReconciliation], error: null });
      return chain({ data: [], error: null });
    });
  });

  it("rejects non-owners without touching the database", async () => {
    mocks.isOwnerClerkId.mockReturnValue(false);
    const response = await GET(getRequest());
    expect(response.status).toBe(401);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("lists pending reconciliations, unconfirmed runs, and absorbed overage", async () => {
    let agentRunCalls = 0;
    mocks.from.mockImplementation((table: string) => {
      if (table === "billing_reconciliations") return chain({ data: [pendingReconciliation], error: null });
      agentRunCalls += 1;
      if (agentRunCalls === 1) {
        return chain({
          data: [{ id: "run-1", status: "reconciliation_required", output: { billing_status: "pending_reconciliation" } }],
          error: null,
        });
      }
      return chain({
        data: [
          { id: "run-2", status: "completed", output: { credits_charged: 5, credits_uncollected: 3 } },
          { id: "run-3", status: "completed", output: { credits_charged: 5 } },
          { id: "run-4", status: "completed", output: { credits_charged: 5, credits_uncollected: 2 } },
        ],
        error: null,
      });
    });

    const response = await GET(getRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.reconciliations).toEqual([pendingReconciliation]);
    expect(body.reconciliationRequiredRuns).toHaveLength(1);
    expect(body.absorbedOverageRuns.map((r: { id: string }) => r.id)).toEqual(["run-2", "run-4"]);
    expect(body.summary).toMatchObject({
      reconciliationsReturned: 1,
      reconciliationRequiredRunsReturned: 1,
      absorbedOverageRunsReturned: 2,
      absorbedCreditsTotal: 5,
      status: "pending",
    });
  });

  it("rejects an unknown status filter", async () => {
    const response = await GET(getRequest("?status=bogus"));
    expect(response.status).toBe(400);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("surfaces a database error instead of an empty review list", async () => {
    mocks.from.mockImplementation(() => chain({ data: null, error: { message: "relation missing" } }));
    const response = await GET(getRequest());
    expect(response.status).toBe(500);
    expect((await response.json()).error).toContain("relation missing");
  });

  it("marks a pending reconciliation resolved without charging anyone", async () => {
    mocks.from.mockImplementation(() =>
      chain({ data: { ...pendingReconciliation, status: "resolved", resolved_at: "2026-12-30T01:00:00Z" }, error: null }),
    );
    const response = await PATCH(patchRequest({ id: "rec-1", status: "resolved" }));
    expect(response.status).toBe(200);
    expect((await response.json()).reconciliation.status).toBe("resolved");
  });

  it("returns 404 when the item is not pending anymore", async () => {
    mocks.from.mockImplementation(() => chain({ data: null, error: null }));
    const response = await PATCH(patchRequest({ id: "rec-1", status: "failed" }));
    expect(response.status).toBe(404);
  });

  it("rejects a review status that would re-open or invent a state", async () => {
    const response = await PATCH(patchRequest({ id: "rec-1", status: "pending" }));
    expect(response.status).toBe(400);
    expect(mocks.from).not.toHaveBeenCalled();
  });
});
