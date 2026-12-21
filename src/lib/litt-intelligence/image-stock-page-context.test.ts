import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Item 8 (independent review of round 3, 2026-12-20): image.stock
 * verified candidates against the model's query alone, so a
 * vet-domain photo could still be placed into a grooming page
 * through this tool. The handler now derives the project's page
 * subject from the persisted page (the same distillation enrich
 * uses) and arbitrates verification with it; with no page yet it
 * falls back to the query as arbitrator, domain-conflict rule
 * included. The resolver and the asset registry are mocked; the
 * verification gate itself is the real one.
 */

const resolveSlotImageMock = vi.fn();
vi.mock("@/lib/site-enrich/resolver", () => ({
  resolveSlotImage: (...args: unknown[]) => resolveSlotImageMock(...args),
}));
vi.mock("@/lib/site-enrich/registration", () => ({
  registerProjectImageAsset: async () => ({ assetId: "asset-1" }),
}));

import { handleImageStock } from "./tool-handlers-v2";

// A real 1×1 PNG so insertAssetFromUrl's byte validation passes
// without any network fetch (data: URL lane).
const PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const VET_CANDIDATE = {
  url: PNG_DATA_URL,
  provider: "pexels",
  attribution: null,
  signals: {
    altText: "veterinarian examining a puppy at the animal clinic",
    title: "vet checkup",
    tags: ["veterinarian", "puppy", "clinic"],
  },
};

const GROOMING_CANDIDATE = {
  url: PNG_DATA_URL,
  provider: "pexels",
  attribution: null,
  signals: {
    altText: "dog grooming bath at the salon, happy groomed dog",
    title: "dog grooming",
    tags: ["dog", "grooming", "bath"],
  },
};

const GROOMING_PAGE = `<!doctype html><html><head><title>Gentle Grooming</title></head><body>
<h1>Dog Grooming in Spring Lake</h1>
<p>Our dog grooming salon gives every dog a gentle bath. Grooming, baths and nail care for happy dogs — dog grooming done gently, every dog leaves happy.</p>
</body></html>`;

function makeTransport(files: Record<string, string>) {
  const map = new Map(Object.entries(files));
  return {
    files: map,
    projectId: "p1",
    workspaceId: "w1",
    userId: "u1",
    async listFiles(dir: string) {
      const prefix = dir && dir !== "." ? `${dir}/` : "";
      const names = new Map<string, string>();
      for (const k of map.keys()) {
        if (prefix && !k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        const seg = rest.split("/")[0];
        if (seg) names.set(seg, rest.includes("/") ? "folder" : "file");
      }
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
    async writeBinaryFile() {
      return { saved: true };
    },
    async deleteFile(p: string) {
      map.delete(p);
      return { saved: true };
    },
  };
}

describe("item 8 — image.stock verifies against the project's page subject", () => {
  beforeEach(() => {
    resolveSlotImageMock.mockReset();
  });

  it("refuses a vet-domain photo for a grooming page even when the query sounds vet-flavoured", async () => {
    resolveSlotImageMock.mockResolvedValue(VET_CANDIDATE);
    const transport = makeTransport({ "index.html": GROOMING_PAGE });
    const result = await handleImageStock(
      { query: "puppy checkup photo" },
      transport as never,
    );
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain("No photo could be verified");
  });

  it("places a grooming photo on the grooming page and reports page arbitration", async () => {
    resolveSlotImageMock.mockResolvedValue(GROOMING_CANDIDATE);
    const transport = makeTransport({ "index.html": GROOMING_PAGE });
    const result = await handleImageStock(
      { query: "dog grooming" },
      transport as never,
    );
    expect(result.success).toBe(true);
    expect(result.verifiedAgainst).toBe("page");
    expect(result.captionVerified).toBe(true);
  });

  it("with no page yet, falls back to the query as arbitrator — a vet query may place a vet photo", async () => {
    resolveSlotImageMock.mockResolvedValue(VET_CANDIDATE);
    const transport = makeTransport({});
    const result = await handleImageStock(
      { query: "veterinarian examining puppy" },
      transport as never,
    );
    expect(result.success).toBe(true);
    expect(result.verifiedAgainst).toBe("query");
  });

  it("the fallback still applies the domain-conflict rule against the query's own domain", async () => {
    resolveSlotImageMock.mockResolvedValue(VET_CANDIDATE);
    const transport = makeTransport({});
    const result = await handleImageStock(
      { query: "dog grooming" },
      transport as never,
    );
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain("No photo could be verified");
  });
});
