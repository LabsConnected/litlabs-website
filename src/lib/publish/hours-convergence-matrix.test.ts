import { describe, expect, it } from "vitest";
import { parseBusinessHours } from "../business-hours";
import { parseBriefHours } from "../litt-intelligence/site-compose";
import {
  hoursClaimDaySet,
  hoursClaimsInText,
  validateNoFabricatedContent,
  visibleTextProjection,
} from "./fabrication-guard";
import { substituteUnverifiedFacts } from "./placeholder-settlement";

/**
 * PR #1362 convergence audit (Larry directive, 2026-12-24):
 * "audit the entire affected parser locally against a
 * comprehensive regression matrix instead of fixing
 * individual examples repeatedly. Batch all related fixes
 * before pushing. I want convergence, not another endless
 * patch cycle."
 *
 * This file is that matrix for the whole hours-claim
 * surface: claim enumeration, guard trace, settlement
 * substitution, placeholder classes, composer row tracing
 * inputs, and bound accounting. It crosses statement
 * shapes × markup boundaries × heading/label classes ×
 * activity forms × closures × facts-side shapes, and it
 * pins the parser's remaining limits as behaviour (last
 * describe block). It was run against 040a52e first; the
 * failure classes it found, and the rules that close
 * them, extending rounds 21–22 (R1–R7):
 *
 *  R8 Placeholder and fingerprint phrases read across
 *     markup boundaries. A phrase a visitor reads as one
 *     phrase ("Sample<br>review", "[Your<br>opening
 *     hours]", "Sarah<br>Chen") is one phrase to the
 *     guard: the separator between its words may be
 *     whitespace (space, line break, section break) or a
 *     tag. The "[Your price]" exemption reads the same
 *     way. Class 13's script/comment exclusion stands.
 *  R9 An event name heading its row is label form.
 *     "Open house: Saturday …", bare row-initial "Open
 *     house Saturday …", a table cell "Open house", and
 *     an "Open House" heading assign their row to the
 *     event, and following list rows inherit that reading
 *     (R3) exactly as a class label's rows do. The same
 *     event name embedded in a sentence ("Join us for an
 *     open house Saturday …") is sentence form and lends
 *     nothing across a row break.
 *  R10 A sentence never governs. The segment governing
 *     the first row under it must be a label-like noun
 *     phrase: no sentence-ending punctuation, no finite
 *     clause ("We offer classes for all ages.", "Our
 *     classes are fun."). A prior section's sentence
 *     therefore never labels the next section's hours,
 *     and an intervening sentence ends a heading's
 *     governorship — the row is checked, which is the
 *     honest outcome (flagged or substituted, never
 *     silently passed). The rule is uniform: it reads
 *     the segment's shape, not which element carried it.
 *  R11 Heading/label classification order. Discourse
 *     labels, availability labels, and hours framing
 *     ("Clinic Opening Hours", "Class Hours", "Practice
 *     Hours") keep their rows checked even when an
 *     activity or business noun stands in the same
 *     segment; a business noun named with its schedule
 *     ("Clinic Schedule") is the business's schedule.
 *     Named events ("Open House", "Grand Opening",
 *     "Happy Hour(s)") and activity-named labels ("Class
 *     appointments:", "Class Schedule") assign their
 *     rows to the activity. One classification, both
 *     doors (colon label and governing segment).
 *  R12 Venue wording is furniture, not a new statement.
 *     An invitation's activity suffix may carry a venue
 *     phrase ("… for puppy class at our studio", "… in
 *     the park", "… downtown"), a booking may name the
 *     venue before the claim ("Book a class at our
 *     studio Saturday …"), and an activity subject may
 *     carry its venue before its verb ("Puppy class at
 *     the downtown studio runs …"). A venue phrase
 *     carries no day, time, hours framing, or comma
 *     clause — those end the activity statement as
 *     before (R7).
 *  R13 Framing inside the claim defeats inheritance.
 *     List inheritance (R3/R4/R7) assigns only a bare
 *     row. A row carrying its own explicit opening
 *     framing ("Open weekdays 9 AM – 8 PM" after an
 *     open-house row, at any boundary shape) is checked
 *     on its own statement, exactly as R2/R7/R11 state;
 *     inheritance never overrides framing the row
 *     itself carries.
 *  R14 R10 reads sentence shape, not verb presence. A
 *     noun-phrase heading with a trailing relative
 *     clause ("Workshops We Offer", "Classes You Can
 *     Take", "Workshops Our Staff Offers") is still a
 *     label and governs its row; a
 *     genuine sentence — pronoun-first ("We offer
 *     classes"), copula main clause ("Classes are
 *     fun"), a second finite verb after the relative
 *     clause ("Classes we offer are fun"), or a
 *     question — never governs.
 *  R15 A singular "… Time" label names an activity
 *     period. "Story Time:", "Craft Time:", "Toddler
 *     Time:" assign their row to the named activity at
 *     both doors, as L4's activity reading states;
 *     the schedule/times check no longer returns null
 *     before that reading. Framing, availability, and
 *     business/seasonal/availability heads ("Closing
 *     Time", "Business Time", "Holiday Time",
 *     "Delivery Time") stay checked,
 *     and plural "… Times" / "… Schedule" still
 *     require an activity noun (L4).
 *  R16 Availability "… Time" heads stay checked as a
 *     class, and an unclassifiable head is checked,
 *     never silently excluded. R15's default is
 *     inverted: a singular "… Time" segment assigns its
 *     row to an activity only when its head positively
 *     names an activity period ("Story Time", "Craft
 *     Time", "Play Time") or an activity noun ("Class
 *     Time"). Customer-access heads — visiting, last
 *     entry, admission, entry, doors, check-in,
 *     drop-off, pickup, arrival, departure, boarding —
 *     assert when customers are served and stay checked
 *     at both doors, with or without "Time"
 *     ("Admissions:", "Visiting:"). A head in neither
 *     class ("Wait Time", "Lead Time", "Zebra Time") is
 *     checked: invented hours must not pass silently,
 *     and a genuine activity period outside the
 *     positive lexicon is flagged or substituted, never
 *     passed (L3's direction).
 *  R17 Sentence shape is read by structure, not by a
 *     finite-verb lexicon. A governing segment (or
 *     colon label) assigns its row only when it is a
 *     clean noun phrase: a head noun with at most one
 *     plain modifier (further modifiers are determiners,
 *     possessives, adverbial adjectives, -ing forms, or
 *     activity nouns), followed only by noun-phrase
 *     furniture — prepositional phrases, adverbs,
 *     participle phrases, conjunctions, schedule/times
 *     suffixes — or by a relative clause whose remainder
 *     after its verb is that same furniture ("Workshops
 *     We Offer", "Classes We Offer Weekly", "Classes
 *     We Offer for Kids"). Further clause material
 *     after the relative verb ("Classes we offer fill
 *     quickly"), a non-furniture tail after the head
 *     noun ("Classes fill quickly", "Our classes fill
 *     quickly", "Tours depart daily"), a pronoun-first
 *     clause, or a plain modifier stack that reads as
 *     subject-verb ("Staff lead classes") is a sentence:
 *     it never governs, at either door, whatever verb
 *     it carries. When shape is uncertain the row is
 *     checked.
 *
 * CLOSED LIMITS — input classes deliberately not read or
 * not checked, and why each is honest rather than wrong.
 * A reviewer claim inside a stated limit is a limit, not
 * a defect; outside it, a defect.
 *  L1 Pure collective closures ("Closed on weekends",
 *     "Weekends: Closed") are outside the claim grammar
 *     (rounds 15–17). They assert no clock time; a timed
 *     claim beside them is enumerated and checked.
 *  L2 A generic named-thing colon label owns its row
 *     ("Location: Monday 9 AM – 8 PM", "Services: …"):
 *     the label rule cannot tell a place label from an
 *     activity label. Hours, availability, discourse,
 *     and business-noun labels are the exceptions (R11).
 *  L3 The activity vocabulary is a bounded head-noun
 *     lexicon. An activity named outside it, with no
 *     label colon and no scheduling verb, can still be
 *     read as hours and checked — flagged or
 *     substituted, never silently passed.
 *  L4 A schedule or plural-times heading governs only
 *     when it names an activity noun ("Class
 *     Schedule", "Class Times"). "Yoga Schedule",
 *     "Grooming Schedule", "Story Times", and kin are
 *     checked: a named schedule is as likely the
 *     business's availability as an activity's, and
 *     checking is the honest reading. The singular
 *     "… Time" form names the activity period itself
 *     and is R15, not this limit.
 *  L5 Qualified business nouns keep the session reading
 *     ("Dental clinic: Monday …", "Vaccination clinic:
 *     …") and gathering-noun closures keep the activity
 *     reading ("The club is closed on Monday"). The
 *     bare noun is the business (R6); the qualified noun
 *     names a session.
 *  L6 A heading governs the first row under it only
 *     with no intervening sentence (R10). "Classes"
 *     over an intro sentence over a class row checks
 *     the row. Same for a label segment: one segment,
 *     immediately governing, or nothing.
 *  L7 List inheritance needs list shape: a bare day row
 *     after a label-form activity row with only list
 *     furniture between reads as that label's next row,
 *     including across block markup. A heading, section
 *     break, framing — in the gap or inside the row
 *     itself (R13) — statement boundary, or gap words
 *     return it to the hours grammar (R4).
 *  L8 Non-hours fact patterns (contact details, ratings,
 *     years, review counts) read contiguous text. A
 *     token split by markup inside those classes
 *     ("300<br>reviews") is not read; the hours and
 *     placeholder surfaces, which the projection was
 *     built for, read across boundaries (R8). No class
 *     ever passes a claim it did read untraceably.
 *  L9 Facts-side grammar limits stand as rounds 10–20
 *     left them: bare "12–5" reads as stored (Larry's
 *     bare-12 fix is queued separately, behaviour
 *     frozen), collective phrasings outside the accepted
 *     set ("all week", "throughout the week") state no
 *     collective, negation forms beyond the stated set
 *     are unread, and an unaccounted element unstated
 *     the whole schedule (the bound) rather than
 *     guessing — "By appointment" is the honest
 *     fallback.
 *  L10 Verbatim provenance: a claim the owner stated
 *     word-for-word traces by provenance unless the
 *     facts schedule contradicts it (round 19). The
 *     owner's own words are the facts.
 */

const FACTS =
  "Monday 9 AM to 5 PM. Tuesday 9 AM to 5 PM. Wednesday 9 AM to 5 PM. " +
  "Thursday 9 AM to 5 PM. Friday 9 AM to 5 PM. Closed Saturday. Closed Sunday.";

const sectionsOf = (html: string, facts = FACTS, opts: object = {}) =>
  validateNoFabricatedContent({
    files: [{ path: "index.html", content: html }],
    providedFacts: facts,
    ...opts,
  }).violations.map((v) => v.section);

const hoursFlagged = (html: string, facts = FACTS) =>
  sectionsOf(html, facts).includes("Opening hours");

const claimsOf = (html: string) =>
  hoursClaimsInText(visibleTextProjection(html)).map((c) =>
    c.text.trim().replace(/\s+/g, " "),
  );

const settled = (html: string, facts = FACTS) =>
  substituteUnverifiedFacts({
    files: [{ path: "index.html", content: html }],
    providedFacts: facts,
  });

const P = (s: string) => `<p>${s}</p>`;

// ─── A. Claim enumeration shapes (plain statements) ──────

describe("matrix A — enumeration shapes", () => {
  const enumerated: Array<[string, string[], boolean]> = [
    ["Monday: 9 AM – 8 PM", ["Monday: 9 AM – 8 PM"], true],
    ["9 AM – 8 PM on Monday", ["9 AM – 8 PM on Monday"], true],
    ["Open weekdays 9 AM – 8 PM", ["Open weekdays 9 AM – 8 PM"], true],
    ["Weekdays: 9 AM – 8 PM", ["Weekdays: 9 AM – 8 PM"], true],
    ["9 AM – 8 PM on weekdays", ["9 AM – 8 PM on weekdays"], true],
    ["Monday | 9 AM – 8 PM", ["Monday | 9 AM – 8 PM"], true],
    ["Monday, Tuesday: 9 AM – 8 PM", ["Monday, Tuesday: 9 AM – 8 PM"], true],
    ["Monday to Friday: 9 AM – 8 PM", ["Monday to Friday: 9 AM – 8 PM"], true],
    ["Closed on Sunday", ["Closed on Sunday"], false],
    ["Sunday: Closed", ["Sunday: Closed"], false],
    ["Closed on every Sunday", ["Closed on every Sunday"], false],
    ["Every Sunday: Closed", ["Every Sunday: Closed"], false],
    ["Weekdays: 9 AM – 1 PM, 2 PM – 8 PM", ["Weekdays: 9 AM – 1 PM, 2 PM – 8 PM"], true],
    ["Open each day 9 AM – 8 PM", ["Open each day 9 AM – 8 PM"], true],
    ["Open on weekdays", ["open on weekdays"], false],
    ["9 AM – 8 PM | Monday", ["9 AM – 8 PM | Monday"], true],
    ["9 AM – 8 PM | weekdays", ["9 AM – 8 PM | weekdays"], true],
  ];
  for (const [page, expected, flagged] of enumerated) {
    it(`enumerates ${JSON.stringify(page)}`, () => {
      expect(claimsOf(P(page)).map((c) => c.toLowerCase())).toEqual(
        expected.map((c) => c.toLowerCase()),
      );
      expect(hoursFlagged(P(page)), page).toBe(flagged);
    });
  }

  it("a tracing statement enumerates and passes", () => {
    expect(claimsOf(P("Monday: 9 AM – 5 PM"))).toEqual(["Monday: 9 AM – 5 PM"]);
    expect(hoursFlagged(P("Monday: 9 AM – 5 PM"))).toBe(false);
    expect(hoursFlagged(P("Closed on Sunday"))).toBe(false);
  });

  it("every claim is checked: a tracing row never shields a false one", () => {
    expect(
      hoursFlagged(P("Monday: 9 AM – 5 PM Tuesday: 9 AM – 8 PM")),
    ).toBe(true);
    expect(
      hoursFlagged(P("Monday: 9 AM – 5 PM Closed on Tuesday")),
    ).toBe(true);
  });
});

// ─── B. Markup boundaries × genuine hours ────────────────

describe("matrix B — genuine wrong hours flag across every boundary", () => {
  const wrappers: Array<[string, string]> = [
    ["inline span", "<p><span>Monday</span> <span>9 AM – 8 PM</span></p>"],
    ["br", "<p>Monday<br>9 AM – 8 PM</p>"],
    ["paragraphs", "<p>Monday</p><p>9 AM – 8 PM</p>"],
    ["divs", "<div>Monday</div><div>9 AM – 8 PM</div>"],
    ["list row", "<ul><li>Monday: 9 AM – 8 PM</li></ul>"],
    ["table row", "<table><tr><td>Monday</td><td>9 AM – 8 PM</td></tr></table>"],
    ["heading + row", "<h2>Opening Hours</h2><p>Monday: 9 AM – 8 PM</p>"],
    ["section row", "<section><p>Monday: 9 AM – 8 PM</p></section>"],
    ["blockquote", "<blockquote>Monday: 9 AM – 8 PM</blockquote>"],
  ];
  for (const [name, html] of wrappers) {
    it(name, () => {
      expect(hoursFlagged(html), html).toBe(true);
    });
  }
});

// ─── C. Heading/label classification (R11) ───────────────

describe("matrix C — headings and labels classify one way at both doors", () => {
  // Checked: rows under these headings/labels are opening
  // hours, so a wrong Monday range flags.
  const checked = [
    "Opening Hours", "Clinic Opening Hours", "Clinic Hours", "Class Hours",
    "Practice Hours", "Hours", "Our Hours", "Business Hours", "Store Hours",
    "Shop Hours", "Appointment Hours", "Appointments", "Consultations",
    "Bookings", "Schedule", "Clinic Schedule", "Practice Schedule",
    "Opening Times", "Hours of Operation", "When We Are Open",
    "Visit Us", "Visit the Shop", "Location", "Services", "Note",
    // R15 exceptions: framing/business/seasonal "… Time"
    // heads stay checked at both doors.
    "Closing Time", "Business Time", "Holiday Time", "Clinic Time",
    "Delivery Time",
    // R16: customer-access "… Time" heads are
    // availability, checked at both doors; a head in
    // neither class is checked, never silently excluded.
    "Visiting Time", "Last Entry Time", "Admission Time", "Entry Time",
    "Doors Time", "Door Time", "Check-In Time", "Check In Time",
    "Drop-Off Time", "Pickup Time", "Pick-Up Time", "Arrival Time",
    "Departure Time", "Boarding Time", "Wait Time", "Response Time",
    "Turnaround Time", "Lead Time", "Service Time", "Appointment Time",
    "Zebra Time",
    // R16 sibling door: availability heads without
    // "Time" stay checked too, colon included.
    "Admissions", "Visiting", "Entry", "Last Entry", "Check-In",
    "Doors", "Arrival", "Boarding",
  ];
  for (const h of checked) {
    it(`heading "${h}" keeps its row checked`, () => {
      expect(hoursFlagged(`<h2>${h}</h2><p>Monday: 9 AM – 8 PM</p>`), h).toBe(true);
    });
    it(`label "${h}:" keeps its row checked`, () => {
      // Generic named-thing colon labels own their rows
      // (L2); the checked set here is the R11 exceptions.
      if (["Visit Us", "Visit the Shop", "Location", "Services"].includes(h)) return;
      expect(hoursFlagged(P(`${h}: Monday 9 AM – 8 PM`)), h).toBe(true);
    });
  }

  // Activity: rows under these headings/labels are the
  // activity's own times, excluded whole.
  const activity = [
    "Classes", "Puppy Class", "Yoga Classes", "Class Schedule",
    "Session Times", "Class Times", "Open House", "Grand Opening",
    "Happy Hour", "Happy Hours", "Class Appointments",
    // R15/R16: singular "… Time" names the activity
    // period only when its head positively does.
    "Story Time", "Craft Time", "Toddler Time", "Nap Time", "Tea Time",
    "Play Time", "Quiet Time", "Snack Time", "Circle Time", "Music Time",
    "Reading Time", "Free Time", "Family Time", "Class Time",
    "Session Time", "Lesson Time", "Workshop Time",
    // R14: noun phrase + trailing relative clause governs.
    "Workshops We Offer", "Classes We Offer", "Workshops That We Offer",
    "Classes You Can Take", "Workshops We Offer Weekly",
    "Lessons We Provide", "Tours We Run", "Workshops Our Staff Offers",
  ];
  for (const h of activity) {
    it(`heading "${h}" assigns its row to the activity`, () => {
      expect(hoursFlagged(`<h2>${h}</h2><p>Saturday: 10 AM – 11 AM</p>`), h).toBe(false);
      expect(claimsOf(`<h2>${h}</h2><p>Saturday: 10 AM – 11 AM</p>`)).toEqual([]);
    });
    it(`label "${h}:" assigns its row to the activity`, () => {
      expect(hoursFlagged(P(`${h}: Saturday 10 AM – 11 AM`)), h).toBe(false);
    });
  }

  it("round-23 claim 4, both directions", () => {
    expect(
      hoursFlagged("<h2>Clinic Opening Hours</h2><p>Monday: 9 AM – 8 PM</p>"),
    ).toBe(true);
    expect(
      hoursFlagged(
        "<h2>Open House</h2><p>Saturday 10 AM – 11 AM</p>",
        "Monday 9 AM to 5 PM. Closed Saturday.",
      ),
    ).toBe(false);
  });
});

// ─── D. Activity forms (R1, R9, R12) ─────────────────────

describe("matrix D — an activity's own time is excluded, nothing else", () => {
  const excluded = [
    "Puppy class: Saturday 10 AM – 11 AM",
    "Class weekdays 10 AM – 11 AM",
    "Happy hour weekdays 4 PM – 6 PM",
    "Our free class runs 10 AM – 11 AM on Saturday.",
    "Yoga sessions meet every Tuesday 6 PM – 7 PM.",
    "The workshop is held on Saturday 10 AM – 11 AM.",
    "Our free class is closed on Monday.",
    "Book a class Saturday 10 AM – 11 AM.",
    "Join us Saturday 10 AM – 11 AM for puppy class.",
    // R12 venue wording, every door.
    "Join us Saturday 10 AM – 11 AM for puppy class at our studio.",
    "Join us Saturday 10 AM – 11 AM for puppy class in the park.",
    "Join us Saturday 10 AM – 11 AM for puppy class downtown.",
    "Stop by Saturday 10 AM – 11 AM for puppy class at our studio.",
    "Come Saturday 10 AM – 11 AM for puppy class with our trainers.",
    "Join us for puppy class Saturday 10 AM – 11 AM at our studio.",
    "Join us for puppy class at our studio Saturday 10 AM – 11 AM.",
    "Book a class at our studio Saturday 10 AM – 11 AM.",
    "Puppy class at our studio runs Saturday 10 AM – 11 AM.",
    "Puppy class at the downtown studio runs Saturday 10 AM – 11 AM.",
    // R9 event name heading its row.
    "Open house Saturday 10 AM – 11 AM",
    "Open house: Saturday 10 AM – 11 AM",
    "Grand opening Saturday 10 AM – 11 AM",
  ];
  for (const page of excluded) {
    it(`excludes ${JSON.stringify(page)}`, () => {
      expect(hoursFlagged(P(page)), page).toBe(false);
      expect(claimsOf(P(page)), page).toEqual([]);
    });
  }

  const checked = [
    "Open Saturday 10 AM – 11 AM.",
    "Visit us Monday 9 AM – 8 PM at our studio.",
    "Join us Monday 9 AM – 8 PM for grooming.",
    "Join us Saturday 10 AM – 11 AM for puppy class schedules.",
    "Book a class at our studio, Monday: 9 AM – 8 PM",
    "Join us for grooming at our studio Monday 9 AM – 8 PM.",
    "The clinic is closed on Monday.",
    "Appointments: Monday 9 AM – 8 PM",
    "Classes are available by reservation, and we are open weekdays 9 AM – 8 PM.",
  ];
  for (const page of checked) {
    it(`checks ${JSON.stringify(page)}`, () => {
      expect(hoursFlagged(P(page)), page).toBe(true);
    });
  }

  it("round-23 claim 5: venue wording keeps the class time excluded", () => {
    const html = P("Join us Saturday 10 AM – 11 AM for puppy class at our studio.");
    expect(
      hoursFlagged(html, "Monday 9 AM to 5 PM. Closed Saturday."),
    ).toBe(false);
    expect(settled(html).substitutions).toEqual([]);
    expect(settled(html).files[0].content).toBe(html);
  });
});

// ─── E. Inheritance and governorship (R3, R4, R9, R10) ───

describe("matrix E — list inheritance and governing segments", () => {
  const excludedLists = [
    "<ul><li>Puppy class: Saturday 10 AM – 11 AM</li><li>Sunday: 10 AM – 11 AM</li></ul>",
    // Round-23 claim 2 and its family: event label rows.
    "<ul><li>Open house: Saturday 10 AM – 11 AM</li><li>Sunday: 10 AM – 11 AM</li></ul>",
    "<ul><li>Open house Saturday 10 AM – 11 AM</li><li>Sunday: 10 AM – 11 AM</li></ul>",
    "<ul><li>Grand opening: Saturday 10 AM – 11 AM</li><li>Sunday: 10 AM – 11 AM</li></ul>",
    "<div>Open house: Saturday 10 AM – 11 AM</div><div>Sunday: 10 AM – 11 AM</div>",
    "<table><tr><td>Open house</td><td>Saturday 10 AM – 11 AM</td></tr><tr><td></td><td>Sunday 10 AM – 11 AM</td></tr></table>",
    "<h2>Open House</h2><ul><li>Saturday: 10 AM – 11 AM</li><li>Sunday: 10 AM – 11 AM</li></ul>",
    "<h2>Classes</h2><ul><li>Saturday: 10 AM – 11 AM</li><li>Sunday: 10 AM – 11 AM</li></ul>",
    "<div>Classes</div><div>Saturday: 10 AM – 11 AM</div>",
    "<div>Classes for all ages</div><div>Saturday: 10 AM – 11 AM</div>",
    // R17: clean noun phrases still govern, relative
    // clause and furniture tails included.
    "<p>Classes we offer weekly</p><p>Saturday: 10 AM – 11 AM</p>",
    "<p>Classes we offer in spring</p><p>Saturday: 10 AM – 11 AM</p>",
    "<p>Classes we offer for kids</p><p>Saturday: 10 AM – 11 AM</p>",
    "<p>Workshops our staff leads weekly</p><p>Saturday: 10 AM – 11 AM</p>",
    "<p>Workshops our staff leads</p><p>Saturday: 10 AM – 11 AM</p>",
    "<p>Classes for kids and adults</p><p>Saturday: 10 AM – 11 AM</p>",
    "<p>Classes and workshops</p><p>Saturday: 10 AM – 11 AM</p>",
    "<p>Yoga and classes</p><p>Saturday: 10 AM – 11 AM</p>",
    "<p>Fun classes for kids</p><p>Saturday: 10 AM – 11 AM</p>",
    "<p>Our weekly classes</p><p>Saturday: 10 AM – 11 AM</p>",
    "<p>Classes available daily</p><p>Saturday: 10 AM – 11 AM</p>",
    "<p>Classes coming soon</p><p>Saturday: 10 AM – 11 AM</p>",
  ];
  for (const html of excludedLists) {
    it(`excludes list ${html.slice(0, 60)}…`, () => {
      expect(hoursFlagged(html), html).toBe(false);
      expect(claimsOf(html), html).toEqual([]);
      expect(settled(html).files[0].content).toBe(html);
    });
  }

  const checkedAfter = [
    // Round-23 claim 3 and its family: a sentence never
    // governs the next row (R10).
    "<section><p>We offer classes for all ages.</p></section><section><p>Monday: 9 AM – 8 PM</p></section>",
    "<p>We offer classes for all ages.</p><p>Monday: 9 AM – 8 PM</p>",
    "<p>We offer classes for all ages</p><p>Monday: 9 AM – 8 PM</p>",
    "<div>We offer classes</div><div>Monday: 9 AM – 8 PM</div>",
    "<p>Our classes are fun.</p><p>Saturday: 10 AM – 11 AM</p>",
    "<p>We offer classes for all ages. Monday: 9 AM – 8 PM</p>",
    "<section><h2>Classes</h2><p>We offer classes.</p></section><section><p>Monday: 9 AM – 8 PM</p></section>",
    // Inheritance stops at section/framing/gap words (R4).
    "<ul><li>Open house: Saturday 10 AM – 11 AM</li></ul><section><h2>Visit the shop</h2><p>Monday: 9 AM – 8 PM</p></section>",
    "<p>Our free class runs 10 AM – 11 AM on Saturday</p><section><h2>Visit the shop</h2><p>Monday: 9 AM – 8 PM</p></section>",
    "<p>Puppy class: Saturday 10 AM – 11 AM</p><section><p>Monday: 9 AM – 8 PM</p></section>",
    // Sentence-form event lends nothing across a row break.
    "<ul><li>Join us for an open house Saturday 10 AM – 11 AM</li><li>Sunday: 10 AM – 11 AM</li></ul>",
    // R13: framing inside the row defeats inheritance at
    // every boundary shape — the framed row is checked
    // on its own statement.
    "<div>Open house: Saturday 10 AM – 11 AM</div><div>Open weekdays 9 AM – 8 PM</div>",
    "<ul><li>Open house: Saturday 10 AM – 11 AM</li><li>Open weekdays 9 AM – 8 PM</li></ul>",
    "<div>Puppy class: Saturday 10 AM – 11 AM</div><div>Open daily 9 AM – 8 PM</div>",
    "<h2>Classes</h2><ul><li>Saturday: 10 AM – 11 AM</li><li>Open weekdays 9 AM – 8 PM</li></ul>",
    "<table><tr><td>Open house</td><td>Saturday 10 AM – 11 AM</td></tr><tr><td>Open weekdays 9 AM – 8 PM</td></tr></table>",
    "<p>Our free class runs 10 AM – 11 AM on Saturday, Open weekdays 9 AM – 8 PM</p>",
    "<div>Open house: Saturday 10 AM – 11 AM</div><div>Open each day 9 AM – 8 PM</div>",
    "<div>Open house: Saturday 10 AM – 11 AM</div><div>Open on weekends</div>",
    "<h2>Classes</h2><p>Open weekdays 9 AM – 8 PM</p>",
    // R14: genuine sentences still never govern, in
    // every sentence shape.
    "<h2>We Offer Classes</h2><p>Saturday: 10 AM – 11 AM</p>",
    "<h2>Classes Are Fun</h2><p>Saturday: 10 AM – 11 AM</p>",
    "<h2>Classes We Offer Are Fun</h2><p>Saturday: 10 AM – 11 AM</p>",
    "<h2>What Classes Do We Offer?</h2><p>Saturday: 10 AM – 11 AM</p>",
    "<h2>Services We Offer</h2><p>Monday: 9 AM – 8 PM</p>",
    // R17: a relative clause followed by further clause
    // material is a sentence, whatever verb it carries;
    // a non-furniture tail after the head noun likewise.
    // The colon-label door reads the same shape.
    "<p>Classes we offer fill quickly</p><p>Monday: 9 AM – 8 PM</p>",
    "<section><p>Classes we offer fill quickly</p></section><section><p>Monday: 9 AM – 8 PM</p></section>",
    "<p>Classes we offer sell out</p><p>Monday: 9 AM – 8 PM</p>",
    "<p>Classes we offer book up fast</p><p>Monday: 9 AM – 8 PM</p>",
    "<p>Workshops our staff leads fill quickly</p><p>Monday: 9 AM – 8 PM</p>",
    "<p>Classes you can take fill quickly</p><p>Monday: 9 AM – 8 PM</p>",
    "<p>Classes that we offer fill quickly</p><p>Monday: 9 AM – 8 PM</p>",
    "<p>Classes we offer for kids fill quickly</p><p>Monday: 9 AM – 8 PM</p>",
    "<h2>Classes We Offer Fill Quickly</h2><p>Monday: 9 AM – 8 PM</p>",
    "<p>Classes fill quickly</p><p>Monday: 9 AM – 8 PM</p>",
    "<p>Our classes fill quickly</p><p>Monday: 9 AM – 8 PM</p>",
    "<p>Classes sell out fast</p><p>Monday: 9 AM – 8 PM</p>",
    "<p>Tours depart daily</p><p>Monday: 9 AM – 8 PM</p>",
    "<p>Staff lead classes</p><p>Monday: 9 AM – 8 PM</p>",
    "<p>Classes we offer fill quickly: Monday 9 AM – 8 PM</p>",
    "<p>Our classes fill quickly: Monday 9 AM – 8 PM</p>",
  ];
  for (const html of checkedAfter) {
    it(`checks row after ${html.slice(0, 60)}…`, () => {
      expect(hoursFlagged(html), html).toBe(true);
    });
  }
});

// ─── F. Guard trace × facts-side shapes ──────────────────

describe("matrix F — trace against facts-side shapes", () => {
  const traces: Array<[string, string, boolean]> = [
    // [page claim, facts, flagged]
    ["Monday: 9 AM – 5 PM", "Monday 9 AM to 5 PM", false],
    ["Monday: 9 AM – 8 PM", "Monday 9 AM to 5 PM", true],
    ["Wednesday: 9 AM – 5 PM", "Open weekdays 9 AM to 5 PM", false],
    ["Saturday: 9 AM – 5 PM", "Open weekdays 9 AM to 5 PM", true],
    ["Open each day 9 AM – 5 PM", "Open daily except Sunday 9 AM to 5 PM", true],
    ["Open weekdays 9 AM – 5 PM", "Open daily except Sunday 9 AM to 5 PM", false],
    ["Monday: 9 AM – 1 PM, 2 PM – 5 PM", "Monday 9 AM to 1 PM, 2 PM to 5 PM", false],
    ["Monday: 9 AM – 5 PM", "Monday 9 AM to 1 PM, 2 PM to 5 PM", true],
    ["Monday: 9 AM – 5 PM", "Our weekday hours are 9 AM to 5 PM", false],
    ["Saturday: 9 AM – 5 PM", "Open weekdays and Saturday 9 AM to 5 PM", false],
    ["Closed on Sunday", "Monday 9 AM to 5 PM. Closed Sunday.", false],
    ["Closed on Monday", "Monday 9 AM to 5 PM. Closed Sunday.", true],
    ["Open on weekdays", "Open weekdays 9 AM to 5 PM", false],
    ["Open each day", "Open daily except Sunday", true],
    ["Monday: 9 AM – 5 PM", "Monday 9 AM to 5 PM, online booking available each day", false],
    ["Saturday: 9 AM – 5 PM", "Monday 9 AM to 5 PM, online booking available each day", true],
  ];
  for (const [page, facts, flagged] of traces) {
    it(`${JSON.stringify(page)} over ${JSON.stringify(facts)}`, () => {
      expect(hoursFlagged(P(page), facts)).toBe(flagged);
    });
  }
});

// ─── G. Settlement substitution ──────────────────────────

describe("matrix G — settlement substitutes exactly the flagged claims", () => {
  it("wrong hours substitute, day label kept", () => {
    const { files, substitutions } = settled(
      "<h2>Clinic Opening Hours</h2><p>Monday: 9 AM – 8 PM</p>",
    );
    expect(substitutions).toHaveLength(1);
    expect(files[0].content).toContain("Monday: [Your opening hours]");
  });

  it("a prior sentence does not shield settlement (claim 3)", () => {
    const { files, substitutions } = settled(
      "<section><p>We offer classes for all ages.</p></section><section><p>Monday: 9 AM – 8 PM</p></section>",
    );
    expect(substitutions).toHaveLength(1);
    expect(files[0].content).toContain("Monday: [Your opening hours]");
    expect(files[0].content).toContain("We offer classes for all ages.");
  });

  it("event rows are byte-identical after settlement (claims 2, 5)", () => {
    for (const html of [
      "<ul><li>Open house: Saturday 10 AM – 11 AM</li><li>Sunday: 10 AM – 11 AM</li></ul>",
      P("Join us Saturday 10 AM – 11 AM for puppy class at our studio."),
    ]) {
      const { files, substitutions } = settled(html);
      expect(substitutions, html).toEqual([]);
      expect(files[0].content).toBe(html);
    }
  });

  it("R13: a framed row after an event row substitutes, event row stands", () => {
    const html =
      "<div>Open house: Saturday 10 AM – 11 AM</div><div>Open weekdays 9 AM – 8 PM</div>";
    const { files, substitutions } = settled(html);
    expect(substitutions).toHaveLength(1);
    expect(files[0].content).toContain("Open house: Saturday 10 AM – 11 AM");
    expect(files[0].content).toContain("[Your opening hours]");
    expect(files[0].content).not.toContain("9 AM – 8 PM");
  });

  it("R14/R15: activity headings and Time labels are byte-identical", () => {
    for (const html of [
      "<h2>Workshops We Offer</h2><p>Saturday: 10 AM – 11 AM</p>",
      P("Story Time: Saturday 10 AM – 11 AM"),
      P("Craft Time: Saturday 10 AM – 11 AM"),
      P("Toddler Time: Saturday 10 AM – 11 AM"),
    ]) {
      const { files, substitutions } = settled(html);
      expect(substitutions, html).toEqual([]);
      expect(files[0].content).toBe(html);
    }
  });

  it("R16/R17: availability Time rows and sentence-hidden rows substitute", () => {
    const visiting = settled(P("Visiting Time: Monday 9 AM – 8 PM"));
    expect(visiting.substitutions).toHaveLength(1);
    expect(visiting.files[0].content).toContain("[Your opening hours]");
    const sentence = settled(
      "<p>Classes we offer fill quickly</p><p>Monday: 9 AM – 8 PM</p>",
    );
    expect(sentence.substitutions).toHaveLength(1);
    expect(sentence.files[0].content).toContain(
      "Classes we offer fill quickly",
    );
    expect(sentence.files[0].content).toContain(
      "Monday: [Your opening hours]",
    );
  });

  it("tracing rows stand; false rows beside them substitute", () => {
    const { files } = settled(P("Monday: 9 AM – 5 PM Tuesday: 9 AM – 8 PM"));
    expect(files[0].content).toContain("Monday: 9 AM – 5 PM");
    expect(files[0].content).toContain("Tuesday: [Your opening hours]");
  });
});

// ─── H. Composer inputs and bound accounting ─────────────

describe("matrix H — composer row-tracing inputs and the bound", () => {
  it("collective brief hours reach every weekday", () => {
    const brief = parseBriefHours("Open weekdays 9 AM to 5 PM");
    for (let d = 0; d < 5; d++) {
      expect(brief.byDay.get(d)?.has("540-1020"), `day ${d}`).toBe(true);
    }
    expect(brief.byDay.has(5)).toBe(false);
  });

  it("exception removes the excepted day", () => {
    const brief = parseBriefHours("Open daily except Sunday 9 AM to 5 PM");
    expect(brief.byDay.has(6)).toBe(false);
    expect(brief.byDay.get(0)?.has("540-1020")).toBe(true);
  });

  it("label brief hours bind their days", () => {
    const brief = parseBriefHours("Our weekday hours are 9 AM to 5 PM");
    expect(brief.byDay.get(2)?.has("540-1020")).toBe(true);
    expect(brief.byDay.has(6)).toBe(false);
  });

  it("unaccounted hours fall back unstated, never guessed (bound)", () => {
    // A dropped list member (Tuesday) trips the bound: the whole
    // schedule is unstated and the composer collapses to
    // by-appointment rather than asserting partial hours.
    const schedule = parseBusinessHours("Open 9 AM to 5 PM on Monday, Tuesday. Closed Sunday.");
    expect(schedule.unaccounted.length).toBeGreaterThan(0);
    expect(schedule.days.every((d) => d.ranges.length === 0)).toBe(true);
    const brief = parseBriefHours("Open 9 AM to 5 PM on Monday, Tuesday. Closed Sunday.");
    expect(brief.byDay.size).toBe(0);
  });

  it("bare 12–5 reading is frozen as stored (L9)", () => {
    const schedule = parseBusinessHours("Monday 12–5");
    expect(schedule.days[0].ranges).toEqual([
      expect.objectContaining({ open: 0, close: 300 }),
    ]);
  });

  it("claim day sets read collectives and abbreviations by one grammar", () => {
    expect([...hoursClaimDaySet("Weekdays: 9 AM – 5 PM")].sort()).toEqual([0, 1, 2, 3, 4]);
    expect([...hoursClaimDaySet("Each day: 9 AM – 5 PM")].sort()).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect([...hoursClaimDaySet("Mon: 9 AM – 5 PM", { abbreviated: true })]).toEqual([0]);
    expect([...hoursClaimDaySet("Mon: 9 AM – 5 PM")]).toEqual([]);
  });
});

// ─── I. Placeholder markers × boundaries (R8) ────────────

describe("matrix I — placeholder phrases read across markup boundaries", () => {
  const placeholderFlagged = (html: string) =>
    sectionsOf(html, FACTS, { flagPlaceholderContent: true }).includes(
      "Placeholder content",
    );

  const markers = [
    "<p>Sample review</p>",
    "<p>Sample<br>review</p>",
    "<p>Sample<span>review</span></p>",
    "<p>Sample</p><p>review</p>",
    "<h2>Sample</h2><p>review</p>",
    "<p>[Your opening hours]</p>",
    "<p>[Your<br>opening hours]</p>",
    "<p>[Your opening<br>hours]</p>",
    "<p>[Your<span>opening hours</span>]</p>",
    "<p>Replace this with a real photo.</p>",
    "<p>Replace<br>this with a real photo.</p>",
    "<p>Replace this<br>with your photo.</p>",
  ];
  for (const html of markers) {
    it(`flags ${html}`, () => {
      expect(placeholderFlagged(html), html).toBe(true);
    });
  }

  it("the [Your price] exemption reads across boundaries too", () => {
    expect(placeholderFlagged("<p>[Your price]</p>")).toBe(false);
    expect(placeholderFlagged("<p>[Your<br>price]</p>")).toBe(false);
    expect(placeholderFlagged("<p>[Your<span>price</span>]</p>")).toBe(false);
  });

  it("publish bracket class reads across boundaries", () => {
    const publish = (html: string) =>
      sectionsOf(html, FACTS, { flagUnresolvedPlaceholders: true }).includes(
        "Unfinished details",
      );
    expect(publish("<p>[Your<br>opening hours]</p>")).toBe(true);
    expect(publish("<p>[Your<br>price]</p>")).toBe(true);
    expect(publish("<p>[Your opening hours]</p>")).toBe(true);
  });

  it("filler text reads across boundaries", () => {
    for (const html of [
      "<p>Lorem<br>ipsum dolor</p>",
      "<p>Sample<br>text here</p>",
      "<p>Placeholder<br>text</p>",
      "<p>Text goes<br>here</p>",
    ]) {
      expect(sectionsOf(html), html).toContain("Placeholder text");
    }
  });

  it("fingerprint copy reads across boundaries", () => {
    expect(sectionsOf("<p>Sarah<br>Chen says hi.</p>")).toContain("Testimonials");
    expect(sectionsOf("<h1>Build Something<br>Amazing</h1>")).toContain("Hero section");
    expect(
      sectionsOf("<p>Trusted by<br>teams at Acme and Globex</p>"),
    ).toContain("Logo cloud");
  });

  it("a labeled sample price reads across boundaries", () => {
    expect(sectionsOf("<p>Sample<br>price — $45 for a bath.</p>")).not.toContain("Prices");
    expect(sectionsOf("<p>Sample price — $45 for a bath.</p>")).not.toContain("Prices");
    expect(sectionsOf("<p>Baths are $45.</p>")).toContain("Prices");
  });

  it("class 13 script/comment exclusion stands", () => {
    expect(placeholderFlagged("<!-- Sample review --><p>Hello</p>")).toBe(false);
    expect(
      placeholderFlagged("<script>var x = 'Sample review';</script><p>Hello</p>"),
    ).toBe(false);
  });
});

// ─── J. Closed limits, pinned as behaviour ───────────────

describe("matrix J — stated limits behave as stated", () => {
  it("L1 pure collective closures are outside the grammar", () => {
    expect(claimsOf(P("Closed on weekends"))).toEqual([]);
    expect(claimsOf(P("Weekends: Closed"))).toEqual([]);
    // A timed claim beside one is still checked.
    expect(hoursFlagged(P("Weekends: Closed Monday: 9 AM – 8 PM"))).toBe(true);
  });

  it("L2 generic named-thing colon labels own their rows", () => {
    expect(hoursFlagged(P("Location: Monday 9 AM – 8 PM"))).toBe(false);
    expect(hoursFlagged("<div>Location:</div><div>Monday: 9 AM – 8 PM</div>")).toBe(false);
    // Without the colon the row is checked.
    expect(hoursFlagged("<div>Location</div><div>Monday: 9 AM – 8 PM</div>")).toBe(true);
  });

  it("L4 schedule headings without an activity noun are checked", () => {
    expect(hoursFlagged("<h2>Yoga Schedule</h2><p>Saturday: 10 AM – 11 AM</p>")).toBe(true);
    expect(hoursFlagged("<h2>Grooming Schedule</h2><p>Monday: 9 AM – 8 PM</p>")).toBe(true);
    // Plural "… Times" is a schedule listing (L4); the
    // singular "… Time" names the period itself (R15).
    expect(hoursFlagged(P("Story Times: Saturday 10 AM – 11 AM"))).toBe(true);
    expect(hoursFlagged(P("Story Time: Saturday 10 AM – 11 AM"))).toBe(false);
    expect(hoursFlagged(P("Closing Time: Monday 9 AM – 8 PM"))).toBe(true);
  });

  it("L5 qualified business nouns and gathering nouns keep session reading", () => {
    expect(hoursFlagged(P("Vaccination clinic: Saturday 10 AM – 11 AM"))).toBe(false);
    expect(hoursFlagged(P("Dental clinic: Monday 9 AM – 8 PM"))).toBe(false);
    expect(hoursFlagged(P("The club is closed on Monday."))).toBe(false);
    expect(hoursFlagged(P("The clinic is closed on Monday."))).toBe(true);
  });

  it("L6 an intervening sentence ends heading governorship", () => {
    expect(
      hoursFlagged("<h2>Classes</h2><p>Fun for all ages.</p><ul><li>Saturday: 10 AM – 11 AM</li></ul>"),
    ).toBe(true);
  });

  it("L8 non-hours patterns read contiguous text", () => {
    expect(sectionsOf("<p>Over 300<br>reviews and counting.</p>")).not.toContain(
      "Ratings and reviews",
    );
    expect(sectionsOf("<p>Over 300 reviews and counting.</p>")).toContain(
      "Ratings and reviews",
    );
  });
});
