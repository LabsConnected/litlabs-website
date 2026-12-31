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
 * Run 10 diagnosis, Q3 (2026-12-21, live 903f6b5c): did the
 * enrichment floor record a floorShortfall on run 10's shape —
 * a page whose gallery holds 2 verified photos with 1 more hero
 * photo elsewhere (3 distinct page-wide)?
 *
 * Answer at diagnosis time: NO — and by the floor's own
 * definition there was nothing to record. The floor's minimum
 * (MIN_REAL_PHOTOS) was a PAGE-WIDE count: phase 3.5's top-up
 * and the phase-4 floor both measured countLocalPhotos over the
 * whole entry page, hero included. Run 10's page already met
 * the page-wide minimum, so the floor owed nothing, placed
 * nothing, and floorShortfall stayed unset — the run's status
 * surfacing for floorShortfall (maybeEnrichStaticSiteVisuals)
 * never saw one. The gap lived in the finale judge's identical
 * page-wide count (see run10-gallery-judge.test.ts), not in the
 * floor's honesty: the floor reports its shortfall faithfully
 * whenever ITS minimum is unmet (run9-repro.test.ts).
 *
 * Run 11 (2026-12-21, Larry's approved package) supersedes the
 * floor half of that pin: the floor now tops the GALLERY itself
 * up to the in-gallery minimum when the page has one, and
 * records the gallery-scoped shortfall (floorShortfall.gallery)
 * when verified supply cannot. The two tests below pin the new
 * contract on the same page shape: with a pool whose photos
 * verify against the page's distilled subject, the gallery
 * reaches 3 and no shortfall is recorded; with the original
 * pool — whose descriptions cannot cover this page's distilled
 * subject ("dog groom": no pool alt names grooming) — verified-or-
 * nothing holds, nothing unverifiable is placed, and the
 * gallery shortfall IS recorded.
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
  { alt: "A dog sitting in a park", file: "park.jpg" },
  { alt: "Happy dog running on grass", file: "grass.jpg" },
  { alt: "Small dog looking at the camera", file: "camera.jpg" },
];

/** The same pool with one description that covers this page's
 *  distilled subject ("dog groom"): a photo of a dog being
 *  groomed verifies where dog-only alts cannot. */
const COVERING_POOL: Array<{ alt: string; file: string }> = [
  { alt: "A dog being groomed at a pet salon", file: "salon2.jpg" },
  { alt: "Happy dog after its grooming appointment", file: "happy2.jpg" },
  { alt: "A small dog in the bath on a grooming table", file: "table.jpg" },
];

function pexelsStub(pool: Array<{ alt: string; file: string }> = POOL) {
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
      const c = map.get(p);
      if (c === undefined) throw new Error(`ENOENT ${p}`);
      return { content: c, size: c.length };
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

/** Run 10's shape at enrichment time: gallery section with 2
 *  verified photos + 1 hero photo = 3 distinct page-wide. */
function run10Page(): string {
  return `<!doctype html><html><head><title>Spring Lake Dog Grooming</title></head><body>
<section class="hero"><h1>Spring Lake Dog Grooming</h1>
<p>Warm, professional dog grooming in Spring Lake, Michigan — baths, haircuts, nail trims and more for happy dogs.</p>
<img src="assets/images/hero.jpg" alt="Happy groomed dog"></section>
<section class="services"><h2>Our Services</h2>
<div><h3>Baths</h3><p>A gentle bath. [Your price]</p></div>
<div><h3>Flea Baths</h3><p>Soothing flea baths. [Your price]</p></div></section>
<section class="gallery"><h2>Gallery</h2>
<img src="assets/images/salon.jpg" alt="Dog being groomed at the salon">
<img src="assets/images/happy.jpg" alt="Happy dog after its groom">
</section>
<section class="booking"><h2>Book a Groom</h2><form><label>Name <input name="name"></label><button>Request booking</button></form></section>
<footer><p>Spring Lake Dog Grooming</p></footer>
</body></html>`;
}

function galleryImgCount(html: string): number {
  const m = html.match(/<section\b[^>]*class\s*=\s*["'][^"']*gallery[^"']*["'][^>]*>([\s\S]*?)<\/section>/i);
  if (!m) return 0;
  return [...m[1].matchAll(/<img\b/gi)].length;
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

describe("run 10's shape under the run-11 floor — the gallery is topped up itself", () => {
  it("tops the gallery up to 3 in-gallery when verified supply covers the subject", async () => {
    const transport = makeTransport({
      "index.html": run10Page(),
      "assets/images/hero.jpg": "jpeg-bytes",
      "assets/images/salon.jpg": "jpeg-bytes",
      "assets/images/happy.jpg": "jpeg-bytes",
    });
    vi.stubGlobal("fetch", pexelsStub(COVERING_POOL));

    const report = await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords:
        "Build a website for my dog grooming business in Spring Lake, Michigan. We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths. Make it warm and professional with photos of happy groomed dogs, a services section, a gallery, and a booking form.",
    });

    const html = transport.files.get("index.html")!;
    // The gallery ITSELF now carries the minimum — the hero no
    // longer carries it to a page-wide pass.
    expect(galleryImgCount(html)).toBe(3);
    expect(report.floorShortfall).toBeUndefined();
  });

  it("records the gallery shortfall when no pool photo can verify against the subject", async () => {
    const transport = makeTransport({
      "index.html": run10Page(),
      "assets/images/hero.jpg": "jpeg-bytes",
      "assets/images/salon.jpg": "jpeg-bytes",
      "assets/images/happy.jpg": "jpeg-bytes",
    });
    vi.stubGlobal("fetch", pexelsStub());

    const report = await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords:
        "Build a website for my dog grooming business in Spring Lake, Michigan. We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths. Make it warm and professional with photos of happy groomed dogs, a services section, a gallery, and a booking form.",
    });

    const html = transport.files.get("index.html")!;
    // Verified-or-nothing held: the dog-only pool descriptions
    // do not cover this page's distilled subject ("dog groom"),
    // so nothing was placed — and the shortfall is now RECORDED
    // in gallery scope instead of the old silence (the page-wide
    // pair stays 0/0: the page-wide floor owed nothing).
    expect(galleryImgCount(html)).toBe(2);
    expect(report.floorShortfall).toEqual({
      needed: 0,
      placed: 0,
      gallery: { minimum: 3, photos: 2 },
    });
  });
});
