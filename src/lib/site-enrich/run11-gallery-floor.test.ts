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
 * Run 11 gallery floor (2026-12-21, Larry's approved package):
 * when the page HAS a gallery section, the gallery itself is
 * topped up to 3 distinct verified photos inside it — the
 * page-wide count no longer carries it. Run 10's page (gallery
 * 2 + hero 1 = 3 page-wide) passed every page-wide count in
 * the pipeline while its gallery sat at 2; these tests pin the
 * gallery-scoped floor on that shape, the recorded shortfall
 * when verified supply runs out, and the no-duplicates rule.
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

function pexelsStub(pool: Array<{ alt: string; file: string }>) {
  return vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
    const u = String(url);
    if (u.includes("api.pexels.com")) {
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
      // A binary-saved asset (the mock insert below) shadows any
      // older file at the same path, as a real overwrite would —
      // the content-hash dedupe reads through here, so a saved
      // photo must be visible with ITS bytes.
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

/** Distinct byte content per photo: the pipeline dedupes by
 *  content hash, so identical stub bytes would make every
 *  photo a "duplicate" of every other (the run10-floor-shape
 *  fixture's trap). Each photo on the page gets its own bytes
 *  ("jpeg-bytes-hero", "jpeg-bytes-salon", …). */

/** Run 10's shape with full copy (so the distilled subject is
 *  the grooming subject the pool verifies against): hero photo,
 *  six described services, and a gallery holding exactly 2. */
function run10FullPage(): string {
  return `<!doctype html><html><head><title>Spring Lake Dog Grooming</title></head><body>
<section class="hero"><h1>Spring Lake Dog Grooming</h1>
<p>Warm, professional dog grooming in Spring Lake, Michigan — baths, haircuts, nail trims and more for happy dogs.</p>
<img src="assets/images/hero.jpg" alt="Happy groomed dog"></section>
<section class="services"><h2>Our Services</h2>
<div><h3>Baths</h3><p>A gentle bath for your dog. [Your price]</p></div>
<div><h3>Haircuts</h3><p>A tidy dog haircut. [Your price]</p></div>
<div><h3>Nail Trims</h3><p>Careful dog nail trims. [Your price]</p></div>
<div><h3>De-shedding</h3><p>De-shedding treatment for your dog. [Your price]</p></div>
<div><h3>Puppy Grooms</h3><p>First grooms for puppies. [Your price]</p></div>
<div><h3>Flea Baths</h3><p>Soothing flea baths for dogs. [Your price]</p></div></section>
<section class="gallery"><h2>Gallery</h2>
<img src="assets/images/salon.jpg" alt="Dog being groomed at the salon">
<img src="assets/images/happy.jpg" alt="Happy dog after its groom">
</section>
<section class="booking"><h2>Book a Groom</h2><form><label>Name <input name="name"></label><button>Request booking</button></form></section>
<footer><p>Spring Lake Dog Grooming</p></footer>
</body></html>`;
}

/** The same page with an EMPTY gallery section. */
function emptyGalleryPage(): string {
  return run10FullPage().replace(
    `<img src="assets/images/salon.jpg" alt="Dog being groomed at the salon">
<img src="assets/images/happy.jpg" alt="Happy dog after its groom">
`,
    "",
  );
}

function gallerySection(html: string): string {
  const m = html.match(/<section\b[^>]*class\s*=\s*["'][^"']*gallery[^"']*["'][^>]*>([\s\S]*?)<\/section>/i);
  return m ? m[1] : "";
}

function distinctSrcs(fragment: string): Set<string> {
  const out = new Set<string>();
  for (const m of fragment.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/gi)) {
    if (/^(https?:|data:)/i.test(m[1]) || /\.svg($|\?)/i.test(m[1])) continue;
    out.add(m[1]);
  }
  return out;
}

/** Paths the mocked insert "saved" this test — the file set the
 *  finale judge would see once the placed assets are real. */
const savedPaths = new Set<string>();
/** The transport the mocked insert persists into, per test —
 *  the real insertAssetFromUrl writes the downloaded bytes to
 *  the workspace, and the content-hash dedupe reads them back,
 *  so the mock must actually save (distinct bytes per photo). */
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

describe("run 11 — the gallery floor tops the gallery itself up", () => {
  it("run-10 shape (2 in gallery + 1 hero): gallery reaches 3 in-gallery and the judge passes the rendered result", async () => {
    const transport = makeTransport({
      "index.html": run10FullPage(),
      "assets/images/hero.jpg": "jpeg-bytes-hero",
      "assets/images/salon.jpg": "jpeg-bytes-salon",
      "assets/images/happy.jpg": "jpeg-bytes-happy",
    });
    transportHolder.current = transport;
    vi.stubGlobal("fetch", pexelsStub(POOL));

    const report = await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords: BRIEF,
    });

    const html = transport.files.get("index.html")!;
    const gallery = gallerySection(html);
    // Three DISTINCT photos inside the gallery — the two it
    // carried plus one new verified photo, no duplicates.
    expect(distinctSrcs(gallery).size).toBe(3);
    expect(report.floorShortfall).toBeUndefined();
    // The finale judge, run over the rendered result with the
    // workspace's real file inventory, passes the gallery.
    const fileSet = new Set([...transport.files.keys(), ...savedPaths]);
    const inspection = inspectBriefGallery(html, fileSet);
    expect(inspection.hasGallerySection).toBe(true);
    expect(inspection.distinctPhotos).toBe(3);
    expect(inspection.passed).toBe(true);
  });

  it("verified supply of only 2: the floor places 2, floorShortfall records the gallery shortfall", async () => {
    const transport = makeTransport({
      "index.html": emptyGalleryPage(),
      "assets/images/hero.jpg": "jpeg-bytes-hero",
    });
    transportHolder.current = transport;
    vi.stubGlobal("fetch", pexelsStub(POOL.slice(0, 2)));

    const report = await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords: BRIEF,
    });

    const html = transport.files.get("index.html")!;
    // Both verified photos were placed into the gallery; the
    // third could not be verified from a 2-photo supply, so the
    // gallery carries 2 — and the shortfall is on the record in
    // gallery scope (the page-wide pair stays 0/0: hero + 2
    // already meets the page-wide minimum).
    expect(distinctSrcs(gallerySection(html)).size).toBe(2);
    expect(report.floorShortfall).toEqual({
      needed: 0,
      placed: 0,
      gallery: { minimum: 3, photos: 2 },
    });
    // And the finale judge names the same gap on the same page.
    const fileSet = new Set([...transport.files.keys(), ...savedPaths]);
    const inspection = inspectBriefGallery(html, fileSet);
    expect(inspection.passed).toBe(false);
    expect(inspection.distinctPhotos).toBe(2);
  });

  it("never duplicates a photo the gallery already carries", async () => {
    // The pool's only photo is the salon photo the gallery
    // already holds (same saved path): the resolve succeeds —
    // the photo verifies — but the top-up must refuse the
    // duplicate placement, leave the gallery at 2 distinct,
    // and record the shortfall rather than pad the count.
    const transport = makeTransport({
      "index.html": run10FullPage(),
      "assets/images/hero.jpg": "jpeg-bytes-hero",
      "assets/images/salon.jpg": "jpeg-bytes-salon",
      "assets/images/happy.jpg": "jpeg-bytes-happy",
    });
    transportHolder.current = transport;
    vi.stubGlobal(
      "fetch",
      pexelsStub([{ alt: "A dog being groomed at a pet salon", file: "salon.jpg" }]),
    );

    const report = await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords: BRIEF,
    });

    const html = transport.files.get("index.html")!;
    const gallery = gallerySection(html);
    // The duplicate WAS resolved (a verified photo came back) —
    // the refusal happened at placement into the gallery.
    expect(report.imagesResolved).toBeGreaterThanOrEqual(1);
    expect(distinctSrcs(gallery).size).toBe(2);
    expect([...gallery.matchAll(/assets\/images\/salon\.jpg/g)]).toHaveLength(1);
    expect(report.floorShortfall?.gallery).toEqual({ minimum: 3, photos: 2 });
  });
});
