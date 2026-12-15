import { describe, expect, it } from "vitest";
import {
  detectIncompleteAsk,
  detectIncompleteSearchAsk,
  incompleteSearchClarification,
} from "./search-intent";

describe("search intent clarification (Larry 2026-12-13)", () => {
  it("incomplete nearest ask clarifies, never denies", () => {
    expect(detectIncompleteSearchAsk("can you search up the nearest")).toBe(true);
    expect(incompleteSearchClarification("can you search up the nearest")).toContain("nearest what?");
  });
  it("complete nearest ask is not incomplete", () => {
    expect(detectIncompleteSearchAsk("search up the nearest dog groomer")).toBe(false);
    expect(detectIncompleteSearchAsk("can you search for plumbers near Spring Lake")).toBe(false);
  });
  it("bare search verbs clarify", () => {
    expect(detectIncompleteSearchAsk("search")).toBe(true);
    expect(detectIncompleteSearchAsk("look it up")).toBe(true);
    expect(incompleteSearchClarification("search")).toContain("what are you looking for?");
  });
  it("non-search chat is untouched", () => {
    expect(detectIncompleteSearchAsk("make the hero blue")).toBe(false);
    expect(detectIncompleteAsk("make it")).toBe(true);
    expect(detectIncompleteAsk("make a dog grooming site")).toBe(false);
  });
});
