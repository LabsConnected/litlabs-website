import { describe, expect, it } from "vitest";
import { validateNoFabricatedContent } from "./fabrication-guard";

/**
 * PR #1362 follow-up, Fix 1 (Larry order, 2026-12-22): exact
 * normalized ranges for split shifts. The guard's class-11
 * trace used to be an endpoint-set test — a claim traced when
 * BOTH of its times were among the day's stated endpoints —
 * so over a split shift (9 AM–1 PM and 2 PM–5 PM) a page
 * claiming continuous "9 AM – 5 PM" traced, even though the
 * business is closed 1–2 and never stated those continuous
 * hours. Now a claimed range traces only when it exactly
 * matches one normalized range in that day's schedule from
 * the shared parser (same open, same close, from one stated
 * range) — the rule the composer has always applied to plan
 * rows (hoursRowTracesToBrief's open-close keys). Every other
 * class-11 behaviour is unchanged.
 */

const flagged = (page: string, facts: string) =>
  validateNoFabricatedContent({
    files: [{ path: "index.html", content: `<p>${page}</p>` }],
    providedFacts: facts,
  })
    .violations.map((v) => v.section)
    .includes("Opening hours");

describe("fix 1 — a continuous claim across a split shift's closed gap", () => {
  const facts = "Monday: 9 AM to 1 PM, 2 PM to 5 PM";
  it("the stitched claim '9 AM – 5 PM' is now FLAGGED", () => {
    expect(flagged("Monday: 9 AM – 5 PM", facts)).toBe(true);
  });
  it("each exact stated range still passes", () => {
    expect(flagged("Monday: 9 AM – 1 PM", facts)).toBe(false);
    expect(flagged("Monday: 2 PM – 5 PM", facts)).toBe(false);
  });
  it("a claim inside the closed gap is flagged", () => {
    expect(flagged("Monday: 1 PM – 2 PM", facts)).toBe(true);
  });
  it("a claim using an endpoint the day never stated still flags", () => {
    expect(flagged("Monday: 9 AM – 6 PM", facts)).toBe(true);
  });
  it("the same stitch on an unstated day still flags", () => {
    expect(flagged("Tuesday: 9 AM – 5 PM", facts)).toBe(true);
  });
});

describe("fix 1 — single-range days are unchanged", () => {
  const facts = "Monday: 9 AM to 5 PM";
  it("the exact stated range passes", () => {
    expect(flagged("Monday: 9 AM – 5 PM", facts)).toBe(false);
  });
  it("a wider claim over the same endpoints' day still flags", () => {
    expect(flagged("Monday: 8 AM – 5 PM", facts)).toBe(true);
    expect(flagged("Monday: 9 AM – 6 PM", facts)).toBe(true);
  });
});

describe("fix 1 — a day that genuinely states the continuous range still passes it", () => {
  // Monday is a split shift; Tuesday states the continuous
  // range outright. The continuous claim must pass for Tuesday
  // (its schedule holds that very range) while still flagging
  // for Monday (whose schedule holds only the two halves).
  const facts = "Monday: 9 AM to 1 PM, 2 PM to 5 PM. Tuesday: 9 AM to 5 PM.";
  it("Tuesday: 9 AM – 5 PM passes — Tuesday stated it whole", () => {
    expect(flagged("Tuesday: 9 AM – 5 PM", facts)).toBe(false);
  });
  it("Monday: 9 AM – 5 PM is flagged — Monday never stated it whole", () => {
    expect(flagged("Monday: 9 AM – 5 PM", facts)).toBe(true);
  });
});

describe("fix 1 — split shift under a collective", () => {
  const facts = "Open weekdays 9 AM to 1 PM, 2 PM to 5 PM";
  it("a weekday's stitched claim is flagged", () => {
    expect(flagged("Wednesday: 9 AM – 5 PM", facts)).toBe(true);
  });
  it("a weekday's exact ranges pass", () => {
    expect(flagged("Wednesday: 9 AM – 1 PM", facts)).toBe(false);
    expect(flagged("Wednesday: 2 PM – 5 PM", facts)).toBe(false);
  });
  it("a weekend day's exact-looking range is still flagged (not a weekday)", () => {
    expect(flagged("Saturday: 2 PM – 5 PM", facts)).toBe(true);
  });
});

describe("fix 1 — a multi-day claim needs the exact range on every named day", () => {
  const facts = "Open Monday to Friday, 9 AM to 5 PM";
  it("the stated range over the stated day range passes", () => {
    expect(flagged("Monday – Friday: 9 AM – 5 PM", facts)).toBe(false);
  });
  it("extending the claim to an unstated day flags", () => {
    expect(flagged("Monday – Saturday: 9 AM – 5 PM", facts)).toBe(true);
  });
});
