import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { handleDeployExecute } from "../tool-handlers-v2";
import type { WorkspaceTransport } from "../workspace-transport";

// 2026-12-01 incident: deploy.execute's only gate was a process-wide env
// flag (LITT_ENABLE_INFRA_DEPLOY), which cannot distinguish a customer
// session from an admin one on a deployment where that flag is on.
// transport.userId is per-request and already trusted elsewhere in the
// registry (cross-checked against actionContext.userId) — the owner check
// belongs in the handler, scoped to this one tool.
describe("handleDeployExecute: owner-only gate", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv, LITTLABS_VAPI_OWNER_CLERK_ID: "owner-clerk-id" };
    delete process.env.ADMIN_CLERK_IDS;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  function transport(userId: string | undefined): WorkspaceTransport | undefined {
    if (userId === undefined) return undefined;
    return { userId } as unknown as WorkspaceTransport;
  }

  it("refuses a non-owner caller without ever resolving a Railway config", async () => {
    const result = await handleDeployExecute({}, transport("customer-clerk-id") as WorkspaceTransport, {});
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/restricted to the platform owner/i);
  });

  it("refuses when no transport/userId is present at all", async () => {
    const result = await handleDeployExecute({}, undefined as unknown as WorkspaceTransport, {});
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/restricted to the platform owner/i);
  });

  it("refuses an admin-listed-but-not-owner id when ADMIN_CLERK_IDS is unset", async () => {
    const result = await handleDeployExecute({}, transport("some-admin-id") as WorkspaceTransport, {});
    expect(result.success).toBe(false);
  });

  it("proceeds past the owner gate for the owner clerk id (then fails closed on missing Railway config, proving it reached resolveDeployConfig)", async () => {
    delete process.env.RAILWAY_API_TOKEN;
    delete process.env.RAILWAY_SERVICE_ID;
    delete process.env.RAILWAY_ENVIRONMENT_ID;
    const result = await handleDeployExecute({}, transport("owner-clerk-id") as WorkspaceTransport, {});
    expect(result.success).toBe(false);
    expect(result.error).toContain("Railway deployment is not configured");
  });

  it("proceeds past the owner gate for an ADMIN_CLERK_IDS-listed id", async () => {
    process.env.ADMIN_CLERK_IDS = "some-admin-id,another-admin";
    delete process.env.RAILWAY_API_TOKEN;
    const result = await handleDeployExecute({}, transport("some-admin-id") as WorkspaceTransport, {});
    expect(result.success).toBe(false);
    expect(result.error).toContain("Railway deployment is not configured");
  });
});
