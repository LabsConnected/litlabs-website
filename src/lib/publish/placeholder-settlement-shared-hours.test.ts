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
