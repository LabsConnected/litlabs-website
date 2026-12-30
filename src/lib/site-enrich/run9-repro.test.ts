import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockInsertAssetFromUrl } = vi.hoisted(() => ({
  mockInsertAssetFromUrl: vi.fn(),
}));
vi.mock("@/lib/litt-intelligence/tool-handlers-v2", () => ({
  insertAssetFromUrl: (...args: unknown[]) => mockInsertAssetFromUrl(...args),
}));

import { enrichStaticSiteVisuals } from "./enrich";
import { __resetResolverCachesForTests } from "./resolver";

// Provider caches/cooldown are process state (2026-12-30 Commons +
// Openverse quota lane) — each test starts from a clean lane.
beforeEach(() => __resetResolverCachesForTests());

/**
 * Run 9 repro (2026-12-20, live 8e37ee0b): the authored page had NO
 * gallery section at all and exactly 1 distinct photo (hero), though
 * the brief explicitly requested a gallery and photos. Services were
 * complete, the edit was clean — the failure is the phase-4 floor:
 * a page with no gallery and too few photos must leave enrichment
 * with a populated gallery section at the 3-photo minimum.
 */

function openverseEmpty() {
  return {
    ok: true,
    status: 200,
    headers: new Map([["content-type", "application/json"]]),
    json: async () => ({ results: [] }),
  };
}
function fakeImageResponse(url = "https://img.example/photo.jpg") {
  const body = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  return {
    ok: true,
    status: 200,
    headers: new Map([["content-type", "image/jpeg"]]),
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    url,
  };
}

const POOL: Array<{ alt: string; file: string }> = [
  { alt: "A dog being groomed at a pet salon", file: "salon.jpg" },
  { alt: "Happy dog after its grooming appointment", file: "happy.jpg" },
  { alt: "Small dog sitting on a grooming table", file: "table.jpg" },
  { alt: "A dog at the groomers getting washed", file: "washed.jpg" },
  { alt: "Wet dog with soap suds on its fur", file: "suds.jpg" },
  { alt: "Puppy wrapped in a towel after a bath", file: "towel.jpg" },
];

function pexelsStub() {
  return vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
    const u = String(url);
    if (u.includes("api.pexels.com")) {
      return {
        ok: true,
        status: 200,
        headers: new Map([["content-type", "application/json"]]),
        json: async () => ({
          photos: POOL.map((p) => ({
            src: { large2x: `https://images.pexels.com/${p.file}` },
            photographer: "Test",
            alt: p.alt,
          })),
        }),
      };
    }
    if (u.includes("api.openverse.org")) return openverseEmpty();
    return fakeImageResponse(u);
  });
}

interface FakeTransport {
  files: Map<string, string>;
  binary: Map<string, string>;
  listFiles: (p: string) => Promise<{ entries: Array<{ name: string; type: string }> }>;
  readFile: (p: string) => Promise<{ content: string; size: number }>;
  writeFile: (p: string, c: string) => Promise<{ saved: boolean }>;
  writeBinaryFile: (p: string, b64: string) => Promise<{ saved: boolean }>;
  deleteFile: (p: string) => Promise<{ saved: boolean }>;
  projectId: string;
  workspaceId: string;
  userId: string;
}

function makeTransport(files: Record<string, string>): FakeTransport {
  const map = new Map(Object.entries(files));
  const binary = new Map<string, string>();
  return {
    files: map,
    binary,
    projectId: "p1",
    workspaceId: "w1",
    userId: "u1",
    async listFiles(dir) {
      const prefix = dir ? `${dir}/` : "";
      const names = new Map<string, string>();
      for (const k of [...map.keys(), ...binary.keys()]) {
        if (dir && !k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        const seg = rest.split("/")[0];
        names.set(seg, rest.includes("/") ? "folder" : "file");
      }
      if (!dir) names.delete("");
      return { entries: [...names].map(([name, type]) => ({ name, type })) };
    },
    async readFile(p) {
      const c = map.get(p);
      if (c === undefined) throw new Error(`ENOENT ${p}`);
      return { content: c, size: c.length };
    },
    async writeFile(p, c) {
      map.set(p, c);
      return { saved: true };
    },
    async writeBinaryFile(p, b64) {
      binary.set(p, b64);
      return { saved: true };
    },
    async deleteFile(p) {
      map.delete(p);
      binary.delete(p);
      return { saved: true };
    },
  };
}

const JPEG_STUB = "jpeg-bytes";

/** Run 9's authored shape: hero photo only, services + form, and NO
 *  gallery section anywhere — the model's plan omitted it. */
function run9Page(): string {
  return `<!doctype html><html><head><title>Spring Lake Dog Grooming</title></head><body>
<section class="hero"><h1>Spring Lake Dog Grooming</h1>
<p>Warm, professional dog grooming in Spring Lake, Michigan — baths, haircuts, nail trims and more for happy dogs.</p>
<img src="assets/images/hero.jpg" alt="Happy groomed dog"></section>
<section class="services"><h2>Our Services</h2>
<div><h3>Baths</h3><p>A gentle bath. [Your price]</p></div>
<div><h3>Haircuts</h3><p>A tidy haircut. [Your price]</p></div>
<div><h3>Nail Trims</h3><p>Careful nail trims. [Your price]</p></div>
<div><h3>De-shedding</h3><p>De-shedding treatment. [Your price]</p></div>
<div><h3>Puppy Grooms</h3><p>First grooms for puppies. [Your price]</p></div>
<div><h3>Flea Baths</h3><p>Soothing flea baths. [Your price]</p></div></section>
<section class="booking"><h2>Book a Groom</h2><form><label>Name <input name="name"></label><button>Request booking</button></form></section>
<footer><p>Spring Lake Dog Grooming</p></footer>
</body></html>`;
}

function distinctLocalPhotos(html: string): Set<string> {
  const out = new Set<string>();
  for (const m of html.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/gi)) {
    const src = m[1];
    if (/^(https?:|data:)/i.test(src) || /\.svg($|\?)/i.test(src)) continue;
    out.add(src);
  }
  return out;
}

beforeEach(() => {
  vi.restoreAllMocks();
  mockInsertAssetFromUrl.mockReset();
  process.env.PEXELS_API_KEY = "test-key";
  mockInsertAssetFromUrl.mockImplementation(async (url: string) => {
    const name = `assets/images/${String(url).split("/").pop()}`;
    return { success: true, path: name, sitePath: name, sizeBytes: 120_000 };
  });
});

/** No metadata lanes at all: Openverse empty, no Pexels key — the
 *  only lane left is LoremFlickr, whose candidates carry no
 *  description and can never verify. */
function unverifiableOnlyStub() {
  return vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
    const u = String(url);
    if (u.includes("api.openverse.org")) return openverseEmpty();
    return fakeImageResponse(u);
  });
}

describe("run 9 — no-gallery floor", () => {
  it("creates a gallery section and fills it to the 3-photo minimum with verified photos", async () => {
    const transport = makeTransport({
      "index.html": run9Page(),
      "assets/images/hero.jpg": JPEG_STUB,
    });
    vi.stubGlobal("fetch", pexelsStub());

    const report = await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords:
        "Build a website for my dog grooming business in Spring Lake, Michigan. We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths. Make it warm and professional with photos of happy groomed dogs, a services section, a gallery, and a booking form.",
    });
    const html = transport.files.get("index.html")!;
    expect(distinctLocalPhotos(html).size).toBeGreaterThanOrEqual(3);
    expect(/<section[^>]*class="litt-gallery"/i.test(html) || /gallery/i.test(html)).toBe(true);
    expect(report.filesChanged).toContain("index.html");
    expect(report.floorShortfall).toBeUndefined();
  });

  it("names the shortfall on the report when verified supply runs out entirely", async () => {
    // Verified-or-nothing stays absolute: with only the
    // unverifiable lane up, the floor places nothing and creates
    // no gallery — but the shortfall is now RECORDED on the
    // report (run 9's floor failed in complete silence).
    delete process.env.PEXELS_API_KEY;
    const transport = makeTransport({
      "index.html": run9Page(),
      "assets/images/hero.jpg": JPEG_STUB,
    });
    vi.stubGlobal("fetch", unverifiableOnlyStub());

    const report = await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords:
        "Build a website for my dog grooming business in Spring Lake, Michigan. We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths. Make it warm and professional with photos of happy groomed dogs, a services section, a gallery, and a booking form.",
    });
    const html = transport.files.get("index.html")!;
    expect(distinctLocalPhotos(html).size).toBe(1);
    expect(report.floorShortfall).toEqual({ needed: 2, placed: 0 });
  });

  it("creates the gallery with what verified supply exists and records the partial shortfall", async () => {
    const transport = makeTransport({
      "index.html": run9Page(),
      "assets/images/hero.jpg": JPEG_STUB,
    });
    const onePhotoStub = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
      const u = String(url);
      if (u.includes("api.pexels.com")) {
        return {
          ok: true,
          status: 200,
          headers: new Map([["content-type", "application/json"]]),
          json: async () => ({
            photos: [
              {
                src: { large2x: "https://images.pexels.com/salon.jpg" },
                photographer: "Test",
                alt: "A dog being groomed at a pet salon",
              },
            ],
          }),
        };
      }
      if (u.includes("api.openverse.org")) return openverseEmpty();
      return fakeImageResponse(u);
    });
    vi.stubGlobal("fetch", onePhotoStub);

    const report = await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords:
        "Build a website for my dog grooming business in Spring Lake, Michigan. We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths. Make it warm and professional with photos of happy groomed dogs, a services section, a gallery, and a booking form.",
    });
    const html = transport.files.get("index.html")!;
    expect(distinctLocalPhotos(html).size).toBe(2);
    expect(/<section[^>]*class="litt-gallery"/i.test(html)).toBe(true);
    // Run 11 (2026-12-21): the record now ALSO carries the
    // gallery-scoped shortfall — the gallery the floor created
    // holds 1 of the 3 photos a gallery must carry, and since
    // Larry's run-11 package the floor record names that in its
    // own right instead of the page-wide pair implying the
    // gallery was fine. The page-wide pair is unchanged.
    expect(report.floorShortfall).toEqual({
      needed: 2,
      placed: 1,
      gallery: { minimum: 3, photos: 1 },
    });
  });
});
