import { describe, it, expect } from "vitest";
import { searchDocs } from "./_components/DocsSearch";
import { DOCS_SEARCH_INDEX } from "./_components/docs-search-index";
import { ALL_DOCS_PAGES } from "./_components/docs-nav";

describe("Docs search", () => {
  it("finds the preview docs for a real term", () => {
    const results = searchDocs("preview");
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.href).toContain("preview");
  });

  it("deep-links to the right section", () => {
    const results = searchDocs("deploy button");
    expect(results.some((r) => r.href === "/docs/studio#deploy-button")).toBe(
      true,
    );
  });

  it("returns nothing for a nonsense query", () => {
    expect(searchDocs("zzzzqqqq")).toEqual([]);
    expect(searchDocs("")).toEqual([]);
  });

  it("every index entry points at a real docs page", () => {
    const realHrefs = new Set(ALL_DOCS_PAGES.map((p) => p.href));
    for (const entry of DOCS_SEARCH_INDEX) {
      const base = entry.href.split("#")[0]!;
      expect(realHrefs.has(base), `${entry.href} has no real page`).toBe(true);
      expect(entry.title.length).toBeGreaterThan(0);
      expect(entry.text.length).toBeGreaterThan(0);
    }
  });
});
