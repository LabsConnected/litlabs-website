import { describe, expect, it } from "vitest";
import {
  labelCoverage,
  selectVerifiedCandidate,
  stripPlaceTokens,
  verifyImageForSubject,
} from "./gallery-verification";

/**
 * Gallery verification (Larry ruling 2026-12-19, run 5): a photo is
 * checked against the label it will carry on the page, using the
 * provider's OWN description of the photo. A mismatch is swapped or
 * the slot is left out; a photo with no description is unverifiable
 * and is never reported as verified. Fixtures are the run-5 shapes.
 */

const LABEL = "groomer brushing fluffy dog";

describe("verifyImageForSubject", () => {
  it("verifies a photo whose provider description matches its label", () => {
    const v = verifyImageForSubject(LABEL, {
      altText: "Dog groomer brushing a fluffy dog in a bright salon",
    });
    expect(v.verdict).toBe("verified");
  });

  it("rejects the run-5 woman-with-puppies photo under a brushing label", () => {
    // This photo's description covers "groom" and "dog" but shows
    // neither the brushing nor the groomed dog the label names —
    // it passed the resolver's recall bar and shipped in run 5.
    const v = verifyImageForSubject(LABEL, {
      altText: "Woman holding three puppies at a dog grooming salon",
    });
    expect(v.verdict).toBe("mismatch");
  });

  it("rejects a photo with no dog at all under a dog label", () => {
    const v = verifyImageForSubject(LABEL, {
      altText: "Empty country road lined with trees at dusk",
    });
    expect(v.verdict).toBe("mismatch");
  });

  it("rejects a landscape under a grooming label (Openverse-shaped signals)", () => {
    const v = verifyImageForSubject(LABEL, {
      title: "Foggy winter forest landscape",
      tags: ["fog", "trees", "winter"],
    });
    expect(v.verdict).toBe("mismatch");
  });

  it("verifies an Openverse-shaped candidate whose title and tags match", () => {
    const v = verifyImageForSubject(LABEL, {
      title: "Dog groomer brushing fluffy dog",
      tags: ["dog", "grooming", "salon"],
    });
    expect(v.verdict).toBe("verified");
  });

  it("calls a candidate with no provider description unverifiable — never verified", () => {
    expect(verifyImageForSubject(LABEL, undefined).verdict).toBe("unverifiable");
    expect(verifyImageForSubject(LABEL, {}).verdict).toBe("unverifiable");
    // The LoremFlickr shape: the only "signal" is a URL built from
    // the query itself — the query grading its own homework is not
    // evidence about the photo.
    expect(
      verifyImageForSubject(LABEL, {
        url: "https://loremflickr.com/1600/900/dog,grooming?lock=3",
      }).verdict,
    ).toBe("unverifiable");
  });

  it("verifies the run-7 hero shape: a past-tense provider description covers its label", () => {
    // Run 7 trace (2026-12-20): scoreRelevance accepted this exact
    // alt for "dog grooming" at coverage 1.00, but labelCoverage —
    // matching raw stemmed tokens — counted 0.5 because "groomed"
    // never stemmed to "groom", so the placement verifier rejected
    // the most natural Pexels description of the subject.
    const v = verifyImageForSubject("dog grooming", {
      altText: "A dog being groomed at a pet salon",
    });
    expect(v.verdict).toBe("verified");
    expect(
      labelCoverage("dog grooming", {
        altText: "A dog being groomed at a pet salon",
      }),
    ).toBe(1);
    expect(
      verifyImageForSubject("dog grooming", {
        altText: "A freshly groomed dog with a bandana",
      }).verdict,
    ).toBe("verified");
  });

  it("rejects the run-8 vet-exam photo under bare animal labels", () => {
    // Run 8 (2026-12-20): this exact provider description shipped
    // in a grooming gallery as verified. Under a grooming label the
    // scorer's vet rule caught it, but the slot's verification
    // subject had degenerated to a bare animal label and coverage
    // counted the shared token "puppy" as a full match.
    const vet = { altText: "veterinarian examining puppy" };
    for (const label of ["puppy", "dog", "dog puppy", "puppy's first haircut", "happy groomed dogs"]) {
      expect(verifyImageForSubject(label, vet).verdict).toBe("mismatch");
    }
  });

  it("stands the vet-domain rule down when the label itself names the domain", () => {
    // A vet clinic's own page: the label asks for the exam photo.
    const v = verifyImageForSubject("veterinarian examining puppy", {
      altText: "veterinarian examining puppy",
    });
    expect(v.verdict).toBe("verified");
  });

  it("does not over-tighten: a grooming photo still verifies under a bare animal label", () => {
    expect(
      verifyImageForSubject("puppy", { altText: "Puppy wrapped in a towel after a bath" }).verdict,
    ).toBe("verified");
    expect(
      verifyImageForSubject("dog", { altText: "Happy dog after its grooming appointment" }).verdict,
    ).toBe("verified");
  });

  it("labelCoverage measures how much of the label the description carries", () => {
    expect(
      labelCoverage(LABEL, { altText: "Dog groomer brushing a fluffy dog" }),
    ).toBe(1);
    const partial = labelCoverage(LABEL, {
      altText: "Woman holding three puppies at a dog grooming salon",
    });
    expect(partial).toBeLessThan(0.6);
    expect(labelCoverage(LABEL, { altText: "Empty country road" })).toBe(0);
  });
});

describe("selectVerifiedCandidate — bounded swap-or-omit", () => {
  const road = { id: "road", signals: { altText: "Empty country road lined with trees" } };
  const puppies = {
    id: "puppies",
    signals: { altText: "Woman holding three puppies at a dog grooming salon" },
  };
  const brushing = {
    id: "brushing",
    signals: { altText: "Dog groomer brushing a fluffy dog in a salon" },
  };
  const noDescription = { id: "nodesc", signals: undefined };

  it("swaps past mismatches to the first candidate that verifies", () => {
    const { picked, verdicts } = selectVerifiedCandidate(LABEL, [road, puppies, brushing]);
    expect(picked?.id).toBe("brushing");
    expect(verdicts.map((v) => v.verdict)).toEqual(["mismatch", "mismatch", "verified"]);
  });

  it("omits the slot when no candidate verifies", () => {
    const { picked } = selectVerifiedCandidate(LABEL, [road, puppies]);
    expect(picked).toBeNull();
  });

  it("never dresses an unverifiable candidate up as the verified pick", () => {
    const { picked, verdicts } = selectVerifiedCandidate(LABEL, [noDescription]);
    expect(picked).toBeNull();
    expect(verdicts[0].verdict).toBe("unverifiable");
  });

  it("respects the attempt bound", () => {
    const { picked, verdicts } = selectVerifiedCandidate(LABEL, [road, puppies, brushing], 2);
    expect(picked).toBeNull();
    expect(verdicts).toHaveLength(2);
  });
});

describe("run 8 repeat — place tokens, page-arbitrated domain rule, animal anchor", () => {
  it("strips place-name tokens from subjects, keeping the real subject", () => {
    // The repeat's distilled top-up subject, verbatim shape.
    expect(stripPlaceTokens("groom lake")).toBe("groom");
    expect(stripPlaceTokens("spring lake dog grooming")).toBe("dog grooming");
    expect(stripPlaceTokens("dog grooming")).toBe("dog grooming");
    // A subject that is ONLY a place keeps its words (fallback) —
    // a lakeside venue's own gallery is genuinely about the place.
    expect(stripPlaceTokens("lake")).toBe("lake");
  });

  it("verifies a grooming photo against a place-poisoned label", () => {
    // Pre-fix: coverage of "groom lake" by this description is 0.5
    // (no "lake") — a mismatch that starved the top-up onto the
    // unverifiable lane. The town is not part of the subject.
    const v = verifyImageForSubject("groom lake", {
      altText: "A dog being groomed at a pet salon",
    });
    expect(v.verdict).toBe("verified");
  });

  it("the page's subject arbitrates the vet-domain stand-down", () => {
    const vet = { altText: "veterinarian examining puppy" };
    // The repeat: the slot label names the vet domain, but the
    // PAGE is a dog-grooming page — mismatch, named as a conflict.
    const onGroomingPage = verifyImageForSubject("veterinarian examining puppy", vet, {
      pageSubject: "dog grooming",
    });
    expect(onGroomingPage.verdict).toBe("mismatch");
    expect(onGroomingPage.reasons[0]).toMatch(/vet\/medical exam/);
    // A vet clinic's own page: the stand-down is preserved.
    const onVetPage = verifyImageForSubject("veterinarian examining puppy", vet, {
      pageSubject: "veterinary clinic exams",
    });
    expect(onVetPage.verdict).toBe("verified");
  });

  it("anchors on the page's animal: an animal-free photo cannot fill an animal page's slot", () => {
    // The label fully covers ("grooming salon") but the photo
    // shows no dog at all — on a dog-grooming page that is not a
    // photo of the page's subject. Pre-fix this verified.
    const v = verifyImageForSubject(
      "grooming salon",
      { altText: "Grooming salon interior with chairs and mirrors" },
      { pageSubject: "dog grooming" },
    );
    expect(v.verdict).toBe("mismatch");
    expect(v.reasons[0]).toMatch(/no dog/);
  });
});
