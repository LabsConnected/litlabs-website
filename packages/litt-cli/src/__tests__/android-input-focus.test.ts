/**
 * Android input regressions (physical acceptance 2026-12-11):
 *
 *   - The soft keyboard's focus reports (`CSI I` / `CSI O`) reached the
 *     composer as literal "[I"/"[O" text. They are terminal state, not
 *     typing, and must be consumed by the stdin filter.
 *   - A tap in the terminal must restore composer focus (it is the
 *     gesture that reopens the soft keyboard).
 *   - Finger scrolling needs mouse reporting ON, because the cockpit
 *     paints one fixed frame and the terminal's own scrollback holds none
 *     of the conversation. Reporting therefore defaults ON everywhere.
 *     The keyboard is handed back by the app: a tap carries its row, and
 *     a tap on the composer rows lets the cockpit drop reporting so
 *     Termux's own tap handler reopens the IME.
 */

import { describe, it, expect } from "vitest";
import { filterMouseInput, shouldEnableMouseTracking } from "../lib/mouse-input.js";

function collect(chunk: string) {
  const wheels: string[] = [];
  const taps: number[] = [];
  const r = filterMouseInput(chunk, "", (d) => wheels.push(d), undefined, undefined, (y) => taps.push(y));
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
  it("reports a left press with no motion as a tap, with its row", () => {
    const r = collect("\x1b[<0;10;5M");
    expect(r.text).toBe("");
    expect(r.taps).toEqual([5]);
    expect(r.wheels).toEqual([]);
  });

  it("reports a 1-based row the cockpit can compare against the composer zone", () => {
    const r = collect("\x1b[<0;3;21M");
    expect(r.taps).toEqual([21]);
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

describe("mouse-tracking default", () => {
  const termux = { TERMUX_VERSION: "0.118.3" };

  it("is ON in Termux so a finger drag scrolls the transcript", () => {
    expect(shouldEnableMouseTracking({ env: termux })).toBe(true);
  });

  it("is ON for an android platform string", () => {
    expect(shouldEnableMouseTracking({ env: {}, platform: "android" })).toBe(true);
  });

  it("is ON on a desktop terminal", () => {
    expect(shouldEnableMouseTracking({ env: {}, platform: "win32" })).toBe(true);
  });

  it("honours an explicit LITT_TOUCH_SCROLL=0 opt-out on a phone", () => {
    expect(shouldEnableMouseTracking({ env: { ...termux, LITT_TOUCH_SCROLL: "0" } })).toBe(false);
  });

  it("honours an explicit LITT_MOUSE=0 opt-out on a desktop", () => {
    expect(shouldEnableMouseTracking({ env: { LITT_MOUSE: "0" }, platform: "win32" })).toBe(false);
  });
});
