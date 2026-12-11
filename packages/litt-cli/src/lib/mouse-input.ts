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
import { isMobileTerminal } from "./terminal-platform.js";
import { MOUSE_DISABLE_SEQUENCES } from "./terminal-teardown.js";

/** Enable button-event tracking (1002) + SGR extended coordinates (1006).
 *  1000 alone reports presses but not wheel on every terminal; 1002 is
 *  the drag/wheel mode used by Claude Code/Codex-style TUIs. */
export const MOUSE_ENABLE_SEQUENCES = "\x1b[?1000h\x1b[?1002h\x1b[?1006h";

const TRUTHY = new Set(["1", "true", "yes", "on"]);
const FALSY = new Set(["0", "false", "no", "off"]);

/**
 * Whether LiTT should ask the terminal to report mouse events.
 *
 * ON everywhere, phones included, with `LITT_TOUCH_SCROLL=0` or
 * `LITT_MOUSE=0` as the explicit opt-outs.
 *
 * THE PHONE TRADE-OFF, and how both halves are kept
 * -------------------------------------------------
 * A touch drag and a touch tap are the SAME reporting stream: press +
 * motion. While Termux reports the touch to this app it does NOT run its
 * own tap handler, so tapping no longer focuses the terminal view and the
 * dismissed soft keyboard cannot be reopened by a tap. Turning reporting
 * off to get the keyboard back is what broke finger scrolling: the cockpit
 * paints one fixed frame, so the terminal's own scrollback holds none of
 * the conversation and a native drag has nothing to move.
 *
 * So reporting stays ON (a drag is the only natural way to read a long
 * answer on a phone) and the keyboard is handed BACK by the app: a tap on
 * the composer rows tells the cockpit to drop mouse reporting for that
 * moment (`setMouseReporting(false)`), which returns the next tap to
 * Termux's own handler and reopens the IME. Typing restores reporting, so
 * scrolling resumes the instant the keyboard is in use. The Termux
 * "KEYBOARD" extra key remains a one-press alternative, and PgUp/PgDn
 * still page the transcript.
 */
export function shouldEnableMouseTracking(
  options: { env?: NodeJS.ProcessEnv; platform?: string } = {},
): boolean {
  const env = options.env ?? process.env;
  // Phone touch scrolling is the same reporting stream as a mouse: a
  // one-finger vertical drag arrives as press + motion. But while a
  // terminal reports the touch, Termux no longer treats the tap as
  // "focus the terminal view", so a dismissed soft keyboard could not be
  // reopened by tapping the composer. Keyboard access wins on a phone:
  // reporting is OFF by default there and the terminal's own drag-scroll
  // plus PgUp/PgDn page the transcript. `LITT_TOUCH_SCROLL=1` opts back
  // into in-app drag scrolling (at the cost of tap-to-focus).
  const touch = env.LITT_TOUCH_SCROLL?.trim().toLowerCase();
  if (touch && FALSY.has(touch)) return false;
  if (touch && TRUTHY.has(touch)) return true;
  const raw = env.LITT_MOUSE?.trim().toLowerCase();
  if (raw && TRUTHY.has(raw)) return true;
  if (raw && FALSY.has(raw)) return false;
  // Default: ON. Desktop gets wheel scrolling; a phone gets drag scrolling
  // and the composer-tap hand-back described above.
  void isMobileTerminal({ env, platform: options.platform });
  return true;
}

/** Bracketed-paste mode — the terminal wraps pasted text in
 *  `\x1b[200~ … \x1b[201~` so the app can tell paste from typing.
 *  terminal-teardown already sends the matching `?2004l` on exit. */
export const BRACKETED_PASTE_ENABLE = "\x1b[?2004h";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
/** Private-use sentinel standing in for "\n" inside a paste. The
 *  composer translates it back to a real newline when inserting the
 *  draft — Ink never sees a bare "\n" byte, so a paste can never be
 *  parsed as Enter and auto-execute. */
export const PASTE_NEWLINE_SENTINEL = String.fromCharCode(0xE000);

export type WheelDirection = "up" | "down";
export type WheelListener = (direction: WheelDirection) => void;

/** Non-wheel buttons we care about: both are paste gestures in a terminal. */
export type MouseButton = "right" | "middle";
export type ButtonListener = (button: MouseButton) => void;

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

/**
 * SGR/X10 button byte → paste gesture.
 *
 * With mouse reporting enabled the terminal stops turning right-click into
 * its own paste keystroke — the press reaches us instead. Left clicks and
 * drags are deliberately ignored (no selection model in the cockpit), and
 * a wheel notch is not a button.
 */
export function pasteButtonFromCb(cb: number): MouseButton | null {
  if ((cb & 64) !== 0) return null;   // wheel
  if ((cb & 32) !== 0) return null;   // drag/motion
  const button = cb & 3;              // 0 left, 1 middle, 2 right
  if (button === 2) return "right";
  if (button === 1) return "middle";
  return null;
}

export interface FilteredMouseInput {
  /** Keystrokes/paste with every mouse sequence removed. */
  text: string;
  /** Trailing partial escape held for the next chunk. */
  pending: string;
}

/**
 * Drag-scroll tracker — Termux touch scrolling arrives as a left-button
 * press followed by SGR MOTION reports (button bit 32) with increasing or
 * decreasing Y. The wheel decoder ignores motion, so on a phone a drag
 * used to do nothing. This state carries the last Y across stdin chunks.
 */
export interface DragScrollState {
  lastY: number | null;
  /** Fractional rows carried between motion reports. A slow drag reports
   *  one row at a time; rounding each event down to zero notches made the
   *  finger do nothing, so the remainder accumulates instead. */
  carry?: number;
}

/**
 * Strip mouse-reporting sequences from one stdin chunk and report wheel
 * notches. Pure — unit-testable without a TTY.
 */
export function filterMouseInput(
  chunk: string,
  pendingIn: string,
  onWheel: WheelListener,
  onButton?: ButtonListener,
  drag?: DragScrollState,
  onTap?: (y: number) => void,
): FilteredMouseInput {
  // Focus reports are fixed 3-byte sequences with no coordinates; strip
  // them up front so a scan that stops at the first non-mouse text cannot
  // leave one behind as literal "[I"/"[O" typing.
  const buffer = (pendingIn + chunk).replace(/\x1b\[[IO]/g, "");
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
      // Act on press and motion — terminals emit a release ('m') per notch
      // too. Motion (bit 32) is a touch DRAG on Termux: every reported row
      // of finger travel becomes scroll, so a slow swipe is not rounded
      // away to nothing (the drag carry keeps the remainder).
      if (m[4] === "M") {
        const cb = parseInt(m[1], 10);
        const y = parseInt(m[3], 10);
        const dir = wheelDirectionFromButton(cb);
        if (dir) {
          onWheel(dir);
        } else if ((cb & 32) !== 0 && (cb & 3) === 0 && drag) {
          if (drag.lastY !== null && Number.isFinite(y)) {
            const rows = drag.lastY - y; // finger up = scroll toward newer
            const total = (drag.carry ?? 0) + rows;
            const steps = Math.trunc(total);
            drag.carry = total - steps;
            if (steps !== 0) {
              const capped = Math.max(-6, Math.min(6, steps));
              for (let s = 0; s < Math.abs(capped); s++) onWheel(capped > 0 ? "down" : "up");
            }
          }
          if (Number.isFinite(y)) drag.lastY = y;
        } else {
          const button = pasteButtonFromCb(cb);
          if (button) onButton?.(button);
          // A left press with no motion is a TAP. On a phone this is the
          // gesture that should put the caret back in the composer (and
          // ask Termux to show the keyboard again); a drag still scrolls.
          if ((cb & 3) === 0 && (cb & 32) === 0) onTap?.(y);
          if (drag && (cb & 3) === 0) drag.lastY = y; // press: start a drag
        }
      } else if (m[4] === "m" && drag) {
        const cb = parseInt(m[1], 10);
        if ((cb & 3) === 0) {
          drag.lastY = null; // release ends the drag
          drag.carry = 0;
        }
      }
    } else {
      // X10 payload bytes are value+32; only the first byte is the button.
      const cb = m[1].charCodeAt(0) - 32;
      const dir = wheelDirectionFromButton(cb);
      if (dir) onWheel(dir);
      else {
        const button = pasteButtonFromCb(cb);
        if (button) onButton?.(button);
      }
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

// ─── Clipboard paste bus ────────────────────────────────────────────
// Same seam as the wheel bus: a right/middle click (or a paste shortcut)
// is detected at the input layer, and the clipboard read + injection
// happens wherever the stdin wrapper lives (cockpit.ts).

export type PasteSource = "right-click" | "middle-click" | "keyboard";
export type PasteRequestListener = (source: PasteSource) => void;

const pasteListeners = new Set<PasteRequestListener>();

export function onPasteRequest(listener: PasteRequestListener): () => void {
  pasteListeners.add(listener);
  return () => { pasteListeners.delete(listener); };
}

export function requestClipboardPaste(source: PasteSource = "keyboard"): void {
  for (const listener of pasteListeners) listener(source);
}

// ─── Terminal tap bus ───────────────────────────────────────────────
// A tap inside the terminal (left press, no drag) means "put me back in
// the composer". The filter sees the press; the store owns focus. Same
// seam as the wheel bus.

/** `y` is the 1-based terminal row of the tap (SGR reporting). */
export type TapListener = (y: number) => void;

const tapListeners = new Set<TapListener>();

export function onTerminalTap(listener: TapListener): () => void {
  tapListeners.add(listener);
  return () => { tapListeners.delete(listener); };
}

export function emitTerminalTap(y = 0): void {
  for (const listener of tapListeners) listener(y);
}

export interface MouseStdinHandle {
  /** Filtered stream — pass to Ink's render({ stdin }). */
  stream: PassThrough;
  /**
   * Inject clipboard text as a paste: newlines become the private-use
   * sentinel, so a multi-line paste lands in the draft instead of being
   * parsed as a burst of Enters that execute each line.
   */
  injectPaste(text: string): void;
  /**
   * Turn terminal mouse reporting on/off for the running session.
   *
   * The phone uses this to hand a tap back to Termux: with reporting off
   * the terminal's own touch handler focuses the view and reopens the soft
   * keyboard. Idempotent; a no-op when nothing changed.
   */
  setMouseReporting(enabled: boolean): void;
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
  /** Paste gestures from the mouse; defaults to the paste-request bus. */
  onButton?: ButtonListener;
  /** Left-press (tap) handler; defaults to the terminal-tap bus. */
  onTap?: (y: number) => void;
  /** Called when real keyboard input (not a mouse report) arrives. The
   *  cockpit re-enables reporting here after a phone tap suspended it. */
  onKeyInput?: (text: string) => void;
  /** Whether mouse reporting is currently enabled (for setMouseReporting's
   *  change detection). Must match what the caller wrote to the terminal. */
  reportingEnabled?: boolean;
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
}): MouseStdinHandle {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  let reportingEnabled = options.reportingEnabled ?? true;
  const onWheel = options.onWheel ?? emitMouseWheel;
  // Windows Terminal already pastes on middle-click and there is no way to
  // tell whether the press reached us because reporting is on — handling
  // it here as well would paste twice. Right-click is safe everywhere:
  // with reporting enabled the terminal does nothing with it.
  const defaultButton: ButtonListener = (button) => {
    if (button === "middle" && process.platform === "win32") return;
    requestClipboardPaste(button === "right" ? "right-click" : "middle-click");
  };
  const onButton = options.onButton ?? defaultButton;
  const onTap = options.onTap ?? emitTerminalTap;
  const stream = asInkStdin(new PassThrough());
  let pending = "";
  const drag: DragScrollState = { lastY: null, carry: 0 };

  // ─── Bracketed-paste state machine ──────────────────────────────
  // Markers and paste bodies may split across stdin chunks, so the
  // scanner carries an unprocessed tail. Paste content is buffered
  // until PASTE_END arrives, then emitted as ONE write with every
  // line break translated to PASTE_NEWLINE_SENTINEL — Ink therefore
  // receives paste as ordinary INSERT_TEXT (never a bare "\n" that its
  // keypress parser would turn into Enter/SUBMIT). Paste bytes bypass
  // the mouse filter: pasted text is data, not terminal reporting.
  let pasteCarry = "";
  let pasteActive = false;
  let pasteBuf = "";
  // A held normal-region tail is ambiguous: it may be the first bytes
  // of a split PASTE_START marker, or a real keystroke (a lone ESC is
  // the Escape key far more often than marker byte #1). Terminals emit
  // marker bytes back-to-back, so an unresolved carry is flushed as
  // ordinary input after a short grace period — Escape stays responsive
  // (≤ grace delay) while split markers still reassemble.
  let carryFlushTimer: NodeJS.Timeout | null = null;
  const CARRY_FLUSH_MS = 50;

  /** Longest suffix of `s` that is a proper prefix of `marker` — the
   *  bytes that could still grow into the full marker next chunk. */
  function markerPrefixLen(s: string, marker: string): number {
    const max = Math.min(marker.length - 1, s.length);
    for (let len = max; len > 0; len--) {
      if (marker.startsWith(s.slice(s.length - len))) return len;
    }
    return 0;
  }

  const emitNormal = (text: string): void => {
    if (!text) return;
    const { text: clean, pending: next } = filterMouseInput(text, pending, onWheel, onButton, drag, onTap);
    pending = next;
    if (clean.length > 0) {
      // Real typing — never a mouse report, which was already consumed.
      options.onKeyInput?.(clean);
      stream.write(clean);
    }
  };

  const emitPaste = (text: string): void => {
    if (!text) return;
    stream.write(text.replace(/\r\n|\r|\n/g, PASTE_NEWLINE_SENTINEL));
  };

  const flushCarryNow = (): void => {
    const held = pasteCarry;
    pasteCarry = "";
    if (held) emitNormal(held);
  };

  const onData = (chunk: Buffer | string): void => {
    if (carryFlushTimer) {
      clearTimeout(carryFlushTimer);
      carryFlushTimer = null;
    }
    const data = pasteCarry + (typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    pasteCarry = "";
    let i = 0;

    while (i < data.length) {
      if (pasteActive) {
        const end = data.indexOf(PASTE_END, i);
        if (end === -1) {
          const hold = markerPrefixLen(data.slice(i), PASTE_END);
          pasteBuf += data.slice(i, data.length - hold);
          pasteCarry = data.slice(data.length - hold);
          i = data.length;
        } else {
          pasteBuf += data.slice(i, end);
          emitPaste(pasteBuf);
          pasteBuf = "";
          pasteActive = false;
          i = end + PASTE_END.length;
        }
        continue;
      }

      const start = data.indexOf(PASTE_START, i);
      const regionEnd = start === -1 ? data.length : start;
      // A partial START marker at the tail of the normal region must be
      // held — it could complete on the next chunk.
      const normalRegion = data.slice(i, regionEnd);
      const hold = markerPrefixLen(normalRegion, PASTE_START);
      emitNormal(normalRegion.slice(0, normalRegion.length - hold));
      if (hold > 0) {
        pasteCarry = normalRegion.slice(normalRegion.length - hold);
      }
      i = regionEnd;
      if (start !== -1) {
        pasteActive = true;
        pasteBuf = "";
        i = start + PASTE_START.length;
      }
    }

    // Unresolved carry from a non-paste region: it is a proper prefix
    // of PASTE_START (markerPrefixLen guarantees it), so it is either a
    // split marker or ordinary bytes that happen to look like one. Arm
    // the grace timer — the next chunk resolves it sooner if it is a
    // real marker; otherwise it flushes as normal input.
    if (!pasteActive && pasteCarry) {
      carryFlushTimer = setTimeout(flushCarryNow, CARRY_FLUSH_MS);
      carryFlushTimer.unref?.();
    }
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
    injectPaste(text: string) {
      if (!text) return;
      emitPaste(text);
    },
    setMouseReporting(enabled: boolean) {
      if (enabled === reportingEnabled) return;
      reportingEnabled = enabled;
      if (!output.isTTY) return;
      output.write(enabled ? MOUSE_ENABLE_SEQUENCES : MOUSE_DISABLE_SEQUENCES.join(""));
    },
    dispose() {
      if (carryFlushTimer) {
        clearTimeout(carryFlushTimer);
        carryFlushTimer = null;
      }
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
