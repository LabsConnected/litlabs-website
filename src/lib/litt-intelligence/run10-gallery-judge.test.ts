import { describe, expect, it } from "vitest";
import {
  briefGalleryNote,
  inspectBriefGallery,
} from "./brief-sections";
import { settleBriefSections } from "./agent-loop-v2";

/**
 * Run 10 regression tests (2026-12-21, live 903f6b5c): the brief
 * asked for a gallery, the persisted page HAS a gallery section
 * holding exactly 2 distinct verified photos, plus 1 hero photo
 * elsewhere (3 distinct page-wide) — and the build still closed
 * with an unqualified success: no failed "Brief gallery" check, no
 * gap named in the closing.
 *
 * Root cause proven by these tests on 903f6b5c: the run-9 judge
 * (inspectBriefGallery) counted photos PAGE-WIDE — every resolving
 * <img> on the page, hero included — so 2-in-gallery + 1-hero met
 * the 3-photo minimum and the judge PASSED. The shipped run-9
 * fixtures masked it: in every one of them the page-wide count and
 * the in-gallery count differ by exactly the hero, and the "short
 * gallery" case removed a gallery photo AND the page-wide count
 * with it, so the two counts never came apart. The judge's own
 * note text states the real standard — "only N verified photo(s)
 * could be placed ON IT [the gallery], short of the 3 photos IT
 * should carry" — the gallery itself must carry the minimum.
 */

const BRIEF =
  "Build a website for my dog grooming business in Spring Lake, Michigan. " +
  "We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths. " +
  "Make it warm and professional with photos of happy groomed dogs, a services section, " +
  "a gallery, and a booking form.";

/** Run 10's persisted page shape: a gallery section holding
 *  exactly 2 distinct photos, plus 1 hero photo outside it —
 *  3 distinct photos page-wide. */
const RUN10_PAGE = `<!doctype html><html><head><title>Spring Lake Dog Grooming</title></head><body>
<section class="hero"><h1>Spring Lake Dog Grooming</h1>
<img src="assets/images/hero.jpg" alt="Happy groomed dog"></section>
<section class="services"><h2>Our Services</h2>
<div><h3>Baths</h3><p>A gentle bath. [Your price]</p></div>
<div><h3>Flea Baths</h3><p>Soothing flea baths. [Your price]</p></div></section>
<section class="gallery"><h2>Gallery</h2>
<img src="assets/images/salon.jpg" alt="Dog being groomed at the salon">
<img src="assets/images/happy.jpg" alt="Happy dog after its groom">
</section>
<section class="booking"><h2>Book a Groom</h2><form><label>Name <input name="name"></label></form></section>
<footer><p>Spring Lake Dog Grooming</p></footer>
</body></html>`;

const RUN10_FILES = new Set([
  "index.html",
  "assets/images/hero.jpg",
  "assets/images/salon.jpg",
  "assets/images/happy.jpg",
]);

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

describe("run 10 — the brief-gallery judge counts the gallery, not the page", () => {
  it("judges run 10's page: gallery present but short at 2, not passed", () => {
    const inspection = inspectBriefGallery(RUN10_PAGE, RUN10_FILES);
    expect(inspection.hasGallerySection).toBe(true);
    // The count that decides the verdict is the gallery's own:
    // 2 photos in the gallery — the hero outside it does not count.
    expect(inspection.distinctPhotos).toBe(2);
    expect(inspection.passed).toBe(false);
    expect(briefGalleryNote(inspection)).toContain("only 2 verified photo(s)");
  });

  it("does not let photos outside the gallery carry an empty gallery", () => {
    // 3 distinct photos page-wide, all of them outside the
    // (empty) gallery section.
    const page = `<!doctype html><html><head><title>Spring Lake Dog Grooming</title></head><body>
<section class="hero"><h1>Spring Lake Dog Grooming</h1>
<img src="assets/images/hero.jpg" alt="Happy groomed dog">
<img src="assets/images/salon.jpg" alt="Dog being groomed at the salon">
<img src="assets/images/happy.jpg" alt="Happy dog after its groom"></section>
<section class="gallery"><h2>Gallery</h2>
</section>
</body></html>`;
    const inspection = inspectBriefGallery(page, RUN10_FILES);
    expect(inspection.hasGallerySection).toBe(true);
    expect(inspection.distinctPhotos).toBe(0);
    expect(inspection.passed).toBe(false);
  });

  it("passes a gallery that itself carries the minimum", () => {
    const page = RUN10_PAGE.replace(
      "</section>\n<section class=\"booking\">",
      `<img src="assets/images/table.jpg" alt="Small dog on the grooming table">
</section>
<section class="booking">`,
    );
    const files = new Set([...RUN10_FILES, "assets/images/table.jpg"]);
    const inspection = inspectBriefGallery(page, files);
    expect(inspection.hasGallerySection).toBe(true);
    expect(inspection.distinctPhotos).toBe(3);
    expect(inspection.passed).toBe(true);
    expect(briefGalleryNote(inspection)).toContain("with 3 photos");
  });

  it("counts a photo referenced twice in the gallery once", () => {
    const page = RUN10_PAGE.replace(
      '<img src="assets/images/happy.jpg" alt="Happy dog after its groom">',
      '<img src="assets/images/salon.jpg" alt="The same salon photo again">',
    );
    const inspection = inspectBriefGallery(page, RUN10_FILES);
    expect(inspection.distinctPhotos).toBe(1);
    expect(inspection.passed).toBe(false);
  });

  it("settles run 10's build as a named gallery failure, not a quiet pass", async () => {
    const transport = makeTransport({
      "index.html": RUN10_PAGE,
      "assets/images/hero.jpg": "jpeg",
      "assets/images/salon.jpg": "jpeg",
      "assets/images/happy.jpg": "jpeg",
    });
    const result = await settleBriefSections({
      userMessage: BRIEF,
      transport: transport as never,
      writtenHashes: new Map(),
      candidatePaths: ["index.html"],
    });
    expect(result.passed).toBe(false);
    expect(result.note).toContain("only 2 verified photo(s)");
  });
});
