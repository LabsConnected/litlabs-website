import { describe, expect, it } from "vitest";
import { validateNoFabricatedContent } from "./fabrication-guard";
import {
  settleFabricationWithPlaceholders,
  substituteUnverifiedFacts,
} from "./placeholder-settlement";

/**
 * PR #1362 follow-up, Fix 2 (Larry order, 2026-12-22): the
 * placeholder settlement's hours rule is the shared parser
 * now. Settlement used to carry its OWN trace test — the
 * retired round-1 rule (the weekday appears in the facts +
 * the facts contain any digit) that round 2 removed from the
 * guard for laundering invented hours: facts stating "Open
 * Monday 9 AM to 5 PM" made settlement treat a page's
 * "Monday: 8 AM – 8 PM" as provided and leave it standing.
 * Settlement now judges hours through the guard's own trace
 * (hoursClaimIsTraceable over parseBusinessHours, guard
 * profile) — including Fix 1's exact-range rule — so a stored
 * page cannot keep, or acquire, hours the schedule does not
 * state.
 */

const sub = (html: string, facts: string) =>
  substituteUnverifiedFacts({
    files: [{ path: "index.html", content: html }],
    providedFacts: facts,
  });

describe("fix 2 — the retired weekday+digit rule no longer passes invented hours", () => {
  // The old settlement rule traced this claim: the facts name
  // Monday and contain digits. The hours are nevertheless
  // invented — the facts state 9–5, the page claims 8–8.
  const facts = "Open Monday 9 AM to 5 PM.";
  const page = `<html><body><p>Monday: 8 AM – 8 PM</p></body></html>`;

  it("the guard flags the claim (it always did — its rule was never the retired one)", () => {
    const guard = validateNoFabricatedContent({
      files: [{ path: "index.html", content: page }],
      providedFacts: facts,
    });
    expect(guard.violations.map((v) => v.section)).toContain("Opening hours");
  });

  it("settlement now substitutes the invented hours the old rule would have left standing", () => {
    const { files, substitutions } = sub(page, facts);
    expect(substitutions.filter((s) => s.kind === "hours")).toHaveLength(1);
    expect(files[0].content).toContain("[Your opening hours]");
    expect(files[0].content).not.toContain("8 AM");
    expect(files[0].content).not.toContain("8 PM");
    // The day label survives; only the invented times are marked.
    expect(files[0].content).toContain("Monday: [Your opening hours]");
  });

  it("end to end, the build now settles instead of blocking on a claim settlement could not see", () => {
    const files = [{ path: "index.html", content: page }];
    const guard = validateNoFabricatedContent({ files, providedFacts: facts });
    const result = settleFabricationWithPlaceholders({
      files,
      violations: guard.violations,
      providedFacts: facts,
    });
    expect(result.status).toBe("placeholder-completed");
    expect(result.remainingViolations).toEqual([]);
    expect(result.changedFiles[0].content).toContain("[Your opening hours]");
  });
});

describe("fix 2 — hours that trace to the normalized schedule are untouched", () => {
  const facts = "Open Monday 9 AM to 5 PM.";
  it("an exactly stated row is left byte-identical", () => {
    const page = `<html><body><p>Monday: 9 AM – 5 PM</p></body></html>`;
    const { files, substitutions } = sub(page, facts);
    expect(substitutions).toEqual([]);
    expect(files[0].content).toBe(page);
  });

  it("a closed day the facts actually close is left standing", () => {
    const closedFacts = "Open Tuesday 9 AM to 5 PM. Closed on Mondays.";
    const page = `<html><body><p>Closed on Mondays</p></body></html>`;
    const { files, substitutions } = sub(page, closedFacts);
    expect(substitutions).toEqual([]);
    expect(files[0].content).toBe(page);
  });
});

describe("fix 2 — a closure the facts never stated is substituted (old rule traced it)", () => {
  // Facts mention Sunday (with digits) — enough for the old
  // weekday+digit rule — but they state Sunday OPEN and close
  // only Monday. The page's "Closed on Sundays" is invented.
  const facts = "Open Sunday 10 AM to 2 PM. Closed on Mondays.";
  const page = `<html><body><p>Closed on Sundays</p></body></html>`;
  it("settlement substitutes the invented closure", () => {
    const { files, substitutions } = sub(page, facts);
    expect(substitutions.filter((s) => s.kind === "hours")).toHaveLength(1);
    expect(files[0].content).toContain("[Your opening hours]");
    expect(files[0].content).not.toMatch(/Closed on Sundays/i);
  });
});

describe("fix 2 — settlement applies Fix 1's exact-range rule to split shifts", () => {
  const facts = "Monday: 9 AM to 1 PM, 2 PM to 5 PM.";
  it("a stitched continuous claim over the closed gap is substituted", () => {
    const page = `<html><body><p>Monday: 9 AM – 5 PM</p></body></html>`;
    const { files, substitutions } = sub(page, facts);
    expect(substitutions.filter((s) => s.kind === "hours")).toHaveLength(1);
    expect(files[0].content).toContain("[Your opening hours]");
  });
  it("an exact stated range is untouched", () => {
    const page = `<html><body><p>Monday: 2 PM – 5 PM</p></body></html>`;
    const { files, substitutions } = sub(page, facts);
    expect(substitutions).toEqual([]);
    expect(files[0].content).toBe(page);
  });
});

/**
 * PR #1362 round 14 (Larry order, 2026-12-23): settlement
 * coverage. Settlement substitutes EVERY untraceable claim
 * occurrence, not the first: a tracing row never shields a
 * false closure beside it, a stitched row's unsupported range
 * is substituted with the claim, and a second fake phone /
 * example email / made-up address is substituted too. The
 * hours claim shapes are the guard's own enumeration, shared
 * so detection and substitution cannot drift.
 */
describe("round 14 — settlement substitutes every untraceable claim", () => {
  it("a false closure beside a tracing row is substituted, the row untouched", () => {
    const facts = "Monday 9 AM to 5 PM. Tuesday 10 AM to 2 PM.";
    const page = `<html><body><p>Monday: 09:00–17:00</p><p>Tuesday: Closed</p></body></html>`;
    const { files, substitutions } = sub(page, facts);
    expect(substitutions.filter((s) => s.kind === "hours")).toHaveLength(1);
    expect(files[0].content).toContain("Monday: 09:00–17:00");
    expect(files[0].content).toContain("Tuesday: [Your opening hours]");
    expect(files[0].content).not.toContain("Closed");
  });
  it("a stitched row with an unsupported range is substituted whole", () => {
    const facts = "Monday 9 AM to 1 PM";
    const page = `<html><body><p>Monday: 9 AM – 1 PM, 2 PM – 5 PM</p></body></html>`;
    const { files, substitutions } = sub(page, facts);
    expect(substitutions.filter((s) => s.kind === "hours")).toHaveLength(1);
    expect(files[0].content).toContain("Monday: [Your opening hours]");
    expect(files[0].content).not.toContain("2 PM");
  });
  it("a fully supported split-shift row is untouched", () => {
    const facts = "Monday: 9 AM to 1 PM, 2 PM to 5 PM.";
    const page = `<html><body><p>Monday: 9 AM – 1 PM, 2 PM – 5 PM</p></body></html>`;
    const { files, substitutions } = sub(page, facts);
    expect(substitutions).toEqual([]);
    expect(files[0].content).toBe(page);
  });
  it("every fake phone, example email, and made-up address is substituted", () => {
    const page =
      `<html><body><p>Call 231-555-0134 or 231-555-1234 or 616-555-9876.</p>` +
      `<p>Write to hello@example.com or sales@yourdomain.com.</p>` +
      `<p>Find us at 123 Main Street or 1234 Oak Avenue.</p></body></html>`;
    const { files, substitutions } = sub(page, "A dog grooming business in Spring Lake.");
    expect(substitutions.filter((s) => s.kind === "phone")).toHaveLength(2);
    expect(substitutions.filter((s) => s.kind === "email")).toHaveLength(2);
    expect(substitutions.filter((s) => s.kind === "address")).toHaveLength(2);
    expect(files[0].content).toContain("231-555-0134");
    expect(files[0].content).not.toContain("555-1234");
    expect(files[0].content).not.toContain("555-9876");
    expect(files[0].content).not.toContain("example.com");
    expect(files[0].content).not.toContain("yourdomain.com");
  });
});

describe("round 15 — settlement leaves valid hours plus closure untouched", () => {
  const facts = "Monday 9 AM to 5 PM. Closed on Sundays.";
  it("the claim page settles byte-identical: no substitution, no mangled 'on Sundays'", () => {
    const page =
      "<html><body><p>Monday: 9 AM – 5 PM</p><p>Closed on Sundays</p></body></html>";
    const { files, substitutions } = sub(page, facts);
    expect(substitutions).toEqual([]);
    expect(files[0].content).toBe(page);
  });
  it("a day-first closure row before a tracing row is untouched", () => {
    const page =
      "<html><body><p>Sunday: Closed</p><p>Monday: 9 AM – 5 PM</p></body></html>";
    const { files, substitutions } = sub(page, facts);
    expect(substitutions).toEqual([]);
    expect(files[0].content).toBe(page);
  });
  it("an invented closure after a tracing row is substituted, the row stands", () => {
    const openTuesday = "Monday 9 AM to 5 PM. Tuesday 10 AM to 2 PM.";
    const page =
      "<html><body><p>Monday: 9 AM – 5 PM</p><p>Closed on Tuesdays</p></body></html>";
    const { files, substitutions } = sub(page, openTuesday);
    expect(substitutions.filter((s) => s.kind === "hours")).toHaveLength(1);
    expect(files[0].content).toContain("Monday: 9 AM – 5 PM");
    expect(files[0].content).not.toMatch(/Closed on Tuesdays/i);
  });
});

describe("round 16 — settlement shares the quantifier and cross-row grammar", () => {
  it("a false quantifier closure is substituted, the tracing row stands", () => {
    const facts = "Monday 9 AM to 5 PM. Sunday 10 AM to 2 PM.";
    const page =
      "<html><body><p>Monday: 9 AM – 5 PM</p><p>Closed on every Sunday</p></body></html>";
    const { files, substitutions } = sub(page, facts);
    expect(substitutions.filter((s) => s.kind === "hours")).toHaveLength(1);
    expect(files[0].content).toContain("Monday: 9 AM – 5 PM");
    expect(files[0].content).not.toMatch(/Closed on every Sunday/i);
  });
  it("a stated quantifier closure is untouched", () => {
    const facts = "Monday 9 AM to 5 PM. Closed on Sundays.";
    const page =
      "<html><body><p>Monday: 9 AM – 5 PM</p><p>Closed on every Sunday</p></body></html>";
    const { files, substitutions } = sub(page, facts);
    expect(substitutions).toEqual([]);
    expect(files[0].content).toBe(page);
  });
  it("wrong Monday hours after a closure row are substituted, the closure row stands", () => {
    const facts = "Closed Monday. Tuesday 9 AM to 5 PM. Closed Sunday.";
    const page =
      "<html><body><p>Sunday: Closed</p><p>Monday, Tuesday: 9 AM – 5 PM</p></body></html>";
    const { files, substitutions } = sub(page, facts);
    expect(substitutions.filter((s) => s.kind === "hours")).toHaveLength(1);
    expect(files[0].content).toContain("Sunday: Closed");
    expect(files[0].content).not.toContain("9 AM");
  });
  it("a fully tracing closure row + list row is byte-identical", () => {
    const facts = "Closed Sunday. Monday 9 AM to 5 PM. Tuesday 9 AM to 5 PM.";
    const page =
      "<html><body><p>Sunday: Closed</p><p>Monday, Tuesday: 9 AM – 5 PM</p></body></html>";
    const { files, substitutions } = sub(page, facts);
    expect(substitutions).toEqual([]);
    expect(files[0].content).toBe(page);
  });
});

describe("round 17 — settlement substitutes false collective claims", () => {
  it("the claim itself: 'Open each day' over a closed Sunday is substituted", () => {
    const facts = "Monday 9 AM to 5 PM. Closed Sunday.";
    const page = "<html><body><p>Open each day 9 AM – 5 PM</p></body></html>";
    const { files, substitutions } = sub(page, facts);
    expect(substitutions.filter((s) => s.kind === "hours")).toHaveLength(1);
    expect(files[0].content).toContain("[Your opening hours]");
    expect(files[0].content).not.toContain("9 AM");
  });

  it("a true daily collective claim is untouched", () => {
    const page = "<html><body><p>Open each day 9 AM – 5 PM</p></body></html>";
    const { files, substitutions } = sub(page, "Open daily 9 AM to 5 PM");
    expect(substitutions).toEqual([]);
    expect(files[0].content).toBe(page);
  });

  it("a false weekday collective beside a tracing row is substituted, the row stands", () => {
    const facts = "Monday 9 AM to 5 PM. Closed Friday.";
    const page =
      "<html><body><p>Monday: 9 AM – 5 PM</p><p>Weekdays: 9 AM – 5 PM</p></body></html>";
    const { files, substitutions } = sub(page, facts);
    expect(substitutions.filter((s) => s.kind === "hours")).toHaveLength(1);
    expect(files[0].content).toContain("Monday: 9 AM – 5 PM");
    expect(files[0].content).not.toContain("Weekdays");
  });
});

describe("round 18 — settlement leaves valid collective pages byte-identical", () => {
  it("the claim itself: correct table hours are untouched", () => {
    const facts = "Monday 9 AM to 5 PM. Closed weekends.";
    const page =
      "<html><body><table><tr><td>Monday</td><td>9 AM – 5 PM</td></tr>" +
      "<tr><td>Weekends</td><td>Closed</td></tr></table></body></html>";
    const { files, substitutions } = sub(page, facts);
    expect(substitutions).toEqual([]);
    expect(files[0].content).toBe(page);
  });

  it("reformatted daily hours are untouched", () => {
    const page = "<html><body><p>Open each day 9 AM – 5 PM</p></body></html>";
    const { files, substitutions } = sub(page, "open each day 9 am to 5 pm");
    expect(substitutions).toEqual([]);
    expect(files[0].content).toBe(page);
  });

  it("a correct timeless opening-days statement is untouched; a false one is substituted", () => {
    const page = "<html><body><p>We are open on weekdays</p></body></html>";
    const ok = sub(page, "Open weekdays 9 AM to 5 PM");
    expect(ok.substitutions).toEqual([]);
    expect(ok.files[0].content).toBe(page);
    const bad = sub(page, "Open Monday to Thursday 9 AM to 5 PM. Closed Friday.");
    expect(bad.substitutions.filter((s) => s.kind === "hours")).toHaveLength(1);
    expect(bad.files[0].content).toContain("[Your opening hours]");
  });

  it("semicolon-separated schedules are untouched; a wrong weekend range is substituted alone", () => {
    const facts = "Weekdays 9 AM to 5 PM. Weekends 10 AM to 2 PM.";
    const page =
      "<html><body><p>Weekdays: 9 AM – 5 PM; 10 AM – 2 PM on weekends</p></body></html>";
    const ok = sub(page, facts);
    expect(ok.substitutions).toEqual([]);
    expect(ok.files[0].content).toBe(page);
    const wrong =
      "<html><body><p>Weekdays: 9 AM – 5 PM; 8 AM – 8 PM on weekends</p></body></html>";
    const bad = sub(wrong, facts);
    expect(bad.substitutions.filter((s) => s.kind === "hours")).toHaveLength(1);
    expect(bad.files[0].content).toContain("Weekdays: 9 AM – 5 PM");
    expect(bad.files[0].content).not.toContain("8 AM");
  });
});

describe("round 19 — settlement shares the collective-binding, split-shift, and exception rules", () => {
  it("a Saturday row invented from a booking clause is substituted; Monday stands", () => {
    const facts = "Monday 9 AM to 5 PM, online booking available each day";
    const page =
      "<html><body><p>Monday: 9 AM – 5 PM</p><p>Saturday: 9 AM – 5 PM</p></body></html>";
    const { files, substitutions } = sub(page, facts);
    expect(substitutions.filter((s) => s.kind === "hours")).toHaveLength(1);
    expect(files[0].content).toContain("Monday: 9 AM – 5 PM");
    expect(files[0].content).toContain("Saturday: [Your opening hours]");
  });

  it("an invented split-shift afternoon before a closure row is substituted whole", () => {
    const facts = "Open weekdays 9 AM to 1 PM. Closed weekends.";
    const page =
      "<html><body><p>Weekdays: 9 AM – 1 PM, 2 PM – 5 PM</p><p>Weekends: Closed</p></body></html>";
    const { files, substitutions } = sub(page, facts);
    expect(substitutions.filter((s) => s.kind === "hours")).toHaveLength(1);
    expect(files[0].content).not.toContain("2 PM");
    expect(files[0].content).toContain("Weekends: Closed");
  });

  it("the correct split shift before the closure row is untouched", () => {
    const facts = "Open weekdays 9 AM to 1 PM, 2 PM to 5 PM. Closed weekends.";
    const page =
      "<html><body><p>Weekdays: 9 AM – 1 PM, 2 PM – 5 PM</p><p>Weekends: Closed</p></body></html>";
    const { files, substitutions } = sub(page, facts);
    expect(substitutions).toEqual([]);
    expect(files[0].content).toBe(page);
  });

  it("a timeless all-days claim over excepted facts is substituted", () => {
    const page = "<html><body><p>We are open each day</p></body></html>";
    for (const facts of ["Open daily except Sunday", "Open daily, no Sunday hours"]) {
      const { files, substitutions } = sub(page, facts);
      expect(substitutions.filter((s) => s.kind === "hours"), facts).toHaveLength(1);
      expect(files[0].content).toContain("[Your opening hours]");
    }
  });
});

/**
 * PR #1362 round 21 (Larry order, 2026-12-24): settlement
 * inherits the event-time reading through the same matcher
 * (hoursClaimsInText) — an activity's time is never
 * substituted, byte-identical, while genuine invented
 * opening hours beside it still settle.
 */
describe("round 21 — settlement never overwrites an event time", () => {
  const facts = "Monday 9 AM to 5 PM. Closed Saturday. Closed Sunday.";

  it("the claim itself: the class time stands byte-identical", () => {
    const page = "<p>Our free class runs 10 AM – 11 AM on Monday.</p>";
    const { files, substitutions } = sub(page, facts);
    expect(files[0].content).toBe(page);
    expect(substitutions.filter((s) => s.kind === "hours")).toHaveLength(0);
  });

  it("event rows of every shape stand; invented hours beside them settle", () => {
    for (const page of [
      "<p>Puppy class: Saturday 10 AM – 11 AM</p>",
      "<p>Yoga sessions meet 6 PM – 7 PM on Tuesdays.</p>",
      "<p>Our free class is closed on Monday.</p>",
    ]) {
      const { files, substitutions } = sub(page, facts);
      expect(files[0].content, page).toBe(page);
      expect(substitutions.filter((s) => s.kind === "hours"), page).toHaveLength(0);
    }
    const mixed =
      "<p>Our free class runs 10 AM – 11 AM on Monday.</p><p>Monday: 9 AM – 8 PM</p>";
    const { files } = sub(mixed, facts);
    expect(files[0].content).toContain("Our free class runs 10 AM – 11 AM on Monday.");
    expect(files[0].content).toContain("Monday: [Your opening hours]");
  });
});

/**
 * PR #1362 round 22 (Larry order, 2026-12-24): settlement
 * inherits the narrowed activity exclusion through the same
 * matcher — genuine hours a class row used to hide now
 * settle, while the class time itself stands byte-identical.
 */
describe("round 22 — settlement reaches the hours the exclusion hid", () => {
  const facts = "Monday 9 AM to 5 PM. Closed Saturday. Closed Sunday.";

  it("claim 1: the shop row settles; the class time stands", () => {
    const page =
      "<p>Our free class runs 10 AM – 11 AM on Saturday</p><section><h2>Visit the shop</h2><p>Monday: 9 AM – 8 PM</p></section>";
    const { files, substitutions } = sub(page, facts);
    expect(files[0].content).toContain(
      "Our free class runs 10 AM – 11 AM on Saturday",
    );
    expect(files[0].content).toContain("Monday: [Your opening hours]");
    expect(substitutions.filter((s) => s.kind === "hours")).toHaveLength(1);
  });

  it("claims 2 and 3: appointment label and clinic closure settle", () => {
    const appt = sub("<p>Appointments: Monday 9 AM – 8 PM</p>", facts);
    expect(appt.files[0].content).toContain(
      "Appointments: Monday [Your opening hours]",
    );
    const clinic = sub("<p>The clinic is closed on Monday.</p>", facts);
    expect(clinic.files[0].content).toContain(
      "The clinic is [Your opening hours].",
    );
  });

  it("a genuine class list stands byte-identical", () => {
    const page =
      "<ul><li>Classes Monday: 10 AM – 11 AM</li><li>Tuesday: 10 AM – 11 AM</li></ul>";
    const { files, substitutions } = sub(page, facts);
    expect(files[0].content).toBe(page);
    expect(substitutions.filter((s) => s.kind === "hours")).toHaveLength(0);
  });
});
