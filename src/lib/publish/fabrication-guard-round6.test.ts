import { describe, expect, it } from "vitest";
import { validateNoFabricatedContent } from "./fabrication-guard";

/**
 * PR #1362 Greptile round-6 triage (2026-12-22) — threads
 * PRRT_kwDOSpoYD87H0kVR ("Shared Monday hours get rejected") and
 * PRRT_kwDOSpoYD87H0kVZ ("Tuesday hours get rejected"). Both
 * claims are REAL and both are defects of the round-5 slicing in
 * factTimesByWeekday, which cut a new segment at every weekday
 * mention and harvested the times inside each slice:
 *  - Claim 1: "Open Monday and Wednesday, 9 AM to 5 PM" — "and"
 *    is not a range joiner, so Monday's slice was "Monday and "
 *    (no times) and the shared range landed only in Wednesday's
 *    slice; the correct Monday row was flagged.
 *  - Claim 2: "Open 9 AM – 5 PM on Monday and 10 AM – 2 PM on
 *    Tuesday" — the first slice ran from position 0 to Tuesday's
 *    mention, so Monday was credited with BOTH ranges and
 *    Tuesday's slice held no times; the correct Tuesday row was
 *    flagged.
 * The fix attributes each time item to the weekday GROUP it is
 * grammatically attached to (weekdayGroupsFrom + timedItemsIn):
 * mentions joined only by list/range connectors form one group
 * sharing a trailing range, and a range immediately preceding a
 * group through an "on" attachment belongs to that following
 * group. Round-5's per-day pairing, round-4's noon resolution,
 * and the day-range connector rule are all preserved — the pins
 * below include the round-5 claim facts.
 */

const file = (content: string) => [{ path: "index.html", content }];
const sectionsOf = (r: ReturnType<typeof validateNoFabricatedContent>) =>
  r.violations.map((v) => v.section);
const flagged = (page: string, facts: string) =>
  sectionsOf(
    validateNoFabricatedContent({ files: file(page), providedFacts: facts }),
  ).includes("Opening hours");

const SHARED_FACTS = "Open Monday and Wednesday, 9 AM to 5 PM";
const RANGE_FIRST_FACTS = "Open 9 AM – 5 PM on Monday and 10 AM – 2 PM on Tuesday";

describe("round-6 claim 1 — a range shared by a day list belongs to every listed day", () => {
  it("passes the Monday row (the claim case)", () => {
    expect(flagged(`<p>Monday: 9 AM – 5 PM</p>`, SHARED_FACTS)).toBe(false);
  });

  it("passes the Wednesday row", () => {
    expect(flagged(`<p>Wednesday: 9 AM – 5 PM</p>`, SHARED_FACTS)).toBe(false);
  });

  it("still flags invented hours for a listed day", () => {
    expect(flagged(`<p>Monday: 8 AM – 8 PM</p>`, SHARED_FACTS)).toBe(true);
  });

  it("passes every day of a comma list sharing one range, and no other day", () => {
    const facts = "Monday, Wednesday and Friday, 9 AM to 5 PM";
    expect(flagged(`<p>Monday: 9 AM – 5 PM</p>`, facts)).toBe(false);
    expect(flagged(`<p>Wednesday: 9 AM – 5 PM</p>`, facts)).toBe(false);
    expect(flagged(`<p>Friday: 9 AM – 5 PM</p>`, facts)).toBe(false);
    expect(flagged(`<p>Tuesday: 9 AM – 5 PM</p>`, facts)).toBe(true);
  });

  it("handles a shared range followed by a separately-stated day", () => {
    const facts = "Monday and Wednesday 9 AM – 5 PM, Tuesday 10 AM – 2 PM";
    expect(flagged(`<p>Monday: 9 AM – 5 PM</p>`, facts)).toBe(false);
    expect(flagged(`<p>Wednesday: 9 AM – 5 PM</p>`, facts)).toBe(false);
    expect(flagged(`<p>Tuesday: 10 AM – 2 PM</p>`, facts)).toBe(false);
    expect(flagged(`<p>Tuesday: 9 AM – 5 PM</p>`, facts)).toBe(true);
  });
});

describe("round-6 claim 2 — a range stated before its weekday belongs to that weekday", () => {
  it("passes the Tuesday row (the claim case)", () => {
    expect(flagged(`<p>Tuesday: 10 AM – 2 PM</p>`, RANGE_FIRST_FACTS)).toBe(false);
  });

  it("passes the Monday row", () => {
    expect(flagged(`<p>Monday: 9 AM – 5 PM</p>`, RANGE_FIRST_FACTS)).toBe(false);
  });

  it("still flags a cross-day invention in the range-first order", () => {
    expect(flagged(`<p>Tuesday: 9 AM – 5 PM</p>`, RANGE_FIRST_FACTS)).toBe(true);
    expect(flagged(`<p>Monday: 10 AM – 2 PM</p>`, RANGE_FIRST_FACTS)).toBe(true);
  });

  it("shares a leading range across an 'on' day list", () => {
    const facts = "9 AM – 5 PM on Monday and Wednesday";
    expect(flagged(`<p>Monday: 9 AM – 5 PM</p>`, facts)).toBe(false);
    expect(flagged(`<p>Wednesday: 9 AM – 5 PM</p>`, facts)).toBe(false);
    expect(flagged(`<p>Tuesday: 9 AM – 5 PM</p>`, facts)).toBe(true);
  });

  it("keeps the range-before-a-day-range order working", () => {
    const facts = "9 AM – 5 PM Monday through Friday";
    expect(flagged(`<p>Wednesday: 9 AM – 5 PM</p>`, facts)).toBe(false);
    expect(flagged(`<p>Saturday: 9 AM – 5 PM</p>`, facts)).toBe(true);
  });
});

describe("round-6 preservation pins — earlier rounds' shapes are unchanged", () => {
  it("keeps day-then-range pairs joined by 'and' paired per day (round-5 shape)", () => {
    const facts = "Open Monday 9 AM – 5 PM and Wednesday 10 AM – 2 PM";
    expect(flagged(`<p>Monday: 9 AM – 5 PM</p>`, facts)).toBe(false);
    expect(flagged(`<p>Wednesday: 10 AM – 2 PM</p>`, facts)).toBe(false);
    expect(flagged(`<p>Wednesday: 9 AM – 5 PM</p>`, facts)).toBe(true);
    expect(flagged(`<p>Monday: 10 AM – 2 PM</p>`, facts)).toBe(true);
  });

  it("keeps the round-5 claim flagged (Monday's noon hours under Tuesday's name)", () => {
    const facts = "Monday 12:00–14:00. Tuesday 09:00–11:00.";
    expect(flagged(`<p>Tuesday: 12 PM – 2 PM</p>`, facts)).toBe(true);
    expect(flagged(`<p>Monday: 12 PM – 2 PM</p>`, facts)).toBe(false);
    expect(flagged(`<p>Tuesday: 9 AM – 11 AM</p>`, facts)).toBe(false);
  });

  it("attributes both ranges of a split shift to the same day", () => {
    const facts = "Monday 9 AM – 12 PM and 1 PM – 5 PM";
    expect(flagged(`<p>Monday: 9 AM – 12 PM</p>`, facts)).toBe(false);
    expect(flagged(`<p>Monday: 1 PM – 5 PM</p>`, facts)).toBe(false);
    expect(flagged(`<p>Tuesday: 1 PM – 5 PM</p>`, facts)).toBe(true);
  });
});
