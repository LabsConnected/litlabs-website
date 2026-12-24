import { describe, expect, it } from "vitest";
import { verifyImageForSubject } from "./gallery-verification";
import { stampOgImageForPublish } from "../deployments/deploy-service";

/** Runs 15/16 (2026-12-24) bounded package regression shapes. */
describe("run 15 storefront rejection", () => {
  it("rejects another business's storefront titled with the trade name", () => {
    const v = verifyImageForSubject(
      "dog grooming",
      {
        title: "Happy Hounds Dog Grooming",
        tags: ["dog", "grooming"],
        url: "https://upload.wikimedia.org/wikipedia/commons/x/Happy_Hounds.jpg",
      },
      { pageSubject: "dog grooming" },
    );
    expect(v.verdict).toBe("mismatch");
  });
  it("rejects a Geograph premises photo for a subject slot", () => {
    const v = verifyImageForSubject(
      "dog grooming",
      {
        title: "Knock Pawfection Dog Grooming",
        tags: ["dog grooming"],
        url: "https://s0.geograph.org.uk/geophotos/01/02/03.jpg",
      },
      { pageSubject: "dog grooming" },
    );
    expect(v.verdict).toBe("mismatch");
  });
  it("generic title Dog Grooming is not a storefront (PR #1369 review)", () => {
    const v = verifyImageForSubject(
      "dog grooming bath",
      {
        title: "Dog Grooming",
        tags: ["dog", "bath", "shampoo"],
        url: "https://upload.wikimedia.org/wikipedia/commons/x/dog-bath.jpg",
      },
      { pageSubject: "dog grooming" },
    );
    expect(v.verdict).not.toBe("mismatch");
  });
  it("still verifies a real groomed-dog photo", () => {
    const v = verifyImageForSubject(
      "dog grooming bath",
      { altText: "Soapy black dog enjoying a bath during grooming" },
      { pageSubject: "dog grooming" },
    );
    expect(v.verdict).toBe("verified");
  });
});

describe("og:image publish stamp", () => {
  it("absolutizes a root-relative og:image stamped at build time", () => {
    const files = [
      {
        path: "index.html",
        content:
          '<html><head><meta property="og:image" content="/assets/images/hero.jpg"></head>' +
          '<body><img src="assets/images/hero.jpg"></body></html>',
      },
    ];
    const out = stampOgImageForPublish(files, "https://example.litlabs.net");
    expect(out[0].content).toContain(
      'content="https://example.litlabs.net/assets/images/hero.jpg"',
    );
  });
  it("never overwrites an absolute og:image", () => {
    const files = [
      {
        path: "index.html",
        content:
          '<html><head><meta property="og:image" content="https://cdn.example.com/a.jpg"></head>' +
          '<body><img src="assets/images/hero.jpg"></body></html>',
      },
    ];
    const out = stampOgImageForPublish(files, "https://example.litlabs.net");
    expect(out[0].content).toContain("https://cdn.example.com/a.jpg");
  });
});
