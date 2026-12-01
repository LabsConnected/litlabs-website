import { describe, expect, it } from "vitest";

import { scoreRelevance } from "./relevance";

describe("scoreRelevance — the image relevance gate", () => {
  it("accepts an on-topic candidate backed by alt text", () => {
    const verdict = scoreRelevance("bicycle", {
      altText: "A white road bicycle against a grey studio background",
    });
    expect(verdict.accept).toBe(true);
    expect(verdict.score).toBeGreaterThan(0);
  });

  it("rejects the proven defect: a hot spring offered for a bicycle slot", () => {
    const verdict = scoreRelevance("bicycle", {
      title: "Steaming turquoise hot spring pool with boardwalk",
      tags: ["geyser", "geothermal", "hot spring"],
    });
    expect(verdict.accept).toBe(false);
  });

  it("accepts through the bike/bicycle synonym and tag weight", () => {
    const verdict = scoreRelevance("bike repair shop", {
      tags: ["bicycle", "repair", "workshop"],
    });
    expect(verdict.accept).toBe(true);
  });

  it("does not let 'motorcycle' satisfy a 'bicycle' topic (token equality, no substrings)", () => {
    const verdict = scoreRelevance("bicycle", {
      altText: "A motorcycle parked outside a cafe",
      tags: ["motorcycle"],
    });
    expect(verdict.accept).toBe(false);
  });

  it("returns an explicit unknown verdict when the candidate carries no signals", () => {
    const verdict = scoreRelevance("bicycle", {});
    expect(verdict.accept).toBe(false);
    expect(verdict.unknown).toBe(true);
  });

  it("counts a match carried only by URL tokens as weaker than one backed by tags", () => {
    const byUrl = scoreRelevance("bicycle", {
      url: "https://cdn.example.com/bicycle-123.jpg",
    });
    const byTags = scoreRelevance("bicycle", { tags: ["bicycle"] });
    expect(byTags.score).toBeGreaterThan(byUrl.score);
  });

  it("rejects partial overlap below the threshold", () => {
    const verdict = scoreRelevance("coffee beans roast", {
      altText: "A cup of coffee on a wooden table",
    });
    // "coffee" matches, "bean"/"roast" do not — 1 of 3 topic tokens.
    expect(verdict.accept).toBe(false);
  });
});
