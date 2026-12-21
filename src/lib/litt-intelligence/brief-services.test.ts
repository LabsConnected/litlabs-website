import { describe, expect, it } from "vitest";
import {
  applyServicesCompletion,
  briefServicesNote,
  extractBriefServices,
  extractPageServices,
  inspectBriefServices,
  removeUnlistedServiceCards,
} from "./brief-services";
import { enrichPlacementScopeForRequest, settleBriefServices } from "./agent-loop-v2";
import type { RunStartSnapshot } from "./run-scope-diff";

/**
 * A run-start snapshot for a project with NO page yet (a fresh
 * build): a complete walk with an empty inventory, so every card
 * on the final page is demonstrably this run's and removal is
 * allowed. Independent review of round 3 (Larry's ruling):
 * settleBriefServices removes NOTHING without trustworthy
 * run-start provenance — the two settle tests below that assert
 * removal pass this snapshot because the runs they model are
 * fresh builds; the no-snapshot behaviour (report only, page
 * untouched) is pinned in run-scope-review.test.ts.
 */
const FRESH_RUN_START: RunStartSnapshot = {
  complete: true,
  fileHashes: new Map(),
  hadBuiltPage: false,
  pageServices: new Map(),
  unreadablePages: new Set(),
  htmlContents: new Map(),
};

/**
 * Run-8 services defect (2026-12-20): the brief listed six
 * services; the page shipped five of them plus an unlisted extra,
 * and the closing presented the five as "the services you listed"
 * — "flea baths" silently omitted for the second consecutive run.
 * These tests pin the judge's contract: the page is checked
 * against the BRIEF's list, missing items are completed from the
 * brief's own words or NAMED in the closing note, and additions
 * are reported as additions, never as brief items.
 */

const BRIEF =
  "Build a website for my dog grooming business in Spring Lake, Michigan. " +
  "We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths. " +
  "Make it warm and professional with photos of happy groomed dogs, a services section, " +
  "a gallery, and a booking form.";

/** Run 8's shipped services section: five brief services under
 *  groomer synonyms + the unlisted "Teeth Brushing" — no flea baths. */
const RUN8_SERVICES_PAGE = `<!doctype html><html><head><title>Gentle Grooming</title></head><body>
<section class="hero"><h1>Gentle Grooming</h1></section>
<section class="services"><h2>Our Services</h2>
<div class="card"><img src="assets/images/bath.jpg" alt="Dog bath"><h3>Bath &amp; Brush</h3><p>A gentle bath and brush. [Your price]</p></div>
<div class="card"><h3>Full Groom</h3><p>Bath, cut and style. [Your price]</p></div>
<div class="card"><h3>Puppy's First Groom</h3><p>A gentle first visit. [Your price]</p></div>
<div class="card"><h3>De-Shedding</h3><p>Loose-coat removal. [Your price]</p></div>
<div class="card"><h3>Nail Trim &amp; Grind</h3><p>Trim and smooth. [Your price]</p></div>
<div class="card"><h3>Teeth Brushing</h3><p>Breath freshening. [Your price]</p></div>
</section>
</body></html>`;

describe("extractBriefServices", () => {
  it("extracts all six services from the run-8 brief, flea baths included", () => {
    const brief = extractBriefServices(BRIEF);
    expect(brief).not.toBeNull();
    expect(brief!.map((b) => b.name)).toEqual([
      "Baths",
      "Haircuts",
      "Nail trims",
      "De-shedding",
      "Puppy grooms",
      "Flea baths",
    ]);
  });

  it("stands down when the message carries no offer list", () => {
    expect(extractBriefServices("Change the main headline to: Spring Lake's happiest dogs start here")).toBeNull();
    expect(extractBriefServices("Build a website for my bakery in Grand Haven")).toBeNull();
    expect(extractBriefServices("We offer baths.")).toBeNull();
    expect(extractBriefServices("")).toBeNull();
  });
});

describe("inspectBriefServices — the page judged against the brief's list", () => {
  const brief = extractBriefServices(BRIEF)!;

  it("names flea baths missing and teeth brushing an addition on run 8's page", () => {
    const inspection = inspectBriefServices(RUN8_SERVICES_PAGE, brief);
    expect(inspection.applies).toBe(true);
    expect(inspection.presentNames).toEqual([
      "Baths",
      "Haircuts",
      "Nail trims",
      "De-shedding",
      "Puppy grooms",
    ]);
    expect(inspection.missing.map((m) => m.name)).toEqual(["Flea baths"]);
    expect(inspection.additions).toEqual(["Teeth Brushing"]);
  });

  it("extracts the page's services from its services section", () => {
    expect(extractPageServices(RUN8_SERVICES_PAGE)).toEqual([
      "Bath & Brush",
      "Full Groom",
      "Puppy's First Groom",
      "De-Shedding",
      "Nail Trim & Grind",
      "Teeth Brushing",
    ]);
  });

  it("stands down on a page with no identifiable services section", () => {
    const inspection = inspectBriefServices(
      `<!doctype html><html><body><h1>No services here</h1></body></html>`,
      brief,
    );
    expect(inspection.applies).toBe(false);
  });
});

describe("applyServicesCompletion — missing brief items added from the brief's words", () => {
  const brief = extractBriefServices(BRIEF)!;

  it("adds a flea-baths card cloned from the section's own card shape", () => {
    const inspection = inspectBriefServices(RUN8_SERVICES_PAGE, brief);
    const completed = applyServicesCompletion(RUN8_SERVICES_PAGE, inspection.missing);
    expect(completed).not.toBeNull();
    const after = inspectBriefServices(completed!, brief);
    expect(after.missing).toEqual([]);
    expect(after.additions).toEqual(["Teeth Brushing"]);
    // The clone carries the brief item's name and the price
    // placeholder the sibling cards carry — no other service's
    // descriptive copy, no duplicated photo.
    expect(completed!).toContain("<h3>Flea baths</h3>");
    expect(completed!.match(/bath\.jpg/g)).toHaveLength(1);
    const fleaCard = completed!.match(/<div class="card"><h3>Flea baths<\/h3>[\s\S]*?<\/div>/);
    expect(fleaCard).not.toBeNull();
    expect(fleaCard![0]).toContain("[Your price]");
    expect(fleaCard![0]).not.toContain("gentle bath and brush");
  });

  it("completes inside a grid-wrapped services section too", () => {
    const gridPage = RUN8_SERVICES_PAGE.replace(
      '<section class="services"><h2>Our Services</h2>',
      '<section class="services"><h2>Our Services</h2><div class="grid">',
    ).replace("</section>", "</div></section>");
    const inspection = inspectBriefServices(gridPage, brief);
    expect(inspection.missing.map((m) => m.name)).toEqual(["Flea baths"]);
    const completed = applyServicesCompletion(gridPage, inspection.missing);
    expect(completed).not.toBeNull();
    expect(inspectBriefServices(completed!, brief).missing).toEqual([]);
  });

  it("returns null when there is no cloneable card", () => {
    const bare = `<!doctype html><html><body>
<section class="services"><h2>Our Services</h2>
<h3>Bath &amp; Brush</h3><p>[Your price]</p>
<h3>Full Groom</h3><p>[Your price]</p>
</section></body></html>`;
    const inspection = inspectBriefServices(bare, brief);
    expect(inspection.applies).toBe(true);
    expect(applyServicesCompletion(bare, inspection.missing)).toBeNull();
  });
});

describe("briefServicesNote — the closing reports what is actually there", () => {
  const brief = extractBriefServices(BRIEF)!;

  it("names a still-missing brief item instead of silently omitting it", () => {
    const inspection = inspectBriefServices(RUN8_SERVICES_PAGE, brief);
    const note = briefServicesNote({
      briefNames: inspection.briefNames,
      stillMissing: inspection.missing,
      additions: inspection.additions,
      completedNames: [],
    });
    expect(note).toContain("missing");
    expect(note).toContain("Flea baths");
    expect(note).toContain("Teeth Brushing");
    expect(note).toContain("not items from your brief");
  });

  it("states the loop's completion plainly when it added the item", () => {
    const note = briefServicesNote({
      briefNames: ["Baths", "Haircuts", "Nail trims", "De-shedding", "Puppy grooms", "Flea baths"],
      stillMissing: [],
      additions: ["Teeth Brushing"],
      completedNames: ["Flea baths"],
    });
    expect(note).toContain("the build left Flea baths off the page");
    expect(note).toContain("added to the services section");
  });
});

describe("settleBriefServices — the finale judge over persisted state", () => {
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

  it("completes flea baths on the persisted page and reports it as the loop's repair", async () => {
    const transport = makeTransport({ "index.html": RUN8_SERVICES_PAGE });
    const result = await settleBriefServices({
      userMessage: BRIEF,
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
      runStart: FRESH_RUN_START,
    });
    expect(result.passed).toBe(true);
    expect(result.note).toContain("Flea baths");
    expect(result.note).toContain("Teeth Brushing");
    // The persisted page itself now carries the brief's sixth service.
    expect(transport.files.get("index.html")).toContain("<h3>Flea baths</h3>");
  });

  it("names the missing item loudly when completion is impossible", async () => {
    const bare = `<!doctype html><html><body>
<section class="services"><h2>Our Services</h2>
<h3>Bath &amp; Brush</h3><p>[Your price]</p>
<h3>Full Groom</h3><p>[Your price]</p>
<h3>Puppy's First Groom</h3><p>[Your price]</p>
<h3>De-Shedding</h3><p>[Your price]</p>
<h3>Nail Trim &amp; Grind</h3><p>[Your price]</p>
</section></body></html>`;
    const transport = makeTransport({ "index.html": bare });
    const result = await settleBriefServices({
      userMessage: BRIEF,
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
    });
    expect(result.passed).toBe(false);
    expect(result.note).toContain("Flea baths");
    expect(result.note).toContain("missing");
  });

  it("stands down when the brief names no services", async () => {
    const transport = makeTransport({ "index.html": RUN8_SERVICES_PAGE });
    const result = await settleBriefServices({
      userMessage: "Change the main headline to: Spring Lake's happiest dogs start here",
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
    });
    expect(result).toEqual({});
  });
});

describe("run 8 repeat — unlisted service cards are removed, not just reported", () => {
  const brief = extractBriefServices(BRIEF)!;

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

  it("removeUnlistedServiceCards takes the invented card off run 8's page", () => {
    // The repeat shipped "Teeth brushing add-on" as a seventh card
    // even though round 2 already REPORTED additions. Larry's bar:
    // when the brief lists the offers, an unlisted card is not on
    // the page. ("Teeth Brushing" is the fixture's card heading.)
    const removal = removeUnlistedServiceCards(RUN8_SERVICES_PAGE, brief);
    expect(removal).not.toBeNull();
    expect(removal!.removedNames).toEqual(["Teeth Brushing"]);
    expect(extractPageServices(removal!.html)).toEqual([
      "Bath & Brush",
      "Full Groom",
      "Puppy's First Groom",
      "De-Shedding",
      "Nail Trim & Grind",
    ]);
    const after = inspectBriefServices(removal!.html, brief);
    expect(after.additions).toEqual([]);
  });

  it("never removes a card a brief item plausibly names (the synonym guard)", () => {
    // "Full Groom" is the brief's "Haircuts" under the synonym
    // rules — it is on the kept list above; assert it directly so
    // a future tightening cannot silently start eating brief cards.
    const removal = removeUnlistedServiceCards(RUN8_SERVICES_PAGE, brief);
    expect(removal!.removedNames).not.toContain("Full Groom");
    expect(removal!.html).toContain("Full Groom");
  });

  it("leaves an addition whose heading is not inside a removable card, for the note to name", () => {
    const bare = `<!doctype html><html><body>
<section class="services"><h2>Our Services</h2>
<h3>Bath &amp; Brush</h3><p>[Your price]</p>
<h3>Full Groom</h3><p>[Your price]</p>
<h3>Teeth Brushing</h3><p>[Your price]</p>
</section></body></html>`;
    expect(removeUnlistedServiceCards(bare, brief)).toBeNull();
  });

  it("the note reports a removal plainly as a removal", () => {
    const note = briefServicesNote({
      briefNames: ["Baths", "Haircuts", "Nail trims", "De-shedding", "Puppy grooms", "Flea baths"],
      stillMissing: [],
      additions: [],
      completedNames: ["Flea baths"],
      removedNames: ["Teeth Brushing"],
    });
    expect(note).toContain("Removed from the page: Teeth Brushing");
    expect(note).not.toContain("Also on the page");
  });

  it("settleBriefServices removes the unlisted card from the persisted page", async () => {
    const transport = makeTransport({ "index.html": RUN8_SERVICES_PAGE });
    const result = await settleBriefServices({
      userMessage: BRIEF,
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
      runStart: FRESH_RUN_START,
    });
    expect(result.passed).toBe(true);
    expect(result.note).toContain("Removed from the page: Teeth Brushing");
    const persisted = transport.files.get("index.html")!;
    expect(persisted).not.toContain("Teeth Brushing");
    expect(persisted).toContain("<h3>Flea baths</h3>");
    expect(persisted).toContain("Full Groom");
  });
});

describe("run 8 repeat — enrichPlacementScopeForRequest", () => {
  it("gives build briefs and image requests the full placement pass", () => {
    expect(enrichPlacementScopeForRequest(BRIEF)).toBe("full");
    expect(enrichPlacementScopeForRequest("Build a website for my bakery")).toBe("full");
    expect(enrichPlacementScopeForRequest("Add more photos to the gallery")).toBe("full");
    expect(enrichPlacementScopeForRequest("Replace the hero image with a puppy photo")).toBe("full");
  });

  it("confines text-only edits to authored scope", () => {
    // The repeat's edit, verbatim shape: a headline change whose
    // enrichment pass added a gallery photo behind its back.
    expect(
      enrichPlacementScopeForRequest("Change the main headline to: Spring Lake's happiest dogs start here"),
    ).toBe("authored");
    expect(enrichPlacementScopeForRequest("Fix the typo in the footer")).toBe("authored");
    expect(enrichPlacementScopeForRequest("Update the prices on the services section")).toBe("authored");
    expect(enrichPlacementScopeForRequest("")).toBe("authored");
    expect(enrichPlacementScopeForRequest(undefined)).toBe("authored");
  });
});
