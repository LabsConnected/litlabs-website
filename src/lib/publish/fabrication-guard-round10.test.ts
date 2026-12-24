import { describe, expect, it } from "vitest";
import { validateNoFabricatedContent } from "./fabrication-guard";

/**
 * PR #1362 round 10 (2026-12-23) — guard halves of the four
 * claims Greptile opened against the architectural rebuild
 * (triage-1362-round10, all REAL by executed probe). The parser
 * halves live in business-hours-round10.test.ts; the composer
 * halves in site-compose-round10.test.ts. Same mechanism story:
 * closure/exception extraction must respect clause attachment,
 * and range-implied days must not masquerade as named
 * statements immune to subtraction.
 */

const flagged = (page: string, facts: string) =>
  validateNoFabricatedContent({
    files: [{ path: "index.html", content: `<p>${page}</p>` }],
    providedFacts: facts,
  })
    .violations.map((v) => v.section)
    .includes("Opening hours");

describe("round-10 claim 1 — '; closed on Sunday' must not erase the weekdays (guard)", () => {
  const facts = "Open 9 AM to 5 PM on weekdays; closed on Sunday.";
  it("the correct Monday row passes", () => {
    expect(flagged("Monday: 9 AM – 5 PM", facts)).toBe(false);
  });
  it("the correct Friday row passes", () => {
    expect(flagged("Friday: 9 AM – 5 PM", facts)).toBe(false);
  });
  it("'Sunday: Closed' passes", () => {
    expect(flagged("Sunday: Closed", facts)).toBe(false);
  });
  it("'Sunday: 9 AM – 5 PM' is flagged (Sunday is closed)", () => {
    expect(flagged("Sunday: 9 AM – 5 PM", facts)).toBe(true);
  });
  it("'Monday: Closed' is flagged (Monday is not closed)", () => {
    expect(flagged("Monday: Closed", facts)).toBe(true);
  });
});

describe("round-10 claim 2 — the split continuation belongs to the weekdays (guard)", () => {
  const facts = "Open 9 AM to 1 PM on weekdays, and again 2 PM to 5 PM.";
  it("the correct Monday morning row passes", () => {
    expect(flagged("Monday: 9 AM – 1 PM", facts)).toBe(false);
  });
  it("the correct Monday afternoon row passes", () => {
    expect(flagged("Monday: 2 PM – 5 PM", facts)).toBe(false);
  });
  it("a Saturday afternoon row is flagged (no spill into the weekend)", () => {
    expect(flagged("Saturday: 2 PM – 5 PM", facts)).toBe(true);
  });
});

describe("round-10 claim 3 — the weekend exception's own hours stand (guard)", () => {
  const facts = "Open daily 9 AM to 5 PM except weekends: 10 AM to 2 PM.";
  it("the correct Saturday exception row passes", () => {
    expect(flagged("Saturday: 10 AM – 2 PM", facts)).toBe(false);
  });
  it("the correct Sunday exception row passes", () => {
    expect(flagged("Sunday: 10 AM – 2 PM", facts)).toBe(false);
  });
  it("a Saturday row with the DAILY hours is flagged", () => {
    expect(flagged("Saturday: 9 AM – 5 PM", facts)).toBe(true);
  });
  it("control: the correct Monday daily row passes", () => {
    expect(flagged("Monday: 9 AM – 5 PM", facts)).toBe(false);
  });
});

describe("round-10 claim 4a — 'Closed Wednesday' subtracts a range-implied day (guard)", () => {
  const facts = "Open Monday to Saturday 9 AM to 5 PM. Closed Wednesday.";
  it("'Wednesday: 9 AM – 5 PM' is flagged (Wednesday is closed)", () => {
    expect(flagged("Wednesday: 9 AM – 5 PM", facts)).toBe(true);
  });
  it("'Wednesday: Closed' passes", () => {
    expect(flagged("Wednesday: Closed", facts)).toBe(false);
  });
  it("control: the Monday endpoint row passes", () => {
    expect(flagged("Monday: 9 AM – 5 PM", facts)).toBe(false);
  });
  it("control: a range-implied Thursday row passes (not closed, hours stand)", () => {
    expect(flagged("Thursday: 9 AM – 5 PM", facts)).toBe(false);
  });
});

describe("round-10 claim 4b — an exception replaces range-implied hours (guard)", () => {
  const facts = "Open Monday through Friday 9 AM to 5 PM, except Wednesday 10 AM to 2 PM";
  it("the correct Wednesday exception row passes", () => {
    expect(flagged("Wednesday: 10 AM – 2 PM", facts)).toBe(false);
  });
  it("'Wednesday: 9 AM – 5 PM' is flagged (replaced, not added)", () => {
    expect(flagged("Wednesday: 9 AM – 5 PM", facts)).toBe(true);
  });
  it("control: the Thursday range row passes", () => {
    expect(flagged("Thursday: 9 AM – 5 PM", facts)).toBe(false);
  });
});

describe("round-10 claim 4c — 'daily except Sunday 9–5' gives Sunday nothing (guard)", () => {
  const facts = "Open daily except Sunday 9 AM to 5 PM";
  it("'Sunday: 9 AM – 5 PM' is flagged (Sunday is excepted)", () => {
    expect(flagged("Sunday: 9 AM – 5 PM", facts)).toBe(true);
  });
  it("control: the Monday daily row passes", () => {
    expect(flagged("Monday: 9 AM – 5 PM", facts)).toBe(false);
  });
  it("control: the Saturday daily row passes", () => {
    expect(flagged("Saturday: 9 AM – 5 PM", facts)).toBe(false);
  });
});
