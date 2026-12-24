import { describe, expect, it } from "vitest";
import {
  briefServicesNote,
  extractPageServiceCards,
  extractBriefServices,
  removeUnlistedServiceCards,
} from "./brief-services";
import { enrichPlacementScopeForRequest, settleBriefServices } from "./agent-loop-v2";
import {
  captureRunStartSnapshot,
  settleRunScopeDiff,
  type RunStartSnapshot,
} from "./run-scope-diff";

/**
 * Independent review of round 3 (2026-12-20) — regression tests
 * for Larry's rulings on the placement-scope classifier and the
 * brief-services removal judge. Every test here fails on the
 * round-3 code (a007e11):
 *
 * 1. Explicit negative instructions override image keywords.
 * 2. "Make the homepage headline shorter" stays text-only.
 * 3. Existing projects default to targeted edits.
 * 4. A pre-existing user service is NEVER removed automatically.
 * 5. Only demonstrably AI-invented services are removed; uncertain
 *    provenance keeps and reports.
 * 6. Before/after file diffs surface unrelated changes in the
 *    run's closing (build runs report their full change set).
 */

const BRIEF =
  "Build a website for my dog grooming business in Spring Lake, Michigan. " +
  "We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths. " +
  "Make it warm and professional with photos of happy groomed dogs, a services section, " +
  "a gallery, and a booking form.";

/** Five brief services under groomer synonyms + the unlisted
 *  "Teeth Brushing" card (run 8's page shape). */
const PAGE_WITH_UNLISTED = `<!doctype html><html><head><title>Gentle Grooming</title></head><body>
<section class="hero"><h1>Gentle Grooming</h1></section>
<section class="services"><h2>Our Services</h2>
<div class="card"><h3>Bath &amp; Brush</h3><p>A gentle bath and brush. [Your price]</p></div>
<div class="card"><h3>Full Groom</h3><p>Bath, cut and style. [Your price]</p></div>
<div class="card"><h3>Puppy's First Groom</h3><p>A gentle first visit. [Your price]</p></div>
<div class="card"><h3>De-Shedding</h3><p>Loose-coat removal. [Your price]</p></div>
<div class="card"><h3>Nail Trim &amp; Grind</h3><p>Trim and smooth. [Your price]</p></div>
<div class="card"><h3>Teeth Brushing</h3><p>Breath freshening. [Your price]</p></div>
</section>
</body></html>`;

function makeTransport(files: Record<string, string>) {
  const map = new Map(Object.entries(files));
  return {
    files: map,
    projectId: "p1",
    workspaceId: "w1",
    userId: "u1",
    async listFiles(dir: string) {
      const prefix = dir ? `${dir}/` : "";
      const names = new Map<string, string>();
      for (const k of map.keys()) {
        if (dir && !k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        const seg = rest.split("/")[0];
        names.set(seg, rest.includes("/") ? "folder" : "file");
      }
      if (!dir) names.delete("");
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

describe("item 1 — explicit negative instructions override image keywords", () => {
  it("resolves Larry's example to text-only scope", () => {
    expect(
      enrichPlacementScopeForRequest("Don't add any photos, just fix the headline"),
    ).toBe("authored");
  });

  it("lets the negative instruction beat a build-shaped request", () => {
    expect(
      enrichPlacementScopeForRequest("Build me a website for my bakery, but don't add any photos yet"),
    ).toBe("authored");
    expect(
      enrichPlacementScopeForRequest("Create a landing page for the salon — no new photos, text only"),
    ).toBe("authored");
  });

  it("covers the natural variants", () => {
    expect(enrichPlacementScopeForRequest("No new photos — just update the headline text")).toBe("authored");
    expect(enrichPlacementScopeForRequest("Leave the images alone and fix the typo in the footer")).toBe("authored");
    expect(enrichPlacementScopeForRequest("Text only, please: rewrite the welcome copy")).toBe("authored");
    expect(enrichPlacementScopeForRequest("Update the gallery page without adding any images")).toBe("authored");
    expect(enrichPlacementScopeForRequest("Keep the photos as they are and change the prices")).toBe("authored");
  });
});

describe("item 2 — headline/text edits stay text-only", () => {
  it("classifies the exact request as authored", () => {
    expect(enrichPlacementScopeForRequest("Make the homepage headline shorter")).toBe("authored");
  });

  it("keeps other headline/text phrasings authored whatever page they name", () => {
    expect(enrichPlacementScopeForRequest("Shorten the homepage headline")).toBe("authored");
    expect(enrichPlacementScopeForRequest("Make the headline shorter")).toBe("authored");
    expect(enrichPlacementScopeForRequest("Rewrite the landing page headline")).toBe("authored");
    expect(enrichPlacementScopeForRequest("Change the website title text")).toBe("authored");
  });

  it("P0-4: a 'make PART color/style' request is edit-shaped, same as the comparative form", () => {
    expect(enrichPlacementScopeForRequest("Make the header blue")).toBe("authored");
    expect(enrichPlacementScopeForRequest("make the footer dark")).toBe("authored");
    expect(enrichPlacementScopeForRequest("Make the nav lighter")).toBe("authored");
  });

  it("P0-4 control: 'make the site dark' still does NOT classify as edit-shaped — whole-site nouns are deliberately out of scope", () => {
    // Unlike a page-part target, a whole-site style request is
    // genuinely ambiguous between a small theme tweak and a full
    // redesign, and isStrongBuildRequest already treats a bare
    // "make the site/website ___" as build-shaped. Left as-is,
    // flagged rather than reclassified either way.
    expect(enrichPlacementScopeForRequest("Make the site dark")).toBe("full");
    expect(enrichPlacementScopeForRequest("Make the website dark")).toBe("full");
  });
});

describe("item 3 — existing projects default to targeted edits", () => {
  it("an existing-project request with incidental image words defaults to authored", () => {
    const request =
      "Our grooming page talks about the dog photos in our gallery and all the happy pups we see — " +
      "please fix the spelling of our business name everywhere it appears";
    expect(enrichPlacementScopeForRequest(request, { projectState: "existing" })).toBe("authored");
  });

  it("a single-image swap is a targeted edit on an existing project, full scope on a fresh one", () => {
    const request = "Replace the hero image with a puppy photo";
    expect(enrichPlacementScopeForRequest(request, { projectState: "existing" })).toBe("authored");
    expect(enrichPlacementScopeForRequest(request, { projectState: "fresh" })).toBe("full");
    expect(enrichPlacementScopeForRequest(request)).toBe("full");
  });

  it("genuinely build-shaped requests still get full scope on an existing project", () => {
    expect(
      enrichPlacementScopeForRequest("Build a new page for our boarding service", { projectState: "existing" }),
    ).toBe("full");
    expect(
      enrichPlacementScopeForRequest("Add a gallery section with photos of our grooms", { projectState: "existing" }),
    ).toBe("full");
    expect(
      enrichPlacementScopeForRequest("Add more photos to the gallery", { projectState: "existing" }),
    ).toBe("full");
  });

  it("image words alone in a long request no longer buy full scope anywhere", () => {
    const request =
      "Write a warm welcome paragraph for the homepage that mentions our dog photos, " +
      "the gallery of happy pups, and the pictures clients bring us, in a friendly tone";
    expect(enrichPlacementScopeForRequest(request)).toBe("authored");
    expect(enrichPlacementScopeForRequest(request, { projectState: "fresh" })).toBe("authored");
  });
});

describe("items 4/5 — removal provenance: pre-existing services are never deleted", () => {
  it("a pre-existing unlisted card survives a build run untouched and is reported as pre-existing", async () => {
    // The page (with its unlisted Teeth Brushing card) existed
    // BEFORE the run — the snapshot proves it.
    const startTransport = makeTransport({ "index.html": PAGE_WITH_UNLISTED });
    const snapshot = await captureRunStartSnapshot(startTransport as never);
    expect(snapshot).not.toBeNull();
    expect(snapshot!.hadBuiltPage).toBe(true);
    expect(snapshot!.pageServices.get("index.html")?.map((c) => c.name)).toContain("Teeth Brushing");

    const transport = makeTransport({ "index.html": PAGE_WITH_UNLISTED });
    const result = await settleBriefServices({
      userMessage: BRIEF,
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
      runStart: snapshot,
    });
    // The user's card is still on the persisted page…
    expect(transport.files.get("index.html")).toContain("Teeth Brushing");
    // …the brief's missing item was still completed…
    expect(transport.files.get("index.html")).toContain("<h3>Flea baths</h3>");
    // …and the note reports the card as pre-existing, not removed.
    expect(result.note).toContain("Already on your page before this run");
    expect(result.note).toContain("Teeth Brushing");
    expect(result.note).not.toContain("Removed from the page: Teeth Brushing");
    // The page still carries an unlisted service, so the judge's
    // page-state verdict stays not-passed — with the reason named.
    expect(result.passed).toBe(false);
  });

  it("removes the same card when the run-start snapshot proves this run introduced it", async () => {
    const emptyTransport = makeTransport({});
    const snapshot = await captureRunStartSnapshot(emptyTransport as never);
    expect(snapshot!.complete).toBe(true);
    expect(snapshot!.hadBuiltPage).toBe(false);

    const transport = makeTransport({ "index.html": PAGE_WITH_UNLISTED });
    const result = await settleBriefServices({
      userMessage: BRIEF,
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
      runStart: snapshot,
    });
    expect(transport.files.get("index.html")).not.toContain("Teeth Brushing");
    expect(result.note).toContain("Removed from the page: Teeth Brushing");
    expect(result.passed).toBe(true);
  });

  it("keeps and reports the card when provenance is unknown (no snapshot)", async () => {
    const transport = makeTransport({ "index.html": PAGE_WITH_UNLISTED });
    const result = await settleBriefServices({
      userMessage: BRIEF,
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
      runStart: null,
    });
    expect(transport.files.get("index.html")).toContain("Teeth Brushing");
    expect(result.note).toContain("Teeth Brushing");
    expect(result.note).toContain("not items from your brief");
    expect(result.passed).toBe(false);
  });

  it("keeps and reports the card when the run-start walk was incomplete", async () => {
    const incomplete: RunStartSnapshot = {
      complete: false,
      fileHashes: new Map(),
      hadBuiltPage: false,
      pageServices: new Map(),
      unreadablePages: new Set(),
      htmlContents: new Map(),
    };
    const transport = makeTransport({ "index.html": PAGE_WITH_UNLISTED });
    const result = await settleBriefServices({
      userMessage: BRIEF,
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
      runStart: incomplete,
    });
    expect(transport.files.get("index.html")).toContain("Teeth Brushing");
    expect(result.passed).toBe(false);
  });

  it("removeUnlistedServiceCards honours the name and fingerprint provenance gates", () => {
    const brief = extractBriefServices(BRIEF)!;
    const cards = extractPageServiceCards(PAGE_WITH_UNLISTED)!;
    const teeth = cards.find((c) => c.name === "Teeth Brushing")!;
    // By name: the card is pre-existing — nothing is removed.
    expect(
      removeUnlistedServiceCards(PAGE_WITH_UNLISTED, brief, {
        preExistingNames: new Set(["Teeth Brushing"]),
      }),
    ).toBeNull();
    // By fingerprint: the identical card markup existed at run
    // start — nothing is removed even with an empty name set.
    expect(
      removeUnlistedServiceCards(PAGE_WITH_UNLISTED, brief, {
        preExistingFingerprints: new Set([teeth.fingerprint]),
      }),
    ).toBeNull();
    // Control: with an inventory that does not contain the card,
    // removal still works.
    const removal = removeUnlistedServiceCards(PAGE_WITH_UNLISTED, brief, {
      preExistingNames: new Set(),
      preExistingFingerprints: new Set(),
    });
    expect(removal!.removedNames).toEqual(["Teeth Brushing"]);
  });

  it("the note words a pre-existing addition as kept, not as this run's addition", () => {
    const note = briefServicesNote({
      briefNames: ["Baths", "Haircuts"],
      stillMissing: [],
      additions: [],
      completedNames: [],
      preExistingAdditions: ["Teeth Brushing"],
    });
    expect(note).toContain("Already on your page before this run and left in place: Teeth Brushing");
    expect(note).toContain("not removed");
  });
});

describe("item 6 — run-scope diff: unrelated changes are named, builds report their change set", () => {
  const BEFORE_PAGE = `<!doctype html><html><head><title>Gentle Grooming</title></head><body>
<h1>Happy Dogs Grooming</h1>
<section class="gallery"><h2>Gallery</h2>
<img src="assets/images/a.jpg" alt="Dog bath">
<img src="assets/images/b.jpg" alt="Dog groom">
</section>
<section class="services"><h2>Our Services</h2>
<div class="card"><h3>Bath &amp; Brush</h3><p>[Your price]</p></div>
</section>
</body></html>`;

  it("an edit run whose page gains an unrelated photo produces the unrelated-change note", async () => {
    const snapshot = await captureRunStartSnapshot(
      makeTransport({ "index.html": BEFORE_PAGE }) as never,
    );
    const afterPage = BEFORE_PAGE.replace(
      "Happy Dogs Grooming",
      "Spring Lake's Happiest Dogs",
    ).replace(
      '<img src="assets/images/b.jpg" alt="Dog groom">',
      '<img src="assets/images/b.jpg" alt="Dog groom">\n<img src="assets/images/desert-road.jpg" alt="groom lake">',
    );
    const result = await settleRunScopeDiff({
      snapshot: snapshot!,
      transport: makeTransport({ "index.html": afterPage }) as never,
      scope: "authored",
      mutationPaths: ["index.html"],
    });
    expect(result.unrelated).toBe(true);
    expect(result.note).toContain("Change-scope check");
    expect(result.note).toContain("photo was added");
    expect(result.note).toContain("desert-road.jpg");
  });

  it("a clean targeted edit produces no scope note", async () => {
    const snapshot = await captureRunStartSnapshot(
      makeTransport({ "index.html": BEFORE_PAGE }) as never,
    );
    const afterPage = BEFORE_PAGE.replace("Happy Dogs Grooming", "Spring Lake's Happiest Dogs");
    const result = await settleRunScopeDiff({
      snapshot: snapshot!,
      transport: makeTransport({ "index.html": afterPage }) as never,
      scope: "authored",
      mutationPaths: ["index.html"],
    });
    expect(result.unrelated).toBe(false);
    expect(result.note).toBeUndefined();
    // Run 9 (defect 3) widened the return: a clean targeted edit
    // now ALSO returns its confinement evidence (the elements the
    // verified diff shows changed) so the finale can correct a
    // file-wide claim in the closing prose. The no-note /
    // not-unrelated contract this test pinned is unchanged.
    expect(result.confinedElements).toEqual(["the main heading"]);
  });

  it("an edit run that creates an unrelated file gets it named", async () => {
    const snapshot = await captureRunStartSnapshot(
      makeTransport({ "index.html": BEFORE_PAGE }) as never,
    );
    const result = await settleRunScopeDiff({
      snapshot: snapshot!,
      transport: makeTransport({ "index.html": BEFORE_PAGE, "notes.txt": "scratch" }) as never,
      scope: "authored",
      mutationPaths: ["index.html"],
    });
    expect(result.unrelated).toBe(true);
    expect(result.note).toContain("file notes.txt was created");
  });

  it("a build run reports its full change set as expected scope", async () => {
    const snapshot = await captureRunStartSnapshot(makeTransport({}) as never);
    const result = await settleRunScopeDiff({
      snapshot: snapshot!,
      transport: makeTransport({ "index.html": BEFORE_PAGE }) as never,
      scope: "full",
      mutationPaths: ["index.html"],
    });
    expect(result.unrelated).toBe(false);
    expect(result.note).toContain("Files changed by this run");
    expect(result.note).toContain("created index.html");
  });

  it("an authored slot materializing at the same photo count is not an unrelated change", async () => {
    const slotted = BEFORE_PAGE.replace(
      '<img src="assets/images/a.jpg" alt="Dog bath">',
      '<img data-litt-image="hero" src="assets/images/placeholder.svg" alt="Dog bath">',
    );
    const snapshot = await captureRunStartSnapshot(
      makeTransport({ "index.html": slotted }) as never,
    );
    const materialized = slotted.replace("assets/images/placeholder.svg", "assets/images/real-dog.jpg");
    const result = await settleRunScopeDiff({
      snapshot: snapshot!,
      transport: makeTransport({ "index.html": materialized }) as never,
      scope: "authored",
      mutationPaths: ["index.html"],
    });
    expect(result).toEqual({ unrelated: false });
  });
});
