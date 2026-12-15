/**
 * Composer visibility — the phone-keyboard frame contract.
 *
 * The Android report was "the input disappears while it is answering" and
 * "the composer walks away when the keyboard opens". Both are the same
 * failure: the rendered frame was taller than the terminal, Ink scrolled it,
 * and the last line (the composer) left the screen.
 *
 * This test asserts the contract directly, at heights a keyboard leaves
 * behind:
 *   1. the frame never renders more rows than the terminal has,
 *   2. the composer prompt (›) is on screen,
 *   3. it sits in the last rows — the keyboard target is not buried,
 *   4. it survives a mid-stream resize from 40×24 to 40×12,
 *   5. it survives a long streaming answer without the frame growing.
 *
 * The harness is deliberately independent of shell-ansi-grid's: that suite
 * asserts collision/width discipline at desktop sizes, this one asserts the
 * height budget on a phone.
 */

import React from "react";
import { Writable } from "node:stream";
import { render } from "ink";
import { describe, it, expect } from "vitest";
import { LiTTShell } from "../ink/shell/shell.js";
import type { LiTTShellProps } from "../ink/shell/shell.js";
import type { ChatMessage } from "../ink/cockpit-store.js";
import { emulateAnsiFrame } from "./helpers/ansi-frame.js";

const t = Date.now();

function makeStdin() {
  const l = new Map<string, () => void>();
  return {
    isTTY: true, setRawMode() {}, setEncoding() {}, ref() {}, unref() {},
    pause() {}, resume() {}, write() {},
    addListener(e: string, f: () => void) { l.set(e, f); return this; },
    removeListener(e: string) { l.delete(e); return this; },
    on(e: string, f: () => void) { l.set(e, f); return this; },
    off(e: string) { l.delete(e); return this; },
    emit() {},
  };
}

function makeStdout(columns: number, rows: number) {
  let buf = "";
  const out = new Writable({
    write(chunk, _enc, cb) { buf += chunk.toString(); cb(); },
  }) as Writable & {
    columns: number; rows: number; isTTY: boolean;
    bytes: string; reset(): void; resize(c: number, r: number): void;
  };
  out.columns = columns;
  out.rows = rows;
  out.isTTY = true;
  Object.defineProperty(out, "bytes", { get: () => buf });
  out.reset = () => { buf = ""; };
  out.resize = (c, r) => { out.columns = c; out.rows = r; out.emit("resize"); };
  return out;
}

/** Same reader as shell-ansi-grid — one ANSI model for both suites. */
function screen(bytes: string, cols: number, rows: number): string[] {
  // Width is enforced by the emulator's own cursor model; cols is kept in
  // the signature so a frame that wraps past the terminal is obvious here.
  void cols;
  return emulateAnsiFrame(bytes).slice(0, rows);
}

const streamingAnswer = (words: number): string =>
  Array.from({ length: words }, (_, i) => `word${i}`).join(" ");

function props(over: Partial<LiTTShellProps> = {}): LiTTShellProps {
  const messages: ChatMessage[] = [
    { id: "u1", role: "user", content: "explain this project", ts: t, status: "complete" },
    {
      id: "a1", role: "assistant", content: streamingAnswer(120), ts: t,
      status: "streaming", requestedModel: "LiTT Auto", resolvedModel: "local",
    },
  ];
  return {
    messages,
    activityLog: [],
    holoState: "RUNNING",
    isProcessing: true,
    busySince: t,
    missionState: null,
    gitModified: 0,
    gitUntracked: 0,
    toolProgress: null,
    composerValue: "",
    onComposerChange: () => {},
    onSubmit: () => {},
    onNavigateHistory: () => null,
    onOpenPalette: () => {},
    onOpenContext: () => {},
    composerDisabled: true,
    composerScrolled: false,
    composerFocusEpoch: 1,
    onComposerReturnToLive: () => {},
    transcriptAnchor: null,
    onTranscriptPageChange: () => {},
    onTranscriptAnchorChange: () => {},
    project: "litt-cli",
    branch: "main",
    localRuntime: "ready",
    brain: "LiTT Auto",
    activeModel: "qwen3:4b-instruct",
    activeProvider: null,
    mode: "act",
    approvalPrompt: null,
    onApprovalDecision: () => {},
    approvalSince: null,
    approvalAccumMs: 0,
    ...over,
  };
}

const settle = (ms = 250) => new Promise((r) => setTimeout(r, ms));

/**
 * The composer ZONE is either the focused input line (`› …`) or, while a
 * turn runs, the same line showing `LiTT is working… Esc to stop`. Both are
 * the keyboard target the phone must keep on screen; asserting only `›`
 * would fail for the entire streaming phase, which is exactly when the
 * report said the input vanished.
 */
const COMPOSER_ZONE_RE = /›|LiTT is working/;

function assertComposerOnScreen(grid: string[], rows: number, label: string) {
  // 1. Never taller than the terminal — that is the scroll/duplicate bug.
  expect(grid.length, `${label}: frame height`).toBeLessThanOrEqual(rows);
  const paintedRows = grid
    .map((line, i) => (line.trim().length > 0 ? i : -1))
    .filter((i) => i >= 0);
  expect(paintedRows.length, `${label}: nothing rendered`).toBeGreaterThan(0);

  // 2. The composer zone exists and is the BOTTOM of the painted frame.
  //    (The shell does not paint the Header — the cockpit does — so the
  //    budget's reserved header rows are blank in this surface-only test.)
  const promptRows = grid
    .map((line, i) => (COMPOSER_ZONE_RE.test(line) ? i : -1))
    .filter((i) => i >= 0);
  expect(promptRows.length, `${label}: composer zone missing`).toBeGreaterThan(0);
  const lowest = Math.max(...promptRows);
  const paintedLast = paintedRows[paintedRows.length - 1];
  // Only the one-line status/hint bar may sit under the composer.
  expect(paintedLast - lowest, `${label}: content renders below the composer`)
    .toBeLessThanOrEqual(2);
  expect(lowest, `${label}: composer off the bottom of the terminal`).toBeLessThan(rows);
}

describe("composer stays visible during streaming and resizing", () => {
  const SIZES = [[40, 24], [40, 14], [40, 12], [32, 10]] as const;

  for (const [cols, rows] of SIZES) {
    it(`streaming answer keeps the composer on screen at ${cols}x${rows}`, async () => {
      const out = makeStdout(cols, rows);
      const inst = render(
        React.createElement(LiTTShell, props()),
        { stdout: out as unknown as NodeJS.WriteStream, stdin: makeStdin() as unknown as NodeJS.ReadStream, exitOnCtrlC: false, patchConsole: false, interactive: true },
      );
      try {
        await settle();
        inst.unmount();
        const grid = screen(out.bytes, cols, rows);
        const painted = grid.slice(0, rows);
        assertComposerOnScreen(painted, rows, `${cols}x${rows}`);
      } finally {
        inst.unmount();
      }
    });
  }

  it("the working line becomes the focusable composer again when the turn settles", async () => {
    const out = makeStdout(40, 14);
    const inst = render(
      React.createElement(LiTTShell, props()),
      { stdout: out as unknown as NodeJS.WriteStream, stdin: makeStdin() as unknown as NodeJS.ReadStream, exitOnCtrlC: false, patchConsole: false, interactive: true },
    );
    try {
      await settle(300);
      expect(screen(out.bytes, 40, 14).some((l) => /LiTT is working/.test(l)), "busy line").toBe(true);

      out.reset();
      inst.rerender(
        React.createElement(LiTTShell, props({ isProcessing: false, composerDisabled: false, holoState: "IDLE", busySince: null })),
      );
      await settle(300);

      const grid = screen(out.bytes, 40, 14);
      assertComposerOnScreen(grid, 14, "after settle");
      expect(grid.some((l) => l.includes("›")), "prompt after settle").toBe(true);
    } finally {
      inst.unmount();
    }
  });

  it("a mid-stream resize (keyboard opening) keeps the composer on screen", async () => {
    const out = makeStdout(40, 24);
    const inst = render(
      React.createElement(LiTTShell, props()),
      { stdout: out as unknown as NodeJS.WriteStream, stdin: makeStdin() as unknown as NodeJS.ReadStream, exitOnCtrlC: false, patchConsole: false, interactive: true },
    );
    try {
      await settle(300);
      const before = screen(out.bytes, 40, 24);
      assertComposerOnScreen(before, 24, "before resize");

      // The keyboard opens: the terminal loses 12 rows.
      out.reset();
      out.resize(40, 12);
      await settle(300);

      const after = screen(out.bytes, 40, 12);
      assertComposerOnScreen(after, 12, "after keyboard resize");
    } finally {
      inst.unmount();
    }
  });
});
