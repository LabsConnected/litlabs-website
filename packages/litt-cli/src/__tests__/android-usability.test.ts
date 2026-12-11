/**
 * Android real-world usability — regression cover for the defects found by
 * using the qualified candidate on a phone.
 *
 * What this file CAN prove:
 *   - mouse reporting is on by default so a finger drag scrolls,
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
import { LITT_IDENTITY, LITT_COMPACT_IDENTITY, buildDefaultSystemPrompt } from "@litt/agent-core";
import { shouldEnableMouseTracking, MOUSE_ENABLE_SEQUENCES } from "../lib/mouse-input.js";
import { MOUSE_DISABLE_SEQUENCES } from "../lib/terminal-teardown.js";
import { computeFrameBudget, CHROME_ROWS } from "../ink/shell/frame-budget.js";
import { cockpitRenderOptions, DEFAULT_FPS, MOBILE_FPS } from "../ink/render-options.js";
import { chatSystemPrompt } from "../lib/conversational.js";
import { buildCodeSystemPrompt } from "../commands/ask.js";
import { formatCapabilities } from "../lib/capability-answer.js";
import { classifyMissionComplexity } from "../lib/mission-complexity.js";

describe("touch/mouse reporting on phone terminals", () => {
  // Physical acceptance 2026-12-11: turning reporting OFF to get the
  // keyboard back removed finger scrolling entirely (the cockpit paints
  // one fixed frame, so native scrollback holds none of the conversation).
  // Reporting is ON; the cockpit hands the keyboard back by dropping
  // reporting when a tap lands on the composer rows (see
  // android-input-focus.test.ts for the tap hand-back).
  it("is ON in Termux and on android by default", () => {
    expect(shouldEnableMouseTracking({ env: { TERMUX_VERSION: "0.118" }, platform: "android" })).toBe(true);
    expect(shouldEnableMouseTracking({ env: { PREFIX: "/data/data/com.termux/files/usr" }, platform: "linux" })).toBe(true);
    expect(shouldEnableMouseTracking({ env: {}, platform: "android" })).toBe(true);
  });

  it("can still opt out of in-app drag scrolling on a phone", () => {
    expect(shouldEnableMouseTracking({ env: { LITT_TOUCH_SCROLL: "0", TERMUX_VERSION: "0.118" }, platform: "android" })).toBe(false);
  });

  it("stays enabled on desktop terminals", () => {
    expect(shouldEnableMouseTracking({ env: {}, platform: "win32" })).toBe(true);
    expect(shouldEnableMouseTracking({ env: {}, platform: "linux" })).toBe(true);
  });

  it("honors the explicit override in both directions", () => {
    expect(shouldEnableMouseTracking({ env: { LITT_MOUSE: "1", TERMUX_VERSION: "0.118" }, platform: "android" })).toBe(true);
    expect(shouldEnableMouseTracking({ env: { LITT_MOUSE: "off" }, platform: "win32" })).toBe(false);
    // The phone opt-out restores Termux's native tap-to-focus behaviour at
    // the cost of in-app drag scrolling, and PgUp/PgDn still page.
    expect(shouldEnableMouseTracking({ env: { LITT_TOUCH_SCROLL: "0", TERMUX_VERSION: "0.118" }, platform: "android" })).toBe(false);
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

describe("mouse modes are reversible on both surfaces", () => {
  it("enables exactly the modes the teardown knows how to disable", () => {
    for (const code of ["1000", "1002", "1006"]) {
      expect(MOUSE_ENABLE_SEQUENCES, `enable ${code}`).toContain(`\x1b[?${code}h`);
      expect(MOUSE_DISABLE_SEQUENCES.join(""), `disable ${code}`).toContain(`\x1b[?${code}l`);
    }
  });

  it("turns reporting on for both, and the same write can turn it back off", () => {
    const mobile = shouldEnableMouseTracking({ env: { TERMUX_VERSION: "0.118" }, platform: "android" });
    const desktop = shouldEnableMouseTracking({ env: {}, platform: "win32" });
    const optedOut = shouldEnableMouseTracking({ env: { LITT_TOUCH_SCROLL: "0", TERMUX_VERSION: "0.118" }, platform: "android" });
    const write = (enabled: boolean) =>
      enabled ? MOUSE_ENABLE_SEQUENCES : MOUSE_DISABLE_SEQUENCES.join("");
    expect(write(mobile)).toContain("\x1b[?1002h");
    expect(write(desktop)).toContain("\x1b[?1002h");
    expect(write(optedOut)).toContain("\x1b[?1002l");
    // The composer-tap hand-back reuses this exact disable set, so the
    // keyboard and drag scrolling can alternate inside one session.
    expect(write(false)).toContain("\x1b[?1006l");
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

  it("every conversation mode gets the SAME identity block", () => {
    const tools = [];
    const agentFull = buildDefaultSystemPrompt(tools, null, "android", false);
    const agentCompact = buildDefaultSystemPrompt(tools, null, "android", true);
    expect(agentFull).toContain(LITT_IDENTITY);
    expect(agentCompact).toContain(LITT_COMPACT_IDENTITY);
    expect(prompts().chat).toContain(LITT_COMPACT_IDENTITY);
    expect(prompts().code).toContain(LITT_COMPACT_IDENTITY);
    for (const prompt of [agentFull, agentCompact, prompts().chat, prompts().code]) {
      expect(prompt).toContain("AI development operating system");
      expect(prompt).toContain("not a browser");
    }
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
