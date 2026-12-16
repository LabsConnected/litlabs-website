/**
 * Visual-quality judge for the LiTT quality loop.
 *
 * After BUILD + RUN, the loop captures a screenshot of the live preview and
 * scores it across nine design dimensions. A below-threshold scorecard
 * forces a bounded return to DESIGN with the critique attached.
 *
 * Honesty rules:
 * - A scorecard only exists when the judge actually saw a screenshot and
 *   produced a scored review. No screenshot or no judge response is a
 *   recorded "unavailable" outcome — never a fabricated passing score.
 * - The judge is an LLM vision call; parsing is strict and validated.
 */

import "server-only";

import { randomUUID } from "crypto";
import { callLLMWithTools } from "./llm-tool-calling";
import { emitUsageEvent, getMeteringContext } from "@/lib/metering";
import { calculateLlmCost } from "@/lib/llm-cost-engine";
import {
  validateRenderedScreenshotChecks,
  type ImageBlueprintSlot,
  type RenderedScreenshotCheck,
} from "../studio/image-blueprint";

// ─── Canonical metering (P0) ─────────────────────────────────────
//
// The judge is a provider-paid LLM vision call: one usage_events row + one
// cost_events row per invocation via the canonical emitter.
//
// P0 invariant: exactly ONE billable usage_event per logical action (here:
// one judge call). Successful judgments are billable; failed calls are
// recorded billable=false with the cost still captured.
//
// Token counts are chars/4 ESTIMATES of the text prompt/response — the
// screenshot's vision tokens are NOT estimated (no honest basis), which
// understates input cost; labeled as estimates, never measured.
// Emission is fire-and-forget: metering must never break the judge.
function emitJudgeMetering(input: {
  provider: string;
  model: string;
  promptChars: number;
  outputChars: number;
  status: "success" | "failed";
  error?: string;
}): void {
  try {
    const ctx = getMeteringContext();
    const userId = ctx?.userId ?? null;
    const clerkId = ctx?.clerkId ?? null;
    if (!userId && !clerkId) return;

    const feature = ctx?.feature ?? "unknown";
    const capability = feature === "browser-agent" ? "browser" : "llm";
    const inputTokens = Math.max(1, Math.ceil(Math.max(0, input.promptChars) / 4));
    const outputTokens = Math.max(1, Math.ceil(Math.max(0, input.outputChars) / 4));
    const { providerCostMicros } = calculateLlmCost({
      provider: input.provider,
      model: input.model,
      promptTokens: inputTokens,
      completionTokens: outputTokens,
      isByok: false,
    });
    const idempotencyKey = `metering:judge:${randomUUID()}`;
    void emitUsageEvent({
      userId: userId ?? undefined,
      clerkId: clerkId ?? undefined,
      runId: ctx?.runId ?? undefined,
      projectId: ctx?.projectId ?? undefined,
      feature,
      capability,
      provider: input.provider,
      model: input.model,
      inputTokens,
      outputTokens,
      providerCostMicros,
      status: input.status,
      billable: input.status === "success",
      error: input.error,
      idempotencyKey,
      originalRequestId: idempotencyKey,
    }).catch(() => {});
  } catch {
    // Metering must never break the judge — swallow everything.
  }
}

// ─── Dimensions ───────────────────────────────────────────────────

export const JUDGE_DIMENSIONS = [
  "hierarchy",
  "spacing",
  "typography",
  "consistency",
  "originality",
  "responsiveness",
  "usability",
  "conversion",
  "polish",
] as const;

export type JudgeDimension = (typeof JUDGE_DIMENSIONS)[number];

export const JUDGE_DIMENSION_GUIDANCE: Record<JudgeDimension, string> = {
  hierarchy:
    "Is there a clear visual hierarchy? One dominant headline, supporting elements, and a single obvious primary action.",
  spacing:
    "Is whitespace used deliberately? Generous, consistent rhythm between sections; nothing cramped or colliding.",
  typography:
    "Type scale, pairing, line length, and contrast. Readable body copy; display type used sparingly and with intent.",
  consistency:
    "Do colors, radii, borders, shadows, and component styles follow one coherent system instead of ad-hoc choices?",
  originality:
    "Does it avoid the generic AI-generated look (purple gradients, glassy cards, identical hero layouts)? A distinctive point of view.",
  responsiveness:
    "From this desktop viewport, would the layout plausibly adapt to mobile? No overflow, no broken grids.",
  usability:
    "Can a first-time visitor understand what this is and what to do next within seconds? Clear navigation and labels.",
  conversion:
    "Does the page drive its business goal (bookings, signups, purchases)? Visible CTAs, trust signals, low friction.",
  polish:
    "Fit and finish: alignment, edge cases, image quality, hover/focus affordances, absence of placeholder or lorem text.",
};

// ─── Scorecard ────────────────────────────────────────────────────

export interface DimensionScore {
  dimension: JudgeDimension;
  /** 0–10. */
  score: number;
  note: string;
}

export interface VisualScorecard {
  dimensions: DimensionScore[];
  /** Weighted average of dimension scores, 0–10. Equal weights for now. */
  overall: number;
  /** One-paragraph design review. */
  summary: string;
  /** Concrete, actionable fixes ordered by impact. */
  prioritizedFixes: string[];
  /** ISO timestamp of the review. */
  at: string;
  /** Model that produced the review. */
  model: string;
}

/** Overall score at or above this passes. */
export const JUDGE_PASS_THRESHOLD = 7.0;

/** Any single dimension below this fails the page regardless of overall. */
export const JUDGE_DIMENSION_FLOOR = 4.0;

export interface JudgeVerdict {
  passed: boolean;
  scorecard: VisualScorecard;
  reason: string;
}

export function judgeScorecard(card: VisualScorecard): JudgeVerdict {
  const failing = card.dimensions.filter((d) => d.score < JUDGE_DIMENSION_FLOOR);
  if (failing.length > 0) {
    return {
      passed: false,
      scorecard: card,
      reason: `Below threshold: dimension(s) under the ${JUDGE_DIMENSION_FLOOR} floor: ` +
        failing.map((d) => `${d.dimension} (${d.score.toFixed(1)})`).join(", "),
    };
  }
  if (card.overall < JUDGE_PASS_THRESHOLD) {
    return {
      passed: false,
      scorecard: card,
      reason: `Below threshold: overall ${card.overall.toFixed(1)} < ${JUDGE_PASS_THRESHOLD}.`,
    };
  }
  return {
    passed: true,
    scorecard: card,
    reason: `Pass: overall ${card.overall.toFixed(1)} ≥ ${JUDGE_PASS_THRESHOLD}, no dimension under the floor.`,
  };
}

// ─── Parsing ──────────────────────────────────────────────────────

const MAX_JUDGE_TEXT_CHARS = 8000;

export function parseScorecard(raw: string, model: string): VisualScorecard {
  // The model is asked for strict JSON but may wrap it in fences or prose.
  let jsonText = raw.trim();
  const fenceMatch = jsonText.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) jsonText = fenceMatch[1].trim();
  // Fall back to the first {...} block.
  if (!jsonText.startsWith("{")) {
    const objMatch = jsonText.match(/\{[\s\S]*\}/);
    if (objMatch) jsonText = objMatch[0];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error("Visual judge did not return parseable JSON.");
  }

  const obj = parsed as Record<string, unknown>;
  const dimsRaw = obj.dimensions;
  if (!Array.isArray(dimsRaw) || dimsRaw.length === 0) {
    throw new Error("Visual judge scorecard has no dimensions.");
  }

  const dimensions: DimensionScore[] = [];
  for (const d of dimsRaw) {
    const entry = d as Record<string, unknown>;
    const dimension = String(entry.dimension ?? "").toLowerCase() as JudgeDimension;
    if (!JUDGE_DIMENSIONS.includes(dimension)) continue;
    const score = clampScore(Number(entry.score));
    const note = String(entry.note ?? "").slice(0, 500);
    dimensions.push({ dimension, score, note });
  }

  const seen = new Set(dimensions.map((d) => d.dimension));
  for (const dim of JUDGE_DIMENSIONS) {
    if (!seen.has(dim)) {
      throw new Error(`Visual judge scorecard is missing dimension "${dim}".`);
    }
  }

  const overall = clampScore(Number(obj.overall));
  // Recompute the overall defensively: the model may not average correctly.
  const recomputed = dimensions.reduce((sum, d) => sum + d.score, 0) / dimensions.length;
  const summary = String(obj.summary ?? "").slice(0, 2000);
  const prioritizedFixes = Array.isArray(obj.prioritizedFixes)
    ? (obj.prioritizedFixes as unknown[]).map((f) => String(f).slice(0, 500)).slice(0, 10)
    : [];

  return {
    dimensions,
    overall: Math.round(Math.min(overall, recomputed + 1.5) * 10) / 10,
    summary,
    prioritizedFixes,
    at: new Date().toISOString(),
    model,
  };
}

function clampScore(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.min(10, Math.max(0, Math.round(n * 10) / 10));
}

/**
 * Sanity guard on the recomputed average: trust the model's overall within a
 * tolerance band, but never let it exceed the true average by more than 1.5.
 * (The recompute happens in parseScorecard above.)
 */
export { MAX_JUDGE_TEXT_CHARS };

// ─── Screenshot capture ───────────────────────────────────────────

/** Machine facts collected alongside the screenshot. */
export interface ScreenshotEvidence {
  imageDataUrl: string;
  browserInspected: true;
  styleHealthy: boolean;
  consoleClean: boolean;
  consoleErrors?: string[];
  styleProbe?: { tailwindDetected: boolean; styled: boolean };
  /** Which viewport this capture was taken at (multi-viewport path). */
  viewport?: ViewportName;
  /** True when the page is wider than the viewport (horizontal scroll). */
  horizontalOverflow?: boolean;
  /**
   * Per-slot rendered evidence collected with this capture: each
   * blueprint slot's visibility / aspect / focal result in this
   * screenshot. Judged against the blueprint contract when the
   * caller supplies one (JudgeOptions.imageBlueprint).
   */
  blueprintChecks?: RenderedScreenshotCheck[];
}

// ─── Multi-viewport capture (Design Intelligence Tranche 1) ─────────

/**
 * The three viewports every build is judged at: desktop, tablet and
 * phone. Until now the judge saw a single desktop screenshot, so
 * phone-width breakage (the width most visitors actually use) was
 * invisible to the visual loop.
 */
export type ViewportName = "desktop" | "tablet" | "mobile";

export const JUDGE_VIEWPORTS: ReadonlyArray<{ name: ViewportName; width: number; height: number }> = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "tablet", width: 768, height: 1024 },
  { name: "mobile", width: 390, height: 844 },
];

export interface ViewportCapture {
  viewport: ViewportName;
  width: number;
  evidence: ScreenshotEvidence;
}

/** Captures the same URL at every judge viewport, or null on failure. */
export type ViewportScreenshotCapturer = (url: string) => Promise<ViewportCapture[] | null>;

/** Returns a screenshot plus machine evidence, or null when capture fails. */
export type ScreenshotCapturer = (url: string) => Promise<string | ScreenshotEvidence | null>;

/**
 * Default capturer: a fresh headless browser via the existing
 * browser-session-manager (Browserbase/Stagehand), navigating to the
 * preview URL and screenshotting. Any failure — missing API key, browser
 * launch failure, navigation timeout — yields null so the loop can record
 * "visual evidence unavailable" honestly instead of fabricating a score.
 */
export async function defaultScreenshotCapturer(url: string): Promise<string | ScreenshotEvidence | null> {
  try {
    const { startSession, getStagehand, closeSession } = await import(
      "./browser-session-manager"
    );
    const session = await startSession({
      userId: "quality-loop",
      task: "Visual quality inspection screenshot",
    });
    try {
      const stagehand = getStagehand(session.id);
      if (!stagehand) return null;
      const page = stagehand.context.pages()[0];
      if (!page) return null;
      const consoleErrors: string[] = [];
      page.on("console", (message: { type?: () => string; text?: () => string }) => {
        if (message.type?.() === "error" && consoleErrors.length < 50) {
          consoleErrors.push(message.text?.().slice(0, 500) ?? "Browser console error");
        }
      });
      await page.goto(url, { waitUntil: "domcontentloaded", timeoutMs: 30_000 });
      const styleProbe = await page.evaluate(() => {
        const tailwindDetected = Boolean(
          document.querySelector('script[src*="tailwindcss"]') ||
          document.querySelector('style[type="text/tailwindcss"]'),
        );
        if (!tailwindDetected) return { tailwindDetected: false, styled: true };
        const probe = document.createElement("div");
        probe.className = "hidden";
        probe.setAttribute("aria-hidden", "true");
        probe.style.cssText = "position:absolute;left:-9999px;top:0;width:1px;height:1px;overflow:hidden;";
        (document.body || document.documentElement).appendChild(probe);
        const styled = window.getComputedStyle(probe).display === "none";
        probe.remove();
        return { tailwindDetected: true, styled };
      });
      const shot = await page.screenshot({ type: "png" });
      const buf = Buffer.isBuffer(shot) ? shot : Buffer.from(shot as Uint8Array);
      return {
        imageDataUrl: `data:image/png;base64,${buf.toString("base64")}`,
        browserInspected: true,
        styleHealthy: styleProbe.styled,
        consoleClean: consoleErrors.length === 0,
        consoleErrors,
        styleProbe,
      };
    } finally {
      await closeSession(session.id, "quality-loop").catch(() => undefined);
    }
  } catch {
    return null;
  }
}

/**
 * Default multi-viewport capturer: ONE headless browser session,
 * navigated once, then resized through the judge viewports with a
 * screenshot + style probe + horizontal-overflow probe at each.
 * Any failure yields null so the loop records "visual evidence
 * unavailable" honestly instead of fabricating a score.
 */
export async function defaultViewportScreenshotCapturer(url: string): Promise<ViewportCapture[] | null> {
  try {
    const { startSession, getStagehand, closeSession } = await import(
      "./browser-session-manager"
    );
    const session = await startSession({
      userId: "quality-loop",
      task: "Visual quality inspection screenshots (desktop, tablet, mobile)",
    });
    try {
      const stagehand = getStagehand(session.id);
      if (!stagehand) return null;
      const page = stagehand.context.pages()[0];
      if (!page) return null;
      const consoleErrors: string[] = [];
      page.on("console", (message: { type?: () => string; text?: () => string }) => {
        if (message.type?.() === "error" && consoleErrors.length < 50) {
          consoleErrors.push(message.text?.().slice(0, 500) ?? "Browser console error");
        }
      });
      await page.goto(url, { waitUntil: "domcontentloaded", timeoutMs: 30_000 });

      const captures: ViewportCapture[] = [];
      for (const viewport of JUDGE_VIEWPORTS) {
        const setSize = (page as { setViewportSize?: unknown }).setViewportSize;
        if (typeof setSize === "function") {
          await (setSize as (size: { width: number; height: number }) => Promise<void>).call(page, {
            width: viewport.width,
            height: viewport.height,
          });
          // Let layout settle at the new width before measuring.
          await page.evaluate(
            () => new Promise<void>((resolve) => setTimeout(resolve, 250)),
          );
        }
        const probe = await page.evaluate(() => {
          const tailwindDetected = Boolean(
            document.querySelector('script[src*="tailwindcss"]') ||
            document.querySelector('style[type="text/tailwindcss"]'),
          );
          let styled = true;
          if (tailwindDetected) {
            const el = document.createElement("div");
            el.className = "hidden";
            el.setAttribute("aria-hidden", "true");
            el.style.cssText = "position:absolute;left:-9999px;top:0;width:1px;height:1px;overflow:hidden;";
            (document.body || document.documentElement).appendChild(el);
            styled = window.getComputedStyle(el).display === "none";
            el.remove();
          }
          const docWidth = Math.max(
            document.documentElement.scrollWidth,
            document.body ? document.body.scrollWidth : 0,
          );
          return {
            tailwindDetected,
            styled,
            horizontalOverflow: docWidth > window.innerWidth + 1,
          };
        });
        const shot = await page.screenshot({ type: "png" });
        const buf = Buffer.isBuffer(shot) ? shot : Buffer.from(shot as Uint8Array);
        captures.push({
          viewport: viewport.name,
          width: viewport.width,
          evidence: {
            imageDataUrl: `data:image/png;base64,${buf.toString("base64")}`,
            browserInspected: true,
            styleHealthy: probe.styled,
            consoleClean: consoleErrors.length === 0,
            consoleErrors: [...consoleErrors],
            styleProbe: { tailwindDetected: probe.tailwindDetected, styled: probe.styled },
            viewport: viewport.name,
            horizontalOverflow: probe.horizontalOverflow,
          },
        });
      }
      return captures.length > 0 ? captures : null;
    } finally {
      await closeSession(session.id, "quality-loop").catch(() => undefined);
    }
  } catch {
    return null;
  }
}

// ─── The judge ────────────────────────────────────────────────────

export interface JudgeContext {
  /** What the user asked for — keeps the judge honest about intent fit. */
  userRequest: string;
  /** Brand/business context from the UNDERSTAND stage. */
  brief?: string;
  /** Design intent from the DESIGN stage. */
  designIntent?: string;
  /** The URL that was screenshotted. */
  previewUrl: string;
  /**
   * Viewport labels in the order the screenshots are attached
   * (e.g. ["desktop 1440px", "tablet 768px", "mobile 390px"]) — set
   * by the multi-viewport capture path so the judge scores
   * responsiveness from the phone/tablet shots, not by guessing.
   */
  viewports?: string[];
}

export interface JudgeOptions {
  screenshot: string | null;
  context: JudgeContext;
  capture?: ScreenshotCapturer;
  /**
   * Multi-viewport capturer (Tranche 1): when the single-shot path
   * produced nothing, capture desktop + tablet + mobile. The desktop
   * capture is the primary evidence; every capture is attached to the
   * judge call and per-viewport overflow is reported on the outcome.
   */
  captureViewports?: ViewportScreenshotCapturer;
  /** Injectable for tests. Defaults to the real LLM call. */
  judgeCall?: (prompt: string, imageDataUrl: string) => Promise<{ text: string; model: string }>;
  maxTextChars?: number;
  /**
   * ACC-06a item 2: bound on the screenshot capture. The default
   * capturer starts a headless browser session; if that session
   * cannot start and the call stalls, an unbounded await hangs the
   * whole run in progress forever. On timeout the inspection
   * settles honestly as unavailable (see runVisualJudge).
   */
  captureTimeoutMs?: number;
  /**
   * Image blueprint for the page being judged. When supplied, the
   * rendered contract applies: every slot needs a passing
   * screenshot check (desktop + mobile, visible, aspect and focal
   * intact, this project) in the capture evidence, or the verdict
   * fails no matter how the scorecard reads. Duplicate/foreign
   * slots fail the same way.
   */
  imageBlueprint?: { projectId: string; slots: ImageBlueprintSlot[] };
}

/** Default capture bound: page navigation inside the capturer
 *  already allows 30s, so session start + navigation get 60s total
 *  before the inspection gives up honestly instead of hanging. */
export const DEFAULT_CAPTURE_TIMEOUT_MS = 60_000;

export interface JudgeOutcome {
  status: "scored" | "unavailable";
  scorecard?: VisualScorecard;
  verdict?: JudgeVerdict;
  /** Machine browser/style facts, present when capture reached the page. */
  browserInspected?: boolean;
  styleHealthy?: boolean;
  consoleClean?: boolean;
  consoleErrors?: string[];
  styleProbe?: { tailwindDetected: boolean; styled: boolean };
  /** Per-viewport machine facts, present on the multi-viewport path. */
  viewports?: Array<{ viewport: ViewportName; width: number; horizontalOverflow?: boolean }>;
  /** Viewports where the page overflowed horizontally, if any. */
  viewportOverflow?: ViewportName[];
  /** Image-blueprint rendered-contract failures, when judged. */
  blueprintErrors?: string[];
  /** Set when status is "unavailable" — why no scorecard exists. */
  reason?: string;
}

function buildJudgePrompt(context: JudgeContext): string {
  const rubric = JUDGE_DIMENSIONS.map(
    (d) => `- ${d.toUpperCase()}: ${JUDGE_DIMENSION_GUIDANCE[d]}`,
  ).join("\n");

  return [
    "You are a senior product designer and design critic reviewing a screenshot of a newly built web page.",
    "Score it honestly and strictly — a generic but functional page is a 5-6, not an 8. Reserve 9-10 for genuinely distinctive, crafted work.",
    "",
    "USER REQUEST:",
    context.userRequest.slice(0, 2000),
    "",
    context.brief ? `PRODUCT BRIEF:\n${context.brief.slice(0, 2000)}\n` : "",
    context.designIntent ? `STATED DESIGN INTENT:\n${context.designIntent.slice(0, 2000)}\n` : "",
    context.viewports && context.viewports.length > 1
      ? `SCREENSHOTS: ${context.viewports.length} images are attached, in this order: ${context.viewports.join(", ")}. ` +
        "Score RESPONSIVENESS from the tablet and phone screenshots specifically — a page that only works at desktop width is not responsive.\n"
      : "",
    "RUBRIC (score each 0-10):",
    rubric,
    "",
    "Respond with STRICT JSON only, no markdown fences, no prose:",
    '{ "dimensions": [ { "dimension": "<one of the nine>", "score": <0-10>, "note": "<one sentence>" } ],',
    '  "overall": <0-10>,',
    '  "summary": "<one-paragraph review>",',
    '  "prioritizedFixes": ["<most impactful fix>", "..."] }',
    "Include all nine dimensions exactly once.",
  ].join("\n");
}

/**
 * Run the visual judge. Returns a scored verdict when a screenshot could
 * be captured and judged, or an honest "unavailable" outcome otherwise.
 * Never fabricates a score.
 */
export async function runVisualJudge(options: JudgeOptions): Promise<JudgeOutcome> {
  let screenshot = options.screenshot;
  let captureEvidence: ScreenshotEvidence | null = null;
  let captureTimedOut = false;
  // Multi-viewport path (Tranche 1) runs FIRST when provided: it is
  // the richer evidence (desktop + tablet + mobile, overflow probes).
  // The single-shot capturer below stays as the fallback when the
  // viewport path produced nothing.
  let viewportCaptures: ViewportCapture[] | null = null;
  let extraImages: string[] = [];
  if (!screenshot && options.captureViewports) {
    const captureTimeoutMs = options.captureTimeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const captured = await Promise.race([
        options.captureViewports(options.context.previewUrl),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            captureTimedOut = true;
            reject(new Error(`Viewport screenshot capture timed out after ${captureTimeoutMs}ms`));
          }, captureTimeoutMs);
        }),
      ]);
      if (captured && captured.length > 0) {
        viewportCaptures = captured;
        const primary = captured.find((c) => c.viewport === "desktop") ?? captured[0];
        captureEvidence = primary.evidence;
        screenshot = primary.evidence.imageDataUrl;
        extraImages = captured
          .filter((c) => c !== primary)
          .map((c) => c.evidence.imageDataUrl);
        options.context.viewports = captured.map(
          (c) => `${c.viewport} ${c.width}px`,
        );
      }
    } catch {
      // Fall through to the single-shot capturer / honest unavailable.
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  if (!screenshot && options.capture) {
    const captureTimeoutMs = options.captureTimeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // ACC-06a item 2: race the capture against a hard bound. A
      // preview-inspection session that cannot start must settle
      // this inspection as unavailable — never leave the run in
      // progress forever (2026-11-24 acceptance evidence).
      const captured = await Promise.race([
        options.capture(options.context.previewUrl),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            captureTimedOut = true;
            reject(new Error(`Screenshot capture timed out after ${captureTimeoutMs}ms`));
          }, captureTimeoutMs);
        }),
      ]);
      if (typeof captured === "string") screenshot = captured;
      else if (captured) {
        captureEvidence = captured;
        screenshot = captured.imageDataUrl;
      }
    } catch {
      screenshot = null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const viewportSummary = viewportCaptures?.map((c) => ({
    viewport: c.viewport,
    width: c.width,
    horizontalOverflow: c.evidence.horizontalOverflow,
  }));
  const viewportOverflow = viewportCaptures
    ?.filter((c) => c.evidence.horizontalOverflow === true)
    .map((c) => c.viewport);

  if (!screenshot) {
    return {
      status: "unavailable",
      browserInspected: false,
      reason: captureTimedOut
        ? "Verification unavailable: The preview-inspection session did not start or finish within the time limit " +
          "(browser capture timed out). Visual inspection did not pass and no success was declared."
        : "Verification unavailable: No screenshot could be captured of the preview (browser capture unavailable or failed). " +
          "Visual inspection did not pass and no success was declared.",
    };
  }

  if (captureEvidence?.styleHealthy === false || captureEvidence?.consoleClean === false) {
    const consoleReason = captureEvidence?.consoleClean === false
      ? ` Browser console reported ${captureEvidence.consoleErrors?.length ?? 1} error(s).`
      : "";
    return {
      status: "unavailable",
      browserInspected: true,
      styleHealthy: captureEvidence.styleHealthy,
      consoleClean: captureEvidence.consoleClean,
      consoleErrors: captureEvidence.consoleErrors,
      styleProbe: captureEvidence.styleProbe,
      viewports: viewportSummary,
      viewportOverflow,
      reason:
        `${captureEvidence.styleHealthy === false ? "Preview styling failed to apply." : "Preview runtime errors blocked verification."} ` +
        `Browser inspection reached the page, but visual verification is blocked until the root cause is repaired.${consoleReason}`,
    };
  }

  const prompt = buildJudgePrompt(options.context);
  let text: string;
  let model: string;
  let provider = "unknown";
  try {
    if (options.judgeCall) {
      const result = await options.judgeCall(prompt, screenshot);
      text = result.text;
      model = result.model;
    } else {
      const response = await callLLMWithTools(
        "You are a senior product designer and design critic. Respond with strict JSON only.",
        [{ role: "user", content: prompt, images: [screenshot, ...extraImages] }],
        [],
        { requireVision: true, maxTokens: 2000, temperature: 0.3 },
      );
      text = response.text;
      model = response.model;
      provider = response.provider ?? "unknown";
    }
    // Canonical metering (P0): one billable event for the judge's LLM call.
    // Token counts are text-only chars/4 estimates — the screenshot's
    // vision tokens are not estimated (see helper).
    emitJudgeMetering({
      provider,
      model,
      promptChars: prompt.length,
      outputChars: text.length,
      status: "success",
    });
  } catch (err) {
    // Canonical metering (P0): failed attempts are recorded billable=false.
    emitJudgeMetering({
      provider,
      model: "unknown",
      promptChars: prompt.length,
      outputChars: 0,
      status: "failed",
      error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
    });
    return {
      status: "unavailable",
      browserInspected: captureEvidence?.browserInspected ?? true,
      styleHealthy: captureEvidence?.styleHealthy ?? true,
      consoleClean: captureEvidence?.consoleClean ?? true,
      consoleErrors: captureEvidence?.consoleErrors,
      styleProbe: captureEvidence?.styleProbe,
      reason: `Visual judge call failed (${err instanceof Error ? err.message : String(err)}). No score was fabricated.`,
    };
  }

  const maxChars = options.maxTextChars ?? MAX_JUDGE_TEXT_CHARS;
  const trimmed = text.length > maxChars ? text.slice(0, maxChars) : text;

  let scorecard: VisualScorecard;
  try {
    scorecard = parseScorecard(trimmed, model);
  } catch (err) {
    return {
      status: "unavailable",
      browserInspected: captureEvidence?.browserInspected ?? true,
      styleHealthy: captureEvidence?.styleHealthy ?? true,
      styleProbe: captureEvidence?.styleProbe,
      reason: `Visual judge returned an unparseable scorecard (${err instanceof Error ? err.message : String(err)}). No score was fabricated.`,
    };
  }

  const verdict = judgeScorecard(scorecard);
  let blueprintErrors: string[] | undefined;
  if (options.imageBlueprint) {
    const checks: RenderedScreenshotCheck[] = [
      ...(captureEvidence?.blueprintChecks ?? []),
      ...(viewportCaptures ?? []).flatMap(
        (c) => c.evidence.blueprintChecks ?? [],
      ),
    ];
    // The primary capture is also one of the viewport captures;
    // identical evidence objects must not read as duplicate checks.
    const uniqueChecks = [...new Set(checks)];
    blueprintErrors = validateRenderedScreenshotChecks(
      options.imageBlueprint.projectId,
      options.imageBlueprint.slots,
      uniqueChecks,
    );
    if (blueprintErrors.length > 0) {
      verdict.passed = false;
      verdict.reason =
        `Image blueprint rendered check failed: ${blueprintErrors.join("; ")}. ` +
        `A placed image is not a rendered image until its screenshot check passes.`;
    }
  }

  return {
    status: "scored",
    scorecard,
    verdict,
    blueprintErrors,
    browserInspected: captureEvidence?.browserInspected ?? true,
    styleHealthy: captureEvidence?.styleHealthy ?? true,
    consoleClean: captureEvidence?.consoleClean ?? true,
    consoleErrors: captureEvidence?.consoleErrors,
    styleProbe: captureEvidence?.styleProbe,
    viewports: viewportSummary,
    viewportOverflow,
  };
}
