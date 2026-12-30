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
 * Run 13 alt truth (2026-12-21): the walk found alt texts that did
 * not match the rendered images. Two alt sources were synthetic:
 * phase-1 slot materialization left the slot's SEARCH KEYWORDS in
 * the alt (compose writes alt = keywords), and gallery fill wrote
 * `${subject} — photo ${n}` — both describe the query, not the
 * photo. Placement now carries the winning candidate's OWN provider
 * description back from resolveImage, and both writers use it as
 * the alt: the alt states what the provider says the photo shows —
 * the same text verification judged. The synthetic forms remain
 * only when a provider returned no description at all.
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
  { alt: "A happy dog being washed with soap suds in a grooming tub", file: "tub.jpg" },
  { alt: "A small dog sitting on a grooming table after a haircut", file: "table2.jpg" },
  { alt: "A puppy wrapped in a towel after its first bath at the salon", file: "towel2.jpg" },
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

function pageWithGallery(inner: string): string {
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
${inner}
</section>
<section class="booking"><h2>Book a Groom</h2><form><label>Name <input name="name"></label><button>Request booking</button></form></section>
<footer><p>Spring Lake Dog Grooming</p></footer>
</body></html>`;
}

const transportHolder: { current: ReturnType<typeof makeTransport> | null } = {
  current: null,
};

beforeEach(() => {
  vi.restoreAllMocks();
  mockInsertAssetFromUrl.mockReset();
  transportHolder.current = null;
  process.env.PEXELS_API_KEY = "test-key";
  mockInsertAssetFromUrl.mockImplementation(async (url: string) => {
    const name = `assets/images/${String(url).split("/").pop()}`;
    transportHolder.current?.binary.set(
      name,
      Buffer.from(`downloaded-photo-bytes:${name}`, "utf8").toString("base64"),
    );
    return { success: true, path: name, sitePath: name, sizeBytes: 120_000 };
  });
});

describe("run 13 — alt truth", () => {
  it("a compose gallery slot's alt becomes the placed photo's own provider description, not the search keywords", async () => {
    // Compose's gallery slot shape: data-litt-image keywords and
    // alt = the same keywords, no src.
    const page = pageWithGallery(
      `<img data-litt-image="dog grooming bath" data-litt-slot="gallery" alt="dog grooming bath">`,
    );
    const transport = makeTransport({
      "index.html": page,
      "assets/images/hero.jpg": "jpeg-bytes-hero",
    });
    transportHolder.current = transport;
    vi.stubGlobal("fetch", pexelsStub(POOL));

    await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords: BRIEF,
    });

    const html = transport.files.get("index.html")!;
    // The keyword alt is gone; the placed photo carries its own
    // provider description.
    expect(html).not.toContain('alt="dog grooming bath"');
    expect(html).toContain(`alt="${POOL[0].alt}"`);
  });

  it("gallery fill photos carry their own provider descriptions, not the synthetic subject — photo N form", async () => {
    const transport = makeTransport({
      "index.html": pageWithGallery(""),
      "assets/images/hero.jpg": "jpeg-bytes-hero",
    });
    transportHolder.current = transport;
    vi.stubGlobal("fetch", pexelsStub(POOL));

    await enrichStaticSiteVisuals(transport as never, {
      projectId: "p1",
      topicKeywords: BRIEF,
    });

    const html = transport.files.get("index.html")!;
    const gallery = html.match(/<section\b[^>]*class\s*=\s*["'][^"']*gallery[^"']*["'][^>]*>([\s\S]*?)<\/section>/i)?.[1] ?? "";
    const alts = [...gallery.matchAll(/<img\b[^>]*\balt="([^"]*)"/gi)].map((m) => m[1]);
    expect(alts.length).toBeGreaterThanOrEqual(2);
    for (const alt of alts) {
      expect(alt).not.toMatch(/— photo \d+$/);
      expect(POOL.map((p) => p.alt)).toContain(alt);
    }
  });
});
