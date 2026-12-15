// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  checkImageTopics,
  extractImageDescriptors,
  findImageTopicViolations,
  imageTopicFailureMessage,
} from "./image-topic-check";
import { getPack } from "./topic-packs/index";

/**
 * Image topic judge (FR-007, 2026-12-05): the read-back half of image
 * relevance. Plan validation judges the plan's declared subjects and
 * the enrichment gate scores stock candidates, but the final written
 * page was never read back — these fixtures pin that a wrong-topic
 * image descriptor on the finished page now fails, an on-topic page
 * passes, and prose alt text is never failed for being off-list.
 */

const LONG_TEXT =
  "Our stylists have cut, coloured and styled hair for the whole town for over a decade. " +
  "Book a chair any morning and we will tell you straight what your hair needs and what it does not. " +
  "Real services, real prices, stylists by name — walk-ins welcome, appointments preferred.";

function page(body: string): string {
  return [
    "<!DOCTYPE html>",
    "<html><head><title>Velvet Chair Salon</title></head><body>",
    `<main><h1>Velvet Chair Salon</h1><p>${LONG_TEXT}</p><p>${LONG_TEXT}</p>${body}</main>`,
    "</body></html>",
  ].join("\n");
}

const salon = getPack("beauty-personal-care")!;
const roofing = getPack("roofing")!;

function readFileFrom(files: Record<string, string>) {
  return async (path: string) => {
    const content = files[path];
    if (content === undefined) throw new Error(`missing ${path}`);
    return { content };
  };
}

describe("extractImageDescriptors", () => {
  it("collects slot keywords and img alts, deduped", () => {
    const html = page(
      `<img data-litt-image="hair salon interior" src="x.jpg" alt="Hair salon interior">` +
        `<div data-litt-bg='stylist cutting hair'></div>` +
        `<img src="y.jpg" alt="Hair salon interior">`,
    );
    const found = extractImageDescriptors(html);
    expect(found).toContainEqual({ text: "hair salon interior", channel: "slot" });
    expect(found).toContainEqual({ text: "stylist cutting hair", channel: "slot" });
    expect(found.filter((d) => d.channel === "alt")).toEqual([
      { text: "Hair salon interior", channel: "alt" },
    ]);
  });
});

describe("findImageTopicViolations — wrong-topic images fail", () => {
  it("fails a slot keyword matching a banned subject (car repair on a salon page)", () => {
    const html = page(`<img data-litt-image="car repair" src="x.jpg" alt="Our workshop">`);
    const violations = findImageTopicViolations(html, salon);
    expect(violations.map((v) => v.kind)).toEqual(["banned-image-subject"]);
    expect(violations[0].descriptor).toBe("car repair");
  });

  it("fails an img alt naming a banned subject (restaurant kitchen on a salon page)", () => {
    const html = page(`<img src="x.jpg" alt="Busy restaurant kitchen at night">`);
    const violations = findImageTopicViolations(html, salon);
    expect(violations.map((v) => v.kind)).toEqual(["banned-image-subject"]);
  });

  it("fails a slot keyword that matches no on-topic subject", () => {
    const html = page(`<img data-litt-image="underwater scuba diving reef" src="x.jpg" alt="Deep blue">`);
    const violations = findImageTopicViolations(html, salon);
    expect(violations.map((v) => v.kind)).toEqual(["off-topic-image-subject"]);
  });

  it("fails a plumbing photo on a salon page when the descriptor names a banned trade scene", () => {
    // The salon pack bans "construction site": a builder/trade photo
    // described in those words is exactly the wrong-topic ship FR-007
    // names, and the read-back judge now catches it on the final page.
    const html = page(`<img data-litt-image="construction site workers" src="x.jpg" alt="Crew on site">`);
    expect(findImageTopicViolations(html, salon).map((v) => v.kind)).toEqual([
      "banned-image-subject",
    ]);
  });
});

describe("findImageTopicViolations — on-topic pages pass", () => {
  it("passes salon slots and alts drawn from the pack's subjects", () => {
    const html = page(
      `<img data-litt-image="hair stylist finishing blowout" src="a.jpg" alt="Inside the salon">` +
        `<img data-litt-image="salon interior mirrors chairs" src="b.jpg" alt="A stylist at work">` +
        `<div data-litt-bg="spa treatment room candles"></div>`,
    );
    expect(findImageTopicViolations(html, salon)).toEqual([]);
  });

  it("never fails prose alt text for being off-list (alt is banned-only)", () => {
    const html = page(`<img src="a.jpg" alt="Sarah smiling at the front desk on a sunny morning">`);
    expect(findImageTopicViolations(html, salon)).toEqual([]);
  });

  it("judges against the page's own pack — car repair is no violation for automotive", () => {
    const auto = getPack("automotive")!;
    const html = page(
      `<img data-litt-image="mechanic repairing car engine" src="x.jpg" alt="car repair in progress">`,
    );
    expect(findImageTopicViolations(html, auto)).toEqual([]);
  });

  it("passes a roofing page with roofing subjects", () => {
    const html = page(
      `<img data-litt-image="roofers installing asphalt shingles" src="a.jpg" alt="Crew installing shingles">` +
        `<img data-litt-image="completed house with new roof" src="b.jpg" alt="Finished roof">`,
    );
    expect(findImageTopicViolations(html, roofing)).toEqual([]);
  });
});

describe("checkImageTopics — evidence rules", () => {
  it("applies and reports violations with the file path", async () => {
    const html = page(`<img data-litt-image="car repair" src="x.jpg" alt="Bay">`);
    const result = await checkImageTopics({
      candidatePaths: ["index.html"],
      readFile: readFileFrom({ "index.html": html }),
      pack: salon,
    });
    expect(result.applies).toBe(true);
    expect(result.checkedFiles).toEqual(["index.html"]);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0].path).toBe("index.html");
  });

  it("does not apply without a pack (relevance unknown, never guessed)", async () => {
    const html = page(`<img data-litt-image="car repair" src="x.jpg" alt="Bay">`);
    const result = await checkImageTopics({
      candidatePaths: ["index.html"],
      readFile: readFileFrom({ "index.html": html }),
      pack: null,
    });
    expect(result.applies).toBe(false);
    expect(result.violations).toEqual([]);
  });

  it("does not apply to fragments or descriptor-free pages", async () => {
    const fragment = `<div><img data-litt-image="car repair" alt="Bay"></div>`;
    const bare = page(`<p>No images here.</p>`);
    const fragResult = await checkImageTopics({
      candidatePaths: ["frag.html"],
      readFile: readFileFrom({ "frag.html": fragment }),
      pack: salon,
    });
    expect(fragResult.applies).toBe(false);
    const bareResult = await checkImageTopics({
      candidatePaths: ["index.html"],
      readFile: readFileFrom({ "index.html": bare }),
      pack: salon,
    });
    expect(bareResult.applies).toBe(false);
    expect(bareResult.violations).toEqual([]);
  });

  it("a clean result on a truncated candidate set is unknown, not proven", async () => {
    const good = page(`<img data-litt-image="hair stylist finishing blowout" src="a.jpg" alt="Salon">`);
    const files: Record<string, string> = {};
    const paths: string[] = [];
    for (let i = 0; i < 9; i += 1) {
      files[`p${i}.html`] = good;
      paths.push(`p${i}.html`);
    }
    const result = await checkImageTopics({
      candidatePaths: paths,
      readFile: readFileFrom(files),
      pack: salon,
    });
    expect(result.applies).toBe(false);
    expect(result.violations).toEqual([]);
  });
});

describe("imageTopicFailureMessage", () => {
  // FR-072 (supersedes the "can't confirm it landed" pin): the
  // message names the file and the offending image's own label in
  // plain words, acknowledges the write as landed, and carries zero
  // topic-pack internals (no pack names, no ban mechanics, no "try
  // again"). The raw detail is pinned separately, in the diagnostics
  // channel (judge-failure-copy.test.ts).
  it("names the file and the offending descriptor in plain words", () => {
    const message = imageTopicFailureMessage([
      {
        path: "index.html",
        kind: "banned-image-subject",
        descriptor: "car repair",
        detail: 'the image described as "car repair" matches "car repair", a subject the beauty-personal-care pack bans for this topic',
      },
    ]);
    expect(message).toContain("index.html");
    expect(message).toContain("car repair");
    expect(message).toContain("written with your change in it");
    expect(message).toContain("stays in your project exactly as written");
    expect(message).not.toContain("pack");
    expect(message).not.toContain("can't confirm");
    expect(message).not.toContain("try again");
  });
});
