// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const ownerState = { isOwner: true };
const authState: { userId: string | null } = { userId: "clerk-owner-1" };
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => ({ userId: authState.userId })) }));
vi.mock("@/lib/owner-identity", () => ({ isOwnerClerkId: vi.fn(() => ownerState.isOwner) }));

import { GET } from "./route";

function req() {
  return GET(new Request("https://x.test/api/owner/local-bridge") as unknown as import("next/server").NextRequest);
}

describe("GET /api/owner/local-bridge", () => {
  const originalEnv = process.env.OWNER_BRIDGE_APPROVED_PATHS;
  beforeEach(() => { vi.clearAllMocks(); ownerState.isOwner = true; authState.userId = "clerk-owner-1"; });
  afterEach(() => { process.env.OWNER_BRIDGE_APPROVED_PATHS = originalEnv; });

  it("returns 401 for no session", async () => {
    authState.userId = null;
    const res = await req();
    expect(res.status).toBe(401);
  });

  it("returns 403 for a non-owner", async () => {
    ownerState.isOwner = false;
    const res = await req();
    expect(res.status).toBe(403);
  });

  it("returns an empty file list when no paths are approved", async () => {
    delete process.env.OWNER_BRIDGE_APPROVED_PATHS;
    const res = await req();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.approvedPaths).toEqual([]);
    expect(body.files).toEqual([]);
  });

  it("ignores any path the caller tries to pass in the query string", async () => {
    delete process.env.OWNER_BRIDGE_APPROVED_PATHS;
    const res = await GET(
      new Request("https://x.test/api/owner/local-bridge?path=C:/Windows/System32") as unknown as import("next/server").NextRequest,
    );
    const body = await res.json();
    expect(body.files).toEqual([]); // the query param is never read by the handler
  });
});
