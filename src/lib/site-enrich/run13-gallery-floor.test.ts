import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockInsertAssetFromUrl } = vi.hoisted(() => ({
  mockInsertAssetFromUrl: vi.fn(),
}));
vi.mock("@/lib/litt-intelligence/tool-handlers-v2", () => ({
  insertAssetFromUrl: (...args: unknown[]) => mockInsertAssetFromUrl(...args),
}));

import { enrichStaticSiteVisuals } from "./enrich";
import { __resetResolverCachesForTests } from "./resolver";
import { inspectBriefGallery } from "@/lib/litt-intelligence/brief-sections";

// Provider caches/cooldown are process state (2026-12-30 Commons +
// Openverse quota lane) — each test starts from a clean lane.
beforeEach(() => __resetResolverCachesForTests());

/**
 * Run 13 follow-up (2026-12-22) — the gallery that never was.
 *
 * Production Run 13 (build 60c41290 on 68b02cce) shipped a page
 * with a nav link to a gallery anchor, gallery CSS, and NO gallery
 * section — exactly one photo on the whole page. Two compounding
 * defects in this module produced that page:
 *
 *  1. Phase 3.5 REMOVED the authored gallery section when its
 *     in-place fill placed nothing. The fill resolves under the
 *     shared overallSignal, which the six failed gallery slot
 *     resolves had already burned down — so the section the brief
 *     asked for was deleted before phase 4, whose floor runs on a
 *     FRESH clock and exists to fill "the page's OWN gallery
 *     section when one exists."
 *  2. The floor's batch loop debited every FAILED resolve against
 *     its room (budget − resolved − failed): hero 1 + six failures
 *     = 7 of the 8 budget spent, leaving the floor a single attempt
 *     for a 3-photo goal. It placed nothing.
 *
 * These tests pin the fixes: failures never debit the floor, and
 * an authored gallery is removed only after the floor has had its
 * chance (the post-floor sweep), never before it.
 */

const BRIEF =
  "Build a website for my dog grooming business in Spring Lake, Michigan. " +
  "We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths. " +
  "Make it warm and professional with photos of happy groomed dogs, a services section, " +
  "a gallery, and a booking form.";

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
    headers: new Map([["content-type", "application/json"]]),
    arrayBuffer: async () =>
      body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    url,
  };
}

const POOL: Array<{ alt: string; file: string }> = [
  { alt: "A dog being groomed at a pet salon", file: "salon2.jpg" },
  { alt: "Happy dog after its grooming appointment", file: "happy2.jpg" },
  { alt: "Small dog sitting on a grooming table", file: "table.jpg" },
  { alt: "A dog at the groomers getting washed", file: "washed.jpg" },
  { alt: "Wet dog with soap suds on its fur", file: "suds.jpg" },
  { alt: "Puppy wrapped in a towel after a bath", file: "towel.jpg" },
];

function pexelsResponse(pool: Array<{ alt: string; file: string }>) {
  return {
    ok: true,
    status: 200,
    headers: new Map([["content-type", "application/json"]]),
    json: async () => ({
      photos: pool.map((p) => ({
        src: { large2x: `https://images.pexels.com/${p.file}` },
        photographer: "Test",
        alt: p.alt,
      })),
    }),
  };
}

/** Pexels answers the pool for every query EXCEPT slot queries
 *  carrying the "zzz" marker, which return nothing — those slots
 *  fail at the candidate stage with no download, exactly the
 *  failure accounting the floor must not be debited for. */
function pexelsStub(pool: Array<{ alt: string; file: string }>) {
  return vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
    const u = String(url);
    if (u.includes("api.pexels.com")) {
      if (u.includes("zzz")) return pexelsResponse([]);
      return pexelsResponse(pool);
    }
    if (u.includes("api.openverse.org")) return openverseEmpty();
    return fakeImageResponse(u);
  });
}

function makeTransport(files: Record<string, string>) {
  const map = new Map(Object.entries(files));
  const binary = new Map<string, string>();
  return {
    files: map,
    binary,
    projectId: "p1",
    workspaceId: "w1",
    userId: "u1",
    async listFiles(dir: string) {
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
    async readFile(p: string) {
      const b = binary.get(p);
      if (b !== undefined) {
        const decoded = Buffer.from(b, "base64").toString("utf8");
        return { content: decoded, size: decoded.length };
      }
      const c = map.get(p);
      if (c !== undefined) return { content: c, size: c.length };
      throw new Error(`ENOENT ${p}`);
    },
    async writeFile(p: string, c: string) {
      map.set(p, c);
      return { saved: true };
    },
    async writeBinaryFile(p: string, b64: string) {
      binary.set(p, b64);
      return { saved: true };
    },
    async deleteFile(p: string) {
      map.delete(p);
      binary.delete(p);
      return { saved: true };
    },
  };
}

const savedPaths = new Set<string>();
const transportHolder: { current: ReturnType<typeof makeTransport> | null } = {
  current: null,
};

beforeEach(() => {
  vi.restoreAllMocks();
  mockInsertAssetFromUrl.mockReset();
  savedPaths.clear();
  transportHolder.current = null;
  process.env.PEXELS_API_KEY = "test-key";
  mockInsertAssetFromUrl.mockImplementation(async (url: string) => {
    const name = `assets/images/${String(url).split("/").pop()}`;
    savedPaths.add(name);
    transportHolder.current?.binary.set(
      name,
      Buffer.from(`downloaded-photo-bytes:${name}`, "utf8").toString("base64"),
    );
    return { success: true, path: name, sitePath: name, sizeBytes: 120_000 };
  });
});

function pageWithFailingSlots(): string {
  const slots = [
    "zzz underwater basket weaving",
    "zzz deep sea knitting",
    "zzz volcano surfing lessons",
    "zzz arctic desert camping",
    "zzz midnight sun gardening",
    "zzz silent disco chess",
    "zzz lunar cheese tasting",
  ]
    .map((kw, i) => `<img data-litt-image="${kw}" alt="Extra photo ${i + 1}">`)
    .join("\n");
  return `<!doctype html><html><head><title>Spring Lake Dog Grooming</title></head><body>
<section class="hero"><h1>Spring Lake Dog Grooming</h1>
<p>Warm, professional dog grooming in Spring Lake, Michigan — baths, haircuts, nail trims and more for happy dogs.</p>
<img src="assets/images/hero.jpg" alt="Happy groomed dog"></section>
<section class="services"><h2>Our Services</h2>
<div><h3>Baths</h3><p>A gentle bath for your dog.</p></div>
<div><h3>Haircuts</h3><p>A tidy dog haircut.</p></div>
<div><h3>Nail Trims</h3><p>Careful dog nail trims.</p></div></section>
<section class="extras"><h2>More</h2>
${slots}
</section>
<footer><p>Spring Lake Dog Grooming</p></footer>
</body></html>`;
}

function pageWithEmptyGallery(): string {
  return `<!doctype html><html><head><title>Spring Lake Dog Grooming</title></head><body>
<section class="hero"><h1>Spring Lake Dog Grooming</h1>
<p>Warm, professional dog grooming in Spring Lake, Michigan — baths, haircuts, nail trims and more for happy dogs.</p>
<img src="assets/images/hero.jpg" alt="Happy groomed dog"></section>
<section class="services"><h2>Our Services</h2>
<div><h3>Baths</h3><p>A gentle bath for your dog.</p></div>
<div><h3>Haircuts</h3><p>A tidy dog haircut.</p></div>
<div><h3>Nail Trims</h3><p>Careful dog nail trims.</p></div></section>
<section class="gallery" id="gallery"><h2>Gallery</h2>
<div class="gallery-grid"></div>
</section>
<footer><p>Spring Lake Dog Grooming</p></footer>
</body></html>`;
}

function distinctSrcs(fragment: string): Set<string> {
  const out = new Set<string>();
  for (const m of fragment.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/gi)) {
    if (/^(https?:|data:)/i.test(m[1]) || /\.svg($|\?)/i.test(m[1])) continue;
    out.add(m[1]);
  }
  return out;
}

describe("run 13 follow-up — the floor is not starved by earlier failures", () => {
  it("seven failed slot resolves leave the floor its full room: gallery created with 3 verified photos", async () => {
    const transport = makeTransport({
      "index.html": pageWithFailingSlots(),
      "assets/images/hero.jpg": "jpeg-bytes-hero",
    });
    transportHolder.current = transport;
    vi.stubGlobal("fetch", pexelsStub(POOL));

    const report = await enrichStaticSiteVisuals(transport as never, {
      topicKeywords: BRIEF,
    });

    // Setup proof: the slots really did fail and were counted.
    expect(report.imagesFailed).toBeGreaterThanOrEqual(6);
    const html = transport.files.get("index.html")!;
    // The floor still bought its full goal: a gallery carrying 3
    // distinct verified photos (before the fix, the failure-debited
    // room left it a single attempt and it placed at most 1).
    const gallery = html.match(/<section class="litt-gallery"[\s\S]*?<\/section>/i)?.[0] ?? "";
    expect(gallery).not.toBe("");
    expect(distinctSrcs(gallery).size).toBe(3);
    expect(report.floorShortfall).toBeUndefined();
    const fileSet = new Set([...transport.files.keys(), ...savedPaths]);
    const inspection = inspectBriefGallery(html, fileSet);
    expect(inspection.hasGallerySection).toBe(true);
    expect(inspection.distinctPhotos).toBe(3);
    expect(inspection.passed).toBe(true);
  });
});

describe("run 13 follow-up — an authored gallery is removed only after the floor", () => {
  it("a fill that places nothing no longer deletes the section before the floor can fill it", async () => {
    // Stateful supply: the first Pexels searches come back empty
    // (the phase-3.5 fill and top-up, resolving under the shared
    // clock, place nothing — Run 13's shape), then the pool opens
    // up for the floor's fresh-clock batches.
    let pexelsCalls = 0;
    const stub = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
      const u = String(url);
      if (u.includes("api.pexels.com")) {
        pexelsCalls += 1;
        return pexelsResponse(pexelsCalls <= 6 ? [] : POOL);
      }
      if (u.includes("api.openverse.org")) return openverseEmpty();
      return fakeImageResponse(u);
    });
    const transport = makeTransport({
      "index.html": pageWithEmptyGallery(),
      "assets/images/hero.jpg": "jpeg-bytes-hero",
    });
    transportHolder.current = transport;
    vi.stubGlobal("fetch", stub);

    const report = await enrichStaticSiteVisuals(transport as never, {
      topicKeywords: BRIEF,
    });

    const html = transport.files.get("index.html")!;
    // The AUTHORED section (id="gallery") is still on the page and
    // now carries the photos — not removed, not replaced by a
    // second appended gallery.
    expect(html).toContain('id="gallery"');
    expect(html).not.toContain("litt-gallery");
    const authored = html.match(/<section class="gallery" id="gallery">[\s\S]*?<\/section>/i)?.[0] ?? "";
    expect(distinctSrcs(authored).size).toBeGreaterThanOrEqual(3);
    expect(report.removedEmptySections).toEqual([]);
    const fileSet = new Set([...transport.files.keys(), ...savedPaths]);
    const inspection = inspectBriefGallery(html, fileSet);
    expect(inspection.passed).toBe(true);
  });

  it("with no verified supply anywhere, the still-empty authored gallery is removed by the sweep and named on the report", async () => {
    // Run 7's rule survives the deferral: no heading over an empty
    // band on the FINAL page. LoremFlickr-only supply can never
    // verify, so the gallery ends empty and the sweep removes it.
    delete process.env.PEXELS_API_KEY;
    const stub = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
      const u = String(url);
      if (u.includes("api.openverse.org")) return openverseEmpty();
      return fakeImageResponse(u);
    });
    const transport = makeTransport({
      "index.html": pageWithEmptyGallery(),
      "assets/images/hero.jpg": "jpeg-bytes-hero",
    });
    transportHolder.current = transport;
    vi.stubGlobal("fetch", stub);

    const report = await enrichStaticSiteVisuals(transport as never, {
      topicKeywords: BRIEF,
    });

    const html = transport.files.get("index.html")!;
    expect(html).not.toContain('id="gallery"');
    expect(report.removedEmptySections).toContain("Gallery");
    expect(report.floorShortfall).toBeDefined();
  });
});
