import { describe, it, expect } from "vitest";
import {
  applyQualityVerdictToFinalText,
  stripQualityVerdictSuffix,
  QUALITY_GATE_UNPASSED_LEAD,
  type QualityFinale,
} from "./quality-loop-flow";

/**
 * Run 13 honesty (2026-12-21): a compose build's closing text is
 * written BEFORE the quality finale computes its verdict, so a
 * gate-failed build closed with an unqualified "Done — I built …"
 * while the run's own gate said success could not be declared.
 * applyQualityVerdictToFinalText is the single composition point
 * both loop tails use: a failing verdict prepends the unpassed-gate
 * lead to a compose success closing (the verdict block is appended
 * as before), and the approval boundary can strip BOTH annotations
 * mechanically when its re-finalized verdict — computed with the
 * preview/read-back evidence the segment lacked — passes.
 */

function finale(ok: boolean): QualityFinale {
  return {
    verdict: ok
      ? { ok: true, missing: [], reason: "All required stages have passing evidence." }
      : {
          ok: false,
          missing: ["run", "test"],
          reason: "Cannot declare success (task scope: full): 2 required stage(s) lack evidence: run (pending), test (pending).",
        },
    stages: [
      { stage: "build", status: "passed" },
      { stage: "run", status: "pending" },
      { stage: "test", status: "pending" },
    ] as QualityFinale["stages"],
    designPasses: 0,
    unfiledObservations: 0,
    coverageWarnings: [],
  };
}

const RESUME_CLOSING =
  "Done -- I built Spring Lake Dog Grooming and the page is written in your project. " +
  "Open Static View to see it. Publishing is a separate step: ask me to publish " +
  "when you are ready and I will ask for that approval on its own.";
const INITIAL_CLOSING =
  "Done — I built your page and it is written in your project. Open Preview to see it. " +
  "Publishing is a separate step when you are ready.";

describe("applyQualityVerdictToFinalText — run 13 honesty", () => {
  it("a passing verdict leaves the closing untouched", () => {
    expect(applyQualityVerdictToFinalText(RESUME_CLOSING, finale(true))).toBe(RESUME_CLOSING);
    expect(applyQualityVerdictToFinalText(INITIAL_CLOSING, finale(true))).toBe(INITIAL_CLOSING);
  });

  it("a failing verdict qualifies the resume compose closing and appends the verdict block", () => {
    const out = applyQualityVerdictToFinalText(RESUME_CLOSING, finale(false));
    expect(out.startsWith(`${QUALITY_GATE_UNPASSED_LEAD}\n\n${RESUME_CLOSING}`)).toBe(true);
    expect(out).toContain("Quality check — cannot declare success");
  });

  it("a failing verdict qualifies the initial-loop compose closing (em dash variant)", () => {
    const out = applyQualityVerdictToFinalText(INITIAL_CLOSING, finale(false));
    expect(out.startsWith(`${QUALITY_GATE_UNPASSED_LEAD}\n\n${INITIAL_CLOSING}`)).toBe(true);
    expect(out).toContain("Quality check — ");
  });

  it("a failing verdict on ordinary prose appends the block without the lead", () => {
    const prose = "I looked at the project and found two pages.";
    const out = applyQualityVerdictToFinalText(prose, finale(false));
    expect(out.startsWith(prose)).toBe(true);
    expect(out).not.toContain(QUALITY_GATE_UNPASSED_LEAD);
    expect(out).toContain("Quality check — ");
  });

  it("stripQualityVerdictSuffix restores the exact closing when the boundary verdict passes", () => {
    for (const closing of [RESUME_CLOSING, INITIAL_CLOSING]) {
      const gated = applyQualityVerdictToFinalText(closing, finale(false));
      expect(stripQualityVerdictSuffix(gated)).toBe(closing);
    }
  });

  it("stripQualityVerdictSuffix still strips a bare verdict block (pre-existing shape)", () => {
    const gated = applyQualityVerdictToFinalText("Some model prose.", finale(false));
    expect(stripQualityVerdictSuffix(gated)).toBe("Some model prose.");
  });
});
