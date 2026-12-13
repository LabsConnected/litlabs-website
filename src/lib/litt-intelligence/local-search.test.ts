import { describe, expect, it } from "vitest";
import { detectExplicitWebSearchIntent, detectToolIntent } from "./tool-executor";

describe("local places force web search (never invent locations)", () => {
  for (const q of [
    "nearest dog groomer",
    "dog groomer near me",
    "where is a hardware store in Spring Lake",
    "restaurants near Grand Haven",
    "places in Muskegon to eat",
    "what is open now near me",
  ]) {
    it(q, () => {
      expect(detectExplicitWebSearchIntent(q)).toBe(true);
      expect(detectToolIntent(q)?.tool).toBe("web_search");
    });
  }
});
