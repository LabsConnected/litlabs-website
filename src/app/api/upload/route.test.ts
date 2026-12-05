// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  // Supabase starts UNCONFIGURED: the Android/mobile suite below runs
  // against the data-URL fallback path, exactly as it did before the
  // Batch C suite was merged into this file. The Batch C suite flips
  // this to true to exercise the Storage + registration path.
  configured: false,
  storedObjects: new Map<string, number>(),
  uploadCalls: [] as string[],
  mediaRows: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({
  isAdminSupabaseConfigured: () => mocks.configured,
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
vi.mock("@/lib/rate-limiter", () => ({
  withRateLimit: (handler: unknown) => handler,
}));

import { auth } from "@/lib/auth";
import { POST, uploadObjectPath } from "./route";

function ftypBox(majorBrand: string, compatBrands: string[] = []): Buffer {
  const size = 8 + 8 + compatBrands.length * 4;
  const buf = Buffer.alloc(size);
  buf.writeUInt32BE(size, 0);
  buf.write("ftyp", 4, "ascii");
  buf.write(majorBrand, 8, "ascii");
  buf.writeUInt32BE(0, 12); // minor version
  compatBrands.forEach((b, i) => buf.write(b, 16 + i * 4, "ascii"));
  return buf;
}

async function upload(file: File): Promise<Response> {
  const form = new FormData();
  form.append("file", file);
  form.append("purpose", "studio-attachment");
  const req = new NextRequest("http://localhost/api/upload", {
    method: "POST",
    body: form,
  });
  return POST(req);
}

function file(name: string, type: string, bytes: Buffer): File {
  return new File([new Uint8Array(bytes)], name, { type });
}

beforeEach(() => {
  vi.mocked(auth).mockResolvedValue({ userId: "clerk-android-1" } as never);
});

describe("POST /api/upload — Android/mobile payloads", () => {
  it("accepts a HEIC photo (iPhone/Android gallery export)", async () => {
    const res = await upload(file("IMG_0001.HEIC", "image/heic", ftypBox("heic", ["mif1", "heic"])));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.url).toMatch(/^data:image\//);
  });

  it("accepts a HEIF image and does not mislabel it as AVIF", async () => {
    const res = await upload(file("photo.heif", "image/heif", ftypBox("mif1", ["heic", "mif1"])));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.url).toMatch(/^data:image\/(heif|heic)/);
    expect(body.url).not.toContain("image/avif");
  });

  it("accepts a 3GP video from an Android camera roll", async () => {
    const res = await upload(file("VID_2024.3gp", "video/3gpp", ftypBox("3gp4", ["3gp4", "isom"])));
    expect(res.status).toBe(200);
  });

  it("accepts a JPEG whose File.type is empty (some Android pickers)", async () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64), Buffer.from([0xff, 0xd9])]);
    const res = await upload(file("DCIM_1234.jpg", "", jpeg));
    expect(res.status).toBe(200);
  });

  it("accepts an AMR voice note", async () => {
    const amr = Buffer.concat([Buffer.from("!<AMR>\n", "ascii"), Buffer.alloc(64)]);
    const res = await upload(file("voice.amr", "audio/amr", amr));
    expect(res.status).toBe(200);
  });

  it("still rejects a genuinely unsupported type", async () => {
    const res = await upload(file("evil.exe", "application/x-msdownload", Buffer.alloc(64)));
    expect(res.status).toBe(415);
  });
});

/**
 * Media registration integrity (Batch C, 2026-12-05).
 *
 * Staging showed test-upload.png in Media TWICE, both blank. Two write
 * path defects combined: the storage path embedded Date.now(), so a
 * client retry of the same file minted a second storage object; and
 * registerUploadInMedia inserted a user_media row unconditionally, so
 * the retry also minted a second Media record. These tests pin the
 * fix: content-addressed storage paths (same file → same object) and
 * idempotent registration (same user + same durable URL → one row).
 */
describe("POST /api/upload — duplicate registration (Batch C)", () => {
  const PNG_BYTES = new Uint8Array([
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1,
  ]);

  function pngFile(name = "test-upload.png"): File {
    return new File([PNG_BYTES], name, { type: "image/png" });
  }

  beforeEach(() => {
    mocks.configured = true;
    mocks.storedObjects.clear();
    mocks.uploadCalls = [];
    mocks.mediaRows = [];
    vi.mocked(auth).mockResolvedValue({ userId: "clerk-1" } as never);
  });

  afterEach(() => {
    mocks.configured = false;
  });

  it("uploadObjectPath is deterministic for the same user, name, and content", () => {
    const a = uploadObjectPath("clerk-1", "test-upload.png", Buffer.from(PNG_BYTES));
    const b = uploadObjectPath("clerk-1", "test-upload.png", Buffer.from(PNG_BYTES));
    expect(a).toBe(b);
  });

  it("uploadObjectPath differs when the content differs", () => {
    const a = uploadObjectPath("clerk-1", "test-upload.png", Buffer.from(PNG_BYTES));
    const other = Buffer.from(PNG_BYTES);
    other[20] = 99;
    const b = uploadObjectPath("clerk-1", "test-upload.png", other);
    expect(a).not.toBe(b);
  });

  it("retrying the same upload returns the same URL and registers exactly one Media row", async () => {
    const first = await upload(pngFile());
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.mediaRegistered).toBe(true);

    const second = await upload(pngFile());
    expect(second.status).toBe(200);
    const secondBody = await second.json();

    expect(secondBody.url).toBe(firstBody.url);
    expect(secondBody.mediaRegistered).toBe(true);
    expect(mocks.mediaRows).toHaveLength(1);
    expect(mocks.storedObjects.size).toBe(1);
  });

  it("a different file registers as its own Media row", async () => {
    await upload(pngFile());
    const other = await upload(pngFile("other.png"));
    expect(other.status).toBe(200);
    expect(mocks.mediaRows).toHaveLength(2);
  });

  it("rejects a zero-byte file instead of registering a blank artifact", async () => {
    const empty = new File([], "empty.png", { type: "image/png" });
    const res = await upload(empty);
    expect(res.status).toBe(413);
    expect(mocks.mediaRows).toHaveLength(0);
    expect(mocks.storedObjects.size).toBe(0);
  });
});
