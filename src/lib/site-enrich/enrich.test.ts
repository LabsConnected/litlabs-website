import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockInsertAssetFromUrl } = vi.hoisted(() => ({
  mockInsertAssetFromUrl: vi.fn(),
}));
vi.mock("@/lib/litt-intelligence/tool-handlers-v2", () => ({
  insertAssetFromUrl: (...args: unknown[]) => mockInsertAssetFromUrl(...args),
}));

import { auditStaticSiteHtml } from "./audit";
import {
  applyResponsiveFloor,
  distilledPhotoSubject,
  enrichStaticSiteVisuals,
  galleryPhotoSubjects,
} from "./enrich";
import { resolveSlotCandidates, resolveSlotImage, __resetResolverCachesForTests } from "./resolver";
import { selectVerifiedCandidate, verifyImageForSubject } from "./gallery-verification";

// Provider caches/cooldown are process state (2026-12-30 Commons +
// Openverse quota lane) — each test starts from a clean lane.
beforeEach(() => __resetResolverCachesForTests());

// Openverse is a JSON API, not an image URL — default it to an empty
// result set so provider-order tests exercise the image lanes only.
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
function isCommons(url: string) {
  return url.includes("commons.wikimedia.org");
}
function commonsEmpty() {
  return {
    ok: true,
    status: 200,
    headers: new Map([["content-type", "application/json"]]),
    json: async () => ({ query: { pages: {} } }),
  };
}

// A tiny valid JPEG header so nothing downstream complains about content.
// The body carries the URL's own bytes after the header: distinct
// provider URLs are distinct photos (distinct content hashes), the
// way real photo downloads differ — one identical body for every
// URL made the byte-dedupe treat every photo as the same photo.
function fakeImageResponse(url = "https://img.example/photo.jpg") {
  const body = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]),
    Buffer.from(url),
  ]);
  return {
    ok: true,
    status: 200,
    headers: new Map([["content-type", "image/jpeg"]]),
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    url,
  };
}

// Run 8 repeat (2026-12-20): placement is verified-or-nothing on
// every path, so a candidate with no provider description (the
// LoremFlickr lane these tests used as a dummy photo source) is
// refused. Tests that exercise enrich's PLUMBING (materialization,
// repair, floor counting) rather than a specific lane now source
// their photos from this Pexels echo lane: its results carry a
// description built from the query itself, the way a matching real
// result's alt text covers the subject it was found for. Set
// PEXELS_API_KEY in the test and route api.pexels.com here.
function pexelsEchoResponse(url: string) {
  const q = new URL(url).searchParams.get("query") ?? "photo";
  // Query-specific photo ids: distinct queries return distinct
  // photos, as a real index does — one fixed pool for every query
  // made concurrent resolves collide on the same first candidate.
  let h = 0;
  for (let i = 0; i < q.length; i++) h = (h * 31 + q.charCodeAt(i)) >>> 0;
  return {
    ok: true,
    status: 200,
    headers: new Map([["content-type", "application/json"]]),
    json: async () => ({
      photos: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({
        src: { large2x: `https://images.pexels.com/echo-${h}-${i}.jpg` },
        photographer: "Test",
        alt: q,
      })),
    }),
  };
}
function isPexels(url: string) {
  return url.includes("api.pexels.com");
}
function isPixabay(url: string) {
  return url.includes("pixabay.com/api");
}
function pixabayDogResponse() {
  return {
    ok: true,
    status: 200,
    headers: new Map([["content-type", "application/json"]]),
    json: async () => ({
      hits: [
        {
          largeImageURL: "https://cdn.pixabay.com/photo/groomed-dog.jpg",
          tags: "dog, grooming, bath, pet",
          user: "PixTester",
          type: "photo",
        },
        {
          largeImageURL: "https://cdn.pixabay.com/photo/cartoon-dog.png",
          tags: "dog, grooming, bath",
          user: "PixTester",
          type: "illustration",
        },
      ],
    }),
  };
}

interface FakeTransport {
  files: Map<string, string>;
  binary: Map<string, string>;
  listFiles: (p: string) => Promise<{ entries: Array<{ name: string; type: string }> }>;
  readFile: (p: string) => Promise<{ content: string; size: number }>;
  writeFile: (p: string, c: string) => Promise<{ saved: boolean }>;
  writeBinaryFile: (p: string, b64: string) => Promise<{ saved: boolean }>;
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
        // Terminal /ws-files emits "folder" for directories — match the
        // production label so the collect recursion is actually tested.
        names.set(seg, rest.includes("/") ? "folder" : "file");
      }
      if (!dir) names.delete(""); // root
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
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  mockInsertAssetFromUrl.mockReset();
  delete process.env.PEXELS_API_KEY;
  delete process.env.PIXABAY_API_KEY;
});

describe("audit", () => {
  it("extracts data-litt-image slots and reports missing imagery", () => {
    const html = `<html><body><section class="hero"><h1>Ember Roast</h1></section>
      <img data-litt-image="coffee beans" alt="beans"></body></html>`;
    const audit = auditStaticSiteHtml(html, new Set(["index.html"]));
    expect(audit.slotCount).toBe(1);
    // An unmaterialized data-litt-image slot in the hero slice counts as
    // intended hero imagery — the gate fires only when nothing exists.
    expect(audit.hasHeroImagery).toBe(true);
  });

  it("flags broken relative refs, hotlinks and placeholders", () => {
    const html = `<img src="assets/images/missing.jpg">
      <img src="https://cdn.example.com/photo.jpg">
      <img src="https://via.placeholder.com/600x400">
      <img src="assets/images/real.jpg">`;
    const audit = auditStaticSiteHtml(html, new Set(["index.html", "assets/images/real.jpg"]));
    expect(audit.brokenRefs).toEqual(["assets/images/missing.jpg"]);
    expect(audit.externalRefs).toEqual(["https://cdn.example.com/photo.jpg"]);
    expect(audit.placeholderRefs).toContain("https://via.placeholder.com/600x400");
  });

  it("flags a LOCAL placeholder reference even when the placeholder file exists", () => {
    // Production defect 2026-11-11 (LiTT Food Court): two slots shipped
    // pointing at assets/images/placeholder.svg. The file EXISTS in the
    // project, so the existence check passed it as "resolved" and the
    // audit never flagged it — the gate saw a clean page.
    const html = `<img src="assets/images/placeholder.svg" alt="Fresh & Local">
      <div style="background-image:url('assets/images/placeholder.svg')"></div>
      <img src="assets/images/real.jpg">`;
    const audit = auditStaticSiteHtml(
      html,
      new Set(["index.html", "assets/images/placeholder.svg", "assets/images/real.jpg"]),
    );
    expect(audit.placeholderRefs).toContain("assets/images/placeholder.svg");
    expect(audit.brokenRefs).toEqual([]);
    expect(audit.issues.join(" ")).toMatch(/placeholder/);
  });

  it("treats existing assets as resolved", () => {
    const audit = auditStaticSiteHtml(
      `<div class="hero"><img src="assets/images/hero.jpg"></div>`,
      new Set(["index.html", "assets/images/hero.jpg"]),
    );
    expect(audit.brokenRefs).toEqual([]);
    expect(audit.hasHeroImagery).toBe(true);
  });
});

describe("resolveSlotImage", () => {
  it("resolves real photography only — no AI generator in the chain", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) =>
      isOpenverse(String(url)) ? openverseEmpty() : fakeImageResponse(String(url))));
    const resolved = await resolveSlotImage("coffee beans", 1);
    expect(resolved).not.toBeNull();
    // Real photography only (Larry ruling 2026-12-12).
    expect(resolved!.provider).toBe("loremflickr");
    expect(resolved!.url).toContain("loremflickr");
  });

  it("resolves via Openverse with commercial-license filtering and attribution", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (isOpenverse(u)) {
        expect(u).toContain("license_type=commercial");
        expect(u).toContain("size=large");
        return {
          ok: true,
          status: 200,
          headers: new Map([["content-type", "application/json"]]),
          json: async () => ({
            results: [
              { url: "https://live.staticflickr.com/abc.jpg", title: "Coffee", creator: "Jane", license: "by", license_version: "2.0" },
              { url: "http://insecure.example/x.jpg", title: "bad", license: "by" },
              { url: "https://commons.wikimedia.org/y.jpg", title: "Roast", creator: "John", license: "cc0" },
            ],
          }),
        };
      }
      return fakeImageResponse(u);
    }));
    const resolved = await resolveSlotImage("coffee", 0);
    expect(resolved?.provider).toBe("openverse");
    expect(resolved?.url).toBe("https://live.staticflickr.com/abc.jpg");
    expect(resolved?.attribution).toContain("by 2.0");
    expect(resolved?.attribution).toContain("Jane");
    expect(resolved?.attribution).toContain("openverse.org");
  });

  it("rotates Openverse results by seed and skips avoided URLs", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (isOpenverse(u)) {
        return {
          ok: true,
          status: 200,
          headers: new Map([["content-type", "application/json"]]),
          json: async () => ({
            results: [
              { url: "https://a.example/1.jpg", license: "by", title: "Coffee cup on a table" },
              { url: "https://b.example/2.jpg", license: "by", title: "Coffee beans close up" },
            ],
          }),
        };
      }
      return fakeImageResponse(u);
    }));
    const avoid = new Set(["https://a.example/1.jpg"]);
    const resolved = await resolveSlotImage("coffee", 0, undefined, undefined, undefined, avoid);
    expect(resolved?.provider).toBe("openverse");
    expect(resolved?.url).toBe("https://b.example/2.jpg");
  });

  it("returns null when every real-photo source fails — never a generated fake", async () => {
    // Larry ruling 2026-12-12: AI-generated imagery is out of site
    // builds entirely. No generator backstop: the slot resolves null
    // and the caller ships its honest labeled placeholder.
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      seen.push(u);
      if (isOpenverse(u)) return openverseEmpty();
      return { ok: false, status: 503, headers: new Map() };
    }));
    const attempts: Array<{ provider: string; status: "resolved" | "failed" | "unconfigured" }> = [];
    const resolved = await resolveSlotImage("coffee", 2, undefined, attempts);
    expect(resolved).toBeNull();
    expect(seen.join(" ")).not.toContain("pollinations");
    expect(attempts.map((a) => a.provider)).not.toContain("pollinations");
  });

  it("retries a transient probe failure inside the same provider first", async () => {
    // The 2026-11 golden 503s: free hosts blip constantly — one retry heals
    // most probes, so the provider is skipped only on a repeat failure.
    let fetches = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (isOpenverse(u)) {
        fetches += 1;
        return openverseEmpty();
      }
      if (isCommons(u)) return commonsEmpty();
      fetches += 1;
      if (fetches === 2) return { ok: false, status: 503, headers: new Map() };
      return fakeImageResponse(u);
    }));
    const resolved = await resolveSlotImage("coffee", 1);
    expect(resolved?.provider).toBe("loremflickr");
    // openverse(1) + loremflickr transient(1) + loremflickr retry(1)
    expect(fetches).toBe(3);
  });

  // Provider degradation (Larry directive 2026-12-24): either free
  // metadata lane unavailable/rate-limited asks the other lane;
  // both down resolves null — never an unrelated substitution and
  // never a paid fallback. Mocked controlled responses only.
  function openverseDog() {
    return {
      ok: true,
      status: 200,
      headers: new Map([["content-type", "application/json"]]),
      json: async () => ({
        results: [
          {
            url: "https://live.staticflickr.com/groomed-dog.jpg",
            title: "Dog grooming bath",
            creator: "Jane",
            license: "by",
            license_version: "2.0",
            tags: [{ name: "dog" }, { name: "grooming" }],
          },
        ],
      }),
    };
  }
  function httpError(status: number) {
    return { ok: false, status, headers: new Map(), json: async () => ({}) };
  }

  it.each([401, 429])(
    "Pexels %s degrades to a relevant Openverse photo",
    async (status) => {
      process.env.PEXELS_API_KEY = "test-key";
      const seen: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
        const u = String(url);
        seen.push(u);
        if (isPexels(u)) return httpError(status);
        if (isOpenverse(u)) return openverseDog();
        return fakeImageResponse(u);
      }));
      const attempts: Array<{ provider: string; status: "resolved" | "failed" | "unconfigured" }> = [];
      const resolved = await resolveSlotImage("dog grooming bath", 0, undefined, attempts);
      expect(seen.some(isPexels)).toBe(true);
      expect(seen.some(isOpenverse)).toBe(true);
      expect(resolved?.provider).toBe("openverse");
      expect(resolved?.url).toBe("https://live.staticflickr.com/groomed-dog.jpg");
      expect(attempts).toContainEqual({ provider: "pexels", status: "failed" });
      expect(attempts).toContainEqual({ provider: "openverse", status: "resolved" });
    },
  );

  it("Openverse throttled (429) degrades to a relevant Pexels photo", async () => {
    process.env.PEXELS_API_KEY = "test-key";
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      seen.push(u);
      if (isOpenverse(u)) return httpError(429);
      if (isPexels(u)) return pexelsEchoResponse(u);
      return fakeImageResponse(u);
    }));
    const candidates = await resolveSlotCandidates("dog grooming bath", 0);
    expect(seen.some(isPexels)).toBe(true);
    expect(seen.some(isOpenverse)).toBe(true);
    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates.every((c) => c.provider === "pexels")).toBe(true);
    expect(candidates[0].signals?.altText).toContain("dog grooming");
  });

  it("both metadata lanes down plus LoremFlickr 401 resolves null, no substitution", async () => {
    process.env.PEXELS_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (isPexels(u)) return httpError(429);
      if (isOpenverse(u)) return httpError(429);
      return httpError(401);
    }));
    const attempts: Array<{ provider: string; status: "resolved" | "failed" | "unconfigured" }> = [];
    const resolved = await resolveSlotImage("dog grooming bath", 0, undefined, attempts);
    expect(resolved).toBeNull();
    expect(attempts).toContainEqual({ provider: "pexels", status: "failed" });
    expect(attempts).toContainEqual({ provider: "openverse", status: "failed" });
    expect(attempts.map((a) => a.provider)).not.toContain("pollinations");
    expect(attempts.map((a) => a.provider)).not.toContain("picsum-resolved");
  });

  it("Pexels unconfigured asks Openverse and records unconfigured, not failed", async () => {
    delete process.env.PEXELS_API_KEY;
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      seen.push(u);
      if (isOpenverse(u)) return openverseDog();
      return fakeImageResponse(u);
    }));
    const attempts: Array<{ provider: string; status: "resolved" | "failed" | "unconfigured" }> = [];
    const resolved = await resolveSlotImage("dog grooming bath", 0, undefined, attempts);
    expect(seen.some(isPexels)).toBe(false);
    expect(resolved?.provider).toBe("openverse");
    expect(attempts).toContainEqual({ provider: "pexels", status: "unconfigured" });
  });

  // Pixabay lane (Larry approval 2026-12-24): photo-only safesearch
  // metadata lane between Pexels and Openverse, same relevance gate
  // and degradation rules, unconfigured recorded never attempted.
  it("Pixabay resolves a relevant photo with photo-only safesearch filters", async () => {
    process.env.PIXABAY_API_KEY = "test-key";
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      seen.push(u);
      if (isPixabay(u)) return pixabayDogResponse();
      if (isOpenverse(u)) return openverseDog();
      return fakeImageResponse(u);
    }));
    const attempts: Array<{ provider: string; status: "resolved" | "failed" | "unconfigured" }> = [];
    const resolved = await resolveSlotImage("dog grooming bath", 0, undefined, attempts);
    const pixabayUrl = seen.find(isPixabay) ?? "";
    expect(pixabayUrl).toContain("image_type=photo");
    expect(pixabayUrl).toContain("safesearch=true");
    expect(resolved?.provider).toBe("pixabay");
    expect(resolved?.url).toBe("https://cdn.pixabay.com/photo/groomed-dog.jpg");
    expect(resolved?.attribution).toContain("PixTester");
    expect(resolved?.signals?.tags).toContain("grooming");
    expect(attempts).toContainEqual({ provider: "pixabay", status: "resolved" });
  });

  it.each([401, 429])("Pixabay %s degrades to a relevant Openverse photo", async (status) => {
    process.env.PIXABAY_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (isPixabay(u)) return httpError(status);
      if (isOpenverse(u)) return openverseDog();
      return fakeImageResponse(u);
    }));
    const attempts: Array<{ provider: string; status: "resolved" | "failed" | "unconfigured" }> = [];
    // Distinct subject: the 24h Pixabay response cache from the
    // resolve test above must not answer this degradation case.
    const resolved = await resolveSlotImage("grooming bath dog", 0, undefined, attempts);
    expect(resolved?.provider).toBe("openverse");
    expect(attempts).toContainEqual({ provider: "pixabay", status: "failed" });
    expect(attempts).toContainEqual({ provider: "openverse", status: "resolved" });
  });

  it("Openverse throttled (429) still yields Pixabay candidates", async () => {
    process.env.PIXABAY_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (isPixabay(u)) return pixabayDogResponse();
      if (isOpenverse(u)) return httpError(429);
      return fakeImageResponse(u);
    }));
    const candidates = await resolveSlotCandidates("dog grooming bath", 0);
    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates.every((c) => c.provider === "pixabay")).toBe(true);
    // Illustration hit filtered out even though its tags match.
    expect(candidates.map((c) => c.url)).not.toContain("https://cdn.pixabay.com/photo/cartoon-dog.png");
  });

  it("Pixabay unconfigured is recorded, never attempted, Openverse answers", async () => {
    delete process.env.PIXABAY_API_KEY;
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      seen.push(u);
      if (isOpenverse(u)) return openverseDog();
      return fakeImageResponse(u);
    }));
    const attempts: Array<{ provider: string; status: "resolved" | "failed" | "unconfigured" }> = [];
    const resolved = await resolveSlotImage("dog grooming bath", 0, undefined, attempts);
    expect(seen.some(isPixabay)).toBe(false);
    expect(resolved?.provider).toBe("openverse");
    expect(attempts).toContainEqual({ provider: "pixabay", status: "unconfigured" });
  });

  it("Pixabay AI-generated photo-category hit is rejected, real photo accepted", async () => {
    process.env.PIXABAY_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (isPixabay(u)) {
        return {
          ok: true,
          status: 200,
          headers: new Map([["content-type", "application/json"]]),
          json: async () => ({
            hits: [
              {
                // AI stock inside the photo category: passes the
                // image_type=photo + type filters, listed first with
                // identical tags — only the isAiGenerated flag can
                // keep it out of the slot.
                largeImageURL: "https://cdn.pixabay.com/photo/ai-dog.jpg",
                tags: "dog, bath, grooming",
                user: "PixTester",
                type: "photo",
                isAiGenerated: true,
              },
              {
                largeImageURL: "https://cdn.pixabay.com/photo/real-dog.jpg",
                tags: "dog, bath, grooming",
                user: "PixTester",
                type: "photo",
                isAiGenerated: false,
              },
            ],
          }),
        };
      }
      if (isOpenverse(u)) return openverseEmpty();
      return fakeImageResponse(u);
    }));
    // Distinct subject: the 24h Pixabay response cache from the
    // resolve test above must not answer this case.
    const resolved = await resolveSlotImage("dog bath grooming", 0);
    expect(resolved?.provider).toBe("pixabay");
    expect(resolved?.url).toBe("https://cdn.pixabay.com/photo/real-dog.jpg");
  });

  it("Pixabay cache is bounded: oldest search evicted past the entry cap, newest still cached", async () => {
    process.env.PIXABAY_API_KEY = "test-key";
    const fetches = new Map<string, number>();
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (isPixabay(u)) {
        const q = new URL(u).searchParams.get("q") ?? "";
        fetches.set(q, (fetches.get(q) ?? 0) + 1);
        return {
          ok: true,
          status: 200,
          headers: new Map([["content-type", "application/json"]]),
          json: async () => ({
            hits: [
              {
                largeImageURL: `https://cdn.pixabay.com/photo/${q.replace(/\s+/g, "-")}.jpg`,
                tags: q.split(" ").join(", "),
                user: "PixTester",
                type: "photo",
                isAiGenerated: false,
              },
            ],
          }),
        };
      }
      if (isOpenverse(u)) return openverseEmpty();
      return fakeImageResponse(u);
    }));
    // 101 distinct searches: one past the 100-entry cache cap, so the
    // oldest of them must have been evicted (entries cached by the
    // tests above only make the eviction happen sooner).
    for (let i = 0; i <= 100; i++) {
      const resolved = await resolveSlotImage(`cache subject${i}`, 0);
      expect(resolved?.provider).toBe("pixabay");
    }
    expect(fetches.get("cache subject0")).toBe(1);
    expect(fetches.get("cache subject100")).toBe(1);
    // Evicted: resolving the oldest search again re-asks the API.
    await resolveSlotImage("cache subject0", 0);
    expect(fetches.get("cache subject0")).toBe(2);
    // Still cached inside its 24h TTL: no new API request.
    await resolveSlotImage("cache subject100", 0);
    expect(fetches.get("cache subject100")).toBe(1);
  });
});

describe("enrichStaticSiteVisuals", () => {
  it("materializes data-litt-image slots into project asset paths", async () => {
    process.env.PEXELS_API_KEY = "test-key";
    const transport = makeTransport({
      "index.html": `<html><body><img data-litt-image="coffee beans roast" alt="Beans"></body></html>`,
    });
    // Per-call distinct paths: a real provider never lands every
    // photo on one identical path, and the run-11 gallery minimum
    // counts DISTINCT photos inside the gallery — a fixed-path mock
    // makes that count unreachable and the floor's retry arithmetic
    // meaningless. First call is the slot's own photo.
    let insertN = 0;
    mockInsertAssetFromUrl.mockImplementation(async () => {
      insertN += 1;
      const p = insertN === 1 ? "assets/images/coffee-beans.jpg" : `assets/images/floor-${insertN}.jpg`;
      return { success: true, path: p, sitePath: p };
    });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) =>
      isPexels(String(u)) ? pexelsEchoResponse(String(u)) : fakeImageResponse(String(u))));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    // 1 slot + 3 floor photos: 2 owed page-wide, and — run 11 — the
    // gallery the floor creates is itself held to the 3-photo
    // in-gallery minimum, so the floor buys the third photo for the
    // gallery it is about to append (the pre-run-11 count was 3
    // total, with the created gallery carrying only 2).
    expect(report.imagesResolved).toBe(4);
    expect(html).toContain('src="assets/images/coffee-beans.jpg"');
    expect(html).not.toContain("data-litt-image");
    expect(report.audit?.slotCount ?? 0).toBe(0);
  });

  it("a refused gallery suppresses the floor: no litt-gallery appended, no shortfall (Paws 2026-12-29)", async () => {
    process.env.PEXELS_API_KEY = "test-key";
    const transport = makeTransport({
      "index.html": `<html><body><section class="hero"><h1>Paws Up Austin</h1><img data-litt-image="dog grooming bath" alt="Dog grooming"></section><section id="services"><h2>Services</h2><p>Baths and grooms. Request a time online in under a minute.</p></section></body></html>`,
    });
    let insertN = 0;
    mockInsertAssetFromUrl.mockImplementation(async () => {
      insertN += 1;
      const p = `assets/images/photo-${insertN}.jpg`;
      return { success: true, path: p, sitePath: p };
    });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) =>
      isPexels(String(u)) ? pexelsEchoResponse(String(u)) : fakeImageResponse(String(u))));

    const report = await enrichStaticSiteVisuals(transport as never, {
      topicKeywords: "dog grooming Austin",
      refusedSections: ["gallery", "booking"],
    });
    const html = transport.files.get("index.html")!;
    expect(html).not.toContain("litt-gallery");
    expect(html).not.toMatch(/aria-label="Gallery"/i);
    expect(html).not.toMatch(/request a time online/i);
    expect(report.floorShortfall).toBeUndefined();
    // The authored hero slot still materialized — refusal removes
    // the gallery surface, not the page's own photography.
    expect(html).toContain('src="assets/images/photo-1.jpg"');
  });

  it("tops a 3-photo gallery up to the brief's requested four (2026-12-30 staging)", async () => {
    process.env.PEXELS_API_KEY = "test-key";
    const transport = makeTransport({
      "index.html":
        `<html><head><title>Happy Paws Austin</title></head><body>` +
        `<section class="hero"><h1>Happy Paws Austin</h1><img src="assets/images/hero.jpg" alt="dog grooming salon"></section>` +
        `<section id="gallery-2"><h2>Gallery</h2>` +
        `<img src="assets/images/g1.jpg" alt="dog grooming bath">` +
        `<img src="assets/images/g2.jpg" alt="dog grooming haircut">` +
        `<img src="assets/images/g3.jpg" alt="dog grooming brush">` +
        `</section><section id="services"><h2>Services</h2><p>Dog grooming baths and grooms in Austin.</p></section></body></html>`,
      "assets/images/hero.jpg": "x".repeat(6000),
      "assets/images/g1.jpg": "x".repeat(6000),
      "assets/images/g2.jpg": "x".repeat(6000),
      "assets/images/g3.jpg": "x".repeat(6000),
    });
    let insertN = 0;
    mockInsertAssetFromUrl.mockImplementation(async () => {
      insertN += 1;
      const p = `assets/images/topup-${insertN}.jpg`;
      return { success: true, path: p, sitePath: p };
    });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) =>
      isPexels(String(u)) ? pexelsEchoResponse(String(u)) : fakeImageResponse(String(u))));

    const report = await enrichStaticSiteVisuals(transport as never, {
      topicKeywords: "dog grooming Austin",
      galleryMinPhotos: 4,
    });
    const html = transport.files.get("index.html")!;
    const gallery = html.match(/<section id="gallery-2">[\s\S]*?<\/section>/)?.[0] ?? "";
    expect((gallery.match(/<img\b/g) ?? []).length).toBe(4);
    expect(report.floorShortfall?.gallery).toBeUndefined();
  });

  it("distills the photo subject from authored slot vocabulary, not the repeated brand (2026-12-30 staging)", () => {
    // Live shape: "Paws Gallery Austin" repeats in title/nav/hero/
    // footer until body-frequency distillation returned "paw austin"
    // — a label no provider description covers — while three
    // gallery photos had already landed under authored subjects.
    const html =
      `<html><head><title>Paws Gallery Austin — Pet Services in Austin, TX</title></head><body>` +
      `<nav>Paws Gallery Austin</nav><section class="hero"><h1>Paws Gallery Austin</h1>` +
      `<p>Baths, full grooms, puppy first visits, and nail care.</p>` +
      `<img src="assets/images/hero.jpg" data-litt-blueprint-query="happy dog playing in yard" alt="dog sitting grass"></section>` +
      `<section id="services"><h2>Services</h2><p>Bath and brush. Full groom. Nail trim and grind. Teeth brushing.</p></section>` +
      `<section id="gallery-2"><h2>Gallery</h2>` +
      `<img src="assets/images/g1.jpg" data-litt-blueprint-query="dog grooming bath" alt="dog grooming bath">` +
      `<img src="assets/images/g2.jpg" data-litt-blueprint-query="happy groomed dog" alt="happy paws dog grooming">` +
      `<img src="assets/images/g3.jpg" data-litt-blueprint-query="puppy grooming" alt="dog grooming service">` +
      `</section><footer>Paws Gallery Austin Paws Gallery Austin</footer></body></html>`;
    expect(distilledPhotoSubject(html, "Paws Gallery Austin")).toBe("dog groom");
    expect(galleryPhotoSubjects(html, "Paws Gallery Austin")).toEqual([
      "dog groom",
      "dog groom bath",
      "happy groomed dog",
      "puppy groom",
    ]);
  });

  it("tops up to the requested four on a brand-flooded page when providers only verify dog-grooming photos", async () => {
    process.env.PEXELS_API_KEY = "test-key";
    const transport = makeTransport({
      "index.html":
        `<html><head><title>Paws Gallery Austin — Pet Services in Austin, TX</title></head><body>` +
        `<nav>Paws Gallery Austin</nav><section class="hero"><h1>Paws Gallery Austin</h1>` +
        `<p>Baths, full grooms, puppy first visits, and nail care.</p>` +
        `<img src="assets/images/hero.jpg" data-litt-blueprint-query="happy dog playing in yard" alt="dog sitting grass"></section>` +
        `<section id="services"><h2>Services</h2><p>Bath and brush. Full groom. Nail trim and grind. Teeth brushing.</p></section>` +
        `<section id="gallery-2"><h2>Gallery</h2>` +
        `<img src="assets/images/g1.jpg" data-litt-blueprint-query="dog grooming bath" alt="dog grooming bath">` +
        `<img src="assets/images/g2.jpg" data-litt-blueprint-query="happy groomed dog" alt="happy paws dog grooming">` +
        `<img src="assets/images/g3.jpg" data-litt-blueprint-query="puppy grooming" alt="dog grooming service">` +
        `</section><footer>Paws Gallery Austin Paws Gallery Austin</footer></body></html>`,
      "assets/images/hero.jpg": "x".repeat(6000),
      "assets/images/g1.jpg": "x".repeat(6000),
      "assets/images/g2.jpg": "x".repeat(6000),
      "assets/images/g3.jpg": "x".repeat(6000),
    });
    let insertN = 0;
    mockInsertAssetFromUrl.mockImplementation(async () => {
      insertN += 1;
      const p = `assets/images/brand-topup-${insertN}.jpg`;
      return { success: true, path: p, sitePath: p };
    });
    // Provider pool describes only dog-grooming photos, whatever the
    // query: a "paw austin" label can never verify against it.
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) => {
      const url = String(u);
      if (!isPexels(url)) return fakeImageResponse(url);
      return {
        ok: true,
        status: 200,
        headers: new Map([["content-type", "application/json"]]),
        json: async () => ({
          photos: [0, 1, 2, 3].map((i) => ({
            src: { large2x: `https://images.pexels.com/dog-grooming-${i}.jpg` },
            photographer: "Test",
            alt: "dog grooming bath",
          })),
        }),
      };
    }));

    const report = await enrichStaticSiteVisuals(transport as never, {
      topicKeywords: "Build a dog grooming website called Paws Gallery Austin with a gallery of at least four photos",
      galleryMinPhotos: 4,
    });
    const html = transport.files.get("index.html")!;
    const gallery = html.match(/<section id="gallery-2">[\s\S]*?<\/section>/)?.[0] ?? "";
    expect((gallery.match(/<img\b/g) ?? []).length).toBe(4);
    expect(report.floorShortfall?.gallery).toBeUndefined();
  });

  it("strips authored refused gallery/booking sections as repair before slots buy photos", async () => {
    process.env.PEXELS_API_KEY = "test-key";
    const transport = makeTransport({
      "index.html": `<html><body><nav><a href="#gallery">Gallery</a><a href="#booking">Book</a></nav><section class="hero"><h1>Paws Up Austin</h1></section><section id="gallery"><h2>Happy guests</h2><img data-litt-image="happy dog" alt="Happy dog"></section><section id="booking"><h2>Book a visit</h2><form><input name="name"></form></section><section id="services"><h2>Services</h2></section></body></html>`,
    });
    mockInsertAssetFromUrl.mockResolvedValue({
      success: true,
      path: "assets/images/x.jpg",
      sitePath: "assets/images/x.jpg",
    });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) =>
      isPexels(String(u)) ? pexelsEchoResponse(String(u)) : fakeImageResponse(String(u))));

    await enrichStaticSiteVisuals(transport as never, {
      topicKeywords: "dog grooming Austin",
      refusedSections: ["gallery", "booking"],
    });
    const html = transport.files.get("index.html")!;
    expect(html).not.toContain("Happy guests");
    expect(html).not.toContain("Book a visit");
    expect(html).not.toMatch(/<form\b/i);
    expect(html).not.toContain('href="#gallery"');
    expect(html).toContain("Services");
  });

  it("injects a hero background for data-litt-bg", async () => {
    process.env.PEXELS_API_KEY = "test-key";
    const transport = makeTransport({
      "index.html": `<section class="hero" data-litt-bg="espresso pour"><h1>Ember</h1></section>`,
    });
    mockInsertAssetFromUrl.mockResolvedValue({
      success: true,
      path: "assets/images/espresso.jpg",
      sitePath: "assets/images/espresso.jpg",
    });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) =>
      isPexels(String(u)) ? pexelsEchoResponse(String(u)) : fakeImageResponse(String(u))));

    await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    expect(html).toContain("background-image:url('assets/images/espresso.jpg')");
  });

  it("repairs a broken relative ref using alt-text keywords", async () => {
    process.env.PEXELS_API_KEY = "test-key";
    const transport = makeTransport({
      "index.html": `<img src="assets/images/missing.jpg" alt="fresh roasted coffee">`,
    });
    mockInsertAssetFromUrl.mockResolvedValue({
      success: true,
      path: "assets/images/repaired.jpg",
      sitePath: "assets/images/repaired.jpg",
    });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) =>
      isPexels(String(u)) ? pexelsEchoResponse(String(u)) : fakeImageResponse(String(u))));

    await enrichStaticSiteVisuals(transport as never, {});
    expect(transport.files.get("index.html")).toContain('src="assets/images/repaired.jpg"');
    expect(mockInsertAssetFromUrl).toHaveBeenCalledWith(
      expect.stringContaining("http"),
      expect.objectContaining({ nameHint: "fresh roasted coffee" }),
      transport,
    );
  });

  it("rehosts external hotlinks into the project", async () => {
    const transport = makeTransport({
      "index.html": `<img src="https://cdn.example.com/hero.jpg">`,
    });
    mockInsertAssetFromUrl.mockImplementation(async (url: string) =>
      url === "https://cdn.example.com/hero.jpg"
        ? { success: true, path: "assets/images/hero.jpg", sitePath: "assets/images/hero.jpg" }
        : { success: true, path: "assets/images/x.jpg", sitePath: "assets/images/x.jpg" });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) => fakeImageResponse(String(u))));

    await enrichStaticSiteVisuals(transport as never, {});
    expect(transport.files.get("index.html")).toContain('src="assets/images/hero.jpg"');
    expect(transport.files.get("index.html")).not.toContain("cdn.example.com");
  });

  it("drops the slot, never ships placeholder.svg, when every provider fails", async () => {
    const transport = makeTransport({
      "index.html": `<img data-litt-image="anything" alt="x">`,
    });
    mockInsertAssetFromUrl.mockResolvedValue({ success: false, error: "download failed" });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, headers: new Map() })));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    expect(report.imagesResolved).toBe(0);
    expect(report.placeholdersUsed).toBe(1);
    expect(html).not.toContain("placeholder.svg");
    expect(html).not.toContain("data-litt-image");
  });

  it("drops an exhausted gallery slot instead of repeating a photo (Larry 2026-12-13)", async () => {
    const transport = makeTransport({
      "index.html": `<html><body><div class="gallery-grid"><img data-litt-image="dog grooming" data-litt-slot="gallery" alt="Groomed dog"></div></body></html>`,
    });
    mockInsertAssetFromUrl.mockResolvedValue({ success: false, error: "download failed" });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, headers: new Map() })));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    // Fewer gallery slots, quality over count: no placeholder, no repeat.
    expect(html).not.toContain("data-litt-image");
    expect(html).not.toContain("placeholder.svg");
    expect(report.placeholdersUsed).toBe(1);
  });

  it("repairs a model-authored local placeholder.svg ref into a real photo", async () => {
    // The Food Court shape: the model wrote the finished page with two
    // <img src="assets/images/placeholder.svg"> slots directly (no
    // data-litt-image marker). The repair pass must treat the local
    // placeholder as a slot to fill, not as an existing asset to keep.
    process.env.PEXELS_API_KEY = "test-key";
    const transport = makeTransport({
      "index.html": `<html><body><h1>LiTT Food Court</h1><img src="assets/images/placeholder.svg" alt="street food stall"></body></html>`,
      "assets/images/placeholder.svg": "<svg></svg>",
    });
    mockInsertAssetFromUrl.mockResolvedValue({
      success: true,
      path: "assets/images/repaired.jpg",
      sitePath: "assets/images/repaired.jpg",
    });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) =>
      isPexels(String(u)) ? pexelsEchoResponse(String(u)) : fakeImageResponse(String(u))));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    expect(html).not.toContain("placeholder.svg");
    expect(report.placeholdersUsed).toBe(0);
    expect(report.unresolvedPlaceholders).toEqual([]);
  });

  it("reports a model-authored placeholder ref as unresolved when it cannot be repaired", async () => {
    const transport = makeTransport({
      "index.html": `<img src="assets/images/placeholder.svg" alt="street food stall">`,
      "assets/images/placeholder.svg": "<svg></svg>",
    });
    mockInsertAssetFromUrl.mockResolvedValue({ success: false, error: "download failed" });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, headers: new Map() })));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    // The honest placeholder stays (never a broken <img>) — but the
    // report must name it as UNRESOLVED so the run cannot claim a
    // visually complete build.
    expect(transport.files.get("index.html")).not.toContain("placeholder.svg");
    expect(report.unresolvedPlaceholders).toContain("assets/images/placeholder.svg");
  });

  it("reports the SVG fallback slot as an unresolved placeholder", async () => {
    const transport = makeTransport({
      "index.html": `<img data-litt-image="anything" alt="x">`,
    });
    mockInsertAssetFromUrl.mockResolvedValue({ success: false, error: "download failed" });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, headers: new Map() })));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    expect(report.placeholdersUsed).toBe(1);
    expect(report.unresolvedPlaceholders).toContain("image slot: anything");
  });

  it("reports zero unresolved placeholders when every slot resolves", async () => {
    process.env.PEXELS_API_KEY = "test-key";
    const transport = makeTransport({
      "index.html": `<html><body><img data-litt-image="coffee beans roast" alt="Beans"></body></html>`,
    });
    mockInsertAssetFromUrl.mockResolvedValue({
      success: true,
      path: "assets/images/coffee-beans.jpg",
      sitePath: "assets/images/coffee-beans.jpg",
    });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) =>
      isPexels(String(u)) ? pexelsEchoResponse(String(u)) : fakeImageResponse(String(u))));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    expect(report.unresolvedPlaceholders).toEqual([]);
  });

  it("ships the honest placeholder when the only real-photo download fails", async () => {
    // 2026-11-09 staging: picsum probes passed but downloads failed, and
    // the remaining providers were never tried — runs shipped 2/3 photos.
    const transport = makeTransport({
      "index.html": `<img data-litt-image="coffee beans" alt="Beans">`,
    });
    mockInsertAssetFromUrl.mockImplementation(async (url: string) =>
      String(url).includes("loremflickr")
        ? { success: false, error: "HTTP 502" }
        : { success: true, path: "assets/images/picsum.jpg", sitePath: "assets/images/picsum.jpg" });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) => fakeImageResponse(String(u))));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    // No AI-generator backstop (Larry ruling 2026-12-12): the slot
    // degrades to the labeled placeholder, never a generated fake.
    expect(report.providersUsed).not.toContain("pollinations");
    expect(html).not.toContain("pollinations");
    expect(report.placeholdersUsed).toBeGreaterThanOrEqual(1);
    expect(html).not.toContain("data-litt-image");
  });

  it("does not abort enrichment when insertAssetFromUrl throws", async () => {
    const transport = makeTransport({
      "index.html": `<img data-litt-image="coffee beans" alt="Beans">`,
    });
    let calls = 0;
    mockInsertAssetFromUrl.mockImplementation(async (url: string) => {
      calls += 1;
      if (String(url).includes("loremflickr")) throw new Error("socket hangup");
      return { success: true, path: "assets/images/picsum.jpg", sitePath: "assets/images/picsum.jpg" };
    });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) => fakeImageResponse(String(u))));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(report.providersUsed).not.toContain("pollinations");
    expect(transport.files.get("index.html")).not.toContain("pollinations");
  });

  it("gives up within its overall budget when providers never answer (CI #820)", async () => {
    // Pin a small budget — the mechanism under test is the abort, not the
    // default value (30s would outlast vitest's own 5s timeout).
    vi.stubEnv("ENRICH_TOTAL_TIMEOUT_MS", "1500");
    const transport = makeTransport({
      "index.html": `<img data-litt-image="anything" alt="x">`,
    });
    mockInsertAssetFromUrl.mockResolvedValue({ success: false, error: "download failed" });
    // A provider that hangs forever unless aborted. Without the overall
    // deadline this test never returns (vitest 5s timeout) — that is the
    // #820 CI hang: the resume loop awaited enrichment while providers
    // never answered, and #820's retries multiplied the wait.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
        await new Promise<void>((_resolve, reject) => {
          const sig = init?.signal;
          if (!sig) return; // hangs forever
          if (sig.aborted) reject(new DOMException("The operation was aborted", "AbortError"));
          else
            sig.addEventListener(
              "abort",
              () => reject(new DOMException("The operation was aborted", "AbortError")),
              { once: true },
            );
        });
        throw new Error("unreachable");
      }),
    );

    const start = Date.now();
    const report = await enrichStaticSiteVisuals(transport as never, {});
    const elapsed = Date.now() - start;
    expect(report.imagesResolved).toBe(0);
    expect(elapsed).toBeLessThan(4500);
  });

  it("leaves a healthy page untouched", async () => {
    const transport = makeTransport({
      "index.html": `<div class="hero"><img src="assets/images/hero.jpg"></div>
        <img src="assets/images/b.jpg"><img src="assets/images/c.jpg">`,
      "assets/images/hero.jpg": "binary-stub",
      "assets/images/b.jpg": "binary-stub",
      "assets/images/c.jpg": "binary-stub",
    });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) => fakeImageResponse(String(u))));
    const report = await enrichStaticSiteVisuals(transport as never, {});
    expect(report.filesChanged).toEqual([]);
    expect(mockInsertAssetFromUrl).not.toHaveBeenCalled();
  });

  it("never throws when the workspace is empty", async () => {
    const transport = makeTransport({});
    const report = await enrichStaticSiteVisuals(transport as never, {});
    expect(report.filesScanned).toBe(0);
  });

  // ── Golden 41948852260 regressions ──────────────────────────────
  // A forged/unreachable external image URL (the hallucinated Unsplash
  // 404) must never survive enrichment — rehost failure replaces the
  // reference, it is never left in the shipped HTML.

  it("replaces an external hotlink that fails rehosting (HTTP 404) instead of shipping it", async () => {
    process.env.PEXELS_API_KEY = "test-key";
    const transport = makeTransport({
      "index.html": `<img src="https://images.unsplash.com/photo-1447933601403-0c666a8787e1?w=1200&q=80" alt="coffee">`,
    });
    // The external download fails (404) — the stock-chain downloads land.
    let n = 0;
    mockInsertAssetFromUrl.mockImplementation(async (url: string) =>
      url.includes("unsplash")
        ? { success: false, error: "HTTP 404" }
        : { success: true, path: `assets/images/r${++n}.jpg`, sitePath: `assets/images/r${n}.jpg` });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) =>
      isPexels(String(u)) ? pexelsEchoResponse(String(u)) : fakeImageResponse(String(u))));

    await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    expect(html).not.toContain("unsplash.com");
    expect(html).not.toContain("photo-1447933601403");
    expect(html).toContain('src="assets/images/r1.jpg"');
  });

  it("replaces an external hotlink whose payload is not an image (content-type rejection)", async () => {
    process.env.PEXELS_API_KEY = "test-key";
    const transport = makeTransport({
      // The alt names the replacement's subject (run 8 repeat: the
      // replacement resolve verifies against it — a one-letter alt
      // carries no subject to verify against).
      "index.html": `<img src="https://cdn.evil.example/track.gif" alt="coffee beans">`,
    });
    mockInsertAssetFromUrl.mockImplementation(async (url: string) =>
      url.includes("evil.example")
        ? { success: false, error: "Not an image content-type: text/html" }
        : { success: true, path: "assets/images/ok.jpg", sitePath: "assets/images/ok.jpg" });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) =>
      isPexels(String(u)) ? pexelsEchoResponse(String(u)) : fakeImageResponse(String(u))));

    await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    expect(html).not.toContain("evil.example");
    expect(html).toContain('src="assets/images/ok.jpg"');
  });

  it("drops dead hotlink, never ships placeholder.svg, when providers are down", async () => {
    const transport = makeTransport({
      "index.html": `<img src="https://images.unsplash.com/photo-dead" alt="coffee">`,
    });
    mockInsertAssetFromUrl.mockResolvedValue({ success: false, error: "HTTP 404" });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, headers: new Map() })));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    expect(html).not.toContain("unsplash.com");
    expect(html).not.toContain("placeholder.svg");
    expect(report.placeholdersUsed).toBe(1);
  });

  // ── Golden 41962554092 regressions ──────────────────────────────
  // Three hallucinated Unsplash photo-ids shipped as CSS background
  // url() refs — extractImageRefs audits css-kind refs but only img-kind
  // refs were repaired, so the dead hotlinks reached the live deployment.

  it("rehosts an external CSS url() background hotlink into the project", async () => {
    const transport = makeTransport({
      "index.html": `<section class="hero" style="background-image: url('https://cdn.example.com/hero.jpg');"><h1>x</h1></section>`,
    });
    mockInsertAssetFromUrl.mockImplementation(async (url: string) =>
      url === "https://cdn.example.com/hero.jpg"
        ? { success: true, path: "assets/images/hero.jpg", sitePath: "assets/images/hero.jpg" }
        : { success: true, path: "assets/images/x.jpg", sitePath: "assets/images/x.jpg" });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) => fakeImageResponse(String(u))));

    await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    expect(html).toContain("url('assets/images/hero.jpg')");
    expect(html).not.toContain("cdn.example.com");
  });

  it("replaces a dead external CSS url() (hallucinated Unsplash id) instead of shipping it", async () => {
    const transport = makeTransport({
      "index.html": `<style>.hero{background-image:url('https://images.unsplash.com/photo-1507135547701-434797553377?q=80&w=2070');}</style>
        <div class="hero"><h1>Ember</h1></div>`,
    });
    process.env.PEXELS_API_KEY = "test-key";
    let n = 0;
    mockInsertAssetFromUrl.mockImplementation(async (url: string) =>
      url.includes("unsplash")
        ? { success: false, error: "Failed to download asset: HTTP 404" }
        : { success: true, path: `assets/images/r${++n}.jpg`, sitePath: `assets/images/r${n}.jpg` });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) =>
      isPexels(String(u)) ? pexelsEchoResponse(String(u)) : fakeImageResponse(String(u))));

    await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    expect(html).not.toContain("unsplash.com");
    expect(html).not.toContain("photo-1507135547701");
    expect(html).toContain("url('assets/images/r1.jpg')");
  });

  it("repairs a missing relative CSS url() image ref", async () => {
    process.env.PEXELS_API_KEY = "test-key";
    const transport = makeTransport({
      "index.html": `<div style="background: url(images/missing-hero.png) center/cover;"><h1>x</h1></div>`,
    });
    mockInsertAssetFromUrl.mockResolvedValue({
      success: true,
      path: "assets/images/fixed.jpg",
      sitePath: "assets/images/fixed.jpg",
    });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) =>
      isPexels(String(u)) ? pexelsEchoResponse(String(u)) : fakeImageResponse(String(u))));

    await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    expect(html).toContain("url(assets/images/fixed.jpg)");
    expect(html).not.toContain("images/missing-hero.png");
  });

  it("leaves an existing relative CSS url() and non-image url() refs untouched", async () => {
    const transport = makeTransport({
      "index.html": `<div style="background:url(assets/images/ok.jpg)"></div>
        <img src="assets/images/a.jpg"><img src="assets/images/b.jpg"><img src="assets/images/c.jpg">
        <svg><rect fill="url(#grad)"/></svg>
        <style>@font-face{src:url('fonts/x.woff2');}</style>`,
      "assets/images/ok.jpg": "binary-stub",
      "assets/images/a.jpg": "binary-stub",
      "assets/images/b.jpg": "binary-stub",
      "assets/images/c.jpg": "binary-stub",
    });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) => fakeImageResponse(String(u))));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    expect(html).toContain("url(assets/images/ok.jpg)");
    expect(html).toContain("url(#grad)");
    expect(html).toContain("fonts/x.woff2");
    expect(report.filesChanged).toEqual([]);
    expect(mockInsertAssetFromUrl).not.toHaveBeenCalled();
  });

  it("clears dead CSS hotlink, never ships placeholder.svg, when providers are down", async () => {
    const transport = makeTransport({
      "index.html": `<div style="background-image:url('https://images.unsplash.com/photo-dead')"><h1>x</h1></div>`,
    });
    mockInsertAssetFromUrl.mockResolvedValue({ success: false, error: "HTTP 404" });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, headers: new Map() })));

    await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    expect(html).not.toContain("unsplash.com");
    expect(html).not.toContain("placeholder.svg");
  });

  it("injects a real-photo gallery when the entry page is short of the ≥3-photo floor", async () => {
    process.env.PEXELS_API_KEY = "test-key";
    const transport = makeTransport({
      "index.html": `<html><head><title>Ember Roast</title></head><body>
        <h1>Ember Roast Coffee</h1><img src="assets/images/hero.jpg"></body></html>`,
      "assets/images/hero.jpg": "binary-stub",
    });
    let n = 0;
    mockInsertAssetFromUrl.mockImplementation(async () => {
      n += 1;
      return { success: true, path: `assets/images/g${n}.jpg`, sitePath: `assets/images/g${n}.jpg`, sizeBytes: 120_000 };
    });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) =>
      isPexels(String(u)) ? pexelsEchoResponse(String(u)) : fakeImageResponse(String(u))));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    // 1 existing photo → 2 resolved injections to reach the page-wide
    // floor, plus — run 11 — a third: the gallery this phase creates
    // is held to the 3-photo in-gallery minimum, so it is born
    // carrying 3, not the 2 the page-wide deficit alone would buy.
    expect(report.imagesResolved).toBe(3);
    expect(html).toContain("litt-gallery");
    expect(html).toContain('src="assets/images/g1.jpg"');
    expect(html).toContain('src="assets/images/g2.jpg"');
    expect(html).toContain('src="assets/images/g3.jpg"');
    expect(html).toContain("</body>");
  });

  it("an undersized image is kept but does not count toward the photo floor", async () => {
    process.env.PEXELS_API_KEY = "test-key";
    const transport = makeTransport({
      "index.html": `<html><body><img src="https://cdn.example.com/tiny.png" alt="logo"></body></html>`,
    });
    let n = 0;
    mockInsertAssetFromUrl.mockImplementation(async (url: string) => {
      if (url.includes("cdn.example.com")) {
        return { success: true, path: "assets/images/tiny.png", sitePath: "assets/images/tiny.png", sizeBytes: 3_200 };
      }
      n += 1;
      return { success: true, path: `assets/images/f${n}.jpg`, sitePath: `assets/images/f${n}.jpg`, sizeBytes: 200_000 };
    });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) =>
      isPexels(String(u)) ? pexelsEchoResponse(String(u)) : fakeImageResponse(String(u))));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    // The 3.2 KB rehost is real content and stays — but the floor still
    // demands 3 full-size photos, so the gallery supplies all three.
    expect(html).toContain('src="assets/images/tiny.png"');
    expect(report.imagesResolved).toBe(3);
    expect(html).toContain('src="assets/images/f3.jpg"');
  });

  it("does not fabricate gallery images when every provider is down", async () => {
    const transport = makeTransport({
      "index.html": `<html><body><h1>Ember</h1></body></html>`,
    });
    mockInsertAssetFromUrl.mockResolvedValue({ success: false, error: "download failed" });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, headers: new Map() })));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    // Honest shortfall — no fake <img> tags, no placeholder spam in a
    // gallery; the audit still reports zero photos truthfully.
    expect(html).not.toContain("<img");
    expect(report.imagesResolved).toBe(0);
    expect(report.imagesFailed).toBeGreaterThan(0);
  });

  it("names the failed provider lanes in the report (staging 2026-11-08 evidence)", async () => {
    // The staging acceptance run's status line could only say "1
    // unavailable (picsum)" — diagnosis needed provider-level evidence.
    // providersFailed records every lane that did not produce an image,
    // including a pexels key that is simply absent (unconfigured).
    const transport = makeTransport({
      "index.html": `<html><body><h1>Ember</h1></body></html>`,
    });
    mockInsertAssetFromUrl.mockResolvedValue({ success: false, error: "download failed" });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, headers: new Map() })));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    // No PEXELS_API_KEY in the test env → reported as unconfigured, not failed.
    expect(report.providersFailed).toContain("pexels(unconfigured)");
    expect(report.providersFailed).toContain("loremflickr");
    expect(report.providersFailed).toContain("picsum");
    expect(report.providersFailed).not.toContain("pollinations");
  });

  it("keeps filling the photo floor after a transient resolve failure", async () => {
    // Golden 2026-11-06: a single failed resolve used to abort the whole
    // floor pass, shipping sites with fewer than MIN_REAL_PHOTOS real
    // photos. One hiccup must not starve the floor.
    const transport = makeTransport({
      "index.html": `<html><head><title>Ember Roast</title></head><body><h1>Ember Roast</h1></body></html>`,
    });
    // Fail the first three downloads — a single dead lane must not
    // starve the floor: probe-ok download failures fall through to the
    // next provider before counting as failed. The floor buys its 3
    // owed photos as one concurrent batch, so the 3 failures land one
    // per in-flight resolve (each absorbs its failure as a lane
    // fallthrough and succeeds on a later lane) instead of
    // sequentially burning one whole resolve — hence imagesFailed is 0,
    // not the 1 the old sequential loop recorded.
    // Run 8 repeat: the success lane is the verified Pexels echo —
    // the fallthrough lane behind it (LoremFlickr) now downloads but
    // is refused as unverifiable, so the resolves land on their swap
    // candidates instead of the old g4-first-success numbering; the
    // floor outcome (3 resolved, 0 failed) is what this test pins.
    process.env.PEXELS_API_KEY = "test-key";
    let n = 0;
    mockInsertAssetFromUrl.mockImplementation(async () => {
      n += 1;
      if (n <= 3) return { success: false, error: "HTTP 503" };
      return { success: true, path: `assets/images/g${n}.jpg`, sitePath: `assets/images/g${n}.jpg`, sizeBytes: 120_000 };
    });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) =>
      isPexels(String(u)) ? pexelsEchoResponse(String(u)) : fakeImageResponse(String(u))));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    expect(report.imagesResolved).toBe(3);
    expect(report.imagesFailed).toBe(0);
    expect(html).toContain("litt-gallery");
    const landed = [...html.matchAll(/src="assets\/images\/g\d+\.jpg"/g)];
    expect(landed).toHaveLength(3);
  });

  it("gives the photo floor its own deadline when earlier phases burn the shared budget", async () => {
    // Golden run 42726578836: phases 1–3 share one deadline with the
    // floor, and a slow-failing provider lane (LoremFlickr's probe
    // retries alone can burn ~24s of the 30s) spent it before the floor
    // started — the floor inherited a nearly-dead signal and shipped
    // 2/3 photos. Here the slot phase's first probe hangs until the
    // shared deadline kills it; the floor must still resolve all of its
    // photos afterwards under a fresh deadline of its own.
    process.env.ENRICH_TOTAL_TIMEOUT_MS = "200";
    process.env.PEXELS_API_KEY = "test-key";
    try {
      const transport = makeTransport({
        "index.html": `<html><head><title>Ember Roast</title></head><body>
          <h1>Ember Roast Coffee</h1><img data-litt-image="coffee beans" alt="beans"></body></html>`,
      });
      let n = 0;
      mockInsertAssetFromUrl.mockImplementation(async () => {
        n += 1;
        return { success: true, path: `assets/images/f${n}.jpg`, sitePath: `assets/images/f${n}.jpg`, sizeBytes: 120_000 };
      });
      let fetches = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn((url: RequestInfo | URL, init?: { signal?: AbortSignal }) => {
          fetches += 1;
          if (fetches === 1) {
            // A stalled provider: never answers, dies only when the
            // caller's signal aborts it — exactly how real fetch behaves.
            return new Promise((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new Error("AbortError")), { once: true });
            });
          }
          if (isPexels(String(url))) return Promise.resolve(pexelsEchoResponse(String(url)));
          return Promise.resolve(fakeImageResponse(String(url)));
        }),
      );

      const report = await enrichStaticSiteVisuals(transport as never, {});
      const html = transport.files.get("index.html")!;
      // The slot burned the whole shared budget and fell back to the
      // placeholder SVG; the floor still delivered all 3 of its photos.
      expect(report.placeholdersUsed).toBe(1);
      expect(report.imagesResolved).toBe(3);
      expect(html).toContain("litt-gallery");
      expect(html).toContain('src="assets/images/f3.jpg"');
    } finally {
      delete process.env.ENRICH_TOTAL_TIMEOUT_MS;
    }
  });

  it("lets the photo floor retry beyond needed*2 attempts when resolves keep failing", async () => {
    // The other half of run 42726578836: needed=2 with the old needed*2
    // cap gave the floor only 4 attempts — 1 success + 3 flaky failures
    // shipped a 2-photo page. Each failed resolve below burns its 2
    // provider lanes (probe ok, download fails, fall through) before it
    // counts as failed. (Picsum was the third lane until the relevance
    // gate removed it by policy — it is keyword-agnostic by design.)
    // The floor buys the 2 owed photos in concurrent batches of 2: two
    // batches burn both lanes each (8 failed downloads, 4 failed
    // resolves), and in the third batch the last failed download (9th)
    // is one resolve's first lane — the two photos then land on
    // downloads 10 and 11 as lane fallthroughs. The floor must keep
    // going past the old cap to get there.
    process.env.PEXELS_API_KEY = "test-key";
    const transport = makeTransport({
      "index.html": `<html><head><title>Ember Roast</title></head><body>
        <h1>Ember Roast Coffee</h1><img src="assets/images/hero.jpg"></body></html>`,
      "assets/images/hero.jpg": "binary-stub",
    });
    let n = 0;
    mockInsertAssetFromUrl.mockImplementation(async () => {
      n += 1;
      if (n <= 9) return { success: false, error: "HTTP 503" };
      return { success: true, path: `assets/images/g${n}.jpg`, sitePath: `assets/images/g${n}.jpg`, sizeBytes: 120_000 };
    });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) =>
      isPexels(String(u)) ? pexelsEchoResponse(String(u)) : fakeImageResponse(String(u))));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    // Run 11: the floor buys 3 here, not 2 — 2 owed page-wide plus
    // the third photo the created gallery's in-gallery minimum
    // demands, all in the same retry-until-they-land pass.
    expect(report.imagesResolved).toBe(3);
    // Download failures retry the same real-photo provider with a
    // fresh seed inside the resolve (no generator lane behind it),
    // and a missed slot retries once with topic keywords; the floor
    // still counts the resolves that ultimately failed.
    expect(report.imagesFailed).toBe(0);
    expect(html).toContain("litt-gallery");
    // Run 9 (2026-12-20): the landing ordinals moved from g10/g11
    // to g12/g13. The floor no longer gives each batch item its
    // own suffixed query (that synthetic string starved run 9's
    // floor outright); both items now draw from ONE candidate
    // pool under the distilled subject, and in-flight arbitration
    // advances each item past candidates a sibling holds or
    // failed — two extra failed downloads are spent on that
    // arbitration before the streak breaks. The contract this
    // test pins is unchanged: past the old cap, both owed photos
    // still land and no resolve is counted failed.
    // Run 11 (2026-12-21): the batch is 3 wide now (the created
    // gallery's minimum photo rides the same pass), so the
    // arbitration arithmetic moved the landing ordinals again —
    // g10/g11/g13. The pinned contract is unchanged: past the old
    // cap, every owed photo lands and no resolve is counted failed.
    // Runs 15/16: candidate lanes merged (Pexels + Openverse), so
    // arbitration ordinals moved again — g10/g12/g13. Contract same.
    expect(html).toContain('src="assets/images/g10.jpg"');
    expect(html).toContain('src="assets/images/g12.jpg"');
    expect(html).toContain('src="assets/images/g13.jpg"');
  });

  it("tops the photo floor up from unreferenced workspace images first, before any network resolve", async () => {
    // Acceptance run 42744941482, iteration 4: the build took the
    // image.generate path, whose auto-insert persisted generated images
    // under assets/images — but the model's HTML referenced only one of
    // them, countPhotos counts HTML refs only, and the floor owed 2
    // network photos it could not buy inside its clock. Files already
    // on disk that are unreferenced, non-SVG and >8KB must be picked up
    // by the floor first, at zero network cost.
    const big = "x".repeat(12_000);
    const transport = makeTransport({
      "index.html": `<html><head><title>Ember Roast</title></head><body>
        <h1>Ember Roast Coffee</h1><img src="assets/images/hero.jpg"></body></html>`,
      "assets/images/hero.jpg": big,
      "assets/images/gen-a.jpg": big,
      "assets/images/gen-b.jpg": big,
      // Decoys the top-up must skip: undersized, SVG, and the placeholder.
      "assets/images/tiny.jpg": "x".repeat(100),
      "assets/images/icon.svg": big,
      "assets/images/placeholder.svg": big,
    });
    const fetchSpy = vi.fn(async (u: RequestInfo | URL) => fakeImageResponse(String(u)));
    vi.stubGlobal("fetch", fetchSpy);

    const report = await enrichStaticSiteVisuals(transport as never, { siteOrigin: "https://ember.example" });
    const html = transport.files.get("index.html")!;
    // 1 referenced photo + 2 workspace top-ups = the page-wide floor
    // of 3, with zero network resolves/downloads spent on the
    // topped-up count — the spares are spent FIRST, as before.
    expect(html).toContain("litt-gallery");
    expect(html).toContain('src="assets/images/gen-a.jpg"');
    expect(html).toContain('src="assets/images/gen-b.jpg"');
    expect(html).not.toContain("tiny.jpg");
    expect(html).not.toContain("icon.svg");
    // Runs 13/14 + PR #1366 round 1: og:image references the first
    // placed photo as an ABSOLUTE URL (scrapers cannot use a
    // relative path), so hero.jpg appears in the meta tag plus
    // its <img>.
    expect(html.match(/hero\.jpg/g)).toHaveLength(2);
    expect(html).toContain('property="og:image" content="https://ember.example/assets/images/hero.jpg"');
    expect(report.imagesResolved).toBe(0);
    // Run 11 (2026-12-21): the created gallery holds only the 2
    // spares, one short of the 3-photo in-gallery minimum, and the
    // disk has no third spare to give — so the floor DOES spend
    // network attempts on the gallery's third photo (the pre-run-11
    // assertions that fetch/insert are never called pinned the
    // page-wide-only floor). The attempts reach the download step
    // on the keyword-agnostic lane and are refused as unverifiable,
    // so nothing lands, and the shortfall is recorded in gallery
    // scope for the closing to name.
    expect(fetchSpy).toHaveBeenCalled();
    expect(mockInsertAssetFromUrl).toHaveBeenCalled();
    expect(report.floorShortfall?.gallery).toEqual({ minimum: 3, photos: 2 });
  });

  it("queries the photo floor with body-content keywords, not the brand-heavy title", async () => {
    // Golden runs 2026-11-30: the floor queried providers with the
    // title/h1 ("Ember Roast — Premium Coffee Roastery") — brand tokens
    // stock metadata can never match, so Openverse relevance-rejected
    // every candidate and the run shipped 1/3 photos. The floor must
    // distill keywords from repeated BODY-content tokens instead.
    const transport = makeTransport({
      "index.html": `<html><head><title>Ember Roast — Premium Coffee Roastery</title></head><body>
        <h1>Ember Roast</h1>
        <p>Single origin coffee beans, roasted in small batches. Our coffee
        comes from Ethiopian coffee farms; every coffee roast is cupped
        before it ships. Coffee subscriptions, coffee gifts, coffee
        brewing gear — all coffee, all roasted fresh.</p>
        <p>Visit the roastery: coffee tastings, coffee workshops, coffee
        classes. The coffee bar serves coffee all day.</p>
        </body></html>`,
    });
    let n = 0;
    mockInsertAssetFromUrl.mockImplementation(async () => {
      n += 1;
      return {
        success: true,
        path: `assets/images/f${n}.jpg`,
        sitePath: `assets/images/f${n}.jpg`,
        sizeBytes: 120_000,
      };
    });
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) => {
      seen.push(String(u));
      return isOpenverse(String(u)) ? openverseEmpty() : fakeImageResponse(String(u));
    }));

    await enrichStaticSiteVisuals(transport as never, {});
    const floorUrls = seen.filter((u) => u.includes("loremflickr.com"));
    expect(seen.join(" ")).not.toContain("pollinations");
    expect(floorUrls.length).toBeGreaterThan(0);
    const kw = decodeURIComponent(floorUrls[0]);
    // Body-content tokens made it into the provider query...
    expect(kw).toMatch(/coffee/);
    expect(kw).toMatch(/roast|beans|ethiopia|origin|fresh/);
  });

  it("buys owed floor photos concurrently so two slow resolutions fit one base budget", async () => {
    // The other half of run 42744941482 iteration 4: #859 gave the floor
    // a fresh 30s clock, but with needed=2 one worst-case resolution
    // (LoremFlickr's probe gauntlet, then a download) can consume most
    // of a single base budget, so SEQUENTIAL buying starved the second
    // owed photo. v1 scaled the deadline by needed instead — that fixed
    // the shortfall but multiplied the run's worst-case in-flight time,
    // and the agent loop's 4000ms settle guard tripped on it in CI
    // (PR #861, three runs). The floor must fit BOTH owed photos inside
    // the single unscaled budget by resolving them concurrently.
    // Here the base budget is 200ms and EVERY resolution takes ~160ms:
    // sequential buying needs ~320ms+ (and on the flat #859 clock the
    // second photo dies outright at 200ms); concurrent buying lands
    // both in ~160ms.
    process.env.ENRICH_TOTAL_TIMEOUT_MS = "200";
    process.env.PEXELS_API_KEY = "test-key";
    try {
      const transport = makeTransport({
        // Viewport meta included so the responsive floor is a no-op
        // here — this test is about concurrent image-floor buying.
        "index.html": `<html><head><title>Ember Roast</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
          <h1>Ember Roast Coffee</h1><img src="assets/images/hero.jpg"></body></html>`,
        "assets/images/hero.jpg": "binary-stub",
      });
      let n = 0;
      mockInsertAssetFromUrl.mockImplementation(async () => {
        n += 1;
        return { success: true, path: `assets/images/f${n}.jpg`, sitePath: `assets/images/f${n}.jpg`, sizeBytes: 120_000 };
      });
      vi.stubGlobal(
        "fetch",
        vi.fn((url: RequestInfo | URL, init?: { signal?: AbortSignal }) => {
          // Openverse is a JSON search API, not an image lane — answer
          // it empty at once (as the resolver tests above do) so the
          // ~160ms delay below measures only the image-lane probes the
          // floor is racing against its budget. The Pexels search API
          // (run 8 repeat: the verified lane these resolves now use)
          // answers at once for the same reason; the delay measures
          // the photo DOWNLOADS.
          if (isOpenverse(String(url))) return Promise.resolve(openverseEmpty());
          if (isPexels(String(url))) return Promise.resolve(pexelsEchoResponse(String(url)));
          // Every image lane answers only after ~160ms, and — exactly
          // like real fetch — dies if the caller's signal aborts first.
          return new Promise((resolvePromise, reject) => {
            const timer = setTimeout(() => resolvePromise(fakeImageResponse(String(url))), 160);
            init?.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(new Error("AbortError"));
              },
              { once: true },
            );
          });
        }),
      );

      const start = Date.now();
      const report = await enrichStaticSiteVisuals(transport as never, {});
      const elapsed = Date.now() - start;
      const html = transport.files.get("index.html")!;
      // Run 11: the batch buys 3, not 2 — the third photo is the
      // created gallery's in-gallery minimum — still in ONE
      // concurrent batch inside the same single base budget, which
      // is the contract this test pins.
      expect(report.imagesResolved).toBe(3);
      expect(html).toContain("litt-gallery");
      expect(html).toContain('src="assets/images/f1.jpg"');
      expect(html).toContain('src="assets/images/f2.jpg"');
      expect(html).toContain('src="assets/images/f3.jpg"');
      expect(elapsed).toBeLessThan(300);
    } finally {
      delete process.env.ENRICH_TOTAL_TIMEOUT_MS;
    }
  });

  it("never exceeds the shared image budget when a floor batch runs concurrently", async () => {
    // MAX_IMAGES_PER_RUN is 8. Six slots burn 6 budget entries in
    // phase 1 — with images too small to count toward the photo floor,
    // so the floor still owes all 3 photos when it starts, but only 2
    // budget entries remain. The batch must claim that room
    // synchronously and launch at most 2 concurrent resolves: without
    // the claim, all 3 owed resolves would pass the entry check while
    // the counters still read 6 (they only move as resolves settle) and
    // the pass would end at 9 entries — over budget.
    process.env.PEXELS_API_KEY = "test-key";
    const slots = Array.from({ length: 6 }, (_, i) => `<img data-litt-image="coffee ${i}" alt="s${i}">`).join("");
    const transport = makeTransport({
      "index.html": `<html><head><title>Ember Roast</title></head><body><h1>Ember Roast</h1>${slots}</body></html>`,
    });
    let inserts = 0;
    mockInsertAssetFromUrl.mockImplementation(async () => {
      inserts += 1;
      return {
        success: true,
        path: `assets/images/f${inserts}.jpg`,
        sitePath: `assets/images/f${inserts}.jpg`,
        // Slot images are persisted but undersized: real budget spend,
        // zero floor credit.
        sizeBytes: inserts <= 6 ? 100 : 120_000,
      };
    });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) =>
      isPexels(String(u)) ? pexelsEchoResponse(String(u))
      : isOpenverse(String(u)) ? openverseEmpty() : fakeImageResponse(String(u))));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    expect(report.imagesResolved + report.imagesFailed).toBeLessThanOrEqual(8);
    expect(report.imagesResolved).toBe(8);
    expect(inserts).toBe(8);
    // The floor landed exactly the 2 photos the remaining budget could
    // buy — no third batch member was ever launched.
    expect(html).toContain('src="assets/images/f7.jpg"');
    expect(html).toContain('src="assets/images/f8.jpg"');
    expect(html).not.toContain("f9.jpg");
  });

  it("settles the floor batch when the deadline aborts in-flight resolutions", async () => {
    // Cancellation: the floor deadline fires while the batch
    // resolutions are still in flight. The batch must settle — no
    // dangling promises, no unhandled rejections (vitest fails the run
    // on those) — and enrichment must return its report having
    // persisted nothing from the aborted batch.
    process.env.ENRICH_TOTAL_TIMEOUT_MS = "200";
    try {
      const transport = makeTransport({
        // Viewport meta + an img max-width rule included so the
        // responsive floor is a no-op here — this test is about the
        // image batch's abort semantics.
        "index.html": `<html><head><title>Ember Roast</title><meta name="viewport" content="width=device-width, initial-scale=1"><style>img{max-width:100%}</style></head><body>
          <h1>Ember Roast Coffee</h1><img src="assets/images/hero.jpg"></body></html>`,
        "assets/images/hero.jpg": "binary-stub",
      });
      mockInsertAssetFromUrl.mockResolvedValue({
        success: true,
        path: "assets/images/never.jpg",
        sitePath: "assets/images/never.jpg",
        sizeBytes: 120_000,
      });
      vi.stubGlobal(
        "fetch",
        vi.fn((url: RequestInfo | URL, init?: { signal?: AbortSignal }) => {
          // Openverse answered empty at once (see the concurrency test
          // above); the image lanes below are the slow ones.
          if (isOpenverse(String(url))) return Promise.resolve(openverseEmpty());
          // Answers only after 500ms — past the 200ms floor deadline —
          // and, like real fetch, rejects when the signal aborts.
          return new Promise((resolvePromise, reject) => {
            const timer = setTimeout(() => resolvePromise(fakeImageResponse(String(url))), 500);
            init?.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(new Error("AbortError"));
              },
              { once: true },
            );
          });
        }),
      );

      const start = Date.now();
      const report = await enrichStaticSiteVisuals(transport as never, {});
      const elapsed = Date.now() - start;
      // Settled by the deadline (~200ms), not by the 500ms stub.
      expect(elapsed).toBeLessThan(400);
      expect(report.imagesResolved).toBe(0);
      // Run 11: the batch is 3 wide (2 page-wide + the created
      // gallery's minimum photo), so the deadline settles 3 failed
      // resolutions, not 2 — the abort semantics are unchanged.
      expect(report.imagesFailed).toBe(3);
      // Only completed inserts may reach filesChanged — the aborted
      // batch completed none, so nothing was written at all.
      expect(report.filesChanged).toEqual([]);
      expect(transport.files.get("index.html")).not.toContain("litt-gallery");
      expect(mockInsertAssetFromUrl).not.toHaveBeenCalled();
    } finally {
      delete process.env.ENRICH_TOTAL_TIMEOUT_MS;
    }
  });
});

describe("responsive floor (applyResponsiveFloor)", () => {
  const FREEFORM = [
    "<!DOCTYPE html>",
    '<html lang="en"><head>',
    '<meta charset="UTF-8">',
    "<title>Lakeshore Roofing Co.</title>",
    "<style>",
    "  .container { width: 1100px; margin: 0 auto; }",
    "  .services-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 20px; }",
    "  .plans { display: flex; gap: 20px; }",
    "  .plans .plan { flex: 1; border: 1px solid #ddd; padding: 24px; }",
    "  .card img { width: 320px; height: 200px; }",
    "</style>",
    "</head><body>",
    '<div class="container"><div class="services-grid"><div class="card"><img src="assets/images/a.jpg" width="320" height="200" alt="Crew"></div></div>',
    '<div class="plans"><div class="plan">Repair</div><div class="plan">Replacement</div></div></div>',
    "</body></html>",
  ].join("\n");

  it("repairs the measured squish shapes: viewport, container, grid, flex, media", () => {
    const { html, repairs } = applyResponsiveFloor(FREEFORM);
    expect(repairs).toContain("viewport");
    expect(repairs).toContain("container:.container");
    expect(repairs).toContain("grid:.services-grid");
    expect(repairs).toContain("flex:.plans");
    expect(repairs).toContain("media-fluid");
    expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
    expect(html).toContain("data-litt-responsive-floor");
    // Fluid container conversion preserves the desktop cap.
    expect(html).toContain(".container{width:100%;max-width:1100px}");
    // Grid + flex collapses live inside the phone media block.
    expect(html).toContain("@media (max-width:700px){.services-grid{grid-template-columns:1fr}.plans{flex-wrap:wrap}.plans .plan{flex:1 1 230px}}");
    expect(html).toContain("img,video,iframe{max-width:100%}");
    // Author CSS is never rewritten — the original rules survive verbatim.
    expect(html).toContain(".container { width: 1100px; margin: 0 auto; }");
    expect(html).toContain("grid-template-columns: repeat(3, 1fr)");
  });

  it("is idempotent — a second pass changes nothing", () => {
    const once = applyResponsiveFloor(FREEFORM);
    const twice = applyResponsiveFloor(once.html);
    expect(twice.repairs).toEqual([]);
    expect(twice.html).toBe(once.html);
  });

  it("leaves an existing viewport meta alone (no duplicate)", () => {
    const page = FREEFORM.replace(
      '<meta charset="UTF-8">',
      '<meta charset="UTF-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">',
    );
    const { html, repairs } = applyResponsiveFloor(page);
    expect(repairs).not.toContain("viewport");
    expect(html.match(/name="viewport"/g)).toHaveLength(1);
  });

  it("does not touch a composed-shape page (viewport + fluid CSS already present)", () => {
    const composed = [
      "<!DOCTYPE html>",
      '<html><head><meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      "<style>",
      "img{max-width:100%;height:auto;display:block}",
      ".container{max-width:1120px;margin:0 auto;padding:0 24px}",
      ".grid{display:grid;gap:24px;grid-template-columns:repeat(auto-fit,minmax(250px,1fr))}",
      ".split-2{display:grid;grid-template-columns:1fr 1fr;gap:48px}",
      ".menu-row{display:flex;align-items:baseline;gap:12px}",
      ".menu-row .m-dots{flex:1;border-bottom:2px dotted #999}",
      "@media (max-width:760px){.split-2{grid-template-columns:1fr}}",
      "</style></head><body>",
      '<div class="container"><div class="grid"><div class="card"><img src="assets/images/a.jpg" alt="x"></div></div></div>',
      "</body></html>",
    ].join("\n");
    const { html, repairs } = applyResponsiveFloor(composed);
    expect(repairs).toEqual([]);
    expect(html).toBe(composed);
  });

  it("does not collapse a grid the author already collapses in a media query", () => {
    const page = [
      "<!DOCTYPE html><html><head>",
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      "<style>",
      ".cards{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}",
      "@media (max-width:640px){.cards{grid-template-columns:1fr}}",
      "</style></head><body><div class=\"cards\"></div></body></html>",
    ].join("\n");
    const { repairs } = applyResponsiveFloor(page);
    expect(repairs.filter((r) => r.startsWith("grid:"))).toEqual([]);
  });

  it("ignores fragments without a head and fixed widths that are not centred containers", () => {
    expect(applyResponsiveFloor("<div><p>fragment</p></div>").repairs).toEqual([]);
    const sidebar = [
      "<!DOCTYPE html><html><head>",
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      "<style>.rail{width:1100px;float:left}</style>",
      "</head><body><div class=\"rail\"></div></body></html>",
    ].join("\n");
    const { repairs } = applyResponsiveFloor(sidebar);
    expect(repairs.filter((r) => r.startsWith("container:"))).toEqual([]);
  });

  it("repairs a freeform page end to end through enrichStaticSiteVisuals", async () => {
    const photo = "x".repeat(9000);
    const transport = makeTransport({
      "index.html": FREEFORM,
      "assets/images/a.jpg": photo,
      "assets/images/b.jpg": photo,
      "assets/images/c.jpg": photo,
    });
    // Providers down, fast and deterministic: this test's subject
    // is the responsive floor, and since run 11 the photo floor
    // attempts network resolves for the gallery minimum on this
    // page — unstubbed, those are real network calls whose latency
    // is not this test's business (they blew its timeout).
    mockInsertAssetFromUrl.mockResolvedValue({ success: false, error: "HTTP 503" });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, headers: new Map() })));
    const report = await enrichStaticSiteVisuals(transport as never, {});
    const written = transport.files.get("index.html") ?? "";
    expect(report.responsiveRepairs).toBeGreaterThanOrEqual(5);
    expect(report.filesChanged).toContain("index.html");
    expect(written).toContain('name="viewport"');
    expect(written).toContain("data-litt-responsive-floor");
    expect(written).toContain(".container{width:100%;max-width:1100px}");
  });
});

describe("responsive floor — sibling-class flex and fixed image boxes", () => {
  it("wraps a flex row written as sibling classes (.plans wrapping .plan elements)", () => {
    const page = [
      "<!DOCTYPE html><html><head>",
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      "<style>",
      ".plans{display:flex;gap:20px}",
      ".plan{flex:1;border:1px solid #ddd;padding:24px;text-align:center}",
      "</style></head><body>",
      '<div class="plans"><div class="plan">Repair</div><div class="plan">Replacement</div><div class="plan">Metal</div></div>',
      "</body></html>",
    ].join("\n");
    const { html, repairs } = applyResponsiveFloor(page);
    expect(repairs).toContain("flex:.plans");
    expect(html).toContain(".plans{flex-wrap:wrap}");
    expect(html).toContain(".plan{flex:1 1 230px}");
  });

  it("does not wrap a flex row whose growing class is never inside the parent in the document", () => {
    const page = [
      "<!DOCTYPE html><html><head>",
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      "<style>",
      ".toolbar{display:flex;gap:8px}",
      ".plan{flex:1;border:1px solid #ddd;padding:24px}",
      "</style></head><body>",
      '<div class="toolbar"><button>One</button></div><div class="plan">Standalone</div>',
      "</body></html>",
    ].join("\n");
    const { repairs } = applyResponsiveFloor(page);
    expect(repairs.filter((r) => r.startsWith("flex:"))).toEqual([]);
  });

  it("unsquishes a fixed image box (width+height pinned on an img rule)", () => {
    const page = [
      "<!DOCTYPE html><html><head>",
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      "<style>.card img{width:320px;height:200px}</style>",
      "</head><body>",
      '<div class="card"><img src="assets/images/a.jpg" alt="Crew"></div>',
      "</body></html>",
    ].join("\n");
    const { html, repairs } = applyResponsiveFloor(page);
    expect(repairs).toContain("imgbox:.card img");
    expect(html).toContain(".card img{height:auto;max-width:100%}");
  });
});

describe("enrichStaticSiteVisuals — never src-less (2026-12-12 dog proof)", () => {
  it("drops hero slot, never ships placeholder, when providers fail", async () => {
    const transport = makeTransport({
      "index.html": `<section class="hero"><img data-litt-image="groomer brushing fluffy dog" alt="Dog grooming"></section>`,
    });
    const realWrite = transport.writeFile.bind(transport);
    transport.writeFile = async (p: string, c: string) => {
      if (p.endsWith("placeholder.svg")) throw new Error("assets dir not writable");
      return realWrite(p, c);
    };
    mockInsertAssetFromUrl.mockResolvedValue({ success: false, error: "download failed" });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, headers: new Map() })));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    // The hero img always carries a loadable src — never alt-text-only.
    expect(html).not.toContain("placeholder");
    expect(html).not.toContain("data-litt-image");
    expect(report.placeholdersUsed).toBeGreaterThanOrEqual(1);
    expect(report.unresolvedPlaceholders.join(" ")).toContain("groomer brushing fluffy dog");
    // Just-written bytes proof for settlement read-back.
    expect(report.finalContentHashes["index.html"]).toMatch(/^[0-9a-f]{64}$/);
  });
});

/**
 * Run-6 yield regression (2026-12-20): the single-pick resolver
 * returns after the FIRST query variant that yields any
 * recall-accepted candidate — so a slot could be offered three
 * photos that all fail the placement bar while a verifying photo
 * sat in the second variant's results, never surfaced. The build
 * shipped one usable photo and failed on coverage. The candidate
 * list + verify-then-download is the fix: every accepted candidate
 * faces the placement bar before any download happens.
 */
const GROOMING_LABEL = "groomer brushing fluffy dog";

function pexelsStub() {
  return vi.fn(async (url: RequestInfo | URL) => {
    const u = String(url);
    if (u.includes("api.pexels.com")) {
      const q = new URL(u).searchParams.get("query") ?? "";
      // Variant 1 (the full subject): a recall-accepted photo whose
      // own description covers only half its label — placement
      // rejects it. Later variants: the photo that actually shows
      // what the label says.
      const photos =
        q === GROOMING_LABEL
          ? [
              {
                src: { large2x: "https://images.pexels.com/salon-dog.jpg" },
                photographer: "Sam",
                alt: "A dog being groomed at a pet salon",
              },
            ]
          : [
              {
                src: { large2x: "https://images.pexels.com/brushing-dog.jpg" },
                photographer: "Jo",
                alt: "Brushing a fluffy dog during a grooming session",
              },
            ];
      return {
        ok: true,
        status: 200,
        headers: new Map([["content-type", "application/json"]]),
        json: async () => ({ photos }),
      };
    }
    if (isOpenverse(u)) return openverseEmpty();
    return fakeImageResponse(u);
  });
}

describe("resolveSlotCandidates — run-6 yield", () => {
  it("the single pick stops at the first variant; the candidate list surfaces the verifying photo", async () => {
    process.env.PEXELS_API_KEY = "test-key";
    vi.stubGlobal("fetch", pexelsStub());

    const single = await resolveSlotImage(GROOMING_LABEL, 0);
    expect(single?.url).toBe("https://images.pexels.com/salon-dog.jpg");
    // The single pick does NOT verify against its label.
    expect(verifyImageForSubject(GROOMING_LABEL, single!.signals).verdict).toBe("mismatch");

    const candidates = await resolveSlotCandidates(GROOMING_LABEL, 0);
    expect(candidates.map((c) => c.url)).toContain("https://images.pexels.com/brushing-dog.jpg");
    const { picked } = selectVerifiedCandidate(GROOMING_LABEL, candidates, candidates.length);
    expect(picked?.url).toBe("https://images.pexels.com/brushing-dog.jpg");
  });

  it("enrich places the verified candidate, not the first recall pick", async () => {
    process.env.PEXELS_API_KEY = "test-key";
    const transport = makeTransport({
      "index.html": `<html><body><img data-litt-image="${GROOMING_LABEL}" alt="Groomer brushing a fluffy dog"></body></html>`,
    });
    mockInsertAssetFromUrl.mockImplementation(async (url: string) => {
      const name = String(url).includes("brushing-dog")
        ? "assets/images/brushing-dog.jpg"
        : "assets/images/salon-dog.jpg";
      return { success: true, path: name, sitePath: name, sizeBytes: 120_000 };
    });
    vi.stubGlobal("fetch", pexelsStub());

    const report = await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    expect(html).toContain('src="assets/images/brushing-dog.jpg"');
    expect(report.imagesResolved).toBeGreaterThanOrEqual(1);
    // The rejected first pick is recorded as a gallery rejection.
    expect(report.galleryRejections.join(" ")).toContain(GROOMING_LABEL);
  });
});

describe("no AI-generated imagery in site builds (Larry ruling 2026-12-12)", () => {
  it("replaces a model-authored pollinations img instead of rehosting it", async () => {
    process.env.PEXELS_API_KEY = "test-key";
    const transport = makeTransport({
      "index.html": `<section class="hero"><img src="https://image.pollinations.ai/prompt/dog%20grooming?seed=1" alt="Dog grooming"></section>`,
    });
    mockInsertAssetFromUrl.mockImplementation(async (url: string) => {
      expect(String(url)).not.toContain("pollinations");
      return { success: true, path: "assets/images/real-dog.jpg", sitePath: "assets/images/real-dog.jpg", sizeBytes: 120_000 };
    });
    vi.stubGlobal("fetch", vi.fn(async (u: RequestInfo | URL) =>
      isPexels(String(u)) ? pexelsEchoResponse(String(u))
      : isOpenverse(String(u)) ? openverseEmpty() : fakeImageResponse(String(u))));

    const report = await enrichStaticSiteVisuals(transport as never, {});
    const html = transport.files.get("index.html")!;
    expect(html).not.toContain("pollinations");
    expect(report.providersUsed).not.toContain("pollinations");
    expect(html).toContain('src="assets/images/real-dog.jpg"');
  });
});
