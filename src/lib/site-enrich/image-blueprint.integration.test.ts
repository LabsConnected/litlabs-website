import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Image blueprint enforcement across the real paths (2026-12-16):
 * builder/generation (site-compose) → placement (site-enrich) →
 * rendered screenshot contract (visual-judge) → publish gate.
 * Duplicate and foreign slots must fail at every door, not just in
 * the validator unit.
 */

const h = vi.hoisted(() => ({ resolveCounter: 0 }));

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
  insertAssetFromUrl: async (
    url: string,
    _opts: unknown,
    transport: {
      writeBinaryFile: (p: string, b64: string) => Promise<{ saved: boolean }>;
    },
  ) => {
    const n = url.match(/photo-(\d+)\.jpg/)?.[1] ?? "x";
    const path = `assets/images/photo-${n}.jpg`;
    await transport.writeBinaryFile(
      path,
      Buffer.from("fake-image-bytes").toString("base64"),
    );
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
  createProjectImageRegistrar: () => ({
    register: async (input: Record<string, unknown>) => {
      const inspection = input.inspection as { checksum: string };
      return {
        assetId: `project_asset:${inspection.checksum}`,
        rawId: inspection.checksum,
        error: null,
      };
    },
  }),
}));

vi.mock("@/lib/litt-intelligence/design-spec-flow", () => ({
  loadProjectDesignSpec: async () => null,
}));

import { enrichStaticSiteVisuals } from "./enrich";
import { __resetResolverCachesForTests } from "./resolver";
import {
  composeSiteHtml,
  validateSitePlan,
} from "@/lib/litt-intelligence/site-compose";
import { runBuildQualityGate } from "@/lib/publish/build-quality-gate";
import { runVisualJudge } from "@/lib/litt-intelligence/visual-judge";
import {
  parseImageBlueprintSlots,
  stampRenderedScreenshotChecks,
  type RenderedScreenshotCheck,
} from "@/lib/studio/image-blueprint";

// Provider caches/cooldown are process state (2026-12-30 Commons +
// Openverse quota lane) — each test starts from a clean lane.
beforeEach(() => __resetResolverCachesForTests());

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
        names.set(rest.split("/")[0], rest.includes("/") ? "folder" : "file");
      }
      if (!dir) names.delete("");
      return { entries: [...names].map(([name, type]) => ({ name, type })) };
    },
    async readFile(p: string) {
      const c = map.get(p);
      if (c === undefined) throw new Error(`ENOENT ${p}`);
      return { content: c, size: c.length };
    },
    async readBinaryFile(p: string) {
      const c = binary.get(p);
      if (c === undefined) throw new Error(`ENOENT ${p}`);
      return { content: c, size: Buffer.from(c, "base64").length };
    },
    async writeFile(p: string, c: string) {
      map.set(p, c);
      return { saved: true };
    },
    async writeBinaryFile(p: string, b64: string) {
      binary.set(p, b64);
      return { saved: true };
    },
  };
}

const PLAN = {
  title: "Spring Lake Dog Grooming",
  description: "Dog grooming in Spring Lake",
  hero: {
    heading: "Gentle grooming",
    subheading: "Baths, cuts and happy dogs",
    cta: "Book a groom",
    image: "dog grooming bath",
  },
  sections: [
    {
      kind: "gallery",
      heading: "Happy dogs",
      images: ["groomed dog portrait", "dog haircut salon", "puppy bath"],
    },
    { kind: "about", heading: "About us", text: "Local groomers.", image: "grooming salon interior" },
    { kind: "footer", text: "Spring Lake, Michigan" },
  ],
};

const PROJECT_OPTS = { projectId: "p1", userId: "u1", workspaceId: "w1" };

function composedPage(projectId = "p1"): string {
  const v = validateSitePlan(PLAN, { projectId });
  expect(v.ok).toBe(true);
  return composeSiteHtml(v.plan!, { projectId, page: "index.html" });
}

beforeEach(() => {
  h.resolveCounter = 0;
});

describe("image blueprint — builder/generation path", () => {
  it("compose stamps a complete unique blueprint on every emitted slot", () => {
    const html = composedPage();
    const slots = parseImageBlueprintSlots(html);
    expect(slots.length).toBeGreaterThanOrEqual(4);
    expect(slots.every((s) => s.projectId === "p1")).toBe(true);
    expect(new Set(slots.map((s) => s.slotId)).size).toBe(slots.length);
    for (const s of slots) {
      expect(s.page).toBe("index.html");
      expect(s.section).toBeTruthy();
      expect(s.purpose).toBeTruthy();
      expect(s.aspectRatio).toMatch(/^\d+:\d+$/);
      expect(s.focalPoint).toBeTruthy();
      expect(s.sourceQuery).toBeTruthy();
      expect(s.source).toBe("real-photo");
    }
  });

  it("a declared duplicate or foreign blueprint fails plan validation", () => {
    const declared = {
      projectId: "p1",
      slotId: "hero-1",
      page: "index.html",
      section: "hero",
      purpose: "hero",
      aspectRatio: "16:9",
      focalPoint: "center",
      sourceQuery: "dog grooming",
      source: "real-photo",
    };
    const dup = validateSitePlan(
      { ...PLAN, imageBlueprint: [declared, declared] },
      { projectId: "p1" },
    );
    expect(dup.ok).toBe(false);
    expect(dup.errors.join(" ")).toMatch(/duplicate slot/);

    const foreign = validateSitePlan(
      { ...PLAN, imageBlueprint: [{ ...declared, projectId: "other" }] },
      { projectId: "p1" },
    );
    expect(foreign.ok).toBe(false);
    expect(foreign.errors.join(" ")).toMatch(/foreign project/);
  });
});

describe("image blueprint — placement path", () => {
  it("placement materializes blueprinted slots and the blueprint survives", async () => {
    const transport = makeTransport({ "index.html": composedPage() });
    const before = parseImageBlueprintSlots(composedPage());
    const report = await enrichStaticSiteVisuals(transport as never, {
      topicKeywords: "dog grooming",
      ...PROJECT_OPTS,
    });
    const html = transport.files.get("index.html") ?? "";
    expect(report.blueprintErrors).toEqual([]);
    expect(report.imagesResolved).toBeGreaterThanOrEqual(4);
    expect(html).not.toContain("data-litt-image");
    const after = parseImageBlueprintSlots(html);
    expect(after.map((s) => s.slotId)).toEqual(before.map((s) => s.slotId));
    expect(after.every((s) => s.projectId === "p1")).toBe(true);
    // Placed assets are distinct — no photo reused across slots.
    const assets = after.map((s) => s.assetId).filter(Boolean);
    expect(new Set(assets).size).toBe(assets.length);
  });

  it("placement refuses a foreign blueprint: nothing materialized, failure named", async () => {
    const foreignPage = composedPage("other-project");
    const transport = makeTransport({ "index.html": foreignPage });
    const report = await enrichStaticSiteVisuals(transport as never, {
      topicKeywords: "dog grooming",
      ...PROJECT_OPTS,
    });
    expect(report.blueprintErrors.join(" ")).toMatch(/foreign project/);
    expect(report.unresolvedPlaceholders.join(" ")).toMatch(/foreign project/);
    expect(report.imagesResolved).toBe(0);
    expect(transport.files.get("index.html")).toBe(foreignPage);
  });

  it("placement refuses duplicate slots", async () => {
    const page = composedPage();
    const slots = parseImageBlueprintSlots(page);
    const dup = page.replace(
      `data-litt-blueprint-slot="${slots[0].slotId}"`,
      `data-litt-blueprint-slot="${slots[1].slotId}"`,
    );
    const transport = makeTransport({ "index.html": dup });
    const report = await enrichStaticSiteVisuals(transport as never, {
      topicKeywords: "dog grooming",
      ...PROJECT_OPTS,
    });
    expect(report.blueprintErrors.join(" ")).toMatch(/duplicate slot/);
    expect(report.imagesResolved).toBe(0);
    expect(transport.files.get("index.html")).toBe(dup);
  });
});

describe("image blueprint — rendered + publish paths", () => {
  async function placedPage(): Promise<string> {
    const transport = makeTransport({ "index.html": composedPage() });
    await enrichStaticSiteVisuals(transport as never, {
      topicKeywords: "dog grooming",
      ...PROJECT_OPTS,
    });
    return transport.files.get("index.html") ?? "";
  }

  function passingChecks(html: string): RenderedScreenshotCheck[] {
    return parseImageBlueprintSlots(html).flatMap((s) =>
      (["desktop", "mobile"] as const).map((viewport) => ({
        projectId: "p1",
        slotId: s.slotId,
        viewport,
        screenshotRef: `shots/${s.slotId}-${viewport}.png`,
        visible: true,
        aspectOk: true,
        focalOk: true,
      })),
    );
  }

  const SCORECARD = JSON.stringify({
    dimensions: [
      "hierarchy", "spacing", "typography", "consistency", "originality",
      "responsiveness", "usability", "conversion", "polish",
    ].map((dimension) => ({ dimension, score: 9, note: "good" })),
    overall: 9,
    summary: "Strong page.",
    prioritizedFixes: [],
  });

  it("visual judge fails the verdict when rendered checks are missing, passes when present", async () => {
    const html = await placedPage();
    const slots = parseImageBlueprintSlots(html);
    const capture = (checks: RenderedScreenshotCheck[]) => async () => ({
      imageDataUrl: "data:image/png;base64,AAAA",
      browserInspected: true as const,
      styleHealthy: true,
      consoleClean: true,
      blueprintChecks: checks,
    });
    const judgeCall = async () => ({ text: SCORECARD, model: "test" });
    const context = {
      userRequest: "Build a dog grooming site",
      previewUrl: "https://preview.example.test/",
    };

    const missing = await runVisualJudge({
      screenshot: null,
      context,
      capture: capture([]),
      judgeCall,
      imageBlueprint: { projectId: "p1", slots },
    });
    expect(missing.status).toBe("scored");
    expect(missing.verdict?.passed).toBe(false);
    expect(missing.blueprintErrors?.join(" ")).toMatch(/missing rendered check/);

    const present = await runVisualJudge({
      screenshot: null,
      context,
      capture: capture(passingChecks(html)),
      judgeCall,
      imageBlueprint: { projectId: "p1", slots },
    });
    expect(present.blueprintErrors).toEqual([]);
    expect(present.verdict?.passed).toBe(true);
  });

  it("publish gate blocks foreign/duplicate blueprints and passes stamped rendered evidence", async () => {
    const html = await placedPage();
    const input = (content: string) => ({
      files: [{ path: "index.html", content }],
      projectId: "p1",
      userId: "u1",
    });

    const foreign = await runBuildQualityGate(input(composedPage("other")));
    expect(foreign.ok).toBe(false);
    expect(foreign.message).toMatch(/foreign project/);

    const slots = parseImageBlueprintSlots(html);
    const dup = html.replace(
      `data-litt-blueprint-slot="${slots[0].slotId}"`,
      `data-litt-blueprint-slot="${slots[1].slotId}"`,
    );
    const dupResult = await runBuildQualityGate(input(dup));
    expect(dupResult.ok).toBe(false);
    expect(dupResult.message).toMatch(/duplicate slot/);

    const rendered = stampRenderedScreenshotChecks(
      html,
      "p1",
      passingChecks(html),
    );
    expect(rendered.errors).toEqual([]);
    const clean = await runBuildQualityGate(input(rendered.html));
    expect(clean.message).not.toMatch(/image blueprint/);
    expect(clean.message).not.toMatch(/rendered screenshot/);
  });
});
