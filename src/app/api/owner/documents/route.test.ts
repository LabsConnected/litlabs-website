// src/app/api/owner/documents/route.test.ts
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

const fromMock = vi.fn();
vi.mock("@/lib/supabase-admin", () => ({
  isAdminSupabaseConfigured: () => true,
  getAdminSupabase: () => ({
    from: fromMock,
    storage: { getBucket: vi.fn(async () => ({ error: null })) },
  }),
}));

import { GET } from "./route";

function listReq() {
  return GET(
    new Request("https://x.test/api/owner/documents") as unknown as import("next/server").NextRequest,
  );
}

function uploadForm(): FormData {
  const form = new FormData();
  form.append("title", "Copy");
  form.append("file", new File(["same bytes"], "copy.md", { type: "text/markdown" }));
  return form;
}

function postReq(form: FormData = uploadForm()) {
  return POST(
    new Request("https://x.test/api/owner/documents", { method: "POST", body: form }) as unknown as import("next/server").NextRequest,
  );
}

describe("GET /api/owner/documents", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ownerState.isOwner = true;
    authState.userId = "clerk-owner-1";
  });

  it("returns 401 when there is no session", async () => {
    authState.userId = null;
    const res = await listReq();
    expect(res.status).toBe(401);
  });

  it("returns 403 for a non-owner", async () => {
    ownerState.isOwner = false;
    const res = await listReq();
    expect(res.status).toBe(403);
  });

  it("returns the mapped document list for the owner", async () => {
    fromMock.mockReturnValue({
      select: () => ({
        order: () => Promise.resolve({
          data: [{
            id: "doc-1", title: "Report", storage_path: "owner/doc-1/report.md",
            mime_type: "text/markdown", file_type: "markdown", category: "reports",
            tags: ["q4"], is_favorite: false, project_id: null, agent_id: null,
            source: "upload", content_hash: "abc", version_of: null,
            created_by: "clerk-owner-1", created_at: "2026-12-26T00:00:00Z",
            updated_at: "2026-12-26T00:00:00Z",
          }],
          error: null,
        }),
      }),
    });
    const res = await listReq();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.documents).toHaveLength(1);
    expect(body.documents[0]).toMatchObject({ id: "doc-1", fileType: "markdown", tags: ["q4"] });
  });
});

// append to src/app/api/owner/documents/route.test.ts
import { POST } from "./route";

describe("POST /api/owner/documents", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ownerState.isOwner = true;
    authState.userId = "clerk-owner-1";
  });

  it("returns 401 when there is no session", async () => {
    authState.userId = null;
    const res = await postReq();
    expect(res.status).toBe(401);
  });

  it("returns 403 for a non-owner", async () => {
    ownerState.isOwner = false;
    const res = await postReq();
    expect(res.status).toBe(403);
  });

  it("rejects a file over the 9MB self-imposed limit with a 413", async () => {
    const oversized = new File([new Uint8Array(9 * 1024 * 1024 + 1)], "big.md", { type: "text/markdown" });
    const form = new FormData();
    form.append("title", "Too big");
    form.append("file", oversized);
    const res = await postReq(form);
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.error).toMatch(/9MB/);
  });

  it("returns a 413 instead of a 500 when the body is truncated and formData() throws", async () => {
    const req = {
      formData: vi.fn(async () => {
        throw new Error("Could not parse content as FormData.");
      }),
    } as unknown as import("next/server").NextRequest;
    const res = await POST(req);
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.error).toMatch(/too large or malformed/i);
  });

  it("flags but does not block a duplicate upload", async () => {
    fromMock.mockImplementation((table: string) => {
      if (table !== "owner_documents") throw new Error(`unexpected table ${table}`);
      return {
        select: () => ({
          eq: () => ({ limit: () => Promise.resolve({ data: [{ id: "existing-doc" }] }) }),
        }),
        insert: () => ({
          select: () => ({
            single: () => Promise.resolve({
              data: {
                id: "new-doc", title: "Copy", storage_path: "owner/new-doc/copy.md",
                mime_type: "text/markdown", file_type: "markdown", category: null,
                tags: [], is_favorite: false, project_id: null, agent_id: null,
                source: "upload", content_hash: "same-hash", version_of: null,
                created_by: "clerk-owner-1", created_at: "2026-12-26T00:00:00Z",
                updated_at: "2026-12-26T00:00:00Z",
              },
              error: null,
            }),
          }),
        }),
      };
    });
    const storageUpload = vi.fn(async () => ({ error: null }));
    vi.mocked(await import("@/lib/supabase-admin")).getAdminSupabase = (() => ({
      from: fromMock,
      storage: {
        getBucket: vi.fn(async () => ({ error: null })),
        from: () => ({ upload: storageUpload }),
      },
    })) as never;

    const form = new FormData();
    form.append("title", "Copy");
    form.append("file", new File(["same bytes"], "copy.md", { type: "text/markdown" }));
    const res = await POST(
      new Request("https://x.test/api/owner/documents", { method: "POST", body: form }) as unknown as import("next/server").NextRequest,
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.duplicateOf).toBe("existing-doc");
    expect(storageUpload).toHaveBeenCalled();
  });

  it("removes the just-uploaded storage object when the DB insert fails", async () => {
    fromMock.mockImplementation((table: string) => {
      if (table !== "owner_documents") throw new Error(`unexpected table ${table}`);
      return {
        select: () => ({
          eq: () => ({ limit: () => Promise.resolve({ data: [] }) }),
        }),
        insert: () => ({
          select: () => ({
            single: () => Promise.resolve({ data: null, error: { message: "insert failed" } }),
          }),
        }),
      };
    });
    const storageUpload = vi.fn(async () => ({ error: null }));
    const storageRemove = vi.fn(async (_paths: string[]) => ({ error: null }));
    vi.mocked(await import("@/lib/supabase-admin")).getAdminSupabase = (() => ({
      from: fromMock,
      storage: {
        getBucket: vi.fn(async () => ({ error: null })),
        from: () => ({ upload: storageUpload, remove: storageRemove }),
      },
    })) as never;

    const res = await postReq();
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("insert failed");
    expect(storageRemove).toHaveBeenCalledTimes(1);
    expect(storageRemove.mock.calls[0][0]).toEqual([expect.stringMatching(/^owner\/.+\/copy\.md$/)]);
  });
});
