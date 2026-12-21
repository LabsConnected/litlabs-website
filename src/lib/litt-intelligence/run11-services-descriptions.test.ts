import { describe, expect, it } from "vitest";
import {
  applyServiceDescriptionRepairs,
  extractBriefServices,
  extractPageServiceCards,
  genericServiceDescription,
  inspectBriefServices,
} from "./brief-services";
import { settleBriefSections, settleBriefServices } from "./agent-loop-v2";
import type { RunStartSnapshot } from "./run-scope-diff";

/**
 * Run 11 service descriptions (2026-12-21, Larry's approved
 * package): run 10's Flea Baths card was a heading plus a price
 * placeholder — "present" by name on three separate builds
 * while saying nothing, because the services judge only ever
 * checked names. These tests pin the new contract: description-
 * less cards are DETECTED by the inspection, REPAIRED with a
 * plain generic description of what the service is (never an
 * invented fact about the business), and NAMED in the closing
 * when they cannot be repaired — and a closing over a page
 * still short in any dimension names every gap, not just one.
 */

const BRIEF =
  "Build a website for my dog grooming business in Spring Lake, Michigan. " +
  "We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths. " +
  "Make it warm and professional with photos of happy groomed dogs, a services section, " +
  "a gallery, and a booking form.";

const FRESH_RUN_START: RunStartSnapshot = {
  complete: true,
  fileHashes: new Map(),
  hadBuiltPage: false,
  pageServices: new Map(),
  unreadablePages: new Set(),
  htmlContents: new Map(),
};

/** Run 10's services shape: all six brief services present
 *  under groomer headings, five described — Flea Baths is a
 *  heading plus a price placeholder and nothing else. */
const RUN11_SERVICES = `
<section class="services"><h2>Our Services</h2>
<div class="card"><h3>Bath &amp; Brush</h3><p>A gentle bath and brush-out for your dog. [Your price]</p></div>
<div class="card"><h3>Full Groom</h3><p>Bath, haircut, nails and a tidy finish. [Your price]</p></div>
<div class="card"><h3>Nail Trim &amp; Grind</h3><p>Careful trimming and smoothing of the nails. [Your price]</p></div>
<div class="card"><h3>De-Shedding Treatment</h3><p>Removes loose fur from heavy coats. [Your price]</p></div>
<div class="card"><h3>Puppy's First Groom</h3><p>A gentle first visit for young puppies. [Your price]</p></div>
<div class="card"><h3>Flea Baths</h3><p>[Your price]</p></div>
</section>`;

function pageWith(services: string, galleryImgs: string): string {
  return `<!doctype html><html><head><title>Spring Lake Dog Grooming</title></head><body>
<section class="hero"><h1>Spring Lake Dog Grooming</h1>
<img src="assets/images/hero.jpg" alt="Happy groomed dog"></section>
${services}
<section class="gallery"><h2>Gallery</h2>
${galleryImgs}
</section>
<section class="booking"><h2>Book a Groom</h2><form><label>Name <input name="name"></label></form></section>
<footer><p>Spring Lake Dog Grooming</p></footer>
</body></html>`;
}

const GALLERY_TWO = `<img src="assets/images/salon.jpg" alt="Dog being groomed at the salon">
<img src="assets/images/happy.jpg" alt="Happy dog after its groom">`;
const GALLERY_THREE = `${GALLERY_TWO}
<img src="assets/images/table.jpg" alt="Small dog on the grooming table">`;

/** Flea Baths as a BARE heading (no card element) — the shape
 *  no automatic edit may restructure, so its missing
 *  description can only be named, never repaired. */
const BARE_FLEA_SERVICES = RUN11_SERVICES.replace(
  `<div class="card"><h3>Flea Baths</h3><p>[Your price]</p></div>`,
  `<h3>Flea Baths</h3><p>[Your price]</p>`,
);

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

function transportFor(page: string) {
  return makeTransport({
    "index.html": page,
    "assets/images/hero.jpg": "jpeg",
    "assets/images/salon.jpg": "jpeg",
    "assets/images/happy.jpg": "jpeg",
    "assets/images/table.jpg": "jpeg",
  });
}

describe("run 11 — description detection", () => {
  const brief = extractBriefServices(BRIEF)!;

  it("flags the heading-only Flea Baths card and no other", () => {
    const inspection = inspectBriefServices(pageWith(RUN11_SERVICES, GALLERY_TWO), brief);
    expect(inspection.applies).toBe(true);
    expect(inspection.missing).toEqual([]);
    expect(inspection.additions).toEqual([]);
    expect(inspection.emptyDescriptions).toEqual(["Flea Baths"]);
  });

  it("extracts real descriptions and treats a price placeholder as none", () => {
    const cards = extractPageServiceCards(pageWith(RUN11_SERVICES, GALLERY_TWO))!;
    const byName = new Map(cards.map((c) => [c.name, c.description]));
    expect(byName.get("Bath & Brush")).toContain("gentle bath");
    expect(byName.get("De-Shedding Treatment")).toContain("loose fur");
    expect(byName.get("Flea Baths")).toBe("");
  });
});

describe("run 11 — genericServiceDescription invents nothing", () => {
  const FORBIDDEN =
    /\d|\$|€|£|\bminutes?\b|\bhours?\b|\bhrs?\b|\bguarantee|\bwarranty\b|\bfurminator\b|\bearthbath\b|\btropiclean\b|\bhartz\b|\bpetco\b|\bpetsmart\b/i;

  it("writes a definitional description for every brief service", () => {
    for (const name of ["Baths", "Haircuts", "Nail trims", "De-shedding", "Puppy grooms", "Flea baths"]) {
      const d = genericServiceDescription(name);
      expect(d, name).not.toBeNull();
      expect(d!, name).not.toMatch(FORBIDDEN);
    }
  });

  it("the flea bath description is the sanctioned generic: a bath with flea-treatment shampoo", () => {
    expect(genericServiceDescription("Flea baths")).toContain("flea-treatment shampoo");
    expect(genericServiceDescription("Flea Baths")).toContain("flea-treatment shampoo");
  });

  it("stands down on a name with no service vocabulary", () => {
    expect(genericServiceDescription("!!!")).toBeNull();
    expect(genericServiceDescription("")).toBeNull();
  });
});

describe("run 11 — applyServiceDescriptionRepairs", () => {
  it("writes the generic description into the flagged card, under its heading", () => {
    const page = pageWith(RUN11_SERVICES, GALLERY_TWO);
    const result = applyServiceDescriptionRepairs(page, new Set(["Flea Baths"]));
    expect(result).not.toBeNull();
    expect(result!.repairedNames).toEqual(["Flea Baths"]);
    expect(result!.unrepairedNames).toEqual([]);
    const fleaCard = result!.html.match(/<div class="card"><h3>Flea Baths<\/h3>[\s\S]*?<\/div>/);
    expect(fleaCard).not.toBeNull();
    expect(fleaCard![0]).toContain("flea-treatment shampoo");
    // The price placeholder the card carried stays.
    expect(fleaCard![0]).toContain("[Your price]");
    // And the repaired page re-inspects clean.
    const brief = extractBriefServices(BRIEF)!;
    expect(inspectBriefServices(result!.html, brief).emptyDescriptions).toEqual([]);
  });

  it("returns null when no named card is description-less", () => {
    const page = pageWith(RUN11_SERVICES, GALLERY_TWO);
    expect(applyServiceDescriptionRepairs(page, new Set(["Bath & Brush"]))).toBeNull();
    expect(applyServiceDescriptionRepairs(page, new Set(["Teeth Brushing"]))).toBeNull();
  });

  it("leaves a bare-heading card untouched and reports it unrepaired", () => {
    const page = pageWith(BARE_FLEA_SERVICES, GALLERY_TWO);
    const result = applyServiceDescriptionRepairs(page, new Set(["Flea Baths"]));
    expect(result).not.toBeNull();
    expect(result!.repairedNames).toEqual([]);
    expect(result!.unrepairedNames).toEqual(["Flea Baths"]);
    expect(result!.html).toBe(page);
  });
});

describe("run 11 — the settlement repairs, names, and closes honestly", () => {
  it("repairs the description on the persisted page and passes", async () => {
    const transport = transportFor(pageWith(RUN11_SERVICES, GALLERY_THREE));
    const result = await settleBriefServices({
      userMessage: BRIEF,
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
      runStart: FRESH_RUN_START,
    });
    expect(result.passed).toBe(true);
    expect(result.note).toContain("Description repair: Flea Baths");
    expect(result.note).not.toContain("Still without a description");
    const persisted = transport.files.get("index.html")!;
    const fleaCard = persisted.match(/<div class="card"><h3>Flea Baths<\/h3>[\s\S]*?<\/div>/);
    expect(fleaCard![0]).toContain("flea-treatment shampoo");
  });

  it("a page still short after repair names BOTH gaps in the closing — gallery and description", async () => {
    // The finale runs both settlements over the same persisted
    // page and joins their notes into the closing facts. This
    // page defeats both repairs: the Flea Baths heading is bare
    // (unrepairable) and the gallery holds 2 of 3 photos (the
    // floor is enrichment's job, already done by finale time).
    const transport = transportFor(pageWith(BARE_FLEA_SERVICES, GALLERY_TWO));
    const services = await settleBriefServices({
      userMessage: BRIEF,
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
      runStart: FRESH_RUN_START,
    });
    const gallery = await settleBriefSections({
      userMessage: BRIEF,
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
    });
    expect(services.passed).toBe(false);
    expect(gallery.passed).toBe(false);
    const closing = `${services.note} ${gallery.note}`;
    expect(closing).toContain("Still without a description: Flea Baths");
    expect(closing).toContain("only 2 verified photo(s)");
  });

  it("a fully repaired page closes unqualified — both settlements pass with verified notes", async () => {
    const transport = transportFor(pageWith(RUN11_SERVICES, GALLERY_THREE));
    const services = await settleBriefServices({
      userMessage: BRIEF,
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
      runStart: FRESH_RUN_START,
    });
    const gallery = await settleBriefSections({
      userMessage: BRIEF,
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
    });
    expect(services.passed).toBe(true);
    expect(gallery.passed).toBe(true);
    expect(services.note).toContain("all 6 services from your brief are on the saved page");
    expect(services.note).not.toContain("Still without a description");
    expect(services.note).not.toContain("missing");
    expect(gallery.note).toContain("with 3 photos");
    expect(gallery.note).not.toContain("short of the 3 photos");
  });
});
