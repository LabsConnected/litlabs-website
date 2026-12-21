import { describe, expect, it } from "vitest";
import {
  briefGalleryNote,
  inspectBriefGallery,
} from "./brief-sections";
import { settleBriefSections } from "./agent-loop-v2";
import {
  confineFileWideClaims,
  pageElementChanges,
  settleRunScopeDiff,
  type RunStartSnapshot,
} from "./run-scope-diff";
import { createHash } from "node:crypto";

/**
 * Run 9 regression tests (2026-12-20, live 8e37ee0b) for the two
 * finale defects the walk exposed beside the floor starvation:
 *
 * 2. The brief asked for a gallery; the page had none and one
 *    photo; the build still closed with an unqualified "Done".
 *    The finale now judges the brief's gallery against the
 *    persisted page (settleBriefSections) and names the gap.
 * 3. The headline edit's closing prose claimed a file-wide
 *    replacement ("replaced across the file", "changed
 *    throughout the file") while the verified change was
 *    confined to the <h1> and <title>. The scope settlement now
 *    proves confinement and the closing's file-wide claims are
 *    corrected to the verified fact.
 *
 * The judge/correction functions do not exist on the pre-fix
 * code (75119b7), and the settle-level cases below fail there
 * behaviorally wherever the shape existed (the gallery judge
 * returns {} — no note, no verdict — for run 9's exact page).
 */

const BRIEF =
  "Build a website for my dog grooming business in Spring Lake, Michigan. " +
  "We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths. " +
  "Make it warm and professional with photos of happy groomed dogs, a services section, " +
  "a gallery, and a booking form.";

/** Run 9's persisted page: hero photo only, services + form, NO
 *  gallery section anywhere. */
const RUN9_PAGE = `<!doctype html><html><head><title>Spring Lake Dog Grooming</title></head><body>
<section class="hero"><h1>Spring Lake Dog Grooming</h1>
<img src="assets/images/hero.jpg" alt="Happy groomed dog"></section>
<section class="services"><h2>Our Services</h2>
<div><h3>Baths</h3><p>A gentle bath. [Your price]</p></div>
<div><h3>Flea Baths</h3><p>Soothing flea baths. [Your price]</p></div></section>
<section class="booking"><h2>Book a Groom</h2><form><label>Name <input name="name"></label></form></section>
<footer><p>Spring Lake Dog Grooming</p></footer>
</body></html>`;

/** The same page after the fixed floor: a created gallery
 *  section carrying three verified photos — the gallery itself
 *  at the minimum the brief asked for. (Run 10 correction,
 *  2026-12-21: this fixture originally carried TWO gallery
 *  photos plus the hero and was asserted as "at the minimum" —
 *  that page-wide arithmetic is exactly what let run 10's
 *  2-photo gallery pass the judge live. The gallery now carries
 *  the minimum itself.) */
const FIXED_PAGE = RUN9_PAGE.replace(
  "<footer>",
  `<section class="litt-gallery" aria-label="Gallery"><div>
<img src="assets/images/salon.jpg" alt="Spring Lake Dog Grooming — photo 1">
<img src="assets/images/happy.jpg" alt="Spring Lake Dog Grooming — photo 2">
<img src="assets/images/table.jpg" alt="Spring Lake Dog Grooming — photo 3">
</div></section>
<footer>`,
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

describe("run 9 defect 2 — the brief-gallery judge", () => {
  it("judges run 9's page: no gallery section, one photo, not passed", () => {
    const inspection = inspectBriefGallery(
      RUN9_PAGE,
      new Set(["index.html", "assets/images/hero.jpg"]),
    );
    expect(inspection.hasGallerySection).toBe(false);
    // Run 10 correction: the count is the gallery's own — with no
    // gallery section there are no gallery photos to count (the
    // hero outside a gallery never counted toward it).
    expect(inspection.distinctPhotos).toBe(0);
    expect(inspection.passed).toBe(false);
    expect(briefGalleryNote(inspection)).toContain("no gallery section");
  });

  it("judges the floored page: gallery present at the minimum, passed", () => {
    const inspection = inspectBriefGallery(
      FIXED_PAGE,
      new Set([
        "index.html",
        "assets/images/hero.jpg",
        "assets/images/salon.jpg",
        "assets/images/happy.jpg",
        "assets/images/table.jpg",
      ]),
    );
    expect(inspection.hasGallerySection).toBe(true);
    expect(inspection.distinctPhotos).toBe(3);
    expect(inspection.passed).toBe(true);
  });

  it("names a short gallery by its verified photo count", () => {
    const short = FIXED_PAGE.replace(
      '<img src="assets/images/happy.jpg" alt="Spring Lake Dog Grooming — photo 2">',
      "",
    );
    const inspection = inspectBriefGallery(
      short,
      new Set([
        "index.html",
        "assets/images/hero.jpg",
        "assets/images/salon.jpg",
        "assets/images/table.jpg",
      ]),
    );
    expect(inspection.hasGallerySection).toBe(true);
    expect(inspection.distinctPhotos).toBe(2);
    expect(inspection.passed).toBe(false);
    const note = briefGalleryNote(inspection);
    expect(note).toContain("only 2 verified photo(s)");
  });

  it("does not count references to files that do not exist", () => {
    const inspection = inspectBriefGallery(FIXED_PAGE, new Set(["index.html"]));
    expect(inspection.distinctPhotos).toBe(0);
    expect(inspection.passed).toBe(false);
  });

  it("settles run 9's build as a named gallery failure, not a quiet pass", async () => {
    const transport = makeTransport({
      "index.html": RUN9_PAGE,
      "assets/images/hero.jpg": "jpeg",
    });
    const result = await settleBriefSections({
      userMessage: BRIEF,
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
    });
    expect(result.passed).toBe(false);
    expect(result.note).toContain("no gallery section");
  });

  it("settles the floored page as a verified gallery pass", async () => {
    const transport = makeTransport({
      "index.html": FIXED_PAGE,
      "assets/images/hero.jpg": "jpeg",
      "assets/images/salon.jpg": "jpeg",
      "assets/images/happy.jpg": "jpeg",
      "assets/images/table.jpg": "jpeg",
    });
    const result = await settleBriefSections({
      userMessage: BRIEF,
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
    });
    expect(result.passed).toBe(true);
    expect(result.note).toContain("verified by re-reading the saved page");
  });

  it("stands down when the brief never asked for a gallery", async () => {
    const transport = makeTransport({ "index.html": RUN9_PAGE });
    const result = await settleBriefSections({
      userMessage: "Change the main headline to: Spring Lake's happiest dogs start here",
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
    });
    expect(result).toEqual({});
  });
});

describe("run 9 defect 3 — closing prose must match the verified change set", () => {
  const BEFORE = `<!doctype html><html><head><title>Spring Lake Dog Grooming</title></head><body>
<section class="hero"><h1>Spring Lake Dog Grooming</h1><p>Welcome.</p></section>
</body></html>`;
  const AFTER = BEFORE.replaceAll(
    "Spring Lake Dog Grooming",
    "Spring Lake's happiest dogs start here",
  );

  it("names the elements a headline edit actually changed", () => {
    expect(pageElementChanges(BEFORE, AFTER)).toEqual([
      "the main heading",
      "the page title",
    ]);
    expect(pageElementChanges(BEFORE, BEFORE)).toEqual([]);
  });

  it("corrects a file-wide replacement claim to the confined verified fact", () => {
    const prose =
      "Done. The search string was replaced across the file, and the main heading " +
      "was changed throughout the file. Let me know what is next.";
    const corrected = confineFileWideClaims(prose, [
      "the main heading",
      "the page title",
    ]);
    expect(corrected).not.toContain("across the file");
    expect(corrected).not.toContain("throughout the file");
    expect(corrected).toContain(
      "The verified change was confined to the main heading and the page title",
    );
    expect(corrected).toContain("Let me know what is next.");
  });

  it("leaves prose without a file-wide claim untouched", () => {
    const prose = "Done — the main heading now reads the new text.";
    expect(confineFileWideClaims(prose, ["the main heading"])).toBe(prose);
  });

  it("never corrects without proven confinement", () => {
    const prose = "The text was replaced across the file.";
    expect(confineFileWideClaims(prose, [])).toBe(prose);
  });

  it("the scope settlement proves confinement for the run-9 headline edit", async () => {
    const hash = (s: string) => createHash("sha256").update(s).digest("hex");
    const snapshot: RunStartSnapshot = {
      complete: true,
      fileHashes: new Map([["index.html", hash(BEFORE)]]),
      hadBuiltPage: true,
      pageServices: new Map(),
      unreadablePages: new Set(),
      htmlContents: new Map([["index.html", BEFORE]]),
    };
    const transport = makeTransport({ "index.html": AFTER });
    const result = await settleRunScopeDiff({
      snapshot,
      transport: transport as never,
      scope: "authored",
      mutationPaths: ["index.html"],
    });
    expect(result.unrelated).toBe(false);
    expect(result.note).toBeUndefined();
    expect(result.confinedElements).toEqual(["the main heading", "the page title"]);
  });
});
