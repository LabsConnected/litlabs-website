import { describe, expect, it } from "vitest";
import { validateNoFabricatedContent } from "./fabrication-guard";

/**
 * PR #1362 Greptile round 8 (2026-12-22) — threads
 * PRRT_kwDOSpoYD87H2ecH ("Valid Monday hours get flagged") and
 * PRRT_kwDOSpoYD87H2ecQ ("Guard approves closed Tuesday hours"),
 * the guard half of the round-7 re-review claims. Both REAL on
 * the round-7 code:
 *  - Claim 4: "Open Monday from 9 AM to 5 PM" — the word "from"
 *    between the day and its range was not an accepted
 *    day→range connector, so the range never attached to
 *    Monday, the facts map stayed empty, and the CORRECT
 *    "Monday: 9 AM – 5 PM" row was flagged.
 *  - Claim 5: "Monday: 9 AM to 1 PM, 2 PM to 5 PM. Tuesday is
 *    closed." — the second range forward-claimed Tuesday
 *    across the sentence boundary, so Monday's own afternoon
 *    row was flagged and Tuesday's (closed) afternoon row
 *    passed.
 * The round-8 rule (see factTimesByWeekday): "from" is a
 * day→range connector like the colon; a forward claim cannot
 * cross a sentence boundary or a closure clause (a range
 * that names no new day still joins the preceding claim —
 * split hours); collective words (weekdays / weekends /
 * daily / every day / seven days) in a range's own statement
 * credit their day sets, mirroring the composer, and a
 * closure clause subtracts its days from what a collective
 * (or the day-less reading) opened — never from days a range
 * claimed by name.
 *
 * The matrix extends round 7's along the three dimensions it
 * missed: the "from" connector, multi-sentence facts with
 * closure sentences, and collective words alone, with per-day
 * exceptions, and with closure subtraction.
 */

const file = (content: string) => [{ path: "index.html", content }];
const flagged = (page: string, facts: string) =>
  validateNoFabricatedContent({ files: file(page), providedFacts: facts })
    .violations.map((v) => v.section)
    .includes("Opening hours");
const row = (text: string) => `<p>${text}</p>`;

const R1 = "9 AM – 5 PM";
const R2 = "10 AM – 2 PM";

interface Cell {
  name: string;
  facts: string;
  pass: string[];
  flag: string[];
}

const CELLS: Cell[] = [
  // ——— Dimension (i): the "from" connector ———
  {
    name: "claim 4 — single day, range after 'from'",
    facts: "Open Monday from 9 AM to 5 PM",
    pass: [`Monday: ${R1}`],
    flag: [`Saturday: ${R1}`, `Monday: ${R2}`],
  },
  {
    name: "'from' with a shorthand range",
    facts: "Open Monday from 9 to 5",
    pass: [`Monday: ${R1}`],
    flag: [`Tuesday: ${R1}`],
  },
  {
    name: "'from' after a colon label",
    facts: "Monday: from 9 AM to 5 PM",
    pass: [`Monday: ${R1}`],
    flag: [`Tuesday: ${R1}`],
  },
  {
    name: "day list sharing a range introduced by 'from'",
    facts: "Open Monday and Tuesday from 9 AM to 5 PM",
    pass: [`Monday: ${R1}`, `Tuesday: ${R1}`],
    flag: [`Wednesday: ${R1}`],
  },
  {
    name: "separate ranges, each introduced by 'from'",
    facts: "Open Monday from 9 AM to 5 PM and Tuesday from 10 AM to 2 PM",
    pass: [`Monday: ${R1}`, `Tuesday: ${R2}`],
    flag: [`Monday: ${R2}`, `Tuesday: ${R1}`],
  },
  {
    name: "day range with a 'from' range",
    facts: "Monday through Friday from 9 AM to 5 PM",
    pass: [`Wednesday: ${R1}`, `Friday: ${R1}`],
    flag: [`Saturday: ${R1}`],
  },
  {
    name: "'from' combined with the round-7 ', and on' shape",
    facts: "Open Monday from 9 AM to 5 PM, and on Tuesday: 10 AM to 2 PM",
    pass: [`Monday: ${R1}`, `Tuesday: ${R2}`],
    flag: [`Monday: ${R2}`, `Tuesday: ${R1}`],
  },
  {
    name: "'from' ranges in separate sentences",
    facts: "Open Monday from 9 AM to 5 PM. Tuesday from 10 AM to 2 PM.",
    pass: [`Monday: ${R1}`, `Tuesday: ${R2}`],
    flag: [`Monday: ${R2}`, `Tuesday: ${R1}`],
  },
  // ——— Dimension (ii): multi-sentence facts and closures ———
  {
    name: "claim 5 — split Monday hours, Tuesday closed in its own sentence",
    facts: "Monday: 9 AM to 1 PM, 2 PM to 5 PM. Tuesday is closed.",
    pass: ["Monday: 9 AM – 1 PM", "Monday: 2 PM – 5 PM", "Tuesday: Closed"],
    flag: [`Tuesday: ${R1}`, "Tuesday: 2 PM – 5 PM", "Tuesday: 9 AM – 1 PM"],
  },
  {
    name: "split hours across a sentence boundary, no new day named",
    facts: "Monday: 9 AM to 1 PM. 2 PM to 5 PM.",
    pass: ["Monday: 9 AM – 1 PM", "Monday: 2 PM – 5 PM"],
    flag: ["Tuesday: 2 PM – 5 PM"],
  },
  {
    name: "split hours, then a new day's own sentence",
    facts: "Monday: 9 AM to 1 PM, 2 PM to 5 PM. Wednesday: 10 AM to 2 PM.",
    pass: ["Monday: 9 AM – 1 PM", "Monday: 2 PM – 5 PM", `Wednesday: ${R2}`],
    flag: ["Wednesday: 2 PM – 5 PM", `Monday: ${R2}`],
  },
  {
    name: "closure sentence after the hours sentence ('Closed on Tuesdays.')",
    facts: "Open Monday 9 AM to 5 PM. Closed on Tuesdays.",
    pass: [`Monday: ${R1}`, "Tuesday: Closed"],
    flag: [`Tuesday: ${R1}`],
  },
  {
    name: "closure sentence before the hours sentence ('Tuesday is closed.')",
    facts: "Tuesday is closed. Open Monday 9 AM to 5 PM.",
    pass: [`Monday: ${R1}`, "Tuesday: Closed"],
    flag: [`Tuesday: ${R1}`],
  },
  {
    name: "closure first person ('We are closed Mondays.')",
    facts: "We are closed Mondays. Open Tuesday 9 AM to 5 PM.",
    pass: [`Tuesday: ${R1}`, "Monday: Closed"],
    flag: [`Monday: ${R1}`],
  },
  {
    name: "closure sentence, then split hours for another day",
    facts: "Closed Tuesday. Open Monday 9 AM to 1 PM, 2 PM to 5 PM.",
    pass: ["Monday: 9 AM – 1 PM", "Monday: 2 PM – 5 PM", "Tuesday: Closed"],
    flag: ["Tuesday: 2 PM – 5 PM"],
  },
  // ——— Dimension (iii): collective words ———
  {
    name: "collective 'weekdays' alone",
    facts: "Open weekdays 9 AM to 5 PM",
    pass: [`Monday: ${R1}`, `Friday: ${R1}`],
    flag: [`Saturday: ${R1}`, `Sunday: ${R1}`, `Monday: ${R2}`],
  },
  {
    name: "collective 'weekends' alone",
    facts: "Open weekends 10 AM to 2 PM",
    pass: [`Saturday: ${R2}`, `Sunday: ${R2}`],
    flag: [`Monday: ${R2}`, `Saturday: ${R1}`],
  },
  {
    name: "collective 'daily' alone",
    facts: "Open daily 9 AM to 5 PM",
    pass: [`Monday: ${R1}`, `Saturday: ${R1}`],
    flag: [`Monday: ${R2}`],
  },
  {
    name: "collective 'every day' alone",
    facts: "Open every day 9 AM to 5 PM",
    pass: [`Sunday: ${R1}`],
    flag: [`Sunday: ${R2}`],
  },
  {
    name: "collective 'seven days' alone",
    facts: "Open seven days 9 AM to 5 PM",
    pass: [`Saturday: ${R1}`],
    flag: [`Saturday: ${R2}`],
  },
  {
    name: "collective after the range ('seven days a week')",
    facts: "Open 9 AM to 5 PM, seven days a week",
    pass: [`Wednesday: ${R1}`],
    flag: [`Wednesday: ${R2}`],
  },
  {
    name: "collective with a per-day exception range",
    facts: "Open weekdays 9 AM to 5 PM; Saturday 10 AM to 2 PM",
    pass: [`Monday: ${R1}`, `Saturday: ${R2}`],
    flag: [`Saturday: ${R1}`, `Monday: ${R2}`],
  },
  {
    name: "collective minus a collective closure ('closed weekends')",
    facts: "Open weekdays 9 AM to 5 PM; closed weekends",
    pass: [`Monday: ${R1}`, "Saturday: Closed", "Sunday: Closed"],
    flag: [`Saturday: ${R1}`, `Sunday: ${R1}`],
  },
  {
    name: "collective minus a named-day closure sentence ('Closed Sundays.')",
    facts: "Open daily 9 AM to 5 PM. Closed Sundays.",
    pass: [`Saturday: ${R1}`, "Sunday: Closed"],
    flag: [`Sunday: ${R1}`],
  },
  {
    name: "collective minus a named-day closure ('Closed Friday.')",
    facts: "Open weekdays 9 AM to 5 PM. Closed Friday.",
    pass: [`Thursday: ${R1}`, "Friday: Closed"],
    flag: [`Friday: ${R1}`],
  },
];

describe("round-8 phrasing matrix — 'from', sentence boundaries, collectives", () => {
  for (const cell of CELLS) {
    describe(cell.name, () => {
      for (const claim of cell.pass) {
        it(`passes: ${claim}`, () => {
          expect(flagged(row(claim), cell.facts)).toBe(false);
        });
      }
      for (const claim of cell.flag) {
        it(`flags: ${claim}`, () => {
          expect(flagged(row(claim), cell.facts)).toBe(true);
        });
      }
    });
  }
});
