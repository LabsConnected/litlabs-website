// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { authMock, isAdminMock } = vi.hoisted(() => ({
  authMock: vi.fn(async (): Promise<{ userId: string | null }> => ({ userId: "clerk-admin-1" })),
  isAdminMock: vi.fn(async () => true),
}));

vi.mock("@/lib/auth", () => ({ auth: authMock }));
vi.mock("@/lib/roles", () => ({ isAdmin: isAdminMock }));

import { POST } from "@/app/api/deploy/trigger/route";

function req(): NextRequestLike {
  return new Request("https://example.litlabs.net/api/deploy/trigger", {
    method: "POST",
  }) as never;
}
type NextRequestLike = Request;

describe("/api/deploy/trigger", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    authMock.mockResolvedValue({ userId: "clerk-admin-1" });
    isAdminMock.mockResolvedValue(true);
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  it("rejects an unauthenticated caller", async () => {
    authMock.mockResolvedValueOnce({ userId: null });
    const res = await POST(req() as never);
    expect(res.status).toBe(401);
  });

  it("rejects a non-admin caller", async () => {
    isAdminMock.mockResolvedValueOnce(false);
    const res = await POST(req() as never);
    expect(res.status).toBe(403);
  });

  it("fails closed (503) when the self-deploy target is not explicitly confirmed, even for an admin with valid credentials", async () => {
    process.env.RAILWAY_API_TOKEN = "railway-token";
    process.env.RAILWAY_SERVICE_ID = "svc-1";
    process.env.RAILWAY_ENVIRONMENT_ID = "env-1";
    delete process.env.LITT_INFRA_DEPLOY_CONFIRMED_TARGET;

    const res = await POST(req() as never);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toContain("not explicitly confirmed");
  });

  it("proceeds once the target is confirmed", async () => {
    process.env.RAILWAY_API_TOKEN = "railway-token";
    process.env.RAILWAY_SERVICE_ID = "svc-1";
    process.env.RAILWAY_ENVIRONMENT_ID = "env-1";
    process.env.LITT_INFRA_DEPLOY_CONFIRMED_TARGET = "svc-1:env-1";

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { deploymentCreate: { id: "dep-1", status: "QUEUED" } } }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await POST(req() as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.id).toBe("dep-1");
  });
});
