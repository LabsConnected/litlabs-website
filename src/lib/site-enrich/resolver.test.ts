import { describe, expect, it } from "vitest";

import { queryVariants } from "./resolver";

describe("queryVariants — real-photo recall widening (2026-12-13 dog proof)", () => {
  it("substitutes stock vocabulary for the veterinarian subject", () => {
    const variants = queryVariants("veterinarian examining puppy");
    expect(variants[0]).toBe("veterinarian examining puppy");
    expect(variants).toContain("vet checkup dog");
    expect(variants).toContain("dog");
  });

  it("drops framing/temporal filler for the grooming-portrait subject", () => {
    const variants = queryVariants("dog after grooming portrait");
    expect(variants).toContain("dog grooming");
    expect(variants).toContain("dog");
  });

  it("never returns duplicates or empties", () => {
    const variants = queryVariants("dog dog dog");
    expect(new Set(variants).size).toBe(variants.length);
    expect(variants.every(Boolean)).toBe(true);
  });
});

import { afterEach, beforeEach, vi } from "vitest";
import {
  __resetResolverCachesForTests,
  resolveSlotCandidates,
  type ProviderAttempt,
} from "./resolver";

describe("Wikimedia Commons lane + Openverse quota cooldown (staging 2026-12-30)", () => {
  const commonsPage = (
    title: string,
    license: string,
    description: string,
    categories: string[] = ["Dog grooming"],
  ) => ({
    title: `File:${title}.jpg`,
    categories: categories.map((t) => ({ title: `Category:${t}` })),
    imageinfo: [
      {
        url: `https://upload.wikimedia.org/${title.replace(/\s+/g, "_")}.jpg`,
        thumburl: `https://upload.wikimedia.org/thumb/${title.replace(/\s+/g, "_")}.jpg`,
        width: 2000,
        height: 1200,
        mime: "image/jpeg",
        extmetadata: {
          LicenseShortName: { value: license },
          ImageDescription: { value: description },
          Artist: { value: "Test Photographer" },
        },
      },
    ],
  });

  let openverseCalls: number;
  beforeEach(() => {
    __resetResolverCachesForTests();
    openverseCalls = 0;
    delete process.env.PEXELS_API_KEY;
    delete process.env.PIXABAY_API_KEY;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("api.openverse.org")) {
          openverseCalls += 1;
          return new Response("rate limited", { status: 429 });
        }
        if (url.includes("commons.wikimedia.org")) {
          const pages = [
            commonsPage("Dog grooming salon bath", "CC BY-SA 4.0", "A dog being groomed in a salon bath"),
            commonsPage("Groomed dog portrait", "CC BY 2.0", "A freshly groomed dog"),
            commonsPage("Puppy grooming trim", "CC0", "Puppy grooming and trim"),
            commonsPage("Dog groomer brushing", "Public domain", "Dog groomer brushing a dog"),
            commonsPage("Classy Cuts Dog Grooming geograph", "CC BY-SA 2.0", "Dog grooming shop front"),
            commonsPage("Dog grooming painting", "CC BY 4.0", "Oil painting of dog grooming"),
            commonsPage("Dog grooming NC", "CC BY-NC 4.0", "Dog grooming"),
          ];
          return new Response(
            JSON.stringify({
              query: { pages: Object.fromEntries(pages.map((p, i) => [String(i), p])) },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    __resetResolverCachesForTests();
  });

  it("supplies at least four verified-shape Commons photos when Openverse is 429 and no keys exist", async () => {
    const attempts: ProviderAttempt[] = [];
    const candidates = await resolveSlotCandidates("dog grooming", 1, undefined, attempts);
    const commons = candidates.filter((c) => c.provider === "wikimedia");
    expect(commons.length).toBeGreaterThanOrEqual(4);
    expect(commons.every((c) => (c.signals?.tags ?? []).includes("Dog grooming"))).toBe(true);
    expect(candidates.some((c) => /geograph|painting|NC/.test(c.url))).toBe(false);
    expect(attempts).toContainEqual({ provider: "openverse", status: "failed" });
    expect(attempts).toContainEqual({ provider: "wikimedia", status: "resolved" });
  });

  it("cools Openverse down after a 429 instead of re-probing every slot", async () => {
    await resolveSlotCandidates("dog grooming", 1);
    const afterFirst = openverseCalls;
    expect(afterFirst).toBeGreaterThan(0);
    await resolveSlotCandidates("dog grooming bath", 2);
    expect(openverseCalls).toBe(afterFirst);
  });
});
