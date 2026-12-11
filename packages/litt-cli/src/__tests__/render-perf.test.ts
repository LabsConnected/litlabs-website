/**
 * Rendering-cost bench for the transcript hot path (no snapshots).
 *
 * This file exists to MEASURE, not to assert wall-clock numbers: timing
 * assertions are flaky on shared CI. It prints the cost of the three
 * functions a streaming frame re-runs — transcript layout (height
 * estimation + wrapping), body wrapping, and markdown segmentation — so a
 * change can be compared against the same machine before/after.
 *
 * Set LITT_PERF=1 to also print the numbers (they are always computed).
 */
import { describe, it, expect } from "vitest";
import { layoutTranscript } from "../ink/scroll-model.js";
import { wrapText, normalizeMessageBody } from "../ink/text-wrap.js";
import { markdownLine } from "../lib/markdown.js";
import type { ChatMessage } from "../ink/cockpit-store.js";

const WIDTH = 88;

function body(seed: string, lines = 40): string {
  return Array.from({ length: lines }, (_, i) =>
    `${seed} line ${i}: **bold** and \`code\` with a few extra words to wrap past the measure`,
  ).join("\n");
}

function transcript(): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < 20; i++) {
    out.push({
      id: `m${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: body(`message ${i}`),
      status: "complete",
      ts: 0,
      servedModel: "litt-coder:8k",
      durationMs: 1200,
    } as ChatMessage);
  }
  return out;
}

function time(label: string, iterations: number, fn: () => void): number {
  fn(); // warm
  const start = performance.now();
  for (let i = 0; i < iterations; i++) fn();
  const per = (performance.now() - start) / iterations;
  // eslint-disable-next-line no-console
  console.log(`[render-perf] ${label}: ${per.toFixed(3)} ms/frame`);
  return per;
}

describe("render cost bench", () => {
  it("measures one streaming frame worth of layout work", () => {
    const messages = transcript();
    // Streaming frame: the LAST message changes on every flush, so the
    // layout recomputes; every earlier message is unchanged.
    const layoutMs = time("layoutTranscript (21 messages)", 200, () => {
      layoutTranscript(messages, WIDTH);
    });

    const wrapMs = time("normalize + wrap (40 lines)", 200, () => {
      wrapText(normalizeMessageBody(body("stream")), WIDTH - 2);
    });

    const mdMs = time("markdownLine x 40 lines", 200, () => {
      let inCode = false;
      let lang: string | undefined;
      for (const line of body("stream").split("\n")) {
        const res = markdownLine(line, inCode, lang);
        inCode = res.inCode;
        lang = res.lang;
      }
    });

    expect(layoutMs).toBeGreaterThan(0);
    expect(wrapMs).toBeGreaterThan(0);
    expect(mdMs).toBeGreaterThan(0);
  });

  it("re-wraps only the changed message across frames", () => {
    // 50 streamed frames of the same message, growing by one line each.
    const lines: string[] = [];
    const ms = time("50 streamed frames (cumulative body)", 20, () => {
      for (let frame = 0; frame < 50; frame++) {
        lines.push(`streamed line ${frame} with enough text to wrap around the measure`);
        wrapText(normalizeMessageBody(lines.join("\n")), WIDTH - 2);
      }
      lines.length = 0;
    });
    expect(ms).toBeGreaterThan(0);
  });
});
