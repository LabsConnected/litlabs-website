// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  checkSiteCompleteness,
  findSiteCompletenessViolations,
  formHasDeliveryTarget,
  siteCompletenessNote,
} from "./site-completeness";

/**
 * Site completeness checks (Design Intelligence Tranche 1,
 * Priority 8 — checks only): SEO/Open Graph metadata presence and
 * the form-delivery flag. No delivery plumbing is built here; a form
 * with no target is flagged honestly, never silently shipped.
 */

const LONG_TEXT =
  "Spring Lake Cycle has repaired and tuned bikes for the whole lakeshore since 1998. " +
  "Same-day flat fixes, full tune-ups, custom builds and a wall of parts for every kind of rider. " +
  "Bring your bike in any morning and we will tell you straight what it needs and what it does not.";

const FULL_HEAD = [
  "<title>Spring Lake Cycle — Bike Repair in Spring Lake, MI</title>",
  '<meta name="description" content="Bike repair, tune-ups and custom builds in Spring Lake, Michigan.">',
  '<meta property="og:title" content="Spring Lake Cycle">',
  '<meta property="og:description" content="Bike repair and tune-ups on the lakeshore.">',
  '<meta property="og:image" content="https://example.com/og.jpg">',
  '<link rel="icon" href="/favicon.ico">',
].join("\n");

function page(head: string, bodyExtra = ""): string {
  return [
    "<!DOCTYPE html>",
    `<html><head>${head}</head><body>`,
    `<main><h1>Spring Lake Cycle</h1><p>${LONG_TEXT}</p><p>${LONG_TEXT}</p>${bodyExtra}</main>`,
    "</body></html>",
  ].join("\n");
}

function kinds(html: string): string[] {
  return findSiteCompletenessViolations(html).map((v) => v.kind);
}

describe("findSiteCompletenessViolations — metadata", () => {
  it("passes a page with complete metadata", () => {
    expect(findSiteCompletenessViolations(page(FULL_HEAD))).toEqual([]);
  });

  it("flags every missing piece on a bare page", () => {
    const found = kinds(page(""));
    expect(found).toEqual(
      expect.arrayContaining([
        "missing-title",
        "missing-meta-description",
        "missing-og-title",
        "missing-og-description",
        "missing-og-image",
        "missing-favicon",
      ]),
    );
  });

  it("treats an empty meta content as missing", () => {
    const head = FULL_HEAD.replace('content="Bike repair, tune-ups and custom builds in Spring Lake, Michigan."', 'content=""');
    expect(kinds(page(head))).toContain("missing-meta-description");
  });
});

describe("findSiteCompletenessViolations — forms", () => {
  it("flags a form with no action at all", () => {
    const html = page(FULL_HEAD, '<form><input name="email"><button>Send</button></form>');
    expect(kinds(html)).toContain("form-no-delivery");
  });

  it("flags a form whose action is a placeholder hash", () => {
    const html = page(FULL_HEAD, '<form action="#"><input name="email"></form>');
    expect(kinds(html)).toContain("form-no-delivery");
  });

  it("passes a form posting to a real endpoint", () => {
    const html = page(FULL_HEAD, '<form action="https://formspree.io/f/abc123"><input name="email"></form>');
    expect(kinds(html)).not.toContain("form-no-delivery");
  });

  it("passes a form wired by a submit script", () => {
    const html = page(
      FULL_HEAD,
      '<form id="c"><input name="email"></form><script>document.getElementById("c").addEventListener("submit", e => { fetch("/api/contact", {method:"POST"}); });</script>',
    );
    expect(kinds(html)).not.toContain("form-no-delivery");
  });
});

describe("formHasDeliveryTarget", () => {
  it("accepts mailto and endpoint attributes, rejects javascript:", () => {
    expect(formHasDeliveryTarget('<form action="mailto:shop@example.com">')).toBe(true);
    expect(formHasDeliveryTarget('<form data-form-endpoint="/api/forms/contact">')).toBe(true);
    expect(formHasDeliveryTarget('<form action="javascript:void(0)">')).toBe(false);
  });
});

describe("checkSiteCompleteness — loop-facing evidence rules", () => {
  it("does not apply to stubs", async () => {
    const result = await checkSiteCompleteness({
      candidatePaths: ["index.html"],
      readFile: async () => ({ content: "<html><body><p>tiny</p></body></html>" }),
    });
    expect(result.applies).toBe(false);
  });

  it("stamps paths on violations", async () => {
    const result = await checkSiteCompleteness({
      candidatePaths: ["index.html"],
      readFile: async () => ({ content: page("") }),
    });
    expect(result.applies).toBe(true);
    expect(result.violations.every((v) => v.path === "index.html")).toBe(true);
  });

  it("the note lists the gaps plainly", () => {
    const note = siteCompletenessNote([
      { path: "index.html", kind: "missing-og-image", detail: "the page has no og:image" },
    ]);
    expect(note).toContain("Completeness gaps");
    expect(note).toContain("og:image");
  });
});
