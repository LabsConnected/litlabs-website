// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  buildDesignContractPromptBlock,
  checkDesignContract,
  designContractFailureMessage,
  findDesignContractViolations,
} from "./design-contract";

/**
 * Design contract judge (Design Intelligence Tranche 1, Priority 3):
 * the enforcement half of the shared component design rules. Fixtures
 * pin both channels (author CSS + Tailwind utilities) and the
 * false-positive guards — an orderly rich page must pass.
 */

const LONG_TEXT =
  "Spring Lake Cycle has repaired and tuned bikes for the whole lakeshore since 1998. " +
  "Same-day flat fixes, full tune-ups, custom builds and a wall of parts for every kind of rider. " +
  "Bring your bike in any morning and we will tell you straight what it needs and what it does not.";

function page(headExtra: string, bodyAttrs = ""): string {
  return [
    "<!DOCTYPE html>",
    `<html><head><title>Spring Lake Cycle</title>${headExtra}</head><body>`,
    `<main ${bodyAttrs}><h1>Spring Lake Cycle</h1><p>${LONG_TEXT}</p><p>${LONG_TEXT}</p></main>`,
    "</body></html>",
  ].join("\n");
}

function kinds(html: string): string[] {
  return findDesignContractViolations(html).map((v) => v.kind);
}

describe("findDesignContractViolations — orderly pages pass", () => {
  it("passes a page on the 4pt scale with a tight type scale", () => {
    const html = page(`<style>
      .card { border-radius: 12px; box-shadow: 0 2px 8px rgba(0,0,0,0.12); padding: 24px; margin-bottom: 16px; font-size: 16px; font-family: system-ui, sans-serif; }
      h1 { font-size: 36px; font-family: Georgia, serif; }
    </style>`);
    expect(findDesignContractViolations(html)).toEqual([]);
  });

  it("passes a Tailwind page using scale utilities", () => {
    const html = page(
      "",
      'class="p-6 m-4 gap-8 rounded-xl shadow-md text-base font-sans"',
    );
    expect(findDesignContractViolations(html)).toEqual([]);
  });
});

describe("findDesignContractViolations — anarchy is flagged", () => {
  it("flags radius anarchy", () => {
    const html = page(`<style>
      .a { border-radius: 4px; } .b { border-radius: 9px; } .c { border-radius: 14px; } .d { border-radius: 22px; }
    </style>`);
    expect(kinds(html)).toContain("radius-anarchy");
  });

  it("flags shadow anarchy", () => {
    const html = page(`<style>
      .a { box-shadow: 0 1px 2px rgba(0,0,0,0.1); } .b { box-shadow: 0 4px 12px rgba(0,0,0,0.2); }
      .c { box-shadow: 2px 2px 0 #000; } .d { box-shadow: inset 0 0 8px #333; }
    </style>`);
    expect(kinds(html)).toContain("shadow-anarchy");
  });

  it("flags type-scale drift", () => {
    const sizes = [11, 13, 15, 17, 19, 22, 26, 31, 39].map((s, i) => `.s${i} { font-size: ${s}px; }`).join(" ");
    const html = page(`<style>${sizes}</style>`);
    expect(kinds(html)).toContain("type-scale-drift");
  });

  it("flags off-scale spacing when it is a pattern, not a hairline", () => {
    const html = page(`<style>
      .a { margin: 13px; padding: 7px; } .b { margin-top: 22px; gap: 15px; }
    </style>`);
    expect(kinds(html)).toContain("spacing-off-scale");
  });

  it("does not flag one or two off-scale values (tolerance)", () => {
    const html = page(`<style>.a { margin: 13px; padding: 16px; }</style>`);
    expect(kinds(html)).not.toContain("spacing-off-scale");
  });

  it("flags font-family anarchy", () => {
    const html = page(`<style>
      .a { font-family: Arial, sans-serif; } .b { font-family: Georgia, serif; } .c { font-family: 'Comic Sans MS', cursive; }
    </style>`);
    expect(kinds(html)).toContain("font-family-anarchy");
  });

  it("counts Tailwind arbitrary values toward the same rules", () => {
    const html = page(
      "",
      'class="rounded-[4px] shadow-[0_1px_2px_#000] text-[13px] p-[13px] m-[7px] gap-[15px]"',
    );
    const found = kinds(html);
    expect(found).toContain("spacing-off-scale");
  });
});

describe("checkDesignContract — loop-facing evidence rules", () => {
  it("does not apply to fragments or stubs", async () => {
    const result = await checkDesignContract({
      candidatePaths: ["index.html"],
      readFile: async () => ({ content: "<html><body><p>tiny</p></body></html>" }),
    });
    expect(result.applies).toBe(false);
  });

  it("reads back full pages and stamps paths", async () => {
    const html = page(`<style>.a { border-radius: 4px; } .b { border-radius: 9px; } .c { border-radius: 14px; } .d { border-radius: 22px; }</style>`);
    const result = await checkDesignContract({
      candidatePaths: ["index.html"],
      readFile: async () => ({ content: html }),
    });
    expect(result.applies).toBe(true);
    expect(result.violations[0].path).toBe("index.html");
  });
});

describe("design contract prompt + message", () => {
  it("the prompt block states the numbers the judge enforces", () => {
    const block = buildDesignContractPromptBlock("floating-glass");
    expect(block).toContain("multiples of 4px");
    expect(block).toContain("Floating glass bar");
  });

  // FR-072 (supersedes "names the broken rule in plain words"): the
  // customer message pins the PLAIN-LANGUAGE contract — the problem
  // stated as what it means for the page, the write acknowledged as
  // landed, and zero contract internals (no radii counts, no contract
  // clauses, no "try again" for a change already in the customer's
  // files). The judge's raw detail is pinned separately, in the
  // diagnostics channel (judge-failure-copy.test.ts).
  it("the failure message states the problem in plain words, without contract internals", () => {
    const message = designContractFailureMessage([
      {
        path: "index.html",
        kind: "radius-anarchy",
        detail:
          "the page uses 5 different corner radii (2px, 4px, 8px, 12px, 16px) — related elements stop looking related; the contract allows at most 3",
      },
    ]);
    expect(message).toContain("too many different roundings");
    expect(message).toContain("index.html");
    expect(message).toContain("written with your change in it");
    expect(message).toContain("stays in your project exactly as written");
    expect(message).not.toContain("corner radii");
    expect(message).not.toContain("contract allows");
    expect(message).not.toContain("can't confirm");
    expect(message).not.toContain("try again");
  });
});
