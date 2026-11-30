// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  settleRun: vi.fn(),
  rpc: vi.fn(),
  userResult: { data: { id: "user-db-1" }, error: null } as { data: unknown; error: unknown },
  runResult: {
    data: {
      id: "run-1",
      status: "running",
      user_id: "user-db-1",
      input: { reservation_id: "reservation-1", estimated_credits: 7, idempotency_key: "request-1" },
    },
    error: null,
  } as { data: unknown; error: unknown },
}));

function query(result: () => { data: unknown; error: unknown }) {
  const chain: Record<string, unknown> = {};
  for (const name of ["select", "eq", "update", "insert", "in"]) {
    chain[name] = vi.fn(() => chain);
  }
  chain.maybeSingle = vi.fn(async () => result());
  chain.then = (resolve: (value: { data: unknown; error: unknown }) => unknown) => Promise.resolve(result()).then(resolve);
  return chain;
}

const supabaseAdmin = {
  rpc: mocks.rpc,
  from: vi.fn((table: string) => {
    if (table === "users") return query(() => mocks.userResult);
    if (table === "agent_runs") return query(() => mocks.runResult);
    return query(() => ({ data: null, error: null }));
  }),
};

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
// Lazy getter: the factory is hoisted above the supabaseAdmin const, so
// the binding must be resolved at property-access time, not factory time.
vi.mock("@/lib/supabase", () => ({ get supabaseAdmin() { return supabaseAdmin; } }));
vi.mock("@/lib/agent-billing", () => ({ settleRun: mocks.settleRun }));

import { POST } from "./route";

function request() {
  return new NextRequest("http://localhost/api/litt/runs/run-1/cancel", { method: "POST" });
}

describe("POST /api/litt/runs/[runId]/cancel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({ userId: "clerk-1" });
    mocks.userResult = { data: { id: "user-db-1" }, error: null };
    mocks.runResult = {
      data: {
        id: "run-1",
        status: "running",
        user_id: "user-db-1",
        input: { reservation_id: "reservation-1", estimated_credits: 7, idempotency_key: "request-1" },
      },
      error: null,
    };
    mocks.settleRun.mockResolvedValue({
      ok: true,
      billingStatus: "confirmed",
      runId: "run-1",
      reservationId: "reservation-1",
      creditsCharged: 0,
      creditsRefunded: 7,
    });
  });

  it("uses canonical settlement to release the reservation exactly once", async () => {
    const response = await POST(request(), { params: Promise.resolve({ runId: "run-1" }) });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mocks.settleRun).toHaveBeenCalledWith(
      "run-1",
      { inputTokens: 0, outputTokens: 0, actualCredits: 0, status: "cancelled" },
      7,
      "reservation-1",
    );
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(body).toMatchObject({ status: "cancelled", billingStatus: "confirmed", refundedCredits: 7 });
  });

  it("reports reconciliation truthfully when reservation release is unconfirmed", async () => {
    mocks.settleRun.mockResolvedValue({
      ok: false,
      billingStatus: "pending_reconciliation",
      runId: "run-1",
      reservationId: "reservation-1",
      creditsCharged: 0,
      creditsRefunded: 0,
    });

    const response = await POST(request(), { params: Promise.resolve({ runId: "run-1" }) });
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toMatchObject({ status: "reconciliation_required", billingStatus: "pending_reconciliation" });
  });
});
