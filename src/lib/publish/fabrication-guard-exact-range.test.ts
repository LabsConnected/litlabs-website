import { describe, expect, it } from "vitest";
import { parseBusinessHours } from "../business-hours";
import { hoursClaimsInText, validateNoFabricatedContent } from "./fabrication-guard";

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

/**
 * PR #1362 round 16 (Larry order, 2026-12-23): quantifier
 * closures and boundaries binding both ways. Rules, stated
 * before the fix:
 *  R1 A quantifier closure is a closure claim like the bare
 *     form. Accepted grammar: "closed" + optional adverb
 *     (always/usually/typically) + optional "on" + optional
 *     quantifier (every / every single / each / all) + the
 *     closed-day spec — and the day-first form with the
 *     quantifier leading ("Every Sunday: Closed"). A false
 *     closure in any accepted form is checked, in the guard
 *     and in settlement alike (shared enumeration); a stated
 *     one passes. Limit: collective closures ("closed on
 *     weekends") remain outside the claim grammar, as round
 *     15 left them.
 *  R2 Boundaries bind both ways. A closure never reaches
 *     across a row boundary to consume the next row's first
 *     day: "Sunday: Closed" + "Monday, Tuesday: 9 AM – 5 PM"
 *     is a Sunday closure plus a Monday–Tuesday row, never a
 *     "Closed Monday" claim — and no day named on the page is
 *     silently skipped: the row is checked whole, every day
 *     in it. A genuine closure list with no row predicate
 *     after it ("Sunday: Closed, Monday, Tuesday") is still
 *     a closure list and still checks every listed day.
 *  R3 (agent-loop-v2.internal-provenance.test.ts) The
 *     provenance source is the owner's words only: internal
 *     continuation/repair prompts never replace the customer
 *     request as the trace source.
 */
describe("round 16 claim 1 — quantifier closures are checked like bare ones", () => {
  const openSunday = "Monday 9 AM to 5 PM. Sunday 10 AM to 2 PM.";
  it("the claim itself: 'Closed on every Sunday' beside a tracing row flags", () => {
    expect(
      flaggedHtml("<p>Monday: 9 AM – 5 PM</p><p>Closed on every Sunday</p>", openSunday),
    ).toBe(true);
  });
  it("every quantifier form flags when the day is open in the facts", () => {
    for (const page of [
      "Closed every Sunday",
      "Closed on each Sunday",
      "Closed each Sunday",
      "Closed on all Sundays",
      "Closed all Sundays",
      "Closed on every single Sunday",
      "Closed always on Sundays",
      "Every Sunday: Closed",
      "Each Sunday: Closed",
      "All Sundays: Closed",
    ]) {
      expect(flagged(page, openSunday), page).toBe(true);
    }
  });
  it("a quantifier over a closure list checks every listed day", () => {
    expect(flagged("Closed on every Saturday and Sunday", openSunday)).toBe(true);
    expect(flagged("Closed every Saturday, Sunday", openSunday)).toBe(true);
  });
  it("controls: stated quantifier closures pass, bare forms unchanged", () => {
    const closedSunday = "Monday 9 AM to 5 PM. Closed on Sundays.";
    expect(flagged("Closed on every Sunday", closedSunday)).toBe(false);
    expect(flagged("Closed on all Sundays", closedSunday)).toBe(false);
    expect(flagged("Every Sunday: Closed", closedSunday)).toBe(false);
    expect(flagged("Closed on Sundays", openSunday)).toBe(true);
    expect(flagged("Closed on Sundays", closedSunday)).toBe(false);
  });
  it("a quantifier closure statement after a range row is its own claim (round 15 stands)", () => {
    const closedSunday = "Monday 9 AM to 5 PM. Closed on Sundays.";
    expect(
      flaggedHtml("<p>Monday: 9 AM – 5 PM</p><p>Closed every Sunday</p>", closedSunday),
    ).toBe(false);
    expect(
      flaggedHtml("<p>Monday: 9 AM – 5 PM</p><p>Closed every Sunday</p>", openSunday),
    ).toBe(true);
  });
  it("sibling quantifier break: 'open each day' carries its times like 'open daily'", () => {
    const facts = "Open daily 9 AM to 5 PM";
    expect(flagged("Open each day 9 AM – 5 PM", facts)).toBe(false);
    expect(flagged("Open each day 8 AM – 8 PM", facts)).toBe(true);
  });
});

describe("round 16 claim 2 — a closure never consumes the next row's first day", () => {
  const facts = "Closed Monday. Tuesday 9 AM to 5 PM. Closed Sunday.";
  it("the claim itself: wrong Monday hours in a list row after a closure row flag", () => {
    expect(
      flaggedHtml("<p>Sunday: Closed</p><p>Monday, Tuesday: 9 AM – 5 PM</p>", facts),
    ).toBe(true);
  });
  it("control: the same list row without the closure row flags; the closure row alone passes", () => {
    expect(flagged("Monday, Tuesday: 9 AM – 5 PM", facts)).toBe(true);
    expect(flaggedHtml("<p>Sunday: Closed</p>", facts)).toBe(false);
  });
  it("the reverse order flags too (list row first, closure row after)", () => {
    expect(
      flaggedHtml("<p>Monday, Tuesday: 9 AM – 5 PM</p><p>Sunday: Closed</p>", facts),
    ).toBe(true);
  });
  it("a fully tracing closure row + list row passes (no cross-row 'Closed Monday')", () => {
    const open = "Closed Sunday. Monday 9 AM to 5 PM. Tuesday 9 AM to 5 PM.";
    expect(
      flaggedHtml("<p>Sunday: Closed</p><p>Monday, Tuesday: 9 AM – 5 PM</p>", open),
    ).toBe(false);
  });
  it("every list/range join shape keeps the row whole after a closure row", () => {
    for (const row of [
      "Monday and Tuesday: 9 AM – 5 PM",
      "Monday – Tuesday: 9 AM – 5 PM",
      "Monday to Tuesday: 9 AM – 5 PM",
      "Monday through Tuesday: 9 AM – 5 PM",
      "Monday, Tuesday, Wednesday: 9 AM – 5 PM",
    ]) {
      expect(flaggedHtml(`<p>Sunday: Closed</p><p>${row}</p>`, facts), row).toBe(true);
    }
  });
  it("a closure-list row before a list row does not consume its first day either", () => {
    const weekend = "Closed on Saturday, Sunday. Tuesday 9 AM to 5 PM. Closed Monday.";
    expect(
      flaggedHtml(
        "<p>Saturday, Sunday: Closed</p><p>Monday, Tuesday: 9 AM – 5 PM</p>",
        weekend,
      ),
    ).toBe(true);
  });
  it("a genuine closure list with no row predicate after it still checks every day", () => {
    const sundayOnly = "Monday 9 AM to 5 PM. Tuesday 9 AM to 5 PM. Closed Sunday.";
    expect(flagged("Sunday: Closed, Monday, Tuesday", sundayOnly)).toBe(true);
    const allClosed = "Closed Sunday. Closed Monday. Closed Tuesday.";
    expect(flagged("Sunday: Closed, Monday, Tuesday", allClosed)).toBe(false);
  });
});

describe("round 16 — sibling doors of the same grammar", () => {
  it("a quantifier row after a closure row is checked whole", () => {
    const facts = "Closed Sunday. Closed Monday.";
    expect(
      flaggedHtml("<p>Sunday: Closed</p><p>Every Monday: 9 AM – 5 PM</p>", facts),
    ).toBe(true);
    const openMonday = "Closed Sunday. Monday 9 AM to 5 PM.";
    expect(
      flaggedHtml("<p>Sunday: Closed</p><p>Every Monday: 9 AM – 5 PM</p>", openMonday),
    ).toBe(false);
  });
  it("a quantifier closure list does not absorb the row after it", () => {
    const facts = "Monday 9 AM to 5 PM. Sunday 10 AM to 2 PM.";
    expect(flagged("Closed on every Sunday, Monday: 9 AM – 5 PM", facts)).toBe(true);
    const stated = "Monday 9 AM to 5 PM. Closed on Sundays.";
    expect(flagged("Closed on every Sunday, Monday: 9 AM – 5 PM", stated)).toBe(false);
  });
  it("a comma closure statement after a row is its own claim", () => {
    const openSunday = "Monday 9 AM to 5 PM. Sunday 10 AM to 2 PM.";
    expect(flagged("Monday: 9 AM – 5 PM Closed, Sundays", openSunday)).toBe(true);
    const closedSunday = "Monday 9 AM to 5 PM. Closed on Sundays.";
    expect(flagged("Monday: 9 AM – 5 PM Closed, Sundays", closedSunday)).toBe(false);
  });
});

/**
 * PR #1362 round 17 (Larry order, 2026-12-23): collective
 * day phrasings are day groups, never pooled clock times.
 * Rules, stated before the fix:
 *  R1 Accepted collective grammar in an hours claim:
 *     all-days = "daily", "every day", "every single day",
 *     "each day", "each and every day", "all days",
 *     "seven days" / "7 days" (optionally "a week"), and
 *     "all seven days" / "all 7 days"; weekday group =
 *     "weekday(s)" with optional every/each/all; weekend
 *     group = "weekend(s)" with optional every/each/all.
 *     The accepted forms are "open (on) <collective>
 *     <ranges>", "<collective>[: ] <ranges>", and
 *     "<ranges> (on) <collective>". Every day in the group
 *     must carry every claimed range exactly, in the guard
 *     and in settlement alike (shared enumeration + trace).
 *     Limit: collective closures ("closed on weekends",
 *     "Weekends: Closed") remain outside the claim grammar,
 *     as rounds 15–16 left them; this round does not expand
 *     into them. Exception forms ("open daily except
 *     Sunday …") are likewise not expanded here.
 *  R2 The pooled-times fallback is only for a claim naming
 *     no day at all. A claim naming an accepted collective
 *     always checks its days; matching clock times stated
 *     for some other day never trace it.
 */
describe("round 17 — collective day phrasings check every day in the group", () => {
  const closedSunday = "Monday 9 AM to 5 PM. Closed Sunday.";
  const dailyFacts = "Open daily 9 AM to 5 PM";
  const allDayForms = [
    "daily",
    "every day",
    "every single day",
    "each day",
    "each and every day",
    "all days",
    "seven days",
    "seven days a week",
    "7 days",
    "7 days a week",
    "all seven days",
    "all 7 days",
  ];

  it("the claim itself: 'Open each day' over a closed Sunday flags", () => {
    expect(flagged("Open each day 9 AM – 5 PM", closedSunday)).toBe(true);
    expect(flagged("Open daily 9 AM – 5 PM", closedSunday)).toBe(true);
    expect(flagged("Open each day 9 AM – 5 PM", dailyFacts)).toBe(false);
  });

  it("every accepted all-days form flags over closed-day facts and passes over daily facts", () => {
    for (const form of allDayForms) {
      expect(flagged(`Open ${form} 9 AM – 5 PM`, closedSunday), form).toBe(true);
      expect(flagged(`Open ${form} 9 AM – 5 PM`, dailyFacts), form).toBe(false);
      expect(flagged(`Open ${form} 8 AM – 8 PM`, dailyFacts), form).toBe(true);
    }
  });

  it("collective label rows are claims with the same day groups", () => {
    for (const form of allDayForms) {
      const label = form[0].toUpperCase() + form.slice(1);
      expect(flagged(`${label}: 9 AM – 5 PM`, closedSunday), form).toBe(true);
      expect(flagged(`${label}: 9 AM – 5 PM`, dailyFacts), form).toBe(false);
    }
  });

  it("a collective after the range still names the claim's days", () => {
    for (const page of [
      "Open 9 AM – 5 PM daily",
      "Open 9 AM – 5 PM each day",
      "9 AM – 5 PM every day",
      "9 AM – 5 PM seven days a week",
      "9 AM – 5 PM on weekdays",
      "9 AM – 5 PM on weekends",
    ]) {
      expect(flagged(page, closedSunday), page).toBe(true);
    }
    expect(flagged("Open 9 AM – 5 PM each day", dailyFacts)).toBe(false);
    expect(flagged("9 AM – 5 PM on weekdays", "Open weekdays 9 AM to 5 PM")).toBe(false);
    expect(flagged("9 AM – 5 PM on weekends", "Open weekends 9 AM to 5 PM")).toBe(false);
  });

  it("weekday and weekend collectives check their whole group", () => {
    const closedFriday = "Open Monday to Thursday 9 AM to 5 PM. Closed Friday.";
    for (const page of [
      "Open weekdays 9 AM – 5 PM",
      "Open every weekday 9 AM – 5 PM",
      "Weekdays: 9 AM – 5 PM",
      "Each weekday: 9 AM – 5 PM",
    ]) {
      expect(flagged(page, closedFriday), page).toBe(true);
      expect(flagged(page, "Open weekdays 9 AM to 5 PM"), page).toBe(false);
      expect(flagged(page.replace("9 AM – 5 PM", "8 AM – 8 PM"), "Open weekdays 9 AM to 5 PM"), page).toBe(true);
    }
    const closedSundayWeekend = "Saturday 9 AM to 5 PM. Closed Sunday.";
    for (const page of [
      "Open weekends 9 AM – 5 PM",
      "Open each weekend 9 AM – 5 PM",
      "Weekends: 9 AM – 5 PM",
      "All weekends: 9 AM – 5 PM",
    ]) {
      expect(flagged(page, closedSundayWeekend), page).toBe(true);
      expect(flagged(page, "Open weekends 9 AM to 5 PM"), page).toBe(false);
      expect(flagged(page.replace("9 AM – 5 PM", "8 AM – 8 PM"), "Open weekends 9 AM to 5 PM"), page).toBe(true);
    }
  });

  it("collective closures remain outside the claim grammar (standing limit)", () => {
    expect(
      flaggedHtml("<p>Monday: 9 AM – 5 PM</p><p>Closed on weekends</p>", "Monday 9 AM to 5 PM."),
    ).toBe(false);
    expect(flagged("Weekends: Closed", "Monday 9 AM to 5 PM.")).toBe(false);
    // A collective closure row after a tracing row is not
    // absorbed as that row's trailing day group either.
    expect(
      flaggedHtml("<p>Monday: 9 AM – 5 PM</p><p>Weekends: Closed</p>", "Monday 9 AM to 5 PM."),
    ).toBe(false);
  });

  it("a trailing all-days claim beside a stated closure still checks the closed day", () => {
    const facts = "Open Monday to Saturday 9 AM to 5 PM. Closed Sunday.";
    expect(flagged("9 AM – 5 PM daily, closed Sundays", facts)).toBe(true);
    expect(flagged("Open 9 AM – 5 PM each day, closed Sundays", facts)).toBe(true);
  });
});

/**
 * PR #1362 round 18 (Larry order, 2026-12-23): collective
 * false positives. Rules, stated before the fix:
 *  R1 A claim never absorbs across a row/statement boundary
 *     in either direction (round 15, now for collective
 *     rows): a trailing collective that opens its own row —
 *     its predicate is "closed", a colon, or its own range —
 *     is that row's label, never the previous row's trailing
 *     day group. A semicolon separates schedules like a
 *     statement boundary: split shifts are comma/and-joined
 *     within one statement, never semicolon-joined across
 *     day groups — a semicolon-joined range carrying its
 *     own trailing day group is its own schedule, checked
 *     against that group alone.
 *  R2 Facts and claims read the SAME collective grammar.
 *     The grammar lives in the shared parser's day-token
 *     stream (src/lib/business-hours.ts): whatever
 *     collective phrasing the claim side accepts, the facts
 *     side recognizes with the same day set, so a
 *     reformatted-but-identical statement traces. The
 *     bound's accounting rules and the bare-12 reading do
 *     not change — the new collective tokens are placed,
 *     credited, and audited exactly like "daily" always was.
 *  R3 A timeless day-group statement ("open on weekdays")
 *     asserts days, not times, and is checked as exactly
 *     that: it traces when every day in the group carries
 *     stated hours in the facts, and flags when any day in
 *     the group is closed or unstated. It vouches for no
 *     clock time; a timed claim beside it is checked on
 *     its own.
 *  Standing limit unchanged: pure collective closures
 *  ("closed on weekends", "Weekends Closed") remain
 *  outside the claim grammar — enumerated by no pattern,
 *  absorbed by no neighbour.
 */
describe("round 18 — a collective closure row is never the previous row's trailing group", () => {
  const facts = "Monday 9 AM to 5 PM. Closed weekends.";
  const table =
    "<table><tr><td>Monday</td><td>9 AM – 5 PM</td></tr>" +
    "<tr><td>Weekends</td><td>Closed</td></tr></table>";

  it("the claim itself: correct table hours stand", () => {
    expect(flaggedHtml(table, facts)).toBe(false);
  });

  it("the same rows in the other order stand", () => {
    const reversed =
      "<table><tr><td>Weekends</td><td>Closed</td></tr>" +
      "<tr><td>Monday</td><td>9 AM – 5 PM</td></tr></table>";
    expect(flaggedHtml(reversed, facts)).toBe(false);
  });

  it("the paragraph form without a colon stands", () => {
    expect(
      flaggedHtml("<p>Monday: 9 AM – 5 PM</p><p>Weekends Closed</p>", facts),
    ).toBe(false);
    expect(
      flaggedHtml("<p>Weekdays: 9 AM – 5 PM</p><p>Weekends Closed</p>",
        "Open weekdays 9 AM to 5 PM. Closed weekends."),
    ).toBe(false);
  });

  it("wrong hours beside a collective closure row still flag", () => {
    const wrong =
      "<table><tr><td>Monday</td><td>8 AM – 8 PM</td></tr>" +
      "<tr><td>Weekends</td><td>Closed</td></tr></table>";
    expect(flaggedHtml(wrong, facts)).toBe(true);
  });

  it("a genuine trailing collective still checks its whole group", () => {
    expect(flagged("9 AM – 5 PM on weekends", facts)).toBe(true);
    expect(flagged("9 AM – 5 PM weekends", "Open weekends 9 AM to 5 PM")).toBe(false);
  });
});

describe("round 18 — facts and claims read the same collective grammar", () => {
  const allDayForms = [
    "daily",
    "every day",
    "every single day",
    "each day",
    "each and every day",
    "all days",
    "seven days",
    "seven days a week",
    "7 days",
    "7 days a week",
    "all seven days",
    "all 7 days",
  ];

  it("the claim itself: reformatted daily hours trace", () => {
    expect(flagged("Open each day 9 AM – 5 PM", "open each day 9 am to 5 pm")).toBe(false);
  });

  it("every accepted form on the facts side vouches for every form on the page side", () => {
    for (const factsForm of allDayForms) {
      const facts = `Open ${factsForm} 9 AM to 5 PM`;
      expect(flagged("Open each day 9 AM – 5 PM", facts), factsForm).toBe(false);
      expect(flagged("Open each day 8 AM – 8 PM", facts), factsForm).toBe(true);
    }
    for (const pageForm of allDayForms) {
      expect(
        flagged(`Open ${pageForm} 9 AM – 5 PM`, "Open each day 9 AM to 5 PM"),
        pageForm,
      ).toBe(false);
    }
  });

  it("a collective on the facts side still loses its closed day", () => {
    expect(
      flagged("Open daily 9 AM – 5 PM", "Open each day 9 AM to 5 PM. Closed Sunday."),
    ).toBe(true);
    expect(
      flagged("Open each day 9 AM – 5 PM", "Open all days 9 AM to 5 PM. Closed Sunday."),
    ).toBe(true);
  });

  it("quantified weekday/weekend groups on the facts side trace their group", () => {
    expect(flagged("Weekdays: 9 AM – 5 PM", "Open every weekday 9 AM to 5 PM")).toBe(false);
    expect(flagged("Weekends: 9 AM – 5 PM", "Open each weekend 9 AM to 5 PM")).toBe(false);
    expect(flagged("Weekdays: 9 AM – 5 PM", "Open every weekday 9 AM to 5 PM. Closed Friday.")).toBe(true);
  });

  it("the bound still refuses a severed collective label", () => {
    // "Each day opening hours:" severed from its range by a
    // newline is the round-13 severed-label shape with a
    // collective label; the schedule is unstated and the
    // claim cannot trace.
    expect(
      flagged("Open each day 9 AM – 5 PM", "Each day opening hours:\n9 AM to 5 PM"),
    ).toBe(true);
  });
});

describe("round 18 — a timeless day-group statement asserts days, not times", () => {
  it("the claim itself: 'open on weekdays' over weekday hours stands", () => {
    expect(flagged("We are open on weekdays", "Open weekdays 9 AM to 5 PM")).toBe(false);
  });

  it("a timeless claim over a closed day in the group flags", () => {
    expect(
      flagged("We are open on weekdays", "Open Monday to Thursday 9 AM to 5 PM. Closed Friday."),
    ).toBe(true);
    expect(flagged("We are open daily", "Open Monday to Saturday 9 AM to 5 PM. Closed Sunday.")).toBe(true);
    expect(flagged("We are open on weekends", "Open weekdays 9 AM to 5 PM")).toBe(true);
  });

  it("timeless daily/weekend/each-day claims trace over stated group hours", () => {
    expect(flagged("We are open daily", "Open daily 9 AM to 5 PM")).toBe(false);
    expect(flagged("We are open on weekends", "Open weekends 9 AM to 5 PM")).toBe(false);
    expect(flagged("We are open each day", "Open each day 9 AM to 5 PM")).toBe(false);
    expect(flagged("Open weekdays", "Open weekdays 9 AM to 5 PM")).toBe(false);
  });

  it("a timeless claim vouches for no clock time beside it", () => {
    expect(
      flagged("We are open on weekdays. Weekdays: 8 AM – 8 PM", "Open weekdays 9 AM to 5 PM"),
    ).toBe(true);
  });
});

describe("round 18 — a semicolon separates schedules across day groups", () => {
  const facts = "Weekdays 9 AM to 5 PM. Weekends 10 AM to 2 PM.";

  it("the claim itself: separate schedules are checked against their own groups", () => {
    expect(flagged("Weekdays: 9 AM – 5 PM; 10 AM – 2 PM on weekends", facts)).toBe(false);
  });

  it("the same schedules in the other order stand", () => {
    expect(flagged("Weekends: 10 AM – 2 PM; 9 AM – 5 PM on weekdays", facts)).toBe(false);
  });

  it("a wrong range on either side of the semicolon still flags", () => {
    expect(flagged("Weekdays: 9 AM – 5 PM; 8 AM – 8 PM on weekends", facts)).toBe(true);
    expect(flagged("Weekdays: 8 AM – 8 PM; 10 AM – 2 PM on weekends", facts)).toBe(true);
  });

  it("a genuine semicolon split shift within one statement still checks both halves", () => {
    const split = "Monday: 9 AM to 1 PM, 2 PM to 5 PM";
    expect(flagged("Monday: 9 AM – 1 PM; 2 PM – 5 PM", split)).toBe(false);
    expect(flagged("Monday: 9 AM – 1 PM; 2 PM – 5 PM", "Monday: 9 AM to 1 PM")).toBe(true);
    expect(flagged("Monday: 9 AM – 5 PM", split)).toBe(true);
  });

  it("a comma split shift with a trailing group still checks both halves", () => {
    const split = "Open weekdays 9 AM to 1 PM, 2 PM to 5 PM";
    expect(flagged("9 AM – 1 PM, 2 PM – 5 PM on weekdays", split)).toBe(false);
    expect(flagged("9 AM – 1 PM, 2 PM – 5 PM on weekdays", "Open weekdays 9 AM to 1 PM")).toBe(true);
  });

  it("semicolon label rows stand as separate claims", () => {
    expect(flagged("Weekdays: 9 AM – 5 PM; Weekends: 10 AM – 2 PM", facts)).toBe(false);
    expect(flagged("Weekdays: 9 AM – 5 PM; Weekends: 8 AM – 8 PM", facts)).toBe(true);
  });
});

describe("round 18 — sibling doors: comma cross-group and timeless facts", () => {
  const facts = "Weekdays 9 AM to 5 PM. Weekends 10 AM to 2 PM.";

  it("a comma-joined range with its own trailing group is its own schedule", () => {
    expect(flagged("Weekdays: 9 AM – 5 PM, 10 AM – 2 PM on weekends", facts)).toBe(false);
    expect(flagged("Weekdays: 9 AM – 5 PM, 8 AM – 8 PM on weekends", facts)).toBe(true);
  });

  it("a collective closure row before a list row does not bridge into it", () => {
    const rowFacts = "Monday 9 AM to 5 PM. Tuesday 9 AM to 5 PM. Closed weekends.";
    expect(flagged("Weekends: Closed Monday, Tuesday: 9 AM – 5 PM", rowFacts)).toBe(false);
    expect(flagged("Weekends: Closed Monday, Tuesday: 8 AM – 8 PM", rowFacts)).toBe(true);
  });

  it("timeless facts vouch for a timeless claim, never over a closed day", () => {
    expect(flagged("We are open on weekdays", "Open weekdays")).toBe(false);
    expect(flagged("We are open on weekdays", "Open weekdays. Closed Friday.")).toBe(true);
    expect(flagged("We are open daily", "Open each day")).toBe(false);
  });
});

/**
 * PR #1362 round 19 (Larry order, 2026-12-24): collective
 * binding, split-shift truncation, and dropped exceptions.
 * Rules, stated before the fix:
 *  R1 A collective token claims hours only when the
 *     statement binds it to those hours. The span fallback
 *     credits an unclaimed collective only to a range no
 *     day token claimed, and only through hours-label glue
 *     ("Daily hours are 9 AM to 5 PM", "Each day, hours
 *     are …", "Weekday opening hours: …"). A collective in
 *     a neighbouring clause — comma-, and-, or
 *     with-joined, before or after the range ("Monday
 *     9 AM to 5 PM, online booking available each day") —
 *     never inherits a range another statement claimed,
 *     and a range never forward-claims a collective across
 *     a non-hours clause. Unbound collectives assert
 *     nothing: missing hours, never invented ones (the
 *     bound's safe fallback; B1–B6 accounting unchanged).
 *  R2 A split-shift continuation stays inside its claim
 *     even when a collective row follows it. A trailing
 *     collective carrying its own row predicate ("Weekends:
 *     Closed", "Weekends Closed", "Weekends: 10 AM –
 *     2 PM") opens its own row (round 18 R1) and never
 *     truncates the claim before it: every range in the
 *     statement is enumerated and checked. A trailing
 *     collective with no row predicate ("… 10 AM – 2 PM
 *     on weekends") is still that range's own day group
 *     and its own schedule.
 *  R3 The timeless-claim facts fallback honors excepted
 *     and closed days. Facts that except a day ("Open
 *     daily except Sunday"), close it ("closed Sundays"),
 *     or state it has no hours ("no Sunday hours") do not
 *     vouch for an all-days claim — the exception is part
 *     of the facts reading, not droppable furniture. The
 *     same exception subtracts timed collective hours in
 *     the shared parser, so timed and timeless claims
 *     agree. An excepted day carrying its own stated
 *     replacement hours still counts as an open day for a
 *     timeless claim.
 *  Standing limit unchanged: pure collective closures
 *  remain outside the claim grammar.
 */
describe("round 19 claim 1 — a non-hours clause never spreads a named day's hours", () => {
  it("the claim itself: Monday hours plus a booking clause do not cover Saturday", () => {
    const facts = "Monday 9 AM to 5 PM, online booking available each day";
    expect(flagged("Saturday: 9 AM – 5 PM", facts)).toBe(true);
    expect(flagged("Monday: 9 AM – 5 PM", facts)).toBe(false);
  });

  it("comma, period, semicolon, and, and with variants all keep Saturday unstated", () => {
    for (const facts of [
      "Monday 9 AM to 5 PM, online booking available each day",
      "Monday 9 AM to 5 PM. Online booking available each day.",
      "Monday 9 AM to 5 PM; online booking available each day",
      "Monday 9 AM to 5 PM and online booking available each day",
      "Monday 9 AM to 5 PM with online booking available each day",
      "Online booking available each day, Monday 9 AM to 5 PM",
      "Daily specials, Monday 9 AM to 5 PM",
      "Open daily, Monday 9 AM to 5 PM",
      "Monday 9 AM to 5 PM, open daily",
      "Weekdays are busy, Monday 9 AM to 5 PM",
      "Monday 9 AM to 5 PM, weekdays are busy",
      "Open weekdays 9 AM to 5 PM, online booking weekends",
    ]) {
      expect(flagged("Saturday: 9 AM – 5 PM", facts), facts).toBe(true);
    }
  });

  it("a range never forward-claims a collective across a non-hours clause", () => {
    expect(
      flagged("Saturday: 9 AM – 5 PM", "9 AM to 5 PM, online booking available each day"),
    ).toBe(true);
  });

  it("label-bound collectives still credit their range", () => {
    for (const facts of [
      "Daily hours are 9 AM to 5 PM",
      "Daily opening hours are 9 AM to 5 PM",
      "Opening hours daily are 9 AM to 5 PM",
      "Each day, hours are 9 AM to 5 PM",
      "Daily, we open 9 AM to 5 PM",
      "Weekday opening hours: 9 AM to 5 PM",
      "Weekdays and weekends hours are 9 AM to 5 PM",
    ]) {
      const page = facts.startsWith("Weekday") && !facts.includes("weekends hours")
        ? "Wednesday: 9 AM – 5 PM"
        : "Saturday: 9 AM – 5 PM";
      expect(flagged(page, facts), facts).toBe(false);
      expect(flagged(page.replace("9 AM – 5 PM", "8 AM – 8 PM"), facts), facts).toBe(true);
    }
  });
});

describe("round 19 claim 2 — a split shift before a collective row is checked whole", () => {
  const morningOnly = "Open weekdays 9 AM to 1 PM. Closed weekends.";
  const splitFacts = "Open weekdays 9 AM to 1 PM, 2 PM to 5 PM. Closed weekends.";

  it("the claim itself: the invented afternoon flags", () => {
    expect(
      flaggedHtml(
        "<p>Weekdays: 9 AM – 1 PM, 2 PM – 5 PM</p><p>Weekends: Closed</p>",
        morningOnly,
      ),
    ).toBe(true);
  });

  it("the correct split shift before the closure row stands", () => {
    expect(
      flaggedHtml(
        "<p>Weekdays: 9 AM – 1 PM, 2 PM – 5 PM</p><p>Weekends: Closed</p>",
        splitFacts,
      ),
    ).toBe(false);
  });

  it("every following-row shape keeps the afternoon inside the claim", () => {
    for (const page of [
      "Weekdays: 9 AM – 1 PM, 2 PM – 5 PM Weekends Closed",
      "Weekdays: 9 AM – 1 PM, 2 PM – 5 PM, Weekends: Closed",
      "Weekdays: 9 AM – 1 PM and 2 PM – 5 PM Weekends: Closed",
      "Weekdays: 9 AM – 1 PM; 2 PM – 5 PM Weekends: Closed",
      "Open weekdays 9 AM – 1 PM, 2 PM – 5 PM Weekends: Closed",
      "Monday: 9 AM – 1 PM, 2 PM – 5 PM Weekends: Closed",
    ]) {
      const facts = page.startsWith("Monday")
        ? "Monday 9 AM to 1 PM. Closed weekends."
        : morningOnly;
      expect(flagged(page, facts), page).toBe(true);
    }
  });

  it("a following collective range row is its own claim and the afternoon still checks", () => {
    const facts = "Open weekdays 9 AM to 1 PM. Weekends 10 AM to 2 PM.";
    expect(
      flagged("Weekdays: 9 AM – 1 PM, 2 PM – 5 PM Weekends: 10 AM – 2 PM", facts),
    ).toBe(true);
    expect(
      flagged(
        "Weekdays: 9 AM – 1 PM, 2 PM – 5 PM Weekends: 10 AM – 2 PM",
        "Open weekdays 9 AM to 1 PM, 2 PM to 5 PM. Weekends 10 AM to 2 PM.",
      ),
    ).toBe(false);
    expect(
      flagged("Weekdays: 9 AM – 1 PM, 2 PM – 5 PM Weekends 10 AM – 2 PM", facts),
    ).toBe(true);
  });

  it("a trailing collective with no row predicate is still its own schedule", () => {
    const facts = "Weekdays 9 AM to 5 PM. Weekends 10 AM to 2 PM.";
    expect(flagged("Weekdays: 9 AM – 5 PM, 10 AM – 2 PM on weekends", facts)).toBe(false);
    expect(flagged("Weekdays: 9 AM – 5 PM, 8 AM – 8 PM on weekends", facts)).toBe(true);
  });
});

describe("round 19 claim 3 — an excepted day is never dropped from the facts reading", () => {
  it("the claim itself: 'open each day' over 'open daily except Sunday' flags", () => {
    expect(flagged("We are open each day", "Open daily except Sunday")).toBe(true);
    expect(flagged("We are open daily", "Open daily except weekends")).toBe(true);
    expect(flagged("We are open on weekdays", "Open weekdays except Friday")).toBe(true);
  });

  it("closed and no-hours exception forms flag timeless and timed claims alike", () => {
    for (const facts of [
      "Open daily, closed Sundays",
      "Open daily, no Sunday hours",
      "Open daily. No Sunday hours.",
      "Open daily, Sunday no hours",
      "Open daily, not open Sunday",
      "Open daily, never open Sundays",
      "Open daily, weekends no hours",
    ]) {
      expect(flagged("We are open each day", facts), facts).toBe(true);
    }
    for (const facts of [
      "Open daily 9 AM to 5 PM, closed Sundays",
      "Open daily 9 AM to 5 PM, no Sunday hours",
      "No Sunday hours. Open daily 9 AM to 5 PM.",
      "Open daily 9 AM to 5 PM except Sunday",
      "No Saturday or Sunday hours. Open daily 9 AM to 5 PM.",
      "No hours on weekends. Open daily 9 AM to 5 PM.",
    ]) {
      expect(flagged("Open each day 9 AM – 5 PM", facts), facts).toBe(true);
      expect(flagged("We are open each day", facts), facts).toBe(true);
    }
  });

  it("an exception outside the claimed group does not block the claim", () => {
    expect(flagged("We are open on weekdays", "Open daily except weekends")).toBe(false);
    expect(flagged("We are open on weekdays", "Open daily, no Sunday hours")).toBe(false);
  });

  it("an excepted day with its own replacement hours still counts as open", () => {
    const facts = "Open daily 9 AM to 5 PM except Sunday 10 AM to 2 PM.";
    expect(flagged("We are open each day", facts)).toBe(false);
    expect(flagged("Open each day 9 AM – 5 PM", facts)).toBe(true);
  });

  it("timeless facts with no exception still vouch", () => {
    expect(flagged("We are open each day", "Open daily")).toBe(false);
    expect(flagged("We are open on weekdays", "Open weekdays")).toBe(false);
  });
});

/**
 * PR #1362 round 20 (Larry order, 2026-12-24): label
 * prefixes, collective-plus-named joins, closure adjacency.
 * Rules, stated before the fix:
 *  R1 A label phrase binds its day token the same with or
 *     without a leading possessive/article ("Our weekday
 *     hours are …", "The weekday hours are …", "Our hours
 *     on weekdays are …"): label furniture before the token
 *     never breaks the binding, for named tokens exactly as
 *     for collectives ("Monday hours are …"). The composer
 *     fallback never spreads a stated label's hours to days
 *     outside it; a label prefix outside the furniture set
 *     ("Shop weekday hours are …") trips the bound's
 *     severed-label audit instead — unstated, never spread.
 *  R2 A collective joined to a named day by a list
 *     connector shares the range ("Open weekdays and
 *     Saturday 9 AM to 5 PM" credits both, as do the &,
 *     or, and + joins, in either order, and the label form
 *     "Weekdays and Saturday hours are …"). The round-19
 *     clause protection stands where the words before the
 *     collective are a non-hours clause ("Online booking
 *     available each day and Saturday …" credits Saturday
 *     only) and where a comma alone joins a timeless
 *     statement to the next row ("Open daily, Monday …"
 *     credits Monday only).
 *  R3 A closure following a day group — spaced, glued,
 *     or across a sentence boundary — never swallows the
 *     hours claim before it: the range-plus-group statement
 *     is enumerated and checked, and the closure is
 *     enumerated as its own claim ("9 AM – 8 PM on
 *     weekdaysClosed Sunday" is two claims). The same holds
 *     for a named group after the range ("9 AM – 8 PM on
 *     Monday Closed Sunday") and for a range glued to its
 *     closure ("Weekdays: 9 AM – 8 PMClosed Sunday" checks
 *     the whole range, never a truncated one). A following
 *     row's range still bounds the claim ("9 AM – 5 PM
 *     Weekdays 10 AM – 2 PM" is the weekdays row), and a
 *     table closure row never re-claims the previous row's
 *     range ("Monday 9 AM – 5 PM Weekends Closed").
 *  Standing limit unchanged: pure collective closures
 *  remain outside the claim grammar.
 */
describe("round 20 claim 1 — a label prefix never loses the label's days", () => {
  it("the claim itself: 'Our weekday hours are …' traces Wednesday, not Saturday", () => {
    const facts = "Our weekday hours are 9 AM to 5 PM";
    expect(flagged("Wednesday: 9 AM – 5 PM", facts)).toBe(false);
    expect(flagged("Saturday: 9 AM – 5 PM", facts)).toBe(true);
    expect(flagged("Wednesday: 8 AM – 8 PM", facts)).toBe(true);
  });

  it("possessive/article/label prefixes bind in both profiles, never spreading", () => {
    for (const facts of [
      "Our weekday hours are 9 AM to 5 PM",
      "The weekday hours are 9 AM to 5 PM",
      "My weekday hours are 9 AM to 5 PM",
      "Our opening hours on weekdays are 9 AM to 5 PM",
      "Our hours on weekdays are 9 AM to 5 PM",
      "Business hours on weekdays are 9 AM to 5 PM",
      "Regular weekday hours are 9 AM to 5 PM",
      "Weekday hours are 9 AM to 5 PM",
    ]) {
      expect(flagged("Wednesday: 9 AM – 5 PM", facts), facts).toBe(false);
      expect(flagged("Saturday: 9 AM – 5 PM", facts), facts).toBe(true);
      const composer = parseBusinessHours(facts, {
        abbreviatedWeekdays: true,
        daylessRangeAppliesToAllDays: true,
      });
      expect(composer.days[2].ranges, facts).toEqual([
        { open: 540, close: 1020, origin: "collective" },
      ]);
      expect(composer.days[5].ranges, facts).toEqual([]);
      expect(composer.days[6].ranges, facts).toEqual([]);
    }
  });

  it("named label forms bind the named day only", () => {
    for (const [facts, day] of [
      ["Monday hours are 9 AM to 5 PM", 0],
      ["Our Monday hours are 9 AM to 5 PM", 0],
      ["Saturday hours are 10 AM to 2 PM", 5],
    ] as const) {
      const composer = parseBusinessHours(facts, {
        abbreviatedWeekdays: true,
        daylessRangeAppliesToAllDays: true,
      });
      expect(composer.days[day].ranges.length, facts).toBe(1);
      expect(
        composer.days.filter((d) => d.ranges.length > 0).length,
        facts,
      ).toBe(1);
    }
    expect(flagged("Monday: 9 AM – 5 PM", "Our Monday hours are 9 AM to 5 PM")).toBe(false);
    expect(flagged("Tuesday: 9 AM – 5 PM", "Our Monday hours are 9 AM to 5 PM")).toBe(true);
    expect(
      flagged("Tuesday: 9 AM – 5 PM", "Monday and Tuesday hours are 9 AM to 5 PM"),
    ).toBe(false);
    expect(
      flagged("Wednesday: 9 AM – 5 PM", "Monday and Tuesday hours are 9 AM to 5 PM"),
    ).toBe(true);
  });

  it("an unrecognized label prefix unstated the schedule instead of spreading", () => {
    const composer = parseBusinessHours("Shop weekday hours are 9 AM to 5 PM", {
      abbreviatedWeekdays: true,
      daylessRangeAppliesToAllDays: true,
    });
    expect(composer.unaccounted.length).toBeGreaterThan(0);
    expect(composer.days.every((d) => d.ranges.length === 0)).toBe(true);
  });

  it("the booking clause still never spreads (round 19 stands)", () => {
    const facts = "Monday 9 AM to 5 PM, online booking available each day";
    expect(flagged("Saturday: 9 AM – 5 PM", facts)).toBe(true);
    expect(flagged("Monday: 9 AM – 5 PM", facts)).toBe(false);
  });
});

describe("round 20 claim 2 — a collective joined to a named day shares the range", () => {
  it("the claim itself: 'Open weekdays and Saturday …' credits both", () => {
    const facts = "Open weekdays and Saturday 9 AM to 5 PM";
    expect(flagged("Wednesday: 9 AM – 5 PM", facts)).toBe(false);
    expect(flagged("Saturday: 9 AM – 5 PM", facts)).toBe(false);
    expect(flagged("Sunday: 9 AM – 5 PM", facts)).toBe(true);
    expect(flagged("Wednesday: 8 AM – 8 PM", facts)).toBe(true);
  });

  it("every list join, either order, label and colon forms", () => {
    for (const facts of [
      "Open weekdays and Saturday 9 AM to 5 PM",
      "Open Saturday and weekdays 9 AM to 5 PM",
      "Open weekdays & Saturday 9 AM to 5 PM",
      "Open weekdays, and Saturday 9 AM to 5 PM",
      "Open weekdays or Saturday 9 AM to 5 PM",
      "Open weekdays + Saturday 9 AM to 5 PM",
      "Open on weekdays and Saturday 9 AM to 5 PM",
      "Hours: weekdays and Saturday 9 AM to 5 PM",
      "Weekdays and Saturday hours are 9 AM to 5 PM",
      "Our weekdays and Saturday hours are 9 AM to 5 PM",
      "Open weekends and Monday 9 AM to 5 PM",
    ]) {
      const weekdayPage = facts.includes("weekends and Monday")
        ? "Monday: 9 AM – 5 PM"
        : "Wednesday: 9 AM – 5 PM";
      expect(flagged(weekdayPage, facts), facts).toBe(false);
      expect(flagged("Sunday: 9 AM – 5 PM", facts), facts).toBe(
        !facts.includes("weekends and Monday"),
      );
    }
    expect(flagged("Saturday: 9 AM – 5 PM", "Open weekends and Monday 9 AM to 5 PM")).toBe(false);
  });

  it("or/plus closure lists close every listed day", () => {
    for (const facts of [
      "Open daily 9 AM to 5 PM. Closed Saturday or Sunday.",
      "Open daily 9 AM to 5 PM. Closed Saturday + Sunday.",
    ]) {
      expect(flagged("Sunday: 9 AM – 5 PM", facts), facts).toBe(true);
      expect(flagged("Monday: 9 AM – 5 PM", facts), facts).toBe(false);
    }
  });

  it("the clause and comma protections stand (round 19)", () => {
    expect(
      flagged(
        "Wednesday: 9 AM – 5 PM",
        "Online booking available each day and Saturday 9 AM to 5 PM",
      ),
    ).toBe(true);
    expect(
      flagged("Saturday: 9 AM – 5 PM", "Online booking available each day and Saturday 9 AM to 5 PM"),
    ).toBe(false);
    expect(flagged("Saturday: 9 AM – 5 PM", "Open daily, Monday 9 AM to 5 PM")).toBe(true);
    expect(flagged("Monday: 9 AM – 5 PM", "Open daily, Monday 9 AM to 5 PM")).toBe(false);
  });
});

describe("round 20 claim 3 — a following closure never swallows the hours claim", () => {
  const facts = "Open 9 AM to 5 PM daily. Closed Sunday.";

  it("the claim itself: glued closure adjacency enumerates both claims and flags", () => {
    const page = "9 AM – 8 PM on weekdaysClosed Sunday";
    expect(hoursClaimsInText(page).map((c) => c.text)).toEqual([
      "9 AM – 8 PM on weekdays",
      "Closed Sunday",
    ]);
    expect(flagged(page, facts)).toBe(true);
  });

  it("spaced, glued, and boundary variants all check the range", () => {
    for (const page of [
      "9 AM – 8 PM on weekdaysClosed Sunday",
      "9 AM – 8 PM on weekdays Closed Sunday",
      "9 AM – 8 PM daily Closed Sunday",
      "9 AM – 8 PM dailyClosed Sunday",
      "9 AM – 8 PM on weekdays. Closed Sunday.",
      "9 AM – 8 PM on weekdays; Closed Sunday",
      "9 AM – 8 PM on weekdays, Closed Sunday",
      "9 AM – 8 PM on weekdays\nClosed Sunday",
      "9 AM – 8 PM weekdays Closed Sunday",
      "9 AM – 8 PM weekendsClosed Sunday",
      "9 AM – 8 PM on weekdaysClosed on Sunday",
      "9 AM – 8 PM on Monday Closed Sunday",
      "9 AM – 8 PM on MondayClosed Sunday",
      "Weekdays: 9 AM – 8 PMClosed Sunday",
      "Monday: 9 AM – 8 PMClosed Sunday",
    ]) {
      expect(flagged(page, facts), page).toBe(true);
    }
  });

  it("correct hours beside the closure stand", () => {
    for (const page of [
      "9 AM – 5 PM on weekdaysClosed Sunday",
      "9 AM – 5 PM on weekdays Closed Sunday",
      "Weekdays: 9 AM – 5 PMClosed Sunday",
    ]) {
      expect(flagged(page, facts), page).toBe(false);
    }
    // A daily claim beside its own Sunday closure is the
    // contradiction the timeless rule already flags: the
    // daily range does not trace on the closed day.
    expect(flagged("9 AM – 5 PM daily Closed Sunday", facts)).toBe(true);
    expect(
      flagged("Weekdays: 9 AM – 8 PMClosed Sunday", "Open weekdays 9 AM to 8 PM. Closed Sunday."),
    ).toBe(false);
  });

  it("a ranges-first named group is checked on its own", () => {
    expect(flagged("9 AM – 8 PM on Monday", "Monday 9 AM to 5 PM")).toBe(true);
    expect(flagged("9 AM – 5 PM on Monday", "Monday 9 AM to 5 PM")).toBe(false);
    expect(
      flagged("9 AM – 8 PM on Monday Closed Sunday", "Closed Monday. Closed Sunday."),
    ).toBe(true);
  });

  it("row boundaries stand: next row's range and table closure rows", () => {
    expect(hoursClaimsInText("9 AM – 5 PM Weekdays 10 AM – 2 PM").map((c) => c.text)).toEqual([
      "Weekdays 10 AM – 2 PM",
    ]);
    expect(
      flagged("Monday 9 AM – 5 PM Weekends Closed", "Open weekdays 9 AM to 5 PM. Closed weekends."),
    ).toBe(false);
    expect(
      flagged("9 AM – 8 PM Weekends: Closed", "Open weekdays 9 AM to 5 PM. Closed weekends."),
    ).toBe(true);
  });
});

/**
 * PR #1362 round 21 (Larry order, 2026-12-24): event times
 * are not opening hours. The round-20 ranges-first named
 * pattern ("9 AM – 8 PM on Monday") read "Our free class
 * runs 10 AM – 11 AM on Monday" as an opening-hours claim:
 * the guard flagged it and settlement overwrote the class
 * time with "[Your opening hours]". The sibling audit found
 * every pattern absorbing event times the same way —
 * day-first rows under an activity label ("Puppy class:
 * Saturday 10 AM – 11 AM"), collective-first rows ("Class
 * weekdays 10 AM – 11 AM"), ranges-first collectives
 * ("class runs … on weekdays"), and closures ("Our free
 * class is closed on Monday").
 * Rules, stated before the fix:
 *  R1 A range or closure is an opening-hours claim only
 *     when its statement is about the business's opening
 *     hours. When the statement assigns it to a named
 *     activity — the activity as the row's label ("Puppy
 *     class: Saturday …", "Yoga: Mondays …", "Sessions:
 *     Weekdays …"), as a bare label heading the row
 *     ("Class weekdays …", "Happy hour weekdays …"), as
 *     the subject of a scheduling verb ("Our free class
 *     runs …", "Yoga sessions meet …", "The workshop is
 *     held …"), or as the object of a booking/invitation
 *     ("Book a class …", "Join us Saturday … for puppy
 *     class") — it is that activity's time: never
 *     enumerated, never flagged, never substituted.
 *     Settlement inherits through the same matcher — one
 *     reading, both doors.
 *  R2 Opening-hours framing governing the range wins over
 *     an activity mention: "open"/"opening"/"hours"
 *     adjacent before the claim keeps it checked ("Open
 *     10 AM – 11 AM on Monday" over 9–5 facts flags, as
 *     do "Our hours are …", "Hours: …", and the glued
 *     closure shape). Discourse labels ("Note:", "Update:")
 *     do not own their rows. Appointment and consultation
 *     availability asserts when the business serves
 *     customers and stays checked.
 *  R3 Rows in an unbroken list under an activity label
 *     belong to that label until a statement boundary or
 *     hours framing intervenes ("Classes Monday: 10–11
 *     Tuesday: 10–11" is two class rows; an "Opening
 *     Hours" heading between rows returns the next row
 *     to the hours grammar).
 *  Standing limit unchanged: pure collective closures
 *  remain outside the claim grammar.
 */
describe("round 21 — event times are not opening hours", () => {
  const facts =
    "Monday 9 AM to 5 PM. Tuesday 9 AM to 5 PM. Wednesday 9 AM to 5 PM. Thursday 9 AM to 5 PM. Friday 9 AM to 5 PM. Closed Saturday. Closed Sunday.";

  it("the claim itself: a class time is not enumerated or flagged", () => {
    const page = "Our free class runs 10 AM – 11 AM on Monday.";
    expect(hoursClaimsInText(page)).toEqual([]);
    expect(flagged(page, facts)).toBe(false);
  });

  it("controls stand: genuine wrong hours in the same shapes still flag", () => {
    expect(flagged("Open 10 AM – 11 AM on Monday.", facts)).toBe(true);
    expect(flagged("9 AM – 8 PM on weekdaysClosed Sunday", facts)).toBe(true);
    expect(flagged("Our hours are 9 AM – 8 PM on Monday", facts)).toBe(true);
    expect(flagged("Visit us 9 AM – 8 PM on Monday", facts)).toBe(true);
    expect(flagged("Monday: 9 AM – 8 PM", facts)).toBe(true);
    expect(flagged("We are closed on Monday.", facts)).toBe(true);
    // A class time matching stated hours passed before and
    // still passes — now because it is not a claim at all.
    expect(flagged("Our free class runs 10 AM – 11 AM on Monday.", "Monday 9 AM to 5 PM")).toBe(false);
  });

  it("sibling doors: every pattern's event shape stands", () => {
    for (const page of [
      "Our free class runs 10 AM – 11 AM on weekdays.",
      "Yoga sessions meet 6 PM – 7 PM on Tuesdays.",
      "The workshop is held 10 AM – 11 AM daily.",
      "Puppy class: Saturday 10 AM – 11 AM",
      "Class on Monday: 10 AM – 11 AM",
      "Yoga: Mondays 6 PM – 7 PM",
      "Free class: 10 AM – 11 AM on Monday.",
      "Class weekdays 10 AM – 11 AM",
      "Sessions: Weekdays 10 AM – 11 AM",
      "Book a class 10 AM – 11 AM on Monday.",
      "Join us Saturday 10 AM – 11 AM for puppy class",
      "Happy hour weekdays 4 PM – 6 PM",
      "Lunch special Monday 11 AM – 2 PM",
      "Our free class is closed on Monday.",
      "Puppy Classes Saturday 10 AM – 11 AM",
      "Training sessions start 6 PM – 7 PM on Wednesdays.",
      "Open house Saturday 10 AM – 11 AM",
      "Grand opening Saturday 10 AM – 11 AM",
    ]) {
      expect(flagged(page, facts), page).toBe(false);
    }
  });

  it("availability stays checked; discourse labels do not own rows", () => {
    expect(flagged("Appointments are available 9 AM – 8 PM on Monday.", facts)).toBe(true);
    expect(flagged("Free consultations Monday 10 AM – 11 AM", facts)).toBe(true);
    expect(flagged("Note: Monday 9 AM – 8 PM", facts)).toBe(true);
    expect(flagged("Hours: Monday 9 AM – 8 PM", facts)).toBe(true);
    expect(flagged("Opening Hours Monday 9 AM – 8 PM", facts)).toBe(true);
  });

  it("list inheritance: class rows belong to their label until framing intervenes", () => {
    expect(
      flagged("Classes Monday: 10 AM – 11 AM Tuesday: 10 AM – 11 AM", facts),
    ).toBe(false);
    expect(
      flagged(
        "Puppy class: Saturday 10 AM – 11 AM Opening Hours Monday: 9 AM – 8 PM",
        facts,
      ),
    ).toBe(true);
    expect(
      flagged("Puppy class: Saturday 10 AM – 11 AM. Monday: 9 AM – 8 PM", facts),
    ).toBe(true);
  });

  it("event rows never shield a genuine hours claim beside them", () => {
    expect(
      flagged("Our free class runs 10 AM – 11 AM on Monday. Open Monday 9 AM – 8 PM.", facts),
    ).toBe(true);
    expect(
      hoursClaimsInText("Our free class runs 10 AM – 11 AM on Monday. Monday: 9 AM – 5 PM").map(
        (c) => c.text,
      ),
    ).toEqual(["Monday: 9 AM – 5 PM"]);
  });
});

/**
 * PR #1362 round 22 (Larry order, 2026-12-24): the round-21
 * activity exclusion was over-broad in four directions —
 * genuine opening-hours statements were read as activity
 * times and went unchecked. Rules, stated before the fix,
 * extending round 21's R1–R3:
 *  R4 Boundaries keep their strength. The visible-text
 *     projection preserves markup boundaries: inline and
 *     list/table-row markup is a space, block markup a line
 *     break, heading/sectioning markup a section break.
 *     List inheritance (R3) never crosses a section break,
 *     a statement boundary, hours framing, or gap words
 *     that are not list furniture ("Visit the shop"
 *     between rows ends the list); across a block break it
 *     continues only from a label-form row, and after a
 *     sentence-form event it needs a list joiner (comma or
 *     and/or). A heading or label segment governing the
 *     first row under it assigns that row: an activity
 *     heading ("Classes") makes its rows activity rows, an
 *     hours heading keeps them checked.
 *  R5 Availability labels stay checked with or without the
 *     colon (extending R2): appointments, consultations,
 *     bookings, reservations, walk-ins, drop-offs, and
 *     pickups assert when customers are served. A label
 *     naming an activity ("Class appointments:") is still
 *     that activity's row.
 *  R6 A bare business noun is the business, not an
 *     activity: "clinic"/"practice" with only an article
 *     or possessive before it — as a label ("Clinic:
 *     Monday …") or a subject ("The clinic is closed on
 *     Monday") — states opening hours and is checked. A
 *     qualified form ("Vaccination clinic:", "Yoga
 *     practice:") names a session and stays excluded.
 *     Gathering nouns (club, camp, group, program) keep
 *     the activity reading.
 *  R7 Opening-hours framing inside the matched claim wins
 *     over an earlier activity clause ("Classes are
 *     available by reservation, and we are open weekdays
 *     …" flags), and a scheduling/booking verb must govern
 *     the claim directly: only scheduling furniture (held,
 *     scheduled, on, every, from, …) may stand between the
 *     verb or booked activity and the claim — a new clause
 *     ("Book a class today, Monday: …") ends the activity
 *     statement.
 */
describe("round 22 — the activity exclusion never swallows genuine hours", () => {
  const facts =
    "Monday 9 AM to 5 PM. Tuesday 9 AM to 5 PM. Wednesday 9 AM to 5 PM. Thursday 9 AM to 5 PM. Friday 9 AM to 5 PM. Closed Saturday. Closed Sunday.";
  const flaggedHtml = (html: string) =>
    validateNoFabricatedContent({
      files: [{ path: "index.html", content: html }],
      providedFacts: facts,
    })
      .violations.map((v) => v.section)
      .includes("Opening hours");

  it("claim 1: a shop-hours section after a class row is checked", () => {
    expect(
      flaggedHtml(
        "<p>Our free class runs 10 AM – 11 AM on Saturday</p><section><h2>Visit the shop</h2><p>Monday: 9 AM – 8 PM</p></section>",
      ),
    ).toBe(true);
    // The same crossing without the heading or section: a
    // sentence-form event does not lend its reading across a
    // block break, or across heading words in the gap.
    expect(
      flaggedHtml(
        "<p>Our free class runs 10 AM – 11 AM on Saturday</p><p>Monday: 9 AM – 8 PM</p>",
      ),
    ).toBe(true);
    expect(
      flagged(
        "Puppy class: Saturday 10 AM – 11 AM Visit the shop Monday: 9 AM – 8 PM",
        facts,
      ),
    ).toBe(true);
    expect(
      flaggedHtml(
        "<p>Puppy class: Saturday 10 AM – 11 AM</p><section><p>Monday: 9 AM – 8 PM</p></section>",
      ),
    ).toBe(true);
  });

  it("claim 1 controls: genuine class lists and headings stand", () => {
    for (const html of [
      "<ul><li>Classes Monday: 10 AM – 11 AM</li><li>Tuesday: 10 AM – 11 AM</li></ul>",
      "<div>Classes Monday: 10 AM – 11 AM</div><div>Tuesday: 10 AM – 11 AM</div>",
      "<h2>Classes</h2><ul><li>Monday: 10 AM – 11 AM</li><li>Tuesday: 10 AM – 11 AM</li></ul>",
      "<table><tr><td>Classes</td><td>Monday 10 AM – 11 AM</td></tr><tr><td></td><td>Tuesday 10 AM – 11 AM</td></tr></table>",
    ]) {
      expect(flaggedHtml(html), html).toBe(false);
    }
    expect(
      flagged("Sessions meet Monday 10 AM – 11 AM and Tuesday 10 AM – 11 AM", facts),
    ).toBe(false);
    expect(
      flaggedHtml("<h2>Visit the shop</h2><p>Monday: 9 AM – 8 PM</p>"),
    ).toBe(true);
    expect(
      flaggedHtml("<h2>Opening Hours</h2><p>Monday: 9 AM – 8 PM</p>"),
    ).toBe(true);
  });

  it("claim 2: availability labels stay checked with the colon", () => {
    for (const page of [
      "Appointments: Monday 9 AM – 8 PM",
      "Appointment: Monday 9 AM – 8 PM",
      "Consultations: Monday 9 AM – 8 PM",
      "Consultation: Monday 9 AM – 8 PM",
      "Bookings: Monday 9 AM – 8 PM",
      "Reservations: Monday 9 AM – 8 PM",
      "Walk-ins: Monday 9 AM – 8 PM",
    ]) {
      expect(flagged(page, facts), page).toBe(true);
    }
    // A label naming an activity is still that activity's row.
    expect(flagged("Class appointments: Saturday 10 AM – 11 AM", facts)).toBe(false);
    expect(flagged("Puppy class: Saturday 10 AM – 11 AM", facts)).toBe(false);
  });

  it("claim 3: a bare business noun's closure is opening hours", () => {
    for (const page of [
      "The clinic is closed on Monday.",
      "The practice is closed on Monday.",
      "Clinic: Closed Monday",
      "Clinic: Monday 9 AM – 8 PM",
      "Our clinic: Monday 9 AM – 8 PM",
    ]) {
      expect(flagged(page, facts), page).toBe(true);
    }
    // Qualified forms name a session; gathering nouns keep
    // the activity reading (stated limit).
    for (const page of [
      "Our free class is closed on Monday.",
      "Vaccination clinic: Saturday 10 AM – 11 AM",
      "Yoga practice: Saturday 10 AM – 11 AM",
      "The vaccination clinic is closed on Monday.",
      "The club is closed on Monday.",
    ]) {
      expect(flagged(page, facts), page).toBe(false);
    }
  });

  it("claim 4: framing inside the claim wins; verbs must govern directly", () => {
    for (const page of [
      "Classes are available by reservation, and we are open weekdays 9 AM – 8 PM.",
      "Class sizes are small, and we are open weekdays 9 AM – 8 PM.",
      "Book a class today, we are open weekdays 9 AM – 8 PM.",
      "Book a class today, Monday: 9 AM – 8 PM",
      "Class registration is open weekdays 9 AM – 8 PM.",
    ]) {
      expect(flagged(page, facts), page).toBe(true);
    }
    // Scheduling furniture between verb and claim stands.
    for (const page of [
      "The class is scheduled for Monday 10 AM – 11 AM.",
      "The workshop is held on Saturday 10 AM – 11 AM.",
      "Yoga sessions meet every Tuesday 6 PM – 7 PM.",
      "Our class runs from 10 AM – 11 AM on Monday.",
      "Book a class 10 AM – 11 AM on Monday.",
      "Join us Saturday 10 AM – 11 AM for puppy class",
    ]) {
      expect(flagged(page, facts), page).toBe(false);
    }
    // An activity clause after genuine hours changes nothing.
    expect(
      flagged(
        "We are open weekdays 9 AM – 8 PM, and classes run 10 AM – 11 AM on Saturday.",
        facts,
      ),
    ).toBe(true);
  });
});
