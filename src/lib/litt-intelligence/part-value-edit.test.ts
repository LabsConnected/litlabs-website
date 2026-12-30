// @vitest-environment node
import { describe, it, expect, vi } from "vitest";

vi.mock("./llm-tool-calling", async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  callLLMWithTools: vi.fn(),
}));
vi.mock("@/lib/action-runtime/tool-runtime", async (original) => ({
  ...(await original() as Record<string, unknown>),
  recordActionToolStarted: vi.fn(async () => ({})),
  recordActionToolCompleted: vi.fn(async () => ({})),
  recordActionToolFailed: vi.fn(async () => ({})),
  markActionToolRunPersistenceDegraded: vi.fn(async () => undefined),
}));

import { isMakeTurnPartValueEdit } from "./edit-intent";
import { deterministicComposeResponse } from "./llm-tool-calling";
import { enrichPlacementScopeForRequest, isTextOnlyEditRequest } from "./agent-loop-v2";

/**
 * P0-4 (2026-12-22): a one-line style edit phrased make/turn +
 * page part + colour/value — "make the header blue", "turn the
 * hero green" — fell through every edit classifier in
 * agent-loop-v2 (the verb list has no "make"; the make-part
 * pattern demands a comparative adjective, and "blue" is not
 * one), while the deterministic compose precompute's build gate
 * matched the bare word "make". The result was the canned
 * "Here is the plan — tap Continue and I will build it." card
 * carrying a full generic site.compose plan with
 * allowOverwrite: true — a whole-page rebuild offered in answer
 * to a colour change. These tests pin the family as an edit at
 * all three layers: the shared shape predicate, the loop's
 * edit/text-only classifiers, and the precompute gate itself.
 */

const composeTools = [{ id: "site.compose", name: "Compose Site", description: "x", parameters: {} }] as never[];

describe("P0-4 — isMakeTurnPartValueEdit (shared shape predicate)", () => {
  it("matches the brief's exact example and its family", () => {
    expect(isMakeTurnPartValueEdit("make the header blue")).toBe(true);
    expect(isMakeTurnPartValueEdit("turn the hero green")).toBe(true);
    expect(isMakeTurnPartValueEdit("make the background dark")).toBe(true);
    expect(isMakeTurnPartValueEdit("turn the menu navy")).toBe(true);
    expect(isMakeTurnPartValueEdit("make the footer black")).toBe(true);
    expect(isMakeTurnPartValueEdit("make the banner a deep red")).toBe(true);
    expect(isMakeTurnPartValueEdit("turn the button gold")).toBe(true);
    expect(isMakeTurnPartValueEdit("Make the header blue.")).toBe(true);
  });

  it("does not match genuine build requests (make + site noun is a build)", () => {
    expect(isMakeTurnPartValueEdit("make a website for my dog grooming business")).toBe(false);
    expect(isMakeTurnPartValueEdit("make me a landing page")).toBe(false);
    expect(isMakeTurnPartValueEdit("build a homepage")).toBe(false);
    expect(isMakeTurnPartValueEdit("rebuild the site")).toBe(false);
    // The long-standing deterministic-compose control brief: the
    // colour word precedes the only page part and no value follows
    // a part — a build brief, not an edit.
    expect(
      isMakeTurnPartValueEdit(
        "Make a website for a dog grooming business in Spring Lake, Michigan, blue, with services, prices and a booking button.",
      ),
    ).toBe(false);
    // The Run-13 standard brief: "section" appears, but no part is
    // followed by a value after a make/turn verb.
    expect(
      isMakeTurnPartValueEdit(
        "Build a website for my dog grooming business in Spring Lake, Michigan. We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths. Make it warm and professional with photos of happy groomed dogs, a services section, a gallery, and a booking form.",
      ),
    ).toBe(false);
    expect(isMakeTurnPartValueEdit("hello there")).toBe(false);
  });
});

describe("P0-4 — loop classifiers treat the family as a text-only edit", () => {
  it("isTextOnlyEditRequest is true for the family", () => {
    expect(isTextOnlyEditRequest("make the header blue")).toBe(true);
    expect(isTextOnlyEditRequest("turn the hero green")).toBe(true);
  });

  it("placement scope resolves authored (targeted), fresh or existing", () => {
    expect(enrichPlacementScopeForRequest("make the header blue")).toBe("authored");
    expect(enrichPlacementScopeForRequest("make the header blue", { projectState: "fresh" })).toBe("authored");
    expect(enrichPlacementScopeForRequest("make the header blue", { projectState: "existing" })).toBe("authored");
  });

  it("build controls stay out of the text-only edit class", () => {
    expect(isTextOnlyEditRequest("make a website for my dog grooming business")).toBe(false);
    expect(isTextOnlyEditRequest("make me a landing page")).toBe(false);
    expect(isTextOnlyEditRequest("build a homepage")).toBe(false);
    expect(isTextOnlyEditRequest("rebuild the site")).toBe(false);
  });

  it("contrast cases caught before the fix stay caught", () => {
    expect(isTextOnlyEditRequest("change the header blue")).toBe(true);
    expect(isTextOnlyEditRequest("make the headline bigger")).toBe(true);
  });
});

describe("P0-4 — deterministic compose precompute never fires for the family", () => {
  it("returns null for the brief's exact example and its family", () => {
    expect(
      deterministicComposeResponse([{ role: "user", content: "make the header blue" }] as never[], composeTools),
    ).toBeNull();
    expect(
      deterministicComposeResponse([{ role: "user", content: "turn the hero green" }] as never[], composeTools),
    ).toBeNull();
  });

  it("fresh project: the canned plan cannot fire — the gate has no project-state input", () => {
    // deterministicComposeResponse reads only the messages and the
    // offered tools, so this null is the fresh-project behaviour
    // too: no build-plan card, no site.compose call, no
    // allowOverwrite — the turn runs as a text-only edit in the
    // execution lane (see the classifier pins above).
    const res = deterministicComposeResponse(
      [{ role: "user", content: "make the header blue" }] as never[],
      composeTools,
    );
    expect(res).toBeNull();
  });

  it("build controls still precompute exactly as before", () => {
    const briefRes = deterministicComposeResponse(
      [{ role: "user", content: "Make a website for a dog grooming business in Spring Lake, Michigan, blue, with services, prices and a booking button." }] as never[],
      composeTools,
    );
    expect(briefRes).not.toBeNull();
    expect(briefRes?.toolCalls?.[0]?.toolId).toBe("site.compose");
    expect(
      deterministicComposeResponse([{ role: "user", content: "make a website for my dog grooming business" }] as never[], composeTools),
    ).not.toBeNull();
    expect(
      deterministicComposeResponse([{ role: "user", content: "build a homepage for my bakery" }] as never[], composeTools),
    ).not.toBeNull();
  });

  it("styled explicit builds keep the compose fallback", () => {
    expect(isMakeTurnPartValueEdit("Make a website with a header in blue")).toBe(false);
    expect(isMakeTurnPartValueEdit("Build a website for my bakery. Make the header blue.")).toBe(false);
    expect(
      deterministicComposeResponse([{ role: "user", content: "Make a website with a header in blue" }] as never[], composeTools),
    ).not.toBeNull();
    expect(
      deterministicComposeResponse([{ role: "user", content: "Build a website for my bakery. Make the header blue." }] as never[], composeTools),
    ).not.toBeNull();
    // Edit naming the site as context stays an edit.
    expect(isMakeTurnPartValueEdit("make the header blue on my website")).toBe(true);
  });

  it("site-as-context and negated rebuilds stay edits, never rebuild offers", () => {
    expect(isMakeTurnPartValueEdit("Make the homepage header blue")).toBe(true);
    expect(isMakeTurnPartValueEdit("Don\u2019t rebuild the site. Make the header blue.")).toBe(true);
    expect(isMakeTurnPartValueEdit("Do not rebuild the site, just make the header blue")).toBe(true);
    expect(
      deterministicComposeResponse(
        [{ role: "user", content: "Make the homepage header blue" }] as never[],
        composeTools,
      ),
    ).toBeNull();
    expect(
      deterministicComposeResponse(
        [{ role: "user", content: "Don\u2019t rebuild the site. Make the header blue." }] as never[],
        composeTools,
      ),
    ).toBeNull();
  });

  it("a style edit that also asks to generate an image is not text-only", () => {
    expect(
      isTextOnlyEditRequest("Make the header blue and generate a photo of a dog for the hero"),
    ).toBe(false);
    expect(isTextOnlyEditRequest("Make the header blue")).toBe(true);
  });
});
