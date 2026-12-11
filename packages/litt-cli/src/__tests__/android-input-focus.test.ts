/**
 * Android input regressions (physical acceptance 2026-12-11):
 *
 *   - The soft keyboard's focus reports (`CSI I` / `CSI O`) reached the
 *     composer as literal "[I"/"[O" text. They are terminal state, not
 *     typing, and must be consumed by the stdin filter.
 *   - A tap in the terminal must restore composer focus (it is the
 *     gesture that reopens the soft keyboard).
 *   - Termux consumes a tap as a mouse report while mouse tracking is
 *     enabled, so tracking must default OFF on a phone — otherwise the
 *     dismissed keyboard can never be reopened by tapping. The desktop
 *     keeps wheel scrolling, and `LITT_TOUCH_SCROLL=1` opts a phone back
 *     into in-app drag scrolling.
 */

import { describe, it, expect } from "vitest";
import { filterMouseInput, shouldEnableMouseTracking } from "../lib/mouse-input.js";

function collect(chunk: string) {
  const wheels: string[] = [];
  const taps: number[] = [];
  const r = filterMouseInput(chunk, "", (d) => wheels.push(d), undefined, undefined, () => taps.push(1));
  return { ...r, wheels, taps };
}

describe("terminal focus reports", () => {
  it("strips focus-in and focus-out instead of typing them", () => {
    const r = collect("a\x1b[Ib\x1b[Oc");
    expect(r.text).toBe("abc");
    expect(r.pending).toBe("");
  });

  it("strips a focus report split across stdin chunks", () => {
    const first = collect("hello\x1b[");
    expect(first.text).toBe("hello");
    expect(first.pending).toBe("\x1b[");
    const second = filterMouseInput("Iworld", first.pending, () => {});
    expect(second.text).toBe("world");
    expect(second.pending).toBe("");
  });
});

describe("tap-to-focus", () => {
  it("reports a left press with no motion as a tap", () => {
    const r = collect("\x1b[<0;10;5M");
    expect(r.text).toBe("");
    expect(r.taps).toHaveLength(1);
    expect(r.wheels).toEqual([]);
  });

  it("does not report a wheel notch as a tap", () => {
    const r = collect("\x1b[<64;10;5M");
    expect(r.taps).toEqual([]);
  });

  it("does not report right-click paste as a tap", () => {
    const r = collect("\x1b[<2;10;5M");
    expect(r.taps).toEqual([]);
  });
});

describe("mobile mouse-tracking default", () => {
  const termux = { TERMUX_VERSION: "0.118.3" };

  it("is OFF in Termux so a tap focuses the terminal and reopens the keyboard", () => {
    expect(shouldEnableMouseTracking({ env: termux })).toBe(false);
  });

  it("is OFF for an android platform string", () => {
    expect(shouldEnableMouseTracking({ env: {}, platform: "android" })).toBe(false);
  });

  it("is ON on a desktop terminal", () => {
    expect(shouldEnableMouseTracking({ env: {}, platform: "win32" })).toBe(true);
  });

  it("honours an explicit LITT_TOUCH_SCROLL=1 opt-in on a phone", () => {
    expect(shouldEnableMouseTracking({ env: { ...termux, LITT_TOUCH_SCROLL: "1" } })).toBe(true);
  });

  it("honours an explicit LITT_MOUSE=0 opt-out on a desktop", () => {
    expect(shouldEnableMouseTracking({ env: { LITT_MOUSE: "0" }, platform: "win32" })).toBe(false);
  });
});
