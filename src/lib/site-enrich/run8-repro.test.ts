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
 * Run-8 regression (2026-12-20): the page was authored with exactly
 * two image slots (hero + one gallery slot) and both placed, so the
 * page shipped with 2 distinct photos — the gallery-integrity fill
 * only fired for EMPTY galleries, and nothing added a slot to reach
 * the 3-distinct minimum. The same build's gallery photo carried the
 * provider description "veterinarian examining puppy": it verified
 * against the degenerated bare-animal subject on the shared token
 * "puppy". These fixtures are run 8's shape; both defects failed
 * here before the fix (2 photos, one of them the unverifiable
 * LoremFlickr lane's; the vet candidate admissible at the verifier).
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
  { alt: "Puppy wrapped in a towel", file: "towel.jpg" },
  { alt: "Dog looking at the camera in a salon", file: "camera.jpg" },
  { alt: "A freshly groomed dog with a bandana", file: "bandana.jpg" },
  { alt: "Dog grooming session in a bright pet salon", file: "session.jpg" },
  { alt: "A groomer blow-drying a small dog during grooming", file: "drying.jpg" },
  // The run-8 interloper: a vet-exam photo in the provider pool.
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

/** Run-8 shape: hero slot + ONE gallery slot = two slots total;
 *  service-area copy repeating location tokens the way run 8's page
 *  did (which is what poisons the photo floor's keyword string). */
function run8Page(): string {
  return `<!doctype html><html><head><title>Gentle Grooming &amp; Spa for Spring Lake Dogs</title></head><body>
<header><nav>Gentle Grooming</nav></header>
<section class="hero"><h1>Gentle Grooming &amp; Spa for Spring Lake Dogs</h1>
<p>Dog grooming in Spring Lake. Gentle dog baths, haircuts and nail care for your dog.</p>
<img data-litt-image="dog grooming" alt="Dog grooming"></section>
<section class="services"><h2>Our Services</h2>
<div><h3>Bath &amp; Brush</h3><p>A gentle dog bath and brush for every dog. [Your price]</p></div>
<div><h3>Full Groom</h3><p>A full dog groom styled for your dog. [Your price]</p></div>
<div><h3>Puppy's First Groom</h3><p>A gentle first groom for your puppy. [Your price]</p></div>
<div><h3>De-Shedding</h3><p>Dog de-shedding for heavy coats. [Your price]</p></div>
<div><h3>Nail Trim</h3><p>A careful dog nail trim and paw care. [Your price]</p></div>
<div><h3>Teeth Brushing</h3><p>Dog teeth brushing and breath care. [Your price]</p></div></section>
<section class="gallery"><h2>Gallery</h2><div class="gallery-grid">
<img data-litt-image="dog grooming" data-litt-slot="gallery" alt="Dog grooming">
</div></section>
<section class="area"><h2>Service Area</h2><p>We groom dogs across Spring Lake, Grand Haven, Ferrysburg and Fruitport. Spring Lake dog owners trust our gentle grooming.</p></section>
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

function galleryPhotoCount(html: string): number {
  const section = html.match(/<section\b[^>]*class="[^"]*gallery[^"]*"[^>]*>([\s\S]*?)<\/section>/i);
  if (!section) return 0;
  return [...section[1].matchAll(/<img\b[^>]*\bsrc="(?!https?:|data:)([^"]+)"/gi)].length;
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

describe("run 8 — two-slot authored page reaches the photo minimum", () => {
  it("tops the authored gallery up in place: ≥3 distinct verified photos, gallery multi-photo", async () => {
    const transport = makeTransport({ "index.html": run8Page() });
    vi.stubGlobal("fetch", pexelsStub());

    const report = await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords: "dog grooming",
    });
    const html = transport.files.get("index.html")!;
    const distinct = distinctLocalPhotos(html);

    // At least 3 distinct photos page-wide (run 8 shipped exactly 2).
    expect(distinct.size).toBeGreaterThanOrEqual(3);
    // Every placed photo is a verified pool photo — never the vet
    // interloper, never a keyword-constructed unverifiable URL.
    for (const src of distinct) {
      expect(POOL_FILES.has(src.split("/").pop()!)).toBe(true);
    }
    expect([...distinct].some((s) => s.includes("vet.jpg"))).toBe(false);
    // The authored gallery itself grew — hero + a multi-photo gallery.
    expect(galleryPhotoCount(html)).toBeGreaterThanOrEqual(2);
    // Nothing on the page rode in as "placed without verification".
    expect(report.galleryUnverified).toEqual([]);
  });

  it("still reaches the minimum when the unverifiable lane is down", async () => {
    const transport = makeTransport({ "index.html": run8Page() });
    const base = pexelsStub();
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("loremflickr.com")) {
        return { ok: false, status: 503, headers: new Map(), json: async () => ({}) };
      }
      return base(url, init);
    }));

    await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords: "dog grooming",
    });
    const html = transport.files.get("index.html")!;
    const distinct = distinctLocalPhotos(html);
    expect(distinct.size).toBeGreaterThanOrEqual(3);
    expect([...distinct].some((s) => s.includes("vet.jpg"))).toBe(false);
    expect(galleryPhotoCount(html)).toBeGreaterThanOrEqual(2);
  });
});
