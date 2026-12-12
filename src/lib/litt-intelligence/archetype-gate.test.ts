import { describe, expect, it } from "vitest";
import { archetypeGateError, assessArchetypeHtml } from "./archetype-gate";

const THIN_DOG_PAGE = `<!doctype html><html><head><title>Lakeside Paws</title></head>
<body><header>Lakeside Paws <a>Book a Visit</a></header>
<section><h1>Gentle, Stress-Free Dog Grooming in Spring Lake</h1></section>
</body></html>`;

describe("archetype gate (demo-standard bar)", () => {
  it("names the gaps in a thin hand-written page", () => {
    const a = assessArchetypeHtml(THIN_DOG_PAGE);
    expect(a.isFullPage).toBe(true);
    expect(a.gaps.join(" ")).toMatch(/hero image/);
    expect(a.gaps.join(" ")).toMatch(/footer/);
  });

  it("refuses raw full-page HTML when a topic pack is attached", () => {
    const err = archetypeGateError({
      toolId: "files.write",
      path: "index.html",
      content: THIN_DOG_PAGE,
      packId: "pets-animals",
    });
    expect(err).toMatch(/site\.compose/);
    expect(err).toMatch(/pets-animals/);
  });

  it("allows non-pack writes and checklist-only runs", () => {
    expect(
      archetypeGateError({ toolId: "files.write", path: "index.html", content: THIN_DOG_PAGE, packId: null }),
    ).toBeNull();
    expect(
      archetypeGateError({
        toolId: "files.write",
        path: "index.html",
        content: THIN_DOG_PAGE,
        packId: "pets-animals",
        checklistOnly: true,
      }),
    ).toBeNull();
  });

  it("ignores fragments and non-HTML writes", () => {
    expect(
      archetypeGateError({ toolId: "files.write", path: "index.html", content: "<section>hi</section>", packId: "pets-animals" }),
    ).toBeNull();
    expect(
      archetypeGateError({ toolId: "files.write", path: "styles.css", content: THIN_DOG_PAGE, packId: "pets-animals" }),
    ).toBeNull();
  });
});
