import { describe, expect, it } from "vitest";
import { validateNoFabricatedContent } from "./fabrication-guard";

/**
 * PR #1362 architectural rebuild (2026-12-22) — the four claims
 * of the round-8 re-review, converted from the ship lane's
 * triage probe (triage-1362-round8b: 16 assertions, 7 claim
 * failures on the round-8 code). All four were REAL against the
 * old paired heuristics; all four pass against the shared
 * parser (src/lib/business-hours.ts) because the concepts they
 * exercise — a second collective in one statement, a closure
 * RANGE, a per-day exception, a split shift under a collective —
 * are model inputs now, not rule interactions:
 *  - Claim 1 (H4E19): collectives are day tokens in the same
 *    attribution stream as named days, so "weekends" is claimed
 *    by its own range instead of leaking into the weekday
 *    range's statement span.
 *  - Claim 2 (H4E2D): closure extraction consumes the whole
 *    day-spec run "Closed Monday through Wednesday" governs,
 *    not just the first named day.
 *  - Claim 3 (H4E2I): a day's own named range outranks the
 *    collective it excepts — precedence, not union.
 *  - Claim 4 (H4E2M): a split-shift continuation joins the
 *    claim it continues and inherits its collective provenance.
 * The composer halves live in site-compose-rebuild.test.ts.
 */

const flagged = (page: string, facts: string) =>
  validateNoFabricatedContent({
    files: [{ path: "index.html", content: `<p>${page}</p>` }],
    providedFacts: facts,
  })
    .violations.map((v) => v.section)
    .includes("Opening hours");

describe("rebuild claim 1 — Saturday gets weekday hours (guard)", () => {
  const facts = "Open weekdays 9 AM to 5 PM, weekends 10 AM to 2 PM";
  it("control: Monday weekday row passes", () => {
    expect(flagged("Monday: 9 AM – 5 PM", facts)).toBe(false);
  });
  it("control: Saturday weekend row passes", () => {
    expect(flagged("Saturday: 10 AM – 2 PM", facts)).toBe(false);
  });
  it("Saturday with WEEKDAY hours is flagged", () => {
    expect(flagged("Saturday: 9 AM – 5 PM", facts)).toBe(true);
  });
  it("Sunday with WEEKDAY hours is flagged too", () => {
    expect(flagged("Sunday: 9 AM – 5 PM", facts)).toBe(true);
  });
  it("a weekday with WEEKEND hours is flagged", () => {
    expect(flagged("Wednesday: 10 AM – 2 PM", facts)).toBe(true);
  });
});

describe("rebuild claim 2 — Tuesday closure gets rejected (guard)", () => {
  const facts = "Closed Monday through Wednesday";
  it("Monday: Closed passes", () => {
    expect(flagged("Monday: Closed", facts)).toBe(false);
  });
  it("Tuesday: Closed passes (inside the stated range)", () => {
    expect(flagged("Tuesday: Closed", facts)).toBe(false);
  });
  it("Wednesday: Closed passes", () => {
    expect(flagged("Wednesday: Closed", facts)).toBe(false);
  });
  it("Thursday: Closed is still flagged (outside the range)", () => {
    expect(flagged("Thursday: Closed", facts)).toBe(true);
  });
  it("a range claim for a closed day is flagged", () => {
    expect(flagged("Tuesday: 9 AM – 5 PM", facts)).toBe(true);
  });
});

describe("rebuild claim 3a — daily with a Saturday exception (guard)", () => {
  const facts = "Open daily 9 AM to 5 PM except Saturday 10 AM to 2 PM.";
  it("control: Monday daily row passes", () => {
    expect(flagged("Monday: 9 AM – 5 PM", facts)).toBe(false);
  });
  it("control: Saturday exception row passes", () => {
    expect(flagged("Saturday: 10 AM – 2 PM", facts)).toBe(false);
  });
  it("Saturday with DAILY hours is flagged", () => {
    expect(flagged("Saturday: 9 AM – 5 PM", facts)).toBe(true);
  });
});

describe("rebuild claim 3b — weekends with a Sunday exception (guard)", () => {
  const facts = "Open weekends 10 AM to 2 PM; Sunday 11 AM to 1 PM.";
  it("control: Saturday weekend row passes", () => {
    expect(flagged("Saturday: 10 AM – 2 PM", facts)).toBe(false);
  });
  it("control: Sunday exception row passes", () => {
    expect(flagged("Sunday: 11 AM – 1 PM", facts)).toBe(false);
  });
  it("Sunday with WEEKEND hours is flagged", () => {
    expect(flagged("Sunday: 10 AM – 2 PM", facts)).toBe(true);
  });
});

describe("rebuild preserved semantics — the endpoint-set trace, SUPERSEDED by Fix 1", () => {
  // SUPERSESSION (PR #1362 follow-up, Fix 1, Larry order
  // 2026-12-22): this block originally pinned the endpoint-set
  // trace as a known limitation — a claim traced when BOTH of
  // its times were among the day's stated endpoints, which
  // admitted the "stitched" claim spanning a split shift's
  // break ("9 AM – 5 PM" over 9–1 + 2–5). Larry ordered the
  // recommended tightening: exact normalized ranges, never
  // continuous hours across a closed gap. The test below now
  // asserts the NEW rule — the stitched claim FLAGS — while
  // its two companion assertions (an unstated endpoint flags;
  // the same stitch on an unstated day flags) are unchanged.
  // The full exact-range suite lives in
  // fabrication-guard-exact-range.test.ts.
  it("a stitched claim across a split shift is now flagged (exact-range rule)", () => {
    const facts = "Monday: 9 AM to 1 PM, 2 PM to 5 PM";
    expect(flagged("Monday: 9 AM – 5 PM", facts)).toBe(true);
    // Each exact stated range still passes.
    expect(flagged("Monday: 9 AM – 1 PM", facts)).toBe(false);
    expect(flagged("Monday: 2 PM – 5 PM", facts)).toBe(false);
    // …while a claim using an endpoint the day never stated
    // still flags, and the same stitch on an unstated day flags.
    expect(flagged("Monday: 9 AM – 6 PM", facts)).toBe(true);
    expect(flagged("Tuesday: 9 AM – 5 PM", facts)).toBe(true);
  });
});

describe("rebuild claim 4 — split hours under a collective (guard)", () => {
  const facts = "Open weekdays 9 AM to 1 PM, 2 PM to 5 PM";
  it("control: Monday morning row passes", () => {
    expect(flagged("Monday: 9 AM – 1 PM", facts)).toBe(false);
  });
  it("Monday afternoon row passes", () => {
    expect(flagged("Monday: 2 PM – 5 PM", facts)).toBe(false);
  });
  it("Friday afternoon row passes", () => {
    expect(flagged("Friday: 2 PM – 5 PM", facts)).toBe(false);
  });
  it("Sunday afternoon row is flagged (not a weekday)", () => {
    expect(flagged("Sunday: 2 PM – 5 PM", facts)).toBe(true);
  });
  it("Saturday morning row is flagged (not a weekday)", () => {
    expect(flagged("Saturday: 9 AM – 1 PM", facts)).toBe(true);
  });
});
