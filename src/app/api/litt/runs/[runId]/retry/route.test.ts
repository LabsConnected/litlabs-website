// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), from: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/supabase", () => ({ supabaseAdmin: { from: mocks.from } }));

import { POST } from "./route";

describe("POST /api/litt/runs/[runId]/retry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({ userId: "clerk-1" });
  });

  it("fails closed instead of creating an unreserved billable run", async () => {
    const response = await POST(
      new NextRequest("http://localhost/api/litt/runs/run-1/retry", { method: "POST" }),
      { params: Promise.resolve({ runId: "run-1" }) },
    );
    const body = await response.json();

    expect(response.status).toBe(410);
    expect(body.error).toContain("not supported");
    expect(mocks.from).not.toHaveBeenCalled();
  });
});
