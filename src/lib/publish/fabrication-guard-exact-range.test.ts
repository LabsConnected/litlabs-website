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

/**
 * PR #1362 round 14 (Larry order, 2026-12-23): coverage. Rules,
 * stated before the fix:
 *  R1 EVERY hours claim on the page is checked, not the first
 *     matched one — a tracing claim never shields a later (or
 *     earlier) invented one, in either order, however many there
 *     are. A claim is the whole statement: its full day list or
 *     day range, and every stitched continuation range attached
 *     to it ("9 AM – 1 PM, 2 PM – 5 PM" is one claim with two
 *     ranges, each of which must trace exactly).
 *  R2 The same every-claim rule holds for the guard's other
 *     traceable claim classes (sibling audit, in
 *     fabrication-guard.test.ts): a traceable first rating /
 *     review count / years claim / testimonial, or a
 *     fictional-safe first phone, never shields a fabricated
 *     second one.
 */
describe("round 14 claim 1 — a false closure beside a tracing row (guard)", () => {
  const facts = "Monday 9 AM to 5 PM. Tuesday 10 AM to 2 PM.";
  it("flags 'Monday: 09:00–17:00 Tuesday: Closed' — Tuesday is open in the facts", () => {
    expect(flagged("Monday: 09:00–17:00 Tuesday: Closed", facts)).toBe(true);
  });
  it("flags it in the other order too", () => {
    expect(flagged("Tuesday: Closed Monday: 09:00–17:00", facts)).toBe(true);
  });
  it("controls: the false closure alone flags, the tracing row alone passes", () => {
    expect(flagged("Tuesday: Closed", facts)).toBe(true);
    expect(flagged("Monday: 09:00–17:00", facts)).toBe(false);
  });
  it("two tracing rows and one false closure among them still flags", () => {
    expect(
      flagged("Monday: 9 AM – 5 PM Tuesday: 10 AM – 2 PM Wednesday: Closed", facts),
    ).toBe(true);
  });
  it("a fully tracing multi-row page passes", () => {
    expect(flagged("Monday: 9 AM – 5 PM Tuesday: 10 AM – 2 PM", facts)).toBe(false);
  });
  it("a false range beside a tracing closure flags (closed-first order)", () => {
    const closedFacts = "Monday 9 AM to 5 PM. Closed on Sundays.";
    expect(flagged("Closed on Sundays Monday: 8 AM – 8 PM", closedFacts)).toBe(true);
    expect(flagged("Monday: 8 AM – 8 PM Closed on Sundays", closedFacts)).toBe(true);
    expect(flagged("Closed on Sundays Monday: 9 AM – 5 PM", closedFacts)).toBe(false);
  });
});

describe("round 14 claim 2 — stitched ranges on the rendered page (guard)", () => {
  const facts = "Monday 9 AM to 1 PM";
  it("flags 'Monday: 9 AM – 1 PM, 2 PM – 5 PM' — the afternoon was never stated", () => {
    expect(flagged("Monday: 9 AM – 1 PM, 2 PM – 5 PM", facts)).toBe(true);
  });
  it("flags an unsupported range first, middle, or last", () => {
    expect(flagged("Monday: 2 PM – 5 PM, 9 AM – 1 PM", facts)).toBe(true);
    const splitFacts = "Monday: 9 AM to 1 PM, 2 PM to 5 PM";
    expect(flagged("Monday: 9 AM – 1 PM, 6 PM – 8 PM, 2 PM – 5 PM", splitFacts)).toBe(true);
    expect(flagged("Monday: 9 AM – 1 PM, 2 PM – 5 PM, 6 PM – 8 PM", splitFacts)).toBe(true);
  });
  it("a fully supported split-shift row passes (preserved behaviour)", () => {
    const splitFacts = "Monday: 9 AM to 1 PM, 2 PM to 5 PM";
    expect(flagged("Monday: 9 AM – 1 PM, 2 PM – 5 PM", splitFacts)).toBe(false);
    expect(flagged("Monday: 9 AM – 1 PM and 2 PM – 5 PM", splitFacts)).toBe(false);
  });
});

describe("round 14 — day lists and day ranges are one claim, every day checked", () => {
  it("a day list extending to an unstated day flags", () => {
    const facts = "Monday 9 AM to 5 PM. Tuesday 9 AM to 5 PM.";
    expect(flagged("Monday, Tuesday: 9 AM – 5 PM", facts)).toBe(false);
    expect(flagged("Monday, Tuesday, Wednesday: 9 AM – 5 PM", facts)).toBe(true);
    expect(flagged("Monday and Wednesday: 9 AM – 5 PM", facts)).toBe(true);
  });
  it("a 'Monday to Friday' claim needs the range on every day in it", () => {
    const facts = "Open Monday to Friday, 9 AM to 5 PM";
    expect(flagged("Monday to Friday: 9 AM – 5 PM", facts)).toBe(false);
    expect(flagged("Monday to Saturday: 9 AM – 5 PM", facts)).toBe(true);
  });
  it("a closure list flags when any listed day is open in the facts", () => {
    const facts = "Monday 9 AM to 5 PM. Closed on Sundays.";
    expect(flagged("Closed on Saturday, Sunday", facts)).toBe(true);
    expect(flagged("Saturday, Sunday: Closed", facts)).toBe(true);
    expect(flagged("Saturday – Sunday: Closed", facts)).toBe(true);
  });
  it("an 'open daily' claim carries its times: invented daily hours flag", () => {
    const facts = "Open daily 9 AM to 5 PM";
    expect(flagged("Open daily 9 AM – 5 PM", facts)).toBe(false);
    expect(flagged("Open daily 8 AM – 8 PM", facts)).toBe(true);
  });
});

describe("round 14 — a mixed closed-plus-times claim checks both halves", () => {
  it("flags invented times beside a tracing closure", () => {
    const facts = "Closed on Mondays. Tuesday 9 AM to 5 PM.";
    expect(flagged("Monday: Closed, 9 AM – 5 PM", facts)).toBe(true);
    expect(flagged("Monday: 9 AM – 5 PM, Closed", facts)).toBe(true);
  });
  it("flags a false closure beside tracing times", () => {
    const facts = "Monday 9 AM to 5 PM.";
    expect(flagged("Monday: Closed, 9 AM – 5 PM", facts)).toBe(true);
    expect(flagged("Monday: 9 AM – 5 PM, Closed", facts)).toBe(true);
  });
});

/**
 * PR #1362 round 15 (Larry order, 2026-12-23): statement
 * boundaries. The round-14 mixed-claim grammar let a claim
 * absorb the NEXT statement across a collapsed paragraph
 * break: "Monday: 9 AM – 5 PM" + "Closed on Sundays" merged
 * into one mixed claim and valid owner-stated hours were
 * flagged as invented (settlement substituted them, leaving
 * "on Sundays"). Rules, stated before the fix:
 *  R1 A claim never crosses a statement boundary. A trailing
 *     "closed" binds to the range claim before it only when
 *     it closes THAT statement — when a day, a day list, or
 *     a collective ("on Sundays", "Sundays", "on weekends",
 *     "for lunch") follows it, the closure is its own
 *     statement and is checked as its own claim.
 *  R2 The same boundary holds at every door of the claim
 *     grammar: a day-first closure row ("Sunday: Closed")
 *     never bridges into the next row's day label, and a
 *     closed-day list never absorbs a following row
 *     ("Closed on Sunday, Monday: 9 AM – 5 PM" is Sunday
 *     closed plus a Monday row, each checked on its own).
 *  R3 A genuine same-statement mixed claim ("Monday: 9 AM –
 *     5 PM, Closed") still checks BOTH halves — flagged when
 *     either half is untraceable, passing when both trace.
 *     Boundary discipline splits statements; it never drops
 *     one: every statement on the page is still checked
 *     (round 14 coverage stands).
 */

const flaggedHtml = (html: string, facts: string) =>
  validateNoFabricatedContent({
    files: [{ path: "index.html", content: html }],
    providedFacts: facts,
  })
    .violations.map((v) => v.section)
    .includes("Opening hours");

describe("round 15 — a closure statement after a range row is its own claim", () => {
  const facts = "Monday 9 AM to 5 PM. Closed on Sundays.";
  it("the claim itself: valid hours plus a stated closure pass (paragraphs)", () => {
    expect(
      flaggedHtml("<p>Monday: 9 AM – 5 PM</p><p>Closed on Sundays</p>", facts),
    ).toBe(false);
  });
  it("controls: each statement alone passes; the reverse order passes", () => {
    expect(flaggedHtml("<p>Monday: 9 AM – 5 PM</p>", facts)).toBe(false);
    expect(flaggedHtml("<p>Closed on Sundays</p>", facts)).toBe(false);
    expect(
      flaggedHtml("<p>Closed on Sundays</p><p>Monday: 9 AM – 5 PM</p>", facts),
    ).toBe(false);
  });
  it("list and table-cell projections pass the same way", () => {
    expect(
      flaggedHtml(
        "<ul><li>Monday: 9 AM – 5 PM</li><li>Closed on Sundays</li></ul>",
        facts,
      ),
    ).toBe(false);
    expect(
      flaggedHtml(
        "<table><tr><td>Monday</td><td>9 AM – 5 PM</td></tr>" +
          "<tr><td>Sunday</td><td>Closed</td></tr></table>",
        facts,
      ),
    ).toBe(false);
  });
  it("multiple rows, then the closure: still two kinds of statement, all pass", () => {
    const multi = "Monday 9 AM to 5 PM. Tuesday 10 AM to 2 PM. Closed on Sundays.";
    expect(
      flaggedHtml(
        "<p>Monday: 9 AM – 5 PM</p><p>Tuesday: 10 AM – 2 PM</p><p>Closed on Sundays</p>",
        multi,
      ),
    ).toBe(false);
  });
  it("closure with a day list or day range after a row passes when stated", () => {
    const weekend = "Monday 9 AM to 5 PM. Closed on Saturday, Sunday.";
    expect(
      flaggedHtml("<p>Monday: 9 AM – 5 PM</p><p>Closed on Saturday, Sunday</p>", weekend),
    ).toBe(false);
    expect(
      flaggedHtml(
        "<p>Monday: 9 AM – 5 PM</p><p>Closed on Saturday and Sunday</p>",
        weekend,
      ),
    ).toBe(false);
    expect(
      flaggedHtml("<p>Monday: 9 AM – 5 PM</p><p>Closed Saturday – Sunday</p>", weekend),
    ).toBe(false);
  });
  it("no-'on' and comma-joined closure statements pass when stated", () => {
    expect(flagged("Monday: 9 AM – 5 PM Closed Sundays", facts)).toBe(false);
    expect(flagged("Monday: 9 AM – 5 PM, Closed on Sundays", facts)).toBe(false);
  });
  it("a collective closure statement does not merge into the row before it", () => {
    expect(
      flaggedHtml("<p>Monday: 9 AM – 5 PM</p><p>Closed on weekends</p>", "Monday 9 AM to 5 PM."),
    ).toBe(false);
  });
  it("split-shift and day-list rows keep their boundary before a closure", () => {
    expect(
      flaggedHtml(
        "<p>Monday: 9 AM – 1 PM, 2 PM – 5 PM</p><p>Closed on Sundays</p>",
        "Monday: 9 AM to 1 PM, 2 PM to 5 PM. Closed on Sundays.",
      ),
    ).toBe(false);
    expect(
      flaggedHtml(
        "<p>Monday, Tuesday: 9 AM – 5 PM</p><p>Closed on Sundays</p>",
        "Monday 9 AM to 5 PM. Tuesday 9 AM to 5 PM. Closed on Sundays.",
      ),
    ).toBe(false);
  });
});

describe("round 15 — splitting statements never drops one (coverage stands)", () => {
  it("a FALSE closure after a tracing row still flags", () => {
    const facts = "Monday 9 AM to 5 PM. Tuesday 10 AM to 2 PM.";
    expect(
      flaggedHtml("<p>Monday: 9 AM – 5 PM</p><p>Closed on Tuesdays</p>", facts),
    ).toBe(true);
  });
  it("invented times before a tracing closure still flag", () => {
    const facts = "Monday 9 AM to 5 PM. Closed on Sundays.";
    expect(
      flaggedHtml("<p>Monday: 8 AM – 8 PM</p><p>Closed on Sundays</p>", facts),
    ).toBe(true);
  });
  it("a false closure in a list after rows still flags", () => {
    const facts = "Monday 9 AM to 5 PM. Closed on Sundays.";
    expect(
      flaggedHtml(
        "<p>Monday: 9 AM – 5 PM</p><p>Closed on Saturday, Sunday</p>",
        facts,
      ),
    ).toBe(true);
  });
});

describe("round 15 — genuine same-statement mixed claims check both halves", () => {
  it("flagged when the closure half is untraceable (comma and bare forms)", () => {
    const facts = "Monday 9 AM to 5 PM.";
    expect(flagged("Monday: 9 AM – 5 PM, Closed", facts)).toBe(true);
    expect(flagged("Monday: 9 AM – 5 PM Closed", facts)).toBe(true);
  });
  it("flagged when the times half is untraceable beside a tracing closure", () => {
    const facts = "Closed on Mondays. Tuesday 9 AM to 5 PM.";
    expect(flagged("Monday: Closed, 9 AM – 5 PM", facts)).toBe(true);
    expect(flagged("Monday: 9 AM – 5 PM, Closed", facts)).toBe(true);
  });
  it("passing when both halves trace to the facts as stated", () => {
    // The owner stated the mixed row verbatim (provenance), and
    // the schedule form: facts state both the range and the
    // closure for the day.
    expect(flagged("Monday: 9 AM – 5 PM, Closed", "Monday: 9 AM – 5 PM, Closed")).toBe(false);
    expect(
      flagged("Monday: 9 AM – 5 PM, Closed", "Monday 9 AM to 5 PM. Closed on Mondays."),
    ).toBe(false);
  });
});

describe("round 15 — sibling doors: no claim bridges into the next row", () => {
  const facts = "Monday 9 AM to 5 PM. Closed on Sundays.";
  it("a day-first closure row does not bridge into the next row's label", () => {
    expect(
      flaggedHtml("<p>Sunday: Closed</p><p>Monday: 9 AM – 5 PM</p>", facts),
    ).toBe(false);
    expect(
      flaggedHtml(
        "<ul><li>Saturday: Closed</li><li>Sunday: Closed</li><li>Monday: 9 AM – 5 PM</li></ul>",
        "Monday 9 AM to 5 PM. Closed on Saturday, Sunday.",
      ),
    ).toBe(false);
  });
  it("a closed-day list does not absorb the row after it", () => {
    expect(flagged("Closed on Sunday, Monday: 9 AM – 5 PM", facts)).toBe(false);
    expect(flagged("Closed on Sunday and Monday: 9 AM – 5 PM", facts)).toBe(false);
  });
  it("but a genuine closure list still checks every listed day", () => {
    expect(flagged("Closed on Saturday, Sunday", facts)).toBe(true);
    expect(flagged("Closed on Saturday and Sunday", facts)).toBe(true);
    expect(flagged("Closed on Sunday, Monday: Closed", facts)).toBe(true);
  });
  it("an invented closure bridged shape still flags on its own claim", () => {
    // Sunday is open in these facts; the day-first row is the
    // false statement and must flag even beside a tracing row.
    const openSunday = "Monday 9 AM to 5 PM. Sunday 10 AM to 2 PM.";
    expect(
      flaggedHtml("<p>Sunday: Closed</p><p>Monday: 9 AM – 5 PM</p>", openSunday),
    ).toBe(true);
  });
});
