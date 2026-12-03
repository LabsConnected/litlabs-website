/**
 * mouse-input — terminal mouse-wheel support for the Ink cockpit.
 *
 * Ink 7 has no mouse parsing, so wheel events arrive as raw escape
 * sequences on stdin. This module is the ONE place that understands
 * them:
 *
 *   terminal ──(1000/1002/1006 mouse reporting)──▶ process.stdin
 *     └─ createMouseFilteredStdin() strips EVERY mouse sequence
 *        (SGR `ESC [ < … M/m` and legacy X10 `ESC [ M …`) before the
 *        bytes reach Ink — a wheel tick can never leak "<64;10;5M"
 *        into the composer as typed text.
 *     └─ wheel notches are re-emitted through onMouseWheel() so the
 *        transcript viewport scrolls internally (never shell scrollback).
 *
 * Mode lifecycle: cockpit.ts writes MOUSE_ENABLE_SEQUENCES to stdout
 * before render; terminal-teardown.ts already disables every mouse mode
 * (1000/1002/1003/1005/1006/1015/1016) on every exit path, so the
 * parent shell never inherits reporting it did not ask for.
 */

import { PassThrough } from "node:stream";

/** Enable button-event tracking (1002) + SGR extended coordinates (1006).
 *  1000 alone reports presses but not wheel on every terminal; 1002 is
 *  the drag/wheel mode used by Claude Code/Codex-style TUIs. */
export const MOUSE_ENABLE_SEQUENCES = "\x1b[?1000h\x1b[?1002h\x1b[?1006h";

export type WheelDirection = "up" | "down";
export type WheelListener = (direction: WheelDirection) => void;

// SGR mouse: ESC [ < Cb ; Cx ; Cy (M = press, m = release)
const SGR_MOUSE_RE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
// Legacy X10/normal tracking: ESC [ M Cb Cx Cy — each byte is value+32.
const X10_MOUSE_RE = /\x1b\[M([\s\S]{3})/g;
// A trailing fragment that could still grow into a mouse sequence on
// the next stdin chunk — held back so sequences split across reads are
// still recognized (and never leak to Ink as half a sequence).
const PARTIAL_MOUSE_RE = /\x1b\[<?[0-9;]*$/;

/** Decode the SGR/X10 button byte: bit 6 (64) = wheel event,
 *  bit 0 selects down (65) vs up (64); modifier bits (4/8/16) ignored. */
function wheelDirectionFromButton(cb: number): WheelDirection | null {
  if ((cb & 64) === 0) return null;
  return (cb & 1) === 1 ? "down" : "up";
}

export interface FilteredMouseInput {
  /** Keystrokes/paste with every mouse sequence removed. */
  text: string;
  /** Trailing partial escape held for the next chunk. */
  pending: string;
}

/**
 * Strip mouse-reporting sequences from one stdin chunk and report wheel
 * notches. Pure — unit-testable without a TTY.
 */
export function filterMouseInput(
  chunk: string,
  pendingIn: string,
  onWheel: WheelListener,
): FilteredMouseInput {
  const buffer = pendingIn + chunk;
  let out = "";
  let pos = 0;

  while (pos < buffer.length) {
    SGR_MOUSE_RE.lastIndex = pos;
    const sgr = SGR_MOUSE_RE.exec(buffer);
    X10_MOUSE_RE.lastIndex = pos;
    const x10 = X10_MOUSE_RE.exec(buffer);

    const candidates = [
      sgr ? { m: sgr, index: sgr.index } : null,
      x10 ? { m: x10, index: x10.index } : null,
    ].filter((c): c is { m: RegExpExecArray; index: number } => c !== null);
    if (candidates.length === 0) break;
    candidates.sort((a, b) => a.index - b.index);
    const { m, index } = candidates[0];

    out += buffer.slice(pos, index);
    if (m === sgr) {
      // Act on press only — terminals emit a release ('m') per notch too.
      if (m[4] === "M") {
        const dir = wheelDirectionFromButton(parseInt(m[1], 10));
        if (dir) onWheel(dir);
      }
    } else {
      // X10 payload bytes are value+32; only the first byte is the button.
      const dir = wheelDirectionFromButton(m[1].charCodeAt(0) - 32);
      if (dir) onWheel(dir);
    }
    pos = index + m[0].length;
  }
  out += buffer.slice(pos);

  // Hold back a trailing fragment that could still become a mouse
  // sequence — otherwise a split `\x1b[<64;10;` would leak half-escaped.
  const partial = PARTIAL_MOUSE_RE.exec(out);
  let pending = "";
  if (partial && partial.index === out.length - partial[0].length) {
    pending = partial[0];
    out = out.slice(0, partial.index);
  }
  return { text: out, pending };
}

// ─── Wheel event bus ────────────────────────────────────────────────
// The stdin tap lives outside React (cockpit.ts); the transcript scroll
// action lives inside the store (app.tsx). This tiny emitter is the
// seam between them — same pattern as the other cross-layer signals.

const wheelListeners = new Set<WheelListener>();

export function onMouseWheel(listener: WheelListener): () => void {
  wheelListeners.add(listener);
  return () => {
    wheelListeners.delete(listener);
  };
}

export function emitMouseWheel(direction: WheelDirection): void {
  for (const listener of wheelListeners) listener(direction);
}

export interface MouseStdinHandle {
  /** Filtered stream — pass to Ink's render({ stdin }). */
  stream: PassThrough;
  dispose(): void;
}

/**
 * Ink gates ALL input handling on `stdin.isTTY` and calls
 * setRawMode/ref/unref on whatever stream it is given. A bare
 * PassThrough fails every one of those checks, so the filtered stream
 * presents the TTY surface Ink expects while the REAL raw mode lives on
 * process.stdin (owned by this wrapper and restored by teardown).
 */
function asInkStdin(stream: PassThrough): PassThrough {
  const s = stream as PassThrough & {
    isTTY: boolean;
    setRawMode(mode: boolean): void;
    ref(): void;
    unref(): void;
  };
  s.isTTY = true;
  s.setRawMode = () => {};
  s.ref = () => {};
  s.unref = () => {};
  return s;
}

/**
 * Wrap the real TTY stdin so Ink receives only keystrokes: mouse
 * sequences are consumed here and wheel notches go to onWheel.
 *
 * Ink is handed a PassThrough (not a TTY), so it cannot set raw mode —
 * this function owns process.stdin's raw mode for the session.
 * terminal-teardown restores it on every exit path.
 */
export function createMouseFilteredStdin(options: {
  onWheel?: WheelListener;
  input?: NodeJS.ReadStream;
}): MouseStdinHandle {
  const input = options.input ?? process.stdin;
  const onWheel = options.onWheel ?? emitMouseWheel;
  const stream = asInkStdin(new PassThrough());
  let pending = "";

  const onData = (chunk: Buffer | string): void => {
    const { text, pending: next } = filterMouseInput(
      typeof chunk === "string" ? chunk : chunk.toString("utf8"),
      pending,
      onWheel,
    );
    pending = next;
    if (text.length > 0) stream.write(text);
  };

  input.on("data", onData);
  try {
    // Same encoding Ink applies to a TTY stdin — 'data' then delivers
    // strings, matching what the PassThrough consumers expect.
    input.setEncoding?.("utf8");
    input.setRawMode?.(true);
  } catch {
    // Non-fatal — a stdin that rejects raw mode still forwards keys.
  }
  input.resume();

  return {
    stream,
    dispose() {
      input.off("data", onData);
      try {
        input.setRawMode?.(false);
      } catch {
        // best-effort
      }
      input.pause();
      stream.destroy();
    },
  };
}
