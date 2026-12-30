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
 * Run-8 REPEAT regression (2026-12-20, live ac0143c0): the round-2
 * fixes held (six services, 3-photo count, headline edit), but of
 * the 3 distinct photos only the hero was relevant:
 *  (1) a gallery photo labelled "groom lake — photo 2" was a desert
 *      dirt-road LANDSCAPE — the place token "lake" (Spring Lake)
 *      became the distilled photo subject, and the one lane that
 *      placed it (LoremFlickr) carries no description to verify;
 *  (2) the vet-exam photo (alt "veterinarian examining puppy")
 *      shipped AGAIN — its slot label named the vet domain itself,
 *      so the label-level domain rule stood down and coverage
 *      against its own label was 1.0; the page's subject was never
 *      consulted;
 *  (3) the desert photo appeared only in the AFTER-edit preview —
 *      enrichment re-runs after ANY HTML-touching mutation, so the
 *      headline edit's own pass topped the gallery up behind a
 *      closing that claimed a text-only change.
 * Each test below fails on the pre-fix code for the stated reason.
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

/** Grooming pool whose descriptions cover "groom"/"dog" but never
 *  the place token "lake" — the pool the repeat's top-up faced. */
const POOL: Array<{ alt: string; file: string }> = [
  { alt: "A dog being groomed at a pet salon", file: "salon.jpg" },
  { alt: "Happy dog after its grooming appointment", file: "happy.jpg" },
  { alt: "Small dog sitting on a grooming table", file: "table.jpg" },
  { alt: "A dog at the groomers getting washed", file: "washed.jpg" },
  { alt: "Wet dog with soap suds on its fur", file: "suds.jpg" },
  { alt: "Puppy wrapped in a towel after a bath", file: "towel.jpg" },
  { alt: "Dog looking at the camera in a salon", file: "camera.jpg" },
  { alt: "A freshly groomed dog with a bandana", file: "bandana.jpg" },
  // The repeat's interloper, offered to a slot that names it.
  { alt: "veterinarian examining puppy", file: "vet.jpg" },
];
const POOL_FILES = new Set(POOL.map((p) => p.file));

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

/** No metadata lanes at all: no Pexels key, Openverse empty — the
 *  resolver's only remaining lane is LoremFlickr, whose candidates
 *  carry no description. */
function unverifiableOnlyStub() {
  return vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
    const u = String(url);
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

/**
 * The repeat's page shape at the moment the headline edit ran:
 * hero placed + ONE gallery photo = 2 distinct photos, and body
 * copy whose frequency distillation is place-poisoned — "groom"
 * and "lake" are the two most frequent content tokens (the
 * business is in Spring Lake and says so, often), ahead of "dog".
 * Pre-fix the gallery top-up's subject is literally "groom lake".
 */
function repeatPage(): string {
  return `<!doctype html><html><head><title>Spring Lake Dog Grooming</title></head><body>
<section class="hero"><h1>Grooming by the Lake</h1>
<p>Dog grooming in Spring Lake. Our grooming studio keeps every dog fresh — grooming, grooming, and more grooming, right here by the lake in Spring Lake.</p>
<img src="assets/images/hero.jpg" alt="Dog grooming"></section>
<section class="services"><h2>Our Services</h2>
<div><h3>Bath &amp; Brush</h3><p>A gentle bath. [Your price]</p></div>
<div><h3>Full Groom</h3><p>A full groom. [Your price]</p></div></section>
<section class="gallery"><h2>Gallery</h2><div class="gallery-grid">
<img src="assets/images/gallery1.jpg" alt="Happy groomed dog">
</div></section>
<section class="area"><h2>Service Area</h2><p>Spring Lake dog owners trust our grooming. Lake days mean muddy paws — Spring Lake grooming keeps your dog fresh after every lake walk.</p></section>
</body></html>`;
}

function repeatFiles(): Record<string, string> {
  return {
    "index.html": repeatPage(),
    "assets/images/hero.jpg": JPEG_STUB,
    "assets/images/gallery1.jpg": JPEG_STUB,
  };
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

describe("run 8 repeat — Defect A: place tokens and the unverifiable lane", () => {
  it("tops the gallery up with verified grooming photos, not the place-token subject", async () => {
    // Pre-fix: the top-up's subject is "groom lake"; every pool
    // description covers "groom" but not "lake" (0.5 < 0.6), the
    // swaps exhaust, and the page stays at 2 photos. Post-fix the
    // place tokens are stripped before the subject is cut, the
    // subject is "groom dog", and the top-up verifies and places.
    const transport = makeTransport(repeatFiles());
    vi.stubGlobal("fetch", pexelsStub());

    const report = await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords: "dog grooming business in Spring Lake",
    });
    const html = transport.files.get("index.html")!;
    const distinct = distinctLocalPhotos(html);
    expect(distinct.size).toBeGreaterThanOrEqual(3);
    for (const src of distinct) {
      const file = src.split("/").pop()!;
      expect(POOL_FILES.has(file) || file === "hero.jpg" || file === "gallery1.jpg").toBe(true);
    }
    expect(report.galleryUnverified).toEqual([]);
  });

  it("never places an unverifiable photo: the desert-landscape lane is refused", async () => {
    // Pre-fix: with no metadata lane up, the top-up resolves
    // "groom lake" through LoremFlickr and PLACES whatever it
    // serves — production's desert dirt road — recording it as
    // "placed without verification". Post-fix the candidate is
    // refused, the gallery keeps its 2 real photos, and the report
    // names the non-placement plainly.
    delete process.env.PEXELS_API_KEY;
    const transport = makeTransport(repeatFiles());
    vi.stubGlobal("fetch", unverifiableOnlyStub());

    const report = await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords: "dog grooming business in Spring Lake",
    });
    const html = transport.files.get("index.html")!;
    expect(distinctLocalPhotos(html).size).toBe(2);
    expect(report.galleryUnverified.length).toBeGreaterThan(0);
    for (const note of report.galleryUnverified) {
      expect(note).toContain("not placed");
      expect(note).not.toContain("placed without verification");
    }
  });

  it("the real-photo floor places nothing when only unverifiable candidates exist", async () => {
    // Pre-fix: a slotless page at 0 photos gets a floor gallery of
    // LoremFlickr photos — 3 unchecked images counted toward the
    // minimum. Post-fix the floor honestly places none.
    delete process.env.PEXELS_API_KEY;
    const page = `<!doctype html><html><head><title>Spring Lake Dog Grooming</title></head><body>
<h1>Grooming by the Lake</h1>
<p>Dog grooming in Spring Lake. Our grooming studio keeps every dog fresh — grooming, grooming, and more grooming, right here by the lake in Spring Lake.</p>
<p>Spring Lake dog owners trust our grooming. Lake days mean muddy paws — Spring Lake grooming keeps your dog fresh after every lake walk.</p>
</body></html>`;
    const transport = makeTransport({ "index.html": page });
    vi.stubGlobal("fetch", unverifiableOnlyStub());

    await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords: "dog grooming business in Spring Lake",
    });
    const html = transport.files.get("index.html")!;
    expect(distinctLocalPhotos(html).size).toBe(0);
  });
});

describe("run 8 repeat — Defect A: the vet photo under its own vet label", () => {
  it("does not place the vet-exam photo into a grooming page's vet-labelled slot", async () => {
    // Pre-fix: the slot's label names the vet domain, the
    // label-level stand-down waves the vet photo through at
    // coverage 1.0, and it ships in the grooming gallery for the
    // third consecutive run. Post-fix the PAGE's subject arbitrates
    // the domain rule: the vet candidate is a mismatch, named in
    // the rejections, and never reaches the page.
    const page = `<!doctype html><html><head><title>Gentle Grooming &amp; Spa for Spring Lake Dogs</title></head><body>
<section class="hero"><h1>Gentle Grooming &amp; Spa for Spring Lake Dogs</h1>
<p>Dog grooming in Spring Lake. Gentle dog baths, haircuts and nail care for your dog.</p>
<img data-litt-image="dog grooming" alt="Dog grooming"></section>
<section class="services"><h2>Our Services</h2>
<div><h3>Bath &amp; Brush</h3><p>A gentle dog bath and brush for every dog. [Your price]</p></div>
<div><h3>Full Groom</h3><p>A full dog groom styled for your dog. [Your price]</p></div></section>
<section class="gallery"><h2>Gallery</h2><div class="gallery-grid">
<img data-litt-image="veterinarian examining puppy" data-litt-slot="gallery" alt="veterinarian examining puppy">
</div></section>
<section class="area"><h2>Service Area</h2><p>We groom dogs across Spring Lake. Spring Lake dog owners trust our gentle grooming.</p></section>
</body></html>`;
    const transport = makeTransport({ "index.html": page });
    vi.stubGlobal("fetch", pexelsStub());

    const report = await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords:
        "Build a website for my dog grooming business in Spring Lake, Michigan. We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths.",
    });
    const html = transport.files.get("index.html")!;
    expect(html).not.toContain("vet.jpg");
    expect(
      report.galleryRejections.some((r) => /vet\/medical exam/i.test(r)),
    ).toBe(true);
  });
});

describe("run 8 repeat — Defect C: an edit run cannot invent placements", () => {
  it("authored scope leaves the page's photos untouched and reports the suppression", async () => {
    // The repeat's headline edit re-ran enrichment over this exact
    // page shape and the top-up added a photo behind a text-only
    // closing. In authored scope the fill/top-up/floor phases do
    // not run: the photo count is unchanged and the shortfall is
    // reported as suppressed placements. (On pre-fix code the
    // option does not exist and the top-up fires.)
    const transport = makeTransport(repeatFiles());
    vi.stubGlobal("fetch", pexelsStub());

    const report = await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords: "Change the main headline to: Spring Lake's happiest dogs start here",
      placementScope: "authored",
    });
    const html = transport.files.get("index.html")!;
    expect(distinctLocalPhotos(html).size).toBe(2);
    expect(report.suppressedPlacements).toBeGreaterThanOrEqual(1);
    expect(report.imagesResolved).toBe(0);
  });
});
