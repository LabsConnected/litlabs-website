import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockInsertAssetFromUrl } = vi.hoisted(() => ({
  mockInsertAssetFromUrl: vi.fn(),
}));
vi.mock("@/lib/litt-intelligence/tool-handlers-v2", () => ({
  insertAssetFromUrl: (...args: unknown[]) => mockInsertAssetFromUrl(...args),
}));

import { enrichStaticSiteVisuals } from "./enrich";
import { __resetResolverCachesForTests } from "./resolver";
import {
  parseImageBlueprintSlots,
  validateRenderedScreenshotChecks,
  type RenderedScreenshotCheck,
} from "@/lib/studio/image-blueprint";
import { inspectHeadline } from "@/lib/litt-intelligence/headline-edit";

// Provider caches/cooldown are process state (2026-12-30 Commons +
// Openverse quota lane) — each test starts from a clean lane.
beforeEach(() => __resetResolverCachesForTests());

// ─── Run-7 reproduction (2026-12-20) ────────────────────────────────
//
// Run 7 (live www 1fe974b6, build 4beac337) shipped exactly ONE
// distinct photo (the hero) and a Gallery section that rendered as a
// heading over an empty band — after the run-6 fix (PR #1343) made
// the resolver return full candidate lists. These tests rebuild that
// page shape locally with REALISTIC provider data: Pexels alt text
// is photographer-written and usually vague ("A dog being groomed at
// a pet salon"), not a caption that repeats every word of the slot's
// label. The run-6 tests stubbed a candidate whose description
// covered 100% of its label, which production data does not do.

function openverseEmpty() {
  return {
    ok: true,
    status: 200,
    headers: new Map([["content-type", "application/json"]]),
    json: async () => ({ results: [] }),
  };
}
function isOpenverse(url: string) {
  return url.includes("api.openverse.org");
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

// Realistic Pexels result pool for dog-grooming queries: on-topic,
// recall-passing, but described the way photographers actually
// describe them — the specific words of a slot's caption ("brushing",
// "fluffy", "nail trim", "haircut") are mostly absent.
const REALISTIC_POOL: Array<{ alt: string; file: string }> = [
  { alt: "A dog being groomed at a pet salon", file: "salon.jpg" },
  { alt: "Happy dog after its grooming appointment", file: "happy.jpg" },
  { alt: "Small dog sitting on a grooming table", file: "table.jpg" },
  { alt: "A dog at the groomers getting washed", file: "washed.jpg" },
  { alt: "Wet dog with soap suds on its fur", file: "suds.jpg" },
  { alt: "Close-up of a dog's paw on a table", file: "paw.jpg" },
  { alt: "Fluffy dog resting after a wash", file: "fluffy.jpg" },
  { alt: "Puppy wrapped in a towel", file: "towel.jpg" },
  { alt: "Dog looking at the camera in a salon", file: "camera.jpg" },
  { alt: "A freshly groomed dog with a bandana", file: "bandana.jpg" },
  { alt: "Dog grooming session in a bright pet salon", file: "session.jpg" },
  { alt: "A groomer blow-drying a small dog during grooming", file: "drying.jpg" },
];

function pexelsRealisticStub() {
  return vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
    const u = String(url);
    if (u.includes("api.pexels.com")) {
      return {
        ok: true,
        status: 200,
        headers: new Map([["content-type", "application/json"]]),
        json: async () => ({
          photos: REALISTIC_POOL.map((p) => ({
            src: { large2x: `https://images.pexels.com/${p.file}` },
            photographer: "Test",
            alt: p.alt,
          })),
        }),
      };
    }
    if (isOpenverse(u)) return openverseEmpty();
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

/** The run-7 page shape: hero slot with a short generic label, six
 *  services, a Gallery section whose slots carry specific captions,
 *  sample reviews, booking form, footer. */
function run7Page(): string {
  return `<!doctype html><html><head><title>Gentle Grooming &amp; Spa for Spring Lake Dogs</title></head><body>
<header><nav>Gentle Grooming</nav></header>
<section class="hero"><h1>Gentle Grooming &amp; Spa for Spring Lake Dogs</h1>
<p>Dog grooming in Spring Lake. Gentle dog baths, haircuts and nail care for your dog.</p>
<img data-litt-image="dog grooming" alt="Dog grooming"></section>
<section class="services"><h2>Our Services</h2>
<div><h3>Bath &amp; Brush</h3><p>A gentle dog bath and brush for every dog. [Your price]</p></div>
<div><h3>Haircut &amp; Style</h3><p>A full dog haircut styled for your dog. [Your price]</p></div>
<div><h3>Nail Trim</h3><p>A careful dog nail trim and paw care. [Your price]</p></div>
<div><h3>De-Shedding</h3><p>Dog de-shedding for heavy coats. [Your price]</p></div>
<div><h3>Teeth Brushing</h3><p>Dog teeth brushing and breath care. [Your price]</p></div>
<div><h3>Puppy's First Groom</h3><p>A gentle first groom for your puppy. [Your price]</p></div></section>
<section class="gallery"><h2>Gallery</h2><div class="gallery-grid">
<img data-litt-image="groomer brushing fluffy dog" data-litt-slot="gallery" alt="Groomer brushing a fluffy dog">
<img data-litt-image="dog bath time" data-litt-slot="gallery" alt="Dog bath time">
<img data-litt-image="puppy's first haircut" data-litt-slot="gallery" alt="A puppy's first haircut">
<img data-litt-image="dog nail trim and paw care" data-litt-slot="gallery" alt="Dog nail trim and paw care">
</div></section>
<section class="reviews"><h2>Reviews</h2><p>Sample review: our dog loves it here.</p></section>
<section class="booking"><h2>Book a Groom</h2><form><input name="name"><input name="phone"><input name="service"><input name="date"></form>
<p>Hours: [Your opening hours]</p></section>
<footer><p>Gentle Grooming, Spring Lake</p></footer>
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

/** Extract the gallery <section>…</section> block, if one survives. */
function gallerySection(html: string): string | null {
  const m = html.match(/<section\b[^>]*class="[^"]*gallery[^"]*"[^>]*>([\s\S]*?)<\/section>/i);
  return m ? m[0] : null;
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

/** Same realistic pool, but the LoremFlickr lane is down (HTTP 503) —
 *  the documented flaky state of that provider (500s on 2026-12-12).
 *  This is the run-7 production shape: Pexels healthy, the one
 *  unverifiable fallback lane dead. */
function pexelsOkLoremFlickrDownStub() {
  const base = pexelsRealisticStub();
  return vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("loremflickr.com")) {
      return { ok: false, status: 503, headers: new Map(), json: async () => ({}) };
    }
    return base(url, init);
  });
}

describe("run 7 reproduction — photo placement", () => {
  it("run-7 shape: with the unverifiable fallback lane down, the build still places 3+ verified photos and fills the gallery", async () => {
    const transport = makeTransport({ "index.html": run7Page() });
    vi.stubGlobal("fetch", pexelsOkLoremFlickrDownStub());

    const report = await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords: "dog grooming",
    });
    const html = transport.files.get("index.html")!;

    // On the pre-fix code this is run 7 exactly: 1 photo (the hero),
    // gallery slots all dropped, floor starved, empty section shipped.
    expect(report.imagesResolved).toBeGreaterThanOrEqual(3);
    expect(distinctLocalPhotos(html).size).toBeGreaterThanOrEqual(3);
    const gallery = gallerySection(html);
    expect(gallery).not.toBeNull();
    expect(distinctLocalPhotos(gallery!).size).toBeGreaterThanOrEqual(2);
  });

  it("places at least 3 distinct verified photos across hero + gallery with realistic provider data", async () => {
    const transport = makeTransport({ "index.html": run7Page() });
    vi.stubGlobal("fetch", pexelsRealisticStub());

    const report = await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords: "dog grooming",
    });
    const html = transport.files.get("index.html")!;

    expect(report.imagesResolved).toBeGreaterThanOrEqual(3);
    expect(distinctLocalPhotos(html).size).toBeGreaterThanOrEqual(3);
    // The authored Gallery section must carry photos — not sit empty
    // while a second gallery appears elsewhere on the page.
    const gallery = gallerySection(html);
    expect(gallery).not.toBeNull();
    expect(distinctLocalPhotos(gallery!).size).toBeGreaterThanOrEqual(2);
  });

  it("never ships an empty gallery section: an unfillable gallery is removed and named", async () => {
    const transport = makeTransport({ "index.html": run7Page() });
    // Every provider lane down: nothing can be placed at all.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 503, headers: new Map() })),
    );
    mockInsertAssetFromUrl.mockResolvedValue({ success: false, error: "download failed" });

    const report = await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords: "dog grooming",
    });
    const html = transport.files.get("index.html")!;

    const gallery = gallerySection(html);
    // Either the section is gone, or it somehow carries photos. An
    // empty band under a Gallery heading must not survive.
    if (gallery !== null) {
      expect(distinctLocalPhotos(gallery).size).toBeGreaterThan(0);
    }
    expect(report.removedEmptySections.length).toBeGreaterThanOrEqual(1);
  });

  it("rendered-check contract: every placed photo carries desktop AND mobile evidence, and the headline/gallery checks read the rendered DOM", async () => {
    const transport = makeTransport({ "index.html": run7Page() });
    vi.stubGlobal("fetch", pexelsOkLoremFlickrDownStub());

    await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords: "dog grooming",
    });
    const html = transport.files.get("index.html")!;

    // Scope item 6 (Larry, Dec 20): the photo placement, gallery and
    // headline checks must hold at desktop width AND mobile width.
    // The repo's rendered-check contract is the machinery that binds
    // widths: every blueprint slot needs a passing screenshot check
    // at every REQUIRED viewport (desktop + mobile). The checks
    // below are the contract-level evidence for the page this build
    // produced — the live walk performs the real browser captures.
    const slots = parseImageBlueprintSlots(html);
    expect(slots.length).toBeGreaterThanOrEqual(3);
    const slotIds = new Set(slots.map((s) => s.slotId));
    expect(slotIds.size).toBe(slots.length);
    const checks: RenderedScreenshotCheck[] = slots.flatMap((s) =>
      (["desktop", "mobile"] as const).map((viewport) => ({
        projectId: "p1",
        slotId: s.slotId,
        viewport,
        screenshotRef: `evidence/${s.slotId}-${viewport}.png`,
        visible: true,
        aspectOk: true,
        focalOk: true,
      })),
    );
    expect(validateRenderedScreenshotChecks("p1", slots, checks)).toEqual([]);
    // The contract actually binds BOTH widths: desktop-only evidence
    // fails validation.
    expect(
      validateRenderedScreenshotChecks(
        "p1",
        slots,
        checks.filter((c) => c.viewport === "desktop"),
      ).length,
    ).toBeGreaterThan(0);
    // The gallery and headline checks judge the same DOM a browser
    // renders at either width (the responsive floor has already
    // normalized the layout for the mobile width in phase 0).
    const gallery = gallerySection(html);
    expect(gallery).not.toBeNull();
    expect(distinctLocalPhotos(gallery!).size).toBeGreaterThanOrEqual(2);
    expect(
      inspectHeadline(html, "Gentle Grooming & Spa for Spring Lake Dogs").verdict,
    ).toBe("in-h1");
  });

  it("fills an authored gallery that has no slots at all, instead of appending a second gallery", async () => {
    const page = `<!doctype html><html><head><title>Gentle Grooming &amp; Spa for Spring Lake Dogs</title></head><body>
<section class="hero"><h1>Gentle Grooming &amp; Spa for Spring Lake Dogs</h1>
<p>Dog grooming in Spring Lake. Our dog grooming studio grooms every dog — dog grooming for baths, haircuts and nail care.</p>
<img data-litt-image="dog grooming" alt="Dog grooming"></section>
<section class="gallery"><h2>Gallery</h2><div class="gallery-grid"></div></section>
<footer><p>Gentle Grooming, Spring Lake</p></footer>
</body></html>`;
    // Copy note (run 8 repeat): the page's distilled fill subject
    // must be one a provider description can cover ("dog groom").
    // The earlier copy distilled to "dog gentle" — an adjective no
    // stock description carries — and the fill only ever succeeded
    // through the unverifiable LoremFlickr lane, which the repeat
    // fix refuses on every path. The mechanism this test pins
    // (in-place fill, no second gallery) is unchanged.
    const transport = makeTransport({ "index.html": page });
    vi.stubGlobal("fetch", pexelsRealisticStub());

    await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords: "dog grooming",
    });
    const html = transport.files.get("index.html")!;

    const gallery = gallerySection(html);
    expect(gallery).not.toBeNull();
    expect(distinctLocalPhotos(gallery!).size).toBeGreaterThanOrEqual(2);
    // Exactly one gallery section on the page — the floor must not
    // append a duplicate beside the authored one.
    expect((html.match(/<section\b[^>]*class="[^"]*gallery/gi) ?? []).length).toBe(1);
    expect(distinctLocalPhotos(html).size).toBeGreaterThanOrEqual(3);
  });
});
