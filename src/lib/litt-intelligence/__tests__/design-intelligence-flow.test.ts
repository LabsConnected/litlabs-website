/**
 * Design Intelligence Tranche 1 — flow-level tests:
 * - the visual judge's multi-viewport path (real runVisualJudge with
 *   injected capturers): all three viewports are captured, attached
 *   and reported; per-viewport overflow lands on the outcome;
 * - runQualityInspection's overflow branch: a passing scorecard with
 *   mobile overflow still earns a bounded design pass;
 * - the design-spec prompt bridge degrading safely.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/terminal-internal-client", () => ({
  buildPreviewProxyUrl: (workspaceId: string) => `https://preview.test/${workspaceId}`,
}));

vi.mock("../deploy", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../deploy")>();
  return { ...orig, verifyProductionUrl: vi.fn() };
});

import {
  JUDGE_DIMENSIONS,
  runVisualJudge,
  type ViewportCapture,
} from "../visual-judge";
import {
  notePreviewReady,
  runQualityInspection,
  startQualityLoopSession,
} from "../quality-loop-flow";
import { designSpecPromptForRun } from "../design-spec-flow";

const BASE = { runId: "run-di", projectId: "proj-di", userId: "user-di" };

function scorecardJson(overall: number): string {
  return JSON.stringify({
    dimensions: JUDGE_DIMENSIONS.map((dimension) => ({ dimension, score: overall, note: "n" })),
    overall,
    summary: "review",
    prioritizedFixes: ["tighten the hero spacing"],
  });
}

function capture(viewport: ViewportCapture["viewport"], width: number, overflow: boolean): ViewportCapture {
  return {
    viewport,
    width,
    evidence: {
      imageDataUrl: `data:image/png;base64,${viewport}`,
      browserInspected: true,
      styleHealthy: true,
      consoleClean: true,
      viewport,
      horizontalOverflow: overflow,
    },
  };
}

describe("runVisualJudge — multi-viewport capture", () => {
  it("judges all three viewports and reports mobile overflow", async () => {
    const judgeCall = vi.fn(async (_prompt: string, _img: string) => ({
      text: scorecardJson(8.4),
      model: "judge-test",
    }));
    const outcome = await runVisualJudge({
      screenshot: null,
      captureViewports: async () => [
        capture("desktop", 1440, false),
        capture("tablet", 768, false),
        capture("mobile", 390, true),
      ],
      context: { userRequest: "build a bike shop site", previewUrl: "https://preview.test/x" },
      judgeCall,
    });
    expect(outcome.status).toBe("scored");
    expect(outcome.viewportOverflow).toEqual(["mobile"]);
    expect(outcome.viewports).toHaveLength(3);
    // The judge prompt names the viewport order so responsiveness is
    // scored from the phone/tablet shots.
    const prompt = judgeCall.mock.calls[0][0];
    expect(prompt).toContain("mobile 390px");
    // The primary (desktop) image is the one handed to the judge call.
    expect(judgeCall.mock.calls[0][1]).toContain("desktop");
  });

  it("falls back to the single-shot capturer when viewports fail", async () => {
    const outcome = await runVisualJudge({
      screenshot: null,
      captureViewports: async () => null,
      capture: async () => ({
        imageDataUrl: "data:image/png;base64,single",
        browserInspected: true as const,
        styleHealthy: true,
        consoleClean: true,
      }),
      context: { userRequest: "build a site", previewUrl: "https://preview.test/x" },
      judgeCall: async () => ({ text: scorecardJson(8), model: "judge-test" }),
    });
    expect(outcome.status).toBe("scored");
    expect(outcome.viewportOverflow).toBeUndefined();
  });

  it("stays honestly unavailable when every capture fails", async () => {
    const outcome = await runVisualJudge({
      screenshot: null,
      captureViewports: async () => null,
      capture: async () => null,
      context: { userRequest: "build a site", previewUrl: "https://preview.test/x" },
    });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.reason).toContain("No screenshot could be captured");
  });
});

describe("runQualityInspection — viewport overflow branch", () => {
  it("a passing scorecard with mobile overflow still earns a design pass", async () => {
    const session = startQualityLoopSession({
      ...BASE,
      userRequest: "Build me a website for my bike shop",
    });
    notePreviewReady(session, "https://preview.test/bike");
    const inspection = await runQualityInspection(session, {
      judgeCall: async () => ({ text: scorecardJson(8.6), model: "judge-test" }),
      captureViewports: async () => [
        capture("desktop", 1440, false),
        capture("tablet", 768, false),
        capture("mobile", 390, true),
      ],
    });
    expect(inspection.ran).toBe(true);
    expect(inspection.needsRedesign).toBe(true);
    expect(inspection.fixes.join(" ")).toContain("mobile");
    expect(session.state.designPasses).toBe(1);
  });

  it("a passing scorecard with no overflow needs no redesign", async () => {
    const session = startQualityLoopSession({
      ...BASE,
      userRequest: "Build me a website for my bike shop",
    });
    notePreviewReady(session, "https://preview.test/bike");
    const inspection = await runQualityInspection(session, {
      judgeCall: async () => ({ text: scorecardJson(8.6), model: "judge-test" }),
      captureViewports: async () => [
        capture("desktop", 1440, false),
        capture("tablet", 768, false),
        capture("mobile", 390, false),
      ],
    });
    expect(inspection.ran).toBe(true);
    expect(inspection.needsRedesign).toBe(false);
  });
});

describe("designSpecPromptForRun — safe degradation", () => {
  it("returns empty without a project or for read-only scopes", async () => {
    await expect(
      designSpecPromptForRun({ taskScope: "full", userRequest: "build a site" }),
    ).resolves.toBe("");
    await expect(
      designSpecPromptForRun({
        projectId: "p",
        userId: "u",
        taskScope: "inspection",
        userRequest: "what files exist?",
      }),
    ).resolves.toBe("");
  });

  it("never throws for a full build, spec or no spec", async () => {
    const text = await designSpecPromptForRun({
      projectId: "proj-di",
      userId: "user-di",
      taskScope: "full",
      userRequest: "Build me a website for my restaurant",
    });
    expect(typeof text).toBe("string");
    if (text) expect(text).toContain("Project design specification");
  });
});
