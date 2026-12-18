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

describe("scoreRelevance — FR-093 head noun + person negative", () => {
  it("rejects a portrait for a cake topic even when a modifier matches", () => {
    const verdict = scoreRelevance("wild berry vanilla cake", {
      title: "Wild portrait of a woman",
      tags: ["wild", "portrait", "woman"],
    });
    expect(verdict.accept).toBe(false);
  });

  it("rejects modifier-only matches without the head noun", () => {
    const verdict = scoreRelevance("wild berry vanilla cake", {
      title: "Wild berry vanilla smoothie",
      tags: ["wild", "berry", "vanilla"],
    });
    expect(verdict.accept).toBe(false);
  });

  it("accepts a genuine cake candidate", () => {
    const verdict = scoreRelevance("wild berry vanilla cake", {
      title: "Berry vanilla cake slice",
      tags: ["cake", "berry", "vanilla"],
    });
    expect(verdict.accept).toBe(true);
  });

  it("meets verb/actor forms: grooming title for a groomer slot (2026-12-12 dog proof)", () => {
    const verdict = scoreRelevance("groomer brushing fluffy dog", {
      title: "Happy Hounds Dog Grooming on Long Lane",
      tags: ["dog", "grooming"],
    });
    expect(verdict.accept).toBe(true);
  });

  it("rejects a stained-glass window for a cat slot (2026-12-12 archetype proof)", () => {
    const verdict = scoreRelevance("cat resting in sunny window", {
      title: "Stained glass window in stone church wall",
      tags: ["window", "sunny", "stained", "glass"],
    });
    expect(verdict.accept).toBe(false);
  });

  it("accepts a vet-check photo for a veterinarian slot (2026-12-13 dog proof)", () => {
    const verdict = scoreRelevance("veterinarian examining puppy", {
      title: "Vet checking a dog at the clinic",
      tags: ["vet", "dog", "checkup"],
    });
    expect(verdict.accept).toBe(true);
  });

  it("accepts a groomed dog for a grooming-portrait slot — portrait is framing, not subject", () => {
    const verdict = scoreRelevance("dog after grooming portrait", {
      title: "Freshly groomed dog smiling",
      tags: ["dog", "grooming"],
    });
    expect(verdict.accept).toBe(true);
  });

  it("still rejects snow groomers for a dog grooming slot", () => {
    const verdict = scoreRelevance("groomer brushing fluffy dog", {
      title: "Snow groomer Weissfluhjoch",
      tags: ["snow", "groomer"],
    });
    expect(verdict.accept).toBe(false);
  });
  it("rejects a storefront sign with a phone number for a grooming gallery (2026-12-13 polish)", () => {
    const verdict = scoreRelevance("dog grooming gallery", {
      title: "Happy Hounds dog grooming storefront sign 01632 960123",
      tags: ["dog", "grooming", "storefront", "sign"],
    });
    expect(verdict.accept).toBe(false);
  });

  it("rejects a vet exam photo for a grooming gallery (2026-12-13 polish)", () => {
    const verdict = scoreRelevance("dog grooming gallery", {
      title: "Vet examination of a dog at the clinic",
      tags: ["dog", "vet", "exam", "clinic"],
    });
    expect(verdict.accept).toBe(false);
  });

  it("still accepts a real grooming photo for a grooming gallery", () => {
    const verdict = scoreRelevance("dog grooming gallery", {
      title: "Dog being groomed and brushed",
      tags: ["dog", "grooming", "brush"],
    });
    expect(verdict.accept).toBe(true);
  });
});

describe("grooming gallery relevance (Larry 2026-12-13)", () => {
  it("rejects storefront signage with a phone number", () => {
    expect(scoreRelevance("dog grooming gallery", { title: "Dog Grooming by Heidi storefront sign 01234 567890", tags: ["dog", "grooming", "sign"] }).accept).toBe(false);
  });
  it("rejects a vet exam for a grooming topic", () => {
    expect(scoreRelevance("dog grooming bath", { title: "Veterinarian examination of a dog at clinic", tags: ["dog", "vet", "exam"] }).accept).toBe(false);
  });
  it("accepts a real grooming photo", () => {
    expect(scoreRelevance("dog grooming bath", { title: "Dog grooming bath with bubbles", tags: ["dog", "grooming", "bath"] }).accept).toBe(true);
  });
});

describe("beach rejection", () => {
  it("rejects a beach dog for a grooming topic", () => {
    expect(scoreRelevance("dog grooming bath", { title: "Dog running on beach by ocean", tags: ["dog", "beach", "ocean"] }).accept).toBe(false);
  });
});

describe("grooming context relevance (2026-12-13 clean flow)", () => {
  it("rejects pool, office and grass dogs for grooming", () => {
    for (const title of ["dog lounging by teal pool","puppies with woman in cluttered office","puppy in grass field"]) {
      expect(scoreRelevance("dog grooming gallery", { title, tags:["dog"] }).accept).toBe(false);
    }
  });
  it("rejects dog-only with no grooming activity", () => {
    expect(scoreRelevance("dog grooming gallery", { title:"happy dog", tags:["dog","pet"] }).accept).toBe(false);
  });
  it("accepts groomer brushing a dog", () => {
    expect(scoreRelevance("dog grooming gallery", { title:"woman groomer brushing dog in salon", tags:["dog","grooming","brush"] }).accept).toBe(true);
  });
});

describe("photograph medium gate (2026-12-18 live rerun)", () => {
  it("rejects an engraving whose metadata carries the grooming words", () => {
    // The rerun defect: a grooming slot resolved to an engraving of
    // a man with a sword — on-topic tags, wrong medium entirely.
    const verdict = scoreRelevance("groomer brushing fluffy dog", {
      title: "Man with a sword, engraving",
      altText: "Dog grooming scene",
      tags: ["dog", "grooming", "engraving", "illustration"],
    });
    expect(verdict.accept).toBe(false);
    expect(verdict.reasons.join(" ")).toContain("not a photograph");
  });
  it("rejects an illustration even with perfect topic coverage", () => {
    expect(
      scoreRelevance("dog grooming bath", {
        title: "Dog grooming bath illustration",
        tags: ["dog", "grooming", "bath", "illustration"],
      }).accept,
    ).toBe(false);
  });
  it("still accepts the real photograph of the same subject", () => {
    expect(
      scoreRelevance("dog grooming bath", {
        title: "Dog grooming bath with bubbles",
        tags: ["dog", "grooming", "bath"],
      }).accept,
    ).toBe(true);
  });
});
