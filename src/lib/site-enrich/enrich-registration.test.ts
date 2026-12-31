import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Media Tranche 1 — enrichment registration wiring.
 *
 * Pins the behavior the diagnosis demanded of enrichStaticSiteVisuals:
 * with project context, every materialized slot registers as a project
 * asset and the page keeps the permanent canonical id as
 * data-litt-asset (the slot label is replaced, not stripped); the
 * placement record (page, section, purpose, aspect, focal point) rides
 * on the registration; without project context, enrichment behaves
 * exactly as it did before the tranche; and a registration failure is
 * named on the report while the build still ships its images.
 */

const h = vi.hoisted(() => ({
  resolveCounter: 0,
  registerCalls: [] as Array<Record<string, unknown>>,
  registerMode: "ok" as "ok" | "fail",
  registrarFactoryCalls: 0,
}));

vi.mock("./resolver", () => ({
  __resetResolverCachesForTests: () => {},
  // Run-6: enrich also asks for the candidate list; these fixtures
  // exercise the single-pick path, so the list is empty.
  resolveSlotCandidates: async () => [],
  resolveSlotImage: async (query: string) => {
    h.resolveCounter += 1;
    return {
      url: `https://images.example/photo-${h.resolveCounter}.jpg`,
      provider: "pexels",
      attribution: "Photo by A. Photographer (Pexels)",
      // Run 8 repeat: placement requires a verifiable candidate —
      // a resolved photo with NO provider description is refused
      // on every path now, so the mock carries one (echoing the
      // query, as a matching Pexels result's alt would).
      signals: { altText: query },
    };
  },
}));

vi.mock("@/lib/litt-intelligence/tool-handlers-v2", () => ({
  insertAssetFromUrl: async (url: string, _opts: unknown, transport: {
    writeBinaryFile: (p: string, b64: string) => Promise<{ saved: boolean }>;
  }) => {
    const n = url.match(/photo-(\d+)\.jpg/)?.[1] ?? "x";
    const path = `assets/images/photo-${n}.jpg`;
    // Simulate the real insert: the file lands in the workspace.
    await transport.writeBinaryFile(path, Buffer.from("fake-image-bytes").toString("base64"));
    return {
      success: true,
      path,
      sitePath: path,
      contentType: "image/jpeg",
      sizeBytes: 24_000,
      inspection: {
        reachable: true,
        statusCode: 200,
        contentType: "image/jpeg",
        width: 1600,
        height: 900,
        bytes: 24_000,
        aspectRatio: 1.78,
        hasAlpha: false,
        animated: false,
        checksum: `sum-${n}`,
        quality: "usable",
        rejectionReasons: [],
      },
    };
  },
}));

vi.mock("./registration", () => ({
  createProjectImageRegistrar: () => {
    h.registrarFactoryCalls += 1;
    return {
      register: async (input: Record<string, unknown>) => {
        h.registerCalls.push(input);
        if (h.registerMode === "fail") {
          return { assetId: null, rawId: null, error: "asset registration failed: boom" };
        }
        const inspection = input.inspection as { checksum: string };
        return {
          assetId: `project_asset:${inspection.checksum}`,
          rawId: inspection.checksum,
          error: null,
        };
      },
    };
  },
}));

import { enrichStaticSiteVisuals } from "./enrich";
import { __resetResolverCachesForTests } from "./resolver";

// Provider caches/cooldown are process state (2026-12-30 Commons +
// Openverse quota lane) — each test starts from a clean lane.
beforeEach(() => __resetResolverCachesForTests());

interface FakeTransport {
  files: Map<string, string>;
  binary: Map<string, string>;
  listFiles: (p: string) => Promise<{ entries: Array<{ name: string; type: string }> }>;
  readFile: (p: string) => Promise<{ content: string; size: number }>;
  readBinaryFile: (p: string) => Promise<{ content: string; size: number }>;
  writeFile: (p: string, c: string) => Promise<{ saved: boolean }>;
  writeBinaryFile: (p: string, b64: string) => Promise<{ saved: boolean }>;
  deleteFile: (p: string) => Promise<{ deleted: boolean }>;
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
    async readBinaryFile(p) {
      const c = binary.get(p);
      if (c === undefined) throw new Error(`ENOENT ${p}`);
      return { content: c, size: Buffer.from(c, "base64").length };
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
      const had = binary.delete(p) || map.delete(p);
      return { deleted: had };
    },
  };
}

const PAGE = `<html><head><title>Ember Roast Coffee</title></head><body>
<section class="hero"><h1>Ember Roast</h1><img data-litt-image="coffee beans" alt="beans"></section>
<section class="menu"><h2>Menu</h2><img data-litt-image="espresso cup" alt="espresso"></section>
<section class="story"><h2>Our Story</h2><img data-litt-image="roastery" alt="roastery"></section>
</body></html>`;

const PROJECT_OPTS = { projectId: "p1", userId: "u1", workspaceId: "w1" };

beforeEach(() => {
  h.resolveCounter = 0;
  h.registerCalls = [];
  h.registerMode = "ok";
  h.registrarFactoryCalls = 0;
});

describe("enrichStaticSiteVisuals — Media Tranche 1 registration", () => {
  it("registers every materialized slot and stamps data-litt-asset on the page", async () => {
    const transport = makeTransport({ "index.html": PAGE });
    const report = await enrichStaticSiteVisuals(
      transport as never,
      { topicKeywords: "coffee shop", ...PROJECT_OPTS },
    );

    const html = transport.files.get("index.html") ?? "";
    expect(html).not.toContain("data-litt-image");
    expect(html).toContain('data-litt-asset="project_asset:sum-1"');
    expect(html).toContain('data-litt-asset="project_asset:sum-2"');
    expect(html).toContain('data-litt-asset="project_asset:sum-3"');
    expect(report.imagesResolved).toBe(3);
    expect(report.assetsRegistered).toBe(3);
    expect(report.registrationFailures).toEqual([]);
    expect(h.registerCalls).toHaveLength(3);
  });

  it("records page, section, purpose, aspect ratio and focal point on the placement", async () => {
    const transport = makeTransport({ "index.html": PAGE });
    await enrichStaticSiteVisuals(transport as never, { ...PROJECT_OPTS });

    const placements = h.registerCalls.map(
      (c) => c.placement as Record<string, unknown>,
    );
    expect(placements.map((p) => p.page)).toEqual(["index.html", "index.html", "index.html"]);
    expect(placements.map((p) => p.slotKind)).toEqual(["img", "img", "img"]);
    expect(placements.map((p) => p.sectionKey)).toEqual(["hero", "menu", "story"]);
    // No authored aspect on these slots → the measured 1600x900 ratio.
    expect(placements.map((p) => p.aspectRatio)).toEqual(["16:9", "16:9", "16:9"]);
    expect(placements.map((p) => [p.focalX, p.focalY])).toEqual([
      [0.5, 0.5],
      [0.5, 0.5],
      [0.5, 0.5],
    ]);
    const first = h.registerCalls[0] as Record<string, unknown>;
    expect(first.provider).toBe("pexels");
    expect(first.attribution).toBe("Photo by A. Photographer (Pexels)");
    expect(first.originalUrl).toBe("https://images.example/photo-1.jpg");
  });

  it("honors authored data-litt-slot / data-litt-aspect / data-litt-focal on the slot", async () => {
    const page = PAGE.replace(
      '<img data-litt-image="coffee beans" alt="beans">',
      '<img data-litt-image="coffee beans" data-litt-slot="hero" data-litt-aspect="4:5" data-litt-focal="0.25,0.75" alt="beans">',
    );
    const transport = makeTransport({ "index.html": page });
    await enrichStaticSiteVisuals(transport as never, { ...PROJECT_OPTS });

    const placement = h.registerCalls[0].placement as Record<string, unknown>;
    expect(placement.purpose).toBe("hero");
    expect(placement.aspectRatio).toBe("4:5");
    expect(placement.focalX).toBe(0.25);
    expect(placement.focalY).toBe(0.75);
  });

  it("without project context, behaves exactly as before: files only, label stripped, no registrar", async () => {
    const transport = makeTransport({ "index.html": PAGE });
    const report = await enrichStaticSiteVisuals(transport as never, {
      topicKeywords: "coffee shop",
    });

    const html = transport.files.get("index.html") ?? "";
    expect(html).not.toContain("data-litt-image");
    expect(html).not.toContain("data-litt-asset");
    expect(report.imagesResolved).toBe(3);
    expect(report.assetsRegistered).toBe(0);
    expect(h.registrarFactoryCalls).toBe(0);
    expect(h.registerCalls).toHaveLength(0);
  });

  it("names a registration failure on the report and still ships the images", async () => {
    h.registerMode = "fail";
    const transport = makeTransport({ "index.html": PAGE });
    const report = await enrichStaticSiteVisuals(transport as never, { ...PROJECT_OPTS });

    const html = transport.files.get("index.html") ?? "";
    expect(html).toContain('src="assets/images/photo-1.jpg"');
    expect(html).not.toContain("data-litt-asset");
    expect(report.imagesResolved).toBe(3);
    expect(report.assetsRegistered).toBe(0);
    expect(report.registrationFailures).toEqual(["asset registration failed: boom"]);
  });

  it("re-running enrichment on the enriched page registers nothing twice", async () => {
    const transport = makeTransport({ "index.html": PAGE });
    await enrichStaticSiteVisuals(transport as never, { ...PROJECT_OPTS });
    expect(h.registerCalls).toHaveLength(3);

    const second = await enrichStaticSiteVisuals(transport as never, { ...PROJECT_OPTS });
    // The slots are gone (replaced by data-litt-asset + real srcs that
    // exist in the workspace), so the second pass is a no-op for
    // registration — and the repository's checksum dedupe backstops any
    // path that does re-register identical bytes.
    expect(h.registerCalls).toHaveLength(3);
    expect(second.assetsRegistered).toBe(0);
    const html = transport.files.get("index.html") ?? "";
    expect(html).toContain('data-litt-asset="project_asset:sum-1"');
  });
});
