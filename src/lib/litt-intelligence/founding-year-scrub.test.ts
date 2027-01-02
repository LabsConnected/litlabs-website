import { describe, it, expect } from "vitest";
import { repairSitePlan, validateSitePlan } from "./site-compose";
import { PETS_ANIMALS_PACK } from "./topic-packs/pets-animals";
import {
  scrubUntraceableFoundingYears,
  validateNoFabricatedContent,
} from "../publish/fabrication-guard";

// Golden attempt 7 (2027-01-01, staging 33c1af83): the model
// invented "since 2020" for a business that never stated a founding
// year, and the build failed at settlement. Fix: deterministic
// pre-write scrub of untraceable founding-year ADJUNCTS only —
// shared guard pattern + trace rule — in repair and validate.
// Traceable years are kept; counts/ratings/testimonials still
// honest-fail at the guard; no placeholder, no extra model turn.

const BRIEF =
  "Build a one-page website for a dog grooming business in Spring Lake, Michigan. " +
  "Services with prices, about section, photo gallery, hours, and a booking form.";

function planWithAbout(text: string) {
  return {
    title: "Lakeside Paws",
    hero: { heading: "Dog grooming in Spring Lake" },
    sections: [
      { kind: "about", heading: "About us", text },
      {
        kind: "services",
        heading: "Services",
        items: [{ title: "Bath & brush", text: "Gentle bath and brush-out." }],
      },
    ],
  };
}

describe("scrubUntraceableFoundingYears", () => {
  it("removes every untraceable founding adjunct shape, leaving true copy", () => {
    expect(scrubUntraceableFoundingYears("Serving Spring Lake since 2020.", BRIEF))
      .toBe("Serving Spring Lake.");
    expect(scrubUntraceableFoundingYears("Family-owned since 2020, we groom dogs.", BRIEF))
      .toBe("We groom dogs.");
    expect(scrubUntraceableFoundingYears("Lakeside Paws, founded in 2019, grooms dogs.", BRIEF))
      .toBe("Lakeside Paws, grooms dogs.");
    expect(scrubUntraceableFoundingYears("Established in 2018. Walk-ins welcome.", BRIEF))
      .toBe("Walk-ins welcome.");
    expect(scrubUntraceableFoundingYears("Est. 2020", BRIEF)).toBe("");
    expect(scrubUntraceableFoundingYears("Open since 2020 — walk-ins welcome", BRIEF))
      .toBe("Open — walk-ins welcome");
  });

  it("never leaves a broken sentence behind (Greptile, PR #1408)", () => {
    expect(scrubUntraceableFoundingYears("We have been family-owned since 2020.", BRIEF))
      .toBe("");
    expect(scrubUntraceableFoundingYears("Established in 2020.", BRIEF)).toBe("");
    expect(scrubUntraceableFoundingYears("Since 2020, grooming is what it is.", BRIEF))
      .toBe("Grooming is what it is.");
    expect(scrubUntraceableFoundingYears("Established in 2020. Walk-ins welcome.", BRIEF))
      .toBe("Walk-ins welcome.");
  });

  it("keeps a founding year traceable to the brief or profile facts", () => {
    expect(
      scrubUntraceableFoundingYears("Family-owned since 1998.", "We opened in 1998."),
    ).toBe("Family-owned since 1998.");
    expect(
      scrubUntraceableFoundingYears("Founded in 2005.", "Lakeside Paws\nFounded 2005"),
    ).toBe("Founded in 2005.");
  });

  it("scrubs only the untraceable adjunct when a traceable one is present", () => {
    expect(
      scrubUntraceableFoundingYears(
        "Founded in 2005, grooming since 2020.",
        "Founded 2005",
      ),
    ).toBe("Founded in 2005, grooming.");
  });

  it("never touches counts, ratings, or testimonials — they honest-fail", () => {
    const text = "Rated 4.9 stars from 300 reviews. 25 years in business.";
    expect(scrubUntraceableFoundingYears(text, BRIEF)).toBe(text);
    const guard = validateNoFabricatedContent({
      files: [{ path: "index.html", content: `<p>${text}</p>` }],
      providedFacts: BRIEF,
    });
    expect(guard.ok).toBe(false);
  });

  it("never cuts words from an unrelated later sentence", () => {
    expect(
      scrubUntraceableFoundingYears(
        "Established in 2020. Use the gear you already have.",
        BRIEF,
      ),
    ).toBe("Use the gear you already have.");
  });

  it("cleans a stranded auxiliary mid-field without touching later copy", () => {
    expect(
      scrubUntraceableFoundingYears(
        "We have been family-owned since 2020. Use the gear you already have.",
        BRIEF,
      ),
    ).toBe("Use the gear you already have.");
  });

  it("scrubs uppercase EST. without splitting the claim", () => {
    expect(
      scrubUntraceableFoundingYears(
        "EST. 2020. Use the gear you already have.",
        BRIEF,
      ),
    ).toBe("Use the gear you already have.");
    expect(
      scrubUntraceableFoundingYears("Family coffee, EST. 2020.", BRIEF),
    ).toBe("Family coffee.");
  });

  it("leaves copy without a founding adjunct byte-identical", () => {
    const text = "Gentle grooming, honest prices, happy dogs since day one.";
    expect(scrubUntraceableFoundingYears(text, BRIEF)).toBe(text);
  });
});

describe("repairSitePlan founding-year scrub", () => {
  it("scrubs an invented founding year before the approval card freezes", () => {
    const repaired = repairSitePlan(
      planWithAbout("Family-owned since 2020, we groom dogs of every size."),
      PETS_ANIMALS_PACK,
      { userBrief: BRIEF },
    );
    expect(JSON.stringify(repaired)).not.toContain("2020");
    expect(JSON.stringify(repaired)).toContain("We groom dogs of every size.");
  });

  it("keeps a founding year stated in profile facts passed to repair", () => {
    const repaired = repairSitePlan(
      planWithAbout("Family-owned since 1998, we groom dogs of every size."),
      PETS_ANIMALS_PACK,
      { userBrief: BRIEF, providedFacts: "Lakeside Paws, grooming since 1998" },
    );
    expect(JSON.stringify(repaired)).toContain("since 1998");
  });
});

describe("validateSitePlan founding-year scrub", () => {
  it("scrubs an invented founding year from the normalized plan", () => {
    const v = validateSitePlan(
      planWithAbout("Serving Spring Lake since 2020 with gentle grooming."),
      { userBrief: BRIEF },
    );
    expect(v.ok).toBe(true);
    expect(JSON.stringify(v.plan)).not.toContain("2020");
    expect(JSON.stringify(v.plan)).toContain("Serving Spring Lake with gentle grooming.");
  });

  it("keeps a founding year traceable to profile facts from the handler", () => {
    const v = validateSitePlan(
      planWithAbout("Serving Spring Lake since 1998 with gentle grooming."),
      { userBrief: BRIEF, providedFacts: "In business since 1998" },
    );
    expect(v.ok).toBe(true);
    expect(JSON.stringify(v.plan)).toContain("since 1998");
  });

  it("adds no placeholder where the adjunct stood", () => {
    const v = validateSitePlan(
      planWithAbout("Est. 2020. Gentle grooming for every dog."),
      { userBrief: BRIEF },
    );
    expect(v.ok).toBe(true);
    expect(JSON.stringify(v.plan)).not.toContain("[Your");
    expect(JSON.stringify(v.plan)).toContain("Gentle grooming for every dog.");
  });
});
