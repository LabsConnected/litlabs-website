// src/app/api/owner/documents/[id]/route.test.ts
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

const ownerState = { isOwner: true };
const authState: { userId: string | null } = { userId: "clerk-owner-1" };

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(async () => ({ userId: authState.userId })),
}));
vi.mock("@/lib/owner-identity", () => ({
  isOwnerClerkId: vi.fn(() => ownerState.isOwner),
}));

type MaybeError = { error: { message: string } | null };

const singleMock = vi.fn();
const removeMock = vi.fn(async (): Promise<MaybeError> => ({ error: null }));
const dbDeleteEqMock = vi.fn((): Promise<MaybeError> => Promise.resolve({ error: null }));
const dbDeleteMock = vi.fn(() => ({ eq: dbDeleteEqMock }));
const updateEqMock = vi.fn(() => ({
  select: () => ({
    single: () =>
      Promise.resolve({
        data: {
          id: "doc-1", title: "R", storage_path: "owner/doc-1/r.md", mime_type: "text/markdown",
          file_type: "markdown", category: null, tags: [], is_favorite: true, project_id: null,
          agent_id: null, source: "upload", content_hash: "h", version_of: null,
          created_by: "clerk-owner-1", created_at: "x", updated_at: "x",
        },
        error: null,
      }),
  }),
}));
const updateMock = vi.fn((_patch: Record<string, unknown>) => ({ eq: updateEqMock }));

vi.mock("@/lib/supabase-admin", () => ({
  isAdminSupabaseConfigured: () => true,
  getAdminSupabase: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ single: singleMock }) }),
      delete: dbDeleteMock,
      update: updateMock,
    }),
    storage: {
      from: () => ({
        createSignedUrl: vi.fn(async () => ({ data: { signedUrl: "https://local/signed" }, error: null })),
        remove: removeMock,
      }),
    },
  }),
}));

import { GET, DELETE, PATCH } from "./route";

const ctx = { params: Promise.resolve({ id: "doc-1" }) };

function getReq() {
  return GET(new Request("https://x.test") as unknown as import("next/server").NextRequest, ctx);
}
function deleteReq() {
  return DELETE(new Request("https://x.test") as unknown as import("next/server").NextRequest, ctx);
}
function patchReq(body: Record<string, unknown>) {
  return PATCH(
    new Request("https://x.test", { method: "PATCH", body: JSON.stringify(body) }) as unknown as import("next/server").NextRequest,
    ctx,
  );
}

describe("/api/owner/documents/[id]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ownerState.isOwner = true;
    authState.userId = "clerk-owner-1";
  });

  describe("GET", () => {
    it("returns 401 when there is no session", async () => {
      authState.userId = null;
      const res = await getReq();
      expect(res.status).toBe(401);
    });

    it("returns 403 for a non-owner", async () => {
      ownerState.isOwner = false;
      const res = await getReq();
      expect(res.status).toBe(403);
    });

    it("returns a short-lived signed download URL for the owner", async () => {
      singleMock.mockResolvedValue({
        data: {
          id: "doc-1", title: "R", storage_path: "owner/doc-1/r.md", mime_type: "text/markdown",
          file_type: "markdown", category: null, tags: [], is_favorite: false, project_id: null,
          agent_id: null, source: "upload", content_hash: "h", version_of: null,
          created_by: "clerk-owner-1", created_at: "x", updated_at: "x",
        },
        error: null,
      });
      const res = await getReq();
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.downloadUrl).toBe("https://local/signed");
    });
  });

  describe("DELETE", () => {
    it("returns 401 when there is no session", async () => {
      authState.userId = null;
      const res = await deleteReq();
      expect(res.status).toBe(401);
    });

    it("returns 403 for a non-owner", async () => {
      ownerState.isOwner = false;
      const res = await deleteReq();
      expect(res.status).toBe(403);
    });

    it("removes the storage object before deleting the row", async () => {
      singleMock.mockResolvedValue({ data: { storage_path: "owner/doc-1/r.md" }, error: null });
      const res = await deleteReq();
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.deleted).toBe(true);
      expect(removeMock).toHaveBeenCalledWith(["owner/doc-1/r.md"]);
      expect(dbDeleteMock).toHaveBeenCalled();
      expect(dbDeleteEqMock).toHaveBeenCalledWith("id", "doc-1");
      expect(removeMock.mock.invocationCallOrder[0]).toBeLessThan(
        dbDeleteMock.mock.invocationCallOrder[0],
      );
    });

    it("returns 500 and does not delete the row when storage removal fails", async () => {
      singleMock.mockResolvedValue({ data: { storage_path: "owner/doc-1/r.md" }, error: null });
      removeMock.mockResolvedValueOnce({ error: { message: "storage down" } });
      const res = await deleteReq();
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.error).toBe("storage down");
      expect(dbDeleteMock).not.toHaveBeenCalled();
    });

    it("returns 500 when the row delete fails, after storage removal already succeeded", async () => {
      singleMock.mockResolvedValue({ data: { storage_path: "owner/doc-1/r.md" }, error: null });
      dbDeleteEqMock.mockResolvedValueOnce({ error: { message: "db down" } });
      const res = await deleteReq();
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.error).toBe("db down");
      expect(removeMock).toHaveBeenCalledWith(["owner/doc-1/r.md"]);
    });
  });

  describe("PATCH", () => {
    it("returns 401 when there is no session", async () => {
      authState.userId = null;
      const res = await patchReq({ isFavorite: true });
      expect(res.status).toBe(401);
    });

    it("returns 403 for a non-owner", async () => {
      ownerState.isOwner = false;
      const res = await patchReq({ isFavorite: true });
      expect(res.status).toBe(403);
    });

    it("toggles is_favorite and returns the updated row", async () => {
      const res = await patchReq({ isFavorite: true });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.document.is_favorite).toBe(true);
    });

    it("only patches the fields it was given, not tags/category", async () => {
      await patchReq({ isFavorite: true });
      expect(updateMock).toHaveBeenCalledTimes(1);
      const patchArg = updateMock.mock.calls[0][0] as Record<string, unknown>;
      expect(patchArg).toHaveProperty("is_favorite", true);
      expect(patchArg).not.toHaveProperty("tags");
      expect(patchArg).not.toHaveProperty("category");
    });

    it("updates tags and category when given, without touching is_favorite", async () => {
      await patchReq({ tags: ["a", "b"], category: "reports" });
      const patchArg = updateMock.mock.calls[0][0] as Record<string, unknown>;
      expect(patchArg).toEqual(expect.objectContaining({ tags: ["a", "b"], category: "reports" }));
      expect(patchArg).not.toHaveProperty("is_favorite");
    });

    it("allows clearing category to null", async () => {
      await patchReq({ category: null });
      const patchArg = updateMock.mock.calls[0][0] as Record<string, unknown>;
      expect(patchArg).toHaveProperty("category", null);
    });

    it("scopes the update to the id from the route params", async () => {
      await patchReq({ isFavorite: true });
      expect(updateEqMock).toHaveBeenCalledWith("id", "doc-1");
    });
  });
});
