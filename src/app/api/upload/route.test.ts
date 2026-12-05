import { describe, expect, it, vi, beforeEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";

/**
 * /api/upload — media registration integrity (Batch C, 2026-12-05).
 *
 * Staging showed test-upload.png in Media TWICE, both blank. Two write
 * path defects combined: the storage path embedded Date.now(), so a
 * client retry of the same file minted a second storage object; and
 * registerUploadInMedia inserted a user_media row unconditionally, so
 * the retry also minted a second Media record. These tests pin the
 * fix: content-addressed storage paths (same file → same object) and
 * idempotent registration (same user + same durable URL → one row).
 */

const mocks = vi.hoisted(() => ({
  userId: "clerk-1" as string | null,
  storedObjects: new Map<string, number>(),
  uploadCalls: [] as string[],
  mediaRows: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(async () => ({ userId: mocks.userId })),
}));

vi.mock("@/lib/rate-limiter", () => ({
  withRateLimit: (fn: unknown) => fn,
}));

vi.mock("@/lib/api-route-helpers", () => ({
  newRequestId: () => "req-test",
  jsonError: (status: number, message: string) =>
    NextResponse.json({ error: message }, { status }),
}));

vi.mock("@/lib/supabase-admin", () => ({
  isAdminSupabaseConfigured: () => true,
  getAdminSupabase: () => ({
    storage: {
      from: () => ({
        upload: async (path: string, buffer: Buffer) => {
          mocks.uploadCalls.push(path);
          if (mocks.storedObjects.has(path)) {
            return { data: null, error: { message: "The resource already exists" } };
          }
          mocks.storedObjects.set(path, buffer.length);
          return { data: { path }, error: null };
        },
        getPublicUrl: (path: string) => ({
          data: { publicUrl: `https://xyz.supabase.co/storage/v1/object/public/media/${path}` },
        }),
      }),
    },
    from: (table: string) => {
      const filters: Array<[string, unknown]> = [];
      const chain = {
        select: () => chain,
        eq: (col: string, val: unknown) => {
          filters.push([col, val]);
          return chain;
        },
        maybeSingle: async () => {
          if (table === "users") return { data: { id: "user-internal-1" }, error: null };
          if (table === "user_media") {
            const found = mocks.mediaRows.find((row) =>
              filters.every(([col, val]) => row[col] === val),
            );
            return { data: found ?? null, error: null };
          }
          return { data: null, error: null };
        },
        insert: async (row: Record<string, unknown>) => {
          if (table === "user_media") mocks.mediaRows.push(row);
          return { error: null };
        },
      };
      return chain;
    },
  }),
}));

import { POST, uploadObjectPath } from "./route";

const PNG_BYTES = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1,
]);

function uploadReq(file: File): NextRequest {
  const form = new FormData();
  form.append("file", file);
  form.append("purpose", "studio-attachment");
  return new NextRequest("https://staging.example/api/upload", {
    method: "POST",
    body: form,
  });
}

function pngFile(name = "test-upload.png"): File {
  return new File([PNG_BYTES], name, { type: "image/png" });
}

beforeEach(() => {
  mocks.userId = "clerk-1";
  mocks.storedObjects.clear();
  mocks.uploadCalls = [];
  mocks.mediaRows = [];
});

describe("uploadObjectPath", () => {
  it("is deterministic for the same user, name, and content", () => {
    const a = uploadObjectPath("clerk-1", "test-upload.png", Buffer.from(PNG_BYTES));
    const b = uploadObjectPath("clerk-1", "test-upload.png", Buffer.from(PNG_BYTES));
    expect(a).toBe(b);
  });

  it("differs when the content differs", () => {
    const a = uploadObjectPath("clerk-1", "test-upload.png", Buffer.from(PNG_BYTES));
    const other = Buffer.from(PNG_BYTES);
    other[20] = 99;
    const b = uploadObjectPath("clerk-1", "test-upload.png", other);
    expect(a).not.toBe(b);
  });
});

describe("POST /api/upload — duplicate registration", () => {
  it("retrying the same upload returns the same URL and registers exactly one Media row", async () => {
    const first = await POST(uploadReq(pngFile()));
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.mediaRegistered).toBe(true);

    const second = await POST(uploadReq(pngFile()));
    expect(second.status).toBe(200);
    const secondBody = await second.json();

    expect(secondBody.url).toBe(firstBody.url);
    expect(secondBody.mediaRegistered).toBe(true);
    expect(mocks.mediaRows).toHaveLength(1);
    expect(mocks.storedObjects.size).toBe(1);
  });

  it("a different file registers as its own Media row", async () => {
    await POST(uploadReq(pngFile()));
    const other = await POST(uploadReq(pngFile("other.png")));
    expect(other.status).toBe(200);
    expect(mocks.mediaRows).toHaveLength(2);
  });

  it("rejects a zero-byte file instead of registering a blank artifact", async () => {
    const empty = new File([], "empty.png", { type: "image/png" });
    const res = await POST(uploadReq(empty));
    expect(res.status).toBe(413);
    expect(mocks.mediaRows).toHaveLength(0);
    expect(mocks.storedObjects.size).toBe(0);
  });
});
