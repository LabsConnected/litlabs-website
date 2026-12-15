/**
 * mouse-input — SGR/X10 mouse sequence filtering.
 *
 * The cockpit hands Ink a filtered stdin: every mouse-reporting escape
 * must be stripped (a wheel tick typing "<64;10;5M" into the composer
 * is the failure this prevents) and wheel notches must surface as
 * scroll events. Sequences split across stdin chunks must still parse.
 */
import { describe, it, expect } from "vitest";
import { PassThrough } from "node:stream";
import {
  BRACKETED_PASTE_ENABLE,
  PASTE_NEWLINE_SENTINEL,
  createMouseFilteredStdin,
  filterMouseInput,
} from "../lib/mouse-input.js";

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

// ─── Bracketed paste ────────────────────────────────────────────────
// Owner acceptance 2026-12-04: pasted text must reach the composer as
// literal draft content — never as keystrokes, never auto-submitted.
// The stdin tap brackets paste bodies, strips the markers, and swaps
// every line break for PASTE_NEWLINE_SENTINEL so Ink's keypress parser
// cannot mistake a paste for Enter.

function makeStdin() {
  const input = new PassThrough();
  const handle = createMouseFilteredStdin({
    input: input as unknown as NodeJS.ReadStream,
    onWheel: () => {},
  });
  const chunks: string[] = [];
  handle.stream.on("data", (c: Buffer | string) => {
    chunks.push(typeof c === "string" ? c : c.toString("utf8"));
  });
  return {
    input,
    chunks,
    out: () => chunks.join(""),
    dispose: () => handle.dispose(),
  };
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

describe("createMouseFilteredStdin — bracketed paste", () => {
  it("enables bracketed-paste mode alongside mouse reporting", () => {
    expect(BRACKETED_PASTE_ENABLE).toBe("\x1b[?2004h");
  });

  it("strips paste markers and translates newlines to the sentinel", () => {
    const t = makeStdin();
    t.input.write(`pre${PASTE_START}line1\n  indented\nline3${PASTE_END}post`);
    expect(t.out()).toBe(`preline1${PASTE_NEWLINE_SENTINEL}  indented${PASTE_NEWLINE_SENTINEL}line3post`);
    t.dispose();
  });

  it("normalizes CRLF inside a paste to the sentinel", () => {
    const t = makeStdin();
    t.input.write(`${PASTE_START}a\r\nb\rc${PASTE_END}`);
    expect(t.out()).toBe(`a${PASTE_NEWLINE_SENTINEL}b${PASTE_NEWLINE_SENTINEL}c`);
    t.dispose();
  });

  it("handles a paste split across every chunk boundary", () => {
    const t = makeStdin();
    const bytes = `${PASTE_START}ab\ncd${PASTE_END}`;
    // Feed one byte at a time — the state machine must reassemble.
    for (const ch of bytes) t.input.write(ch);
    expect(t.out()).toBe(`ab${PASTE_NEWLINE_SENTINEL}cd`);
    t.dispose();
  });

  it("a lone ESC flushes as a real Escape after the grace period", async () => {
    const t = makeStdin();
    t.input.write("abc\x1b");
    // Held briefly as a possible split-marker prefix, then delivered.
    expect(t.out()).toBe("abc");
    await new Promise((r) => setTimeout(r, 120));
    expect(t.out()).toBe("abc\x1b");
    t.dispose();
  });

  it("ordinary typing is untouched when no paste is active", () => {
    const t = makeStdin();
    t.input.write("hello world");
    expect(t.out()).toBe("hello world");
    t.dispose();
  });

  it("mouse sequences inside a paste body are treated as text, not reports", () => {
    const t = makeStdin();
    // Pasted content may legitimately contain escape-looking bytes;
    // bracketed paste means they are data, not terminal reporting.
    t.input.write(`${PASTE_START}keep\x1b[<64;1;1Mthis${PASTE_END}`);
    expect(t.out()).toBe("keep\x1b[<64;1;1Mthis");
    t.dispose();
  });
});

// ─── Mouse buttons → paste ─────────────────────────────────────────
// With mouse reporting enabled the terminal stops turning right-click into
// its own paste keystroke. These presses must therefore be recognized as
// paste gestures (and never leak "<2;10;5M" into the draft).

describe("filterMouseInput — paste buttons", () => {
  const collectButtons = (chunk: string) => {
    const buttons: string[] = [];
    const out = filterMouseInput(chunk, "", () => {}, (b) => buttons.push(b));
    return { ...out, buttons };
  };

  it("reports a right-click press as a paste gesture", () => {
    const r = collectButtons("\x1b[<2;10;5M");
    expect(r.text).toBe("");
    expect(r.buttons).toEqual(["right"]);
  });

  it("reports a middle-click press as a paste gesture", () => {
    const r = collectButtons("\x1b[<1;10;5M");
    expect(r.buttons).toEqual(["middle"]);
  });

  it("ignores the right-click release ('m') — one press = one paste", () => {
    const r = collectButtons("\x1b[<2;10;5M\x1b[<2;10;5m");
    expect(r.buttons).toEqual(["right"]);
  });

  it("does not treat a left click or a drag as paste", () => {
    expect(collectButtons("\x1b[<0;10;5M").buttons).toEqual([]);
    expect(collectButtons("\x1b[<34;10;5M").buttons).toEqual([]);
  });

  it("does not treat a wheel notch as a button", () => {
    const r = collectButtons("\x1b[<64;1;1M");
    expect(r.buttons).toEqual([]);
  });

  it("reports a legacy X10 right-click press", () => {
    // X10 encodes the button as value+32: right button = 2 + 32 = '\"' (34).
    const r = collectButtons(`\x1b[M${String.fromCharCode(34)}${String.fromCharCode(42)}${String.fromCharCode(42)}`);
    expect(r.buttons).toEqual(["right"]);
  });
});

describe("injectPaste", () => {
  it("injects clipboard text as one paste, keeping multiline content", () => {
    const input = new PassThrough();
    const handle = createMouseFilteredStdin({ input: input as unknown as NodeJS.ReadStream });
    handle.injectPaste("line1\r\nline2\nline3");
    const written = handle.stream.read()?.toString() ?? "";
    expect(written).toBe(`line1${PASTE_NEWLINE_SENTINEL}line2${PASTE_NEWLINE_SENTINEL}line3`);
    handle.dispose();
  });

  it("an empty clipboard injects nothing", () => {
    const input = new PassThrough();
    const handle = createMouseFilteredStdin({ input: input as unknown as NodeJS.ReadStream });
    handle.injectPaste("");
    expect(handle.stream.read()).toBeNull();
    handle.dispose();
  });
});
