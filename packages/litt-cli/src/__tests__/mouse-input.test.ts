/**
 * mouse-input — SGR/X10 mouse sequence filtering.
 *
 * The cockpit hands Ink a filtered stdin: every mouse-reporting escape
 * must be stripped (a wheel tick typing "<64;10;5M" into the composer
 * is the failure this prevents) and wheel notches must surface as
 * scroll events. Sequences split across stdin chunks must still parse.
 */
import { describe, it, expect } from "vitest";
import { filterMouseInput } from "../lib/mouse-input.js";

function collect(chunk: string, pending = "") {
  const wheels: string[] = [];
  const out = filterMouseInput(chunk, pending, (d) => wheels.push(d));
  return { ...out, wheels };
}

describe("filterMouseInput — SGR mouse", () => {
  it("strips a wheel-up press and reports 'up'", () => {
    const r = collect("hello\x1b[<64;10;5Mworld");
    expect(r.text).toBe("helloworld");
    expect(r.wheels).toEqual(["up"]);
    expect(r.pending).toBe("");
  });

  it("strips a wheel-down press and reports 'down'", () => {
    const r = collect("\x1b[<65;1;1M");
    expect(r.text).toBe("");
    expect(r.wheels).toEqual(["down"]);
  });

  it("ignores the release event ('m') — one notch = one scroll", () => {
    const r = collect("\x1b[<64;10;5M\x1b[<64;10;5m");
    expect(r.text).toBe("");
    expect(r.wheels).toEqual(["up"]);
  });

  it("ignores non-wheel buttons (left click cb=0)", () => {
    const r = collect("\x1b[<0;10;5M");
    expect(r.text).toBe("");
    expect(r.wheels).toEqual([]);
  });

  it("handles modifier bits on wheel events (shift+wheel = cb 68)", () => {
    const r = collect("\x1b[<68;3;4M"); // 64 + 4 (shift), bit0=0 → up
    expect(r.wheels).toEqual(["up"]);
    const r2 = collect("\x1b[<69;3;4M"); // 64 + 4 + 1 → down
    expect(r2.wheels).toEqual(["down"]);
  });

  it("parses a sequence split across two chunks", () => {
    const first = collect("abc\x1b[<64;1");
    expect(first.text).toBe("abc");
    expect(first.pending).toBe("\x1b[<64;1");
    const second = collect("0;2Mdef", first.pending);
    expect(second.text).toBe("def"); // "abc" already emitted by chunk 1
    expect(second.wheels).toEqual(["up"]);
  });

  it("strips multiple mouse events in one chunk", () => {
    const r = collect("\x1b[<64;1;1M\x1b[<65;1;1M\x1b[<64;1;1M");
    expect(r.text).toBe("");
    expect(r.wheels).toEqual(["up", "down", "up"]);
  });
});

describe("filterMouseInput — legacy X10 mouse", () => {
  it("strips ESC [ M + 3 bytes and decodes wheel", () => {
    // wheel up: cb=64 → byte 96 ('`'), cx=10 → 42 ('*'), cy=5 → 37 ('%')
    const r = collect("x\x1b[M`*%y");
    expect(r.text).toBe("xy");
    expect(r.wheels).toEqual(["up"]);
  });

  it("decodes wheel down (cb=65 → byte 97 'a')", () => {
    const r = collect("\x1b[Ma*%");
    expect(r.wheels).toEqual(["down"]);
  });
});

describe("filterMouseInput — passthrough", () => {
  it("leaves ordinary typing untouched", () => {
    const r = collect("hello world");
    expect(r.text).toBe("hello world");
    expect(r.wheels).toEqual([]);
    expect(r.pending).toBe("");
  });

  it("leaves arrow-key escape sequences untouched", () => {
    const r = collect("\x1b[A\x1b[B\x1b[C\x1b[D");
    expect(r.text).toBe("\x1b[A\x1b[B\x1b[C\x1b[D");
    expect(r.pending).toBe("");
  });

  it("holds a trailing partial escape without eating it", () => {
    const r = collect("type\x1b[");
    expect(r.text).toBe("type");
    expect(r.pending).toBe("\x1b[");
    // next chunk completes a normal (non-mouse) sequence
    const r2 = collect("A", r.pending);
    expect(r2.text).toBe("\x1b[A");
    expect(r2.pending).toBe("");
  });

  it("does not hold a complete non-mouse CSI sequence", () => {
    const r = collect("\x1b[1;5A"); // ctrl+up
    expect(r.text).toBe("\x1b[1;5A");
    expect(r.pending).toBe("");
  });
});
