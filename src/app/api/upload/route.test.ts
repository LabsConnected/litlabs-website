// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({
  isAdminSupabaseConfigured: () => false,
  getAdminSupabase: vi.fn(),
}));
vi.mock("@/lib/rate-limiter", () => ({
  withRateLimit: (handler: unknown) => handler,
}));

import { auth } from "@/lib/auth";
import { POST } from "./route";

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
