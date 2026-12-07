/**
 * Android real-world usability — regression cover for the defects found by
 * using the qualified candidate on a phone.
 *
 * What this file CAN prove:
 *   - mouse reporting is off on Termux/Android and on elsewhere,
 *   - the shell's row budget can never exceed the terminal,
 *   - the paint cadence is capped on mobile,
 *   - the identity/honesty prompt blocks reach every model surface,
 *   - a one-line question skips planning.
 *
 * What it CANNOT prove: that the soft keyboard reopens after dismissal, that
 * long-press selection works, or that tap focus returns. Those are device
 * behaviours and require the manual evidence file checked by
 * scripts/termux-qualify.sh (group 14). Do not read this suite as proof of
 * mobile keyboard behaviour.
 */

import { describe, it, expect } from "vitest";
import { shouldEnableMouseTracking } from "../lib/mouse-input.js";
import { computeFrameBudget, CHROME_ROWS } from "../ink/shell/frame-budget.js";
import { cockpitRenderOptions, DEFAULT_FPS, MOBILE_FPS } from "../ink/render-options.js";
import { chatSystemPrompt } from "../lib/conversational.js";
import { buildCodeSystemPrompt } from "../commands/ask.js";
import { formatCapabilities } from "../lib/capability-answer.js";
import { classifyMissionComplexity } from "../lib/mission-complexity.js";

describe("mouse reporting is off on phone terminals", () => {
  it("is disabled in Termux and on android", () => {
    expect(shouldEnableMouseTracking({ env: { TERMUX_VERSION: "0.118" }, platform: "android" })).toBe(false);
    expect(shouldEnableMouseTracking({ env: { PREFIX: "/data/data/com.termux/files/usr" }, platform: "linux" })).toBe(false);
    expect(shouldEnableMouseTracking({ env: {}, platform: "android" })).toBe(false);
  });

  it("stays enabled on desktop terminals", () => {
    expect(shouldEnableMouseTracking({ env: {}, platform: "win32" })).toBe(true);
    expect(shouldEnableMouseTracking({ env: {}, platform: "linux" })).toBe(true);
  });

  it("honors the explicit override in both directions", () => {
    expect(shouldEnableMouseTracking({ env: { LITT_MOUSE: "1", TERMUX_VERSION: "0.118" }, platform: "android" })).toBe(true);
    expect(shouldEnableMouseTracking({ env: { LITT_MOUSE: "off" }, platform: "win32" })).toBe(false);
  });
});

describe("frame budget never exceeds the viewport", () => {
  it("keeps header + content + chrome within the terminal for usable heights", () => {
    for (let rows = 8; rows <= 80; rows++) {
      for (let header = 1; header <= 3; header++) {
        const budget = computeFrameBudget(rows, header);
        expect(budget.contentRows).toBeGreaterThanOrEqual(1);
        expect(header + budget.contentRows + budget.chromeRows).toBeLessThanOrEqual(rows);
      }
    }
  });

  it("drops the status bar before it drops the content region", () => {
    // 10 rows is a 24-row phone with the soft keyboard open: too short for
    // header + 4 content + composer + status, so the status bar goes.
    const short = computeFrameBudget(10, 3);
    expect(short.showStatusBar).toBe(false);
    expect(short.contentRows).toBeGreaterThan(0);

    // 12 rows still fits the status bar exactly (3 + 5 + 4).
    expect(computeFrameBudget(12, 3).showStatusBar).toBe(true);

    const tall = computeFrameBudget(24, 3);
    expect(tall.showStatusBar).toBe(true);
    // The old fixed budget (rows - header - CHROME_ROWS) is unchanged when tall.
    expect(tall.contentRows).toBe(24 - 3 - CHROME_ROWS);
  });
});

describe("render cadence", () => {
  it("caps full-frame repaints on mobile and keeps the desktop default", () => {
    expect(cockpitRenderOptions({ TERMUX_VERSION: "0.118" }, "android").maxFps).toBe(MOBILE_FPS);
    expect(cockpitRenderOptions({}, "win32").maxFps).toBe(DEFAULT_FPS);
  });

  it("accepts a measured override and ignores nonsense", () => {
    expect(cockpitRenderOptions({ LITT_FPS: "20", TERMUX_VERSION: "1" }, "android").maxFps).toBe(20);
    expect(cockpitRenderOptions({ LITT_FPS: "0", TERMUX_VERSION: "1" }, "android").maxFps).toBe(MOBILE_FPS);
    expect(cockpitRenderOptions({ LITT_FPS: "abc" }, "win32").maxFps).toBe(DEFAULT_FPS);
  });
});

describe("LiTT identity is an AI development OS, not a browser", () => {
  const prompts = () => ({
    chat: chatSystemPrompt(),
    code: buildCodeSystemPrompt(),
  });

  it("says what LiTT is and what it is not", () => {
    for (const [surface, prompt] of Object.entries(prompts())) {
      expect(prompt, surface).toContain("AI development operating system");
      expect(prompt, surface).toContain("not a browser");
      expect(prompt, surface).toContain("Chromium");
    }
  });

  it("separates generated output from executed and verified work", () => {
    for (const [surface, prompt] of Object.entries(prompts())) {
      expect(prompt, surface).toContain("generated — not run");
      expect(prompt, surface).toContain("not verified");
    }
  });

  it("keeps the mode-specific contract intact", () => {
    expect(prompts().chat).toContain("CHAT mode");
    expect(prompts().code).toContain("CODE mode");
  });

  it("advertises only registered tools in the capability answer", () => {
    const text = formatCapabilities("act");
    expect(text).toContain("AI development operating system");
    expect(text).toContain("registered tool");
  });
});

describe("straightforward questions do not get a planning round", () => {
  it("classifies single-answer asks as simple", () => {
    for (const ask of [
      "what is my git branch",
      "where is the build config",
      "list the files in src",
      "explain what this function does",
      "how many tests are there",
    ]) {
      expect(classifyMissionComplexity(ask), ask).toBe("simple");
    }
  });

  it("still plans architecture-scale work", () => {
    for (const ask of [
      "explain the architecture of this project",
      "implement auth and then update the docs",
      "scan this repo and tell me what needs attention",
    ]) {
      expect(classifyMissionComplexity(ask), ask).toBe("complex");
    }
  });
});
