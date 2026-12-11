/**
 * ANSI-grid regression — proves the LiTT shell renders WITHOUT line
 * collisions across the sizes and content shapes that historically broke
 * (the 100×30 garble: long wrapped tool-result lines overwriting the
 * header, each other, and the footer).
 *
 * Method: the REAL LiTTShell is rendered by REAL Ink into a captured
 * byte stream, which is replayed through an ANSI grid emulator
 * (cursor moves, erases, SGR). Assertions run against the emulated
 * SCREEN — not the component tree — so any cursor-math regression that
 * makes two fragments share a cell fails here:
 *
 *   - width discipline : no row wider than the terminal
 *   - composer intact  : the "›" prompt row survives every scenario
 *   - footer intact    : Plan/Act + repo diff/status in the last rows
 *   - no interleaving  : known collision victims appear CONTIGUOUSLY
 *                        (e.g. "Failed:" must never merge into
 *                        "…(status 200)" garbage like "Failed:bytes)")
 *
 * Matrix (matches the live regression checklist):
 *   sizes    : 100×24, 100×30, 120×30 (+80×24 inside the resize test)
 *   scenarios: long multiline answer, tool-result feed w/ failures,
 *              FAILED summary, DONE summary, dirty repo footer,
 *              resize smaller→larger→smaller
 */

import React from "react";
import { PassThrough, Writable } from "node:stream";
import { render } from "ink";
import { describe, it, expect } from "vitest";
import { LiTTShell } from "../ink/shell/shell.js";
import type { LiTTShellProps } from "../ink/shell/shell.js";
import { WorkstreamStore } from "../ink/workstream-store.js";
import type { ActivityEntry, ChatMessage, MissionState } from "../ink/cockpit-store.js";

// ─── ANSI grid emulator (cursor moves, erases, plain text) ──────────
// Shared with composer-visibility.test.tsx — one reader for both suites.
import { emulateAnsiFrame as emulate } from "./helpers/ansi-frame.js";

// ─── Harness: fake stdin/stdout with real dimensions + resize ───────

function makeStdin() {
  const l = new Map<string, () => void>();
  return {
    isTTY: true, setRawMode() {}, setEncoding() {}, ref() {}, unref() {},
    pause() {}, resume() {},
    addListener(e: string, f: () => void) { l.set(e, f); return this; },
    removeListener(e: string) { l.delete(e); return this; },
    on(e: string, f: () => void) { l.set(e, f); return this; },
    off(e: string) { l.delete(e); return this; },
    emit() {},
  };
}

interface FakeStdout extends Writable {
  columns: number;
  rows: number;
  isTTY: boolean;
  /** Bytes emitted so far (the whole session). */
  readonly bytes: string;
  /** Drop everything emitted before now — snapshot a phase. */
  reset(): void;
  resize(columns: number, rows: number): void;
}

function makeStdout(columns: number, rows: number): FakeStdout {
  let buf = "";
  const out = new Writable({
    write(chunk, _enc, cb) { buf += chunk.toString(); cb(); },
  }) as FakeStdout;
  out.columns = columns;
  out.rows = rows;
  out.isTTY = true;
  Object.defineProperty(out, "bytes", { get: () => buf });
  out.reset = () => { buf = ""; };
  // Ink listens for the terminal 'resize' event and re-renders.
  out.resize = (c, r) => {
    out.columns = c;
    out.rows = r;
    out.emit("resize");
  };
  return out;
}

function defaultProps(over: Partial<LiTTShellProps> = {}): LiTTShellProps {
  return {
    messages: [],
    activityLog: [],
    holoState: "IDLE",
    isProcessing: false,
    busySince: null,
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
    composerDisabled: false,
    project: "litlabs-website",
    branch: "feat/post-login-workspace-onboarding",
    localRuntime: "ready",
    brain: "LiTT Auto",
    activeModel: "GPT 5.6 Luna",
    activeProvider: null,
    mode: "act",

    // Pinned approval wiring — no approval is pending in these scenarios.
    approvalPrompt: null,
    onApprovalDecision: () => {},
    approvalSince: null,
    approvalAccumMs: 0,

    ...over,
  };
}

async function waitForBytes(bytes: () => string, needle: string): Promise<void> {
  await expect.poll(() => bytes().includes(needle), {
    timeout: 5_000,
    interval: 40,
  }).toBe(true);
}

// ─── Frame assertions ────────────────────────────────────────────────

/** Rows at the very bottom that must contain the status bar. */
const FOOTER_WINDOW = 8;

function assertCleanFrame(
  grid: string[],
  cols: number,
  opts: { footer: string[]; body?: string[] },
): void {
  // 1. Width discipline — no row may exceed the terminal width.
  const wide = grid.filter((l) => l.length > cols);
  expect(wide.map((l) => JSON.stringify(l)), `rows exceed ${cols} cols`).toEqual([]);
  // 2. Composer prompt row survived (never clobbered by content).
  expect(grid.some((l) => l.includes("›")), "composer prompt missing").toBe(true);

  // 3. Footer intact — status bar markers land in the bottom rows.
  const tail = grid.slice(-FOOTER_WINDOW);
  for (const s of opts.footer) {
    expect(
      tail.some((l) => l.includes(s)),
      `footer sentinel "${s}" not in last ${FOOTER_WINDOW} rows`,
    ).toBe(true);
  }

  // 4. No interleaving — historical collision victims appear contiguous.
  for (const s of opts.body ?? []) {
    expect(grid.some((l) => l.includes(s)), `"${s}" got shredded/overwritten`).toBe(true);
  }
}

// ─── Scenarios ───────────────────────────────────────────────────────

const t = Date.now();
const msg = (m: Partial<ChatMessage> & Pick<ChatMessage, "id" | "role" | "content">): ChatMessage =>
  ({ ts: t, status: "complete", ...m });

/** Long multiline answer ending in the exact FAILED-summary shape that
 *  produced the original "Failed:bytes)" collision. */
const LONG_MULTILINE = [
  "Here's what I found:",
  "",
  "- Disk usage is at 87% — Dropbox and the search index dominate",
  "- Startup apps add roughly four seconds to boot",
  "",
  "Tried:",
  "- web.search: store hours ZIP 49456",
  "- web.fetch: Fetched the store page — 404",
  "",
  "Failed:",
  "- web.search: Web search failed (status 200)",
  "",
  "I did not verify the project as fully healthy.",
].join("\n");

const overflowScenario = (): Partial<LiTTShellProps> => ({
  messages: [
    msg({ id: "u1", role: "user", content: "what time does best buy open tomorrow 49456" }),
    msg({
      id: "a1", role: "assistant", content: LONG_MULTILINE,
      requestedModel: "LiTT Auto", resolvedModel: "GPT 5.6 Luna",
      servedModel: "openai/gpt-5.6-luna", durationMs: 7000,
    }),
  ],
  activityLog: [
    { id: "e1", ts: t, type: "tool.completed", text: "Store hours lookup returned no answers", semantic: "success" },
    { id: "e2", ts: t, type: "tool.failed", text: "Web search failed (status 200)", semantic: "failed" },
    { id: "e3", ts: t, type: "tool.completed", text: "Fetched store page — 404", semantic: "success" },
  ] as ActivityEntry[],
  missionState: {
    text: "Find Best Buy hours", runId: "run_xyz", state: "FAILED",
    startedAt: t - 60_000, endedAt: t, filesTouched: [], commandsExecuted: [],
    testResults: null, typecheckPassed: null, buildPassed: null, runtimeProven: false,
    baselineGitFiles: [], missionDeltaFiles: [], readOnly: true,
    toolsUsed: ["web.search", "web.fetch"],
  } satisfies MissionState,
  // Dirty repo props: under the terminal-state precedence the FAILED
  // footer ("× Failed") wins over the raw "+3" — dirty counts only
  // render when the runtime is idle.
  gitModified: 1,
  gitUntracked: 2,
});

const doneSummaryScenario = (): Partial<LiTTShellProps> => ({
  messages: [
    msg({ id: "u1", role: "user", content: "Optimize the startup sequence" }),
    msg({
      id: "a1", role: "assistant",
      content: "Disabled three redundant services and deferred the wallpaper loader.",
      requestedModel: "LiTT Auto", resolvedModel: "GPT 5.6 Luna",
      servedModel: "openai/gpt-5.6-luna", durationMs: 18_500,
    }),
  ],
  activityLog: [
    { id: "e1", ts: t, type: "tool.completed", text: "Edited startup.ps1", semantic: "success" },
    { id: "e2", ts: t, type: "tool.completed", text: "Ran verification gate — all green", semantic: "success" },
  ] as ActivityEntry[],
  missionState: {
    text: "Optimize the startup sequence", runId: "run_abc", state: "COMPLETE",
    startedAt: t - 30_000, endedAt: t,
    filesTouched: ["startup.ps1"], commandsExecuted: ["pnpm verify"],
    testResults: { passed: 22, failed: 0, total: 22 },
    typecheckPassed: true, buildPassed: true, runtimeProven: true,
    baselineGitFiles: [], missionDeltaFiles: ["startup.ps1"], readOnly: false,
    toolsUsed: ["edit_file", "run_command"],
  } satisfies MissionState,
  gitModified: 2,
  gitUntracked: 0,
});

// ─── The matrix ──────────────────────────────────────────────────────

describe("shell ANSI-grid regression", () => {
  const SIZES = [
    [100, 24], [100, 30], [120, 30],
  ] as const;

  for (const [cols, rows] of SIZES) {
    it(`overflow (long multiline + tool results + FAILED + dirty footer) @ ${cols}x${rows}`, async () => {
      const out = makeStdout(cols, rows);
      const inst = render(
        React.createElement(LiTTShell, defaultProps(overflowScenario())),
        { stdout: out, stdin: makeStdin(), exitOnCtrlC: false, patchConsole: false, interactive: true },
      );
      try {
        await waitForBytes(() => out.bytes, "Failed");
        await new Promise((r) => setTimeout(r, 150));
        inst.unmount();
        await new Promise((r) => setTimeout(r, 100));

        assertCleanFrame(emulate(out.bytes), cols, {
          // FAILED missions show "× Failed  v View" — the terminal state
          // takes priority over the raw dirty count in the status bar.
          // (Pre-redesign the sentinel was "! failed"; the runtime-state
          // consolidation renamed it to the shared glyph vocabulary.)
          footer: ["× Failed"],
          body: [
            "Web search failed (status 200)",
            // Tail line of the long answer — historically shredded first.
            "I did not verify the project as fully healthy.",
          ],
        });
      } finally {
        inst.unmount();
      }
    });

    it(`COMPLETE summary @ ${cols}x${rows}`, async () => {
      const out = makeStdout(cols, rows);
      const inst = render(
        React.createElement(LiTTShell, defaultProps(doneSummaryScenario())),
        { stdout: out, stdin: makeStdin(), exitOnCtrlC: false, patchConsole: false, interactive: true },
      );
      try {
        await waitForBytes(() => out.bytes, "COMPLETE");
        await new Promise((r) => setTimeout(r, 150));
        inst.unmount();
        await new Promise((r) => setTimeout(r, 100));

        assertCleanFrame(emulate(out.bytes), cols, {
          // COMPLETE missions show "✓ Complete" — terminal state now takes
          // precedence over the raw git dirty count ("+2"), mirroring the
          // FAILED-over-dirty precedence the overflow scenario asserts.
          footer: ["✓ Complete"],
          body: ["COMPLETE", "tests passed"],
        });
      } finally {
        inst.unmount();
      }
    });
  }

  /**
   * P0 closeout — the resize matrix above only resizes across SETTLED
   * frames. Larry's shell must also survive a resize landing while tools
   * are still running: live workstream rows, a RUNNING holo, and the
   * busy footer all reflow without collisions, without losing the
   * composer, and without the running activity row getting shredded.
   */
  it("resize while tools are running keeps the running frame clean", async () => {
    const ws = new WorkstreamStore();
    ws.setObjective("run the build and show the output");
    ws.begin("inspect", "READ", "Inspect repository baseline");
    ws.begin("command", "RUN", "Running command");
    // Second activity intentionally left running — the dock is live.

    const runningProps = defaultProps({
      messages: [
        msg({ id: "u1", role: "user", content: "run the build and show the output" }),
      ],
      activityLog: [
        { id: "e1", ts: t, type: "tool.started", text: "Running command", semantic: "working" },
      ] as ActivityEntry[],
      holoState: "RUNNING",
      isProcessing: true,
      busySince: t - 8_000,
      missionState: {
        text: "run the build and show the output", runId: "run_rz", state: "RUNNING",
        startedAt: t - 8_000, endedAt: null, filesTouched: [], commandsExecuted: [],
        testResults: null, typecheckPassed: null, buildPassed: null, runtimeProven: false,
        baselineGitFiles: [], missionDeltaFiles: [], readOnly: false,
        toolsUsed: ["run_command"],
      } satisfies MissionState,
      workstream: ws.snapshot(),
    });

    const out = makeStdout(120, 30);
    const inst = render(
      React.createElement(LiTTShell, runningProps),
      { stdout: out, stdin: makeStdin(), exitOnCtrlC: false, patchConsole: false, interactive: true },
    );
    try {
      // Unified timeline: once a conversation exists the activity lives INSIDE
      // it (one collapsed summary row), not in a second pinned panel above.
      await waitForBytes(() => out.bytes, "action");
      await new Promise((r) => setTimeout(r, 150));
      assertCleanFrame(emulate(out.bytes), 120, {
        footer: ["Running"],
        body: ["action"],
      });
      out.reset();

      // Shrink mid-run — the 80x24 wrap is the historical garble case.
      out.resize(80, 24);
      await new Promise((r) => setTimeout(r, 300));
      assertCleanFrame(emulate(out.bytes), 80, {
        footer: ["Running"],
        body: ["action"],
      });
      out.reset();

      // Grow mid-run.
      out.resize(150, 40);
      await new Promise((r) => setTimeout(r, 300));
      assertCleanFrame(emulate(out.bytes), 150, {
        footer: ["Running"],
        body: ["action"],
      });
      out.reset();

      // Shrink back mid-run — settle consistency after repeated resizes.
      out.resize(120, 30);
      await new Promise((r) => setTimeout(r, 300));
      inst.unmount();
      await new Promise((r) => setTimeout(r, 100));
      assertCleanFrame(emulate(out.bytes), 120, {
        footer: ["Running"],
        body: ["action"],
      });
    } finally {
      inst.unmount();
    }
  });

  it("renders a visible, typable composer at 40x20 (phone width)", async () => {
    // Live Android qualification P1: the 40-column cockpit capture did not
    // show the composer. This proves the RENDERER emits it at the smallest
    // realistic width over a real Ink frame, and that a keystroke still
    // reaches the parent — so a missing composer on-device is a PTY/harness
    // condition, not a layout failure.
    const typed: string[] = [];
    const stdin = new PassThrough() as PassThrough & {
      isTTY: boolean;
      setRawMode(): void;
      ref(): unknown;
      unref(): unknown;
    };
    stdin.isTTY = true;
    stdin.setRawMode = () => {};
    stdin.ref = () => stdin;
    stdin.unref = () => stdin;
    const out = makeStdout(40, 20);
    const inst = render(
      React.createElement(LiTTShell, defaultProps({ onComposerChange: (v: string) => typed.push(v) })),
      { stdout: out, stdin: stdin as unknown as NodeJS.ReadStream, exitOnCtrlC: false, patchConsole: false, interactive: true },
    );
    try {
      await waitForBytes(() => out.bytes, "Ask LiTT");
      await new Promise((r) => setTimeout(r, 120));
      const grid = emulate(out.bytes);
      expect(grid.some((l) => l.includes("›")), "composer prompt missing at 40 cols").toBe(true);
      expect(grid.some((l) => l.includes("Ask LiTT")), "composer placeholder missing at 40 cols").toBe(true);
      expect(grid.filter((l) => l.length > 40), "rows exceed 40 cols").toEqual([]);

      stdin.write("h");
      await expect.poll(() => typed.length, { timeout: 2_000, interval: 20 }).toBeGreaterThan(0);
      expect(typed.at(-1)).toBe("h");
    } finally {
      inst.unmount();
    }
  });

  it("resize smaller → larger → smaller keeps every phase clean", async () => {
    const out = makeStdout(80, 24);
    const inst = render(
      React.createElement(LiTTShell, defaultProps(overflowScenario())),
      { stdout: out, stdin: makeStdin(), exitOnCtrlC: false, patchConsole: false, interactive: true },
    );
    try {
      // The emulator is a persistent SCREEN — no byte resets between
      // phases. Ink diffs frames and skips unchanged rows (the borderless
      // composer row is identical across widths, so it is not re-emitted);
      // a real terminal keeps those rows exactly as the accumulated
      // stream describes.
      // Phase 1: small
      await waitForBytes(() => out.bytes, "× Failed");
      await new Promise((r) => setTimeout(r, 150));
      assertCleanFrame(emulate(out.bytes), 80, {
        footer: ["× Failed"],
        body: ["I did not verify the project as fully healthy."],
      });

      // Phase 2: grow
      out.resize(120, 36);
      await new Promise((r) => setTimeout(r, 300));
      assertCleanFrame(emulate(out.bytes), 120, {
        footer: ["× Failed"],
      });

      // Phase 3: shrink back
      out.resize(80, 24);
      await new Promise((r) => setTimeout(r, 300));
      inst.unmount();
      await new Promise((r) => setTimeout(r, 100));
      assertCleanFrame(emulate(out.bytes), 80, {
        footer: ["× Failed"],
        body: ["I did not verify the project as fully healthy."],
      });
    } finally {
      inst.unmount();
    }
  });

  /**
   * Startup viewport — LiTT must open using the FULL terminal, not a
   * short frame pinned to the top with the composer halfway up the
   * screen. The idle Welcome previously had no fixed height at all, so
   * the whole shell was 10-12 rows on a 30-row terminal.
   */
  it("idle startup fills the terminal viewport", async () => {
    const out = makeStdout(100, 30);
    const inst = render(
      React.createElement(LiTTShell, defaultProps()),
      { stdout: out, stdin: makeStdin(), exitOnCtrlC: false, patchConsole: false, interactive: true },
    );
    try {
      await waitForBytes(() => out.bytes, "What do you want to build?");
      await new Promise((r) => setTimeout(r, 150));
      inst.unmount();
      await new Promise((r) => setTimeout(r, 100));

      const grid = emulate(out.bytes);
      assertCleanFrame(grid, 100, {
        footer: ["litlabs-website"],
        body: ["What do you want to build?"],
      });
      // The idle Welcome claims the same fixed content region a
      // conversation does, so the composer sits at the BOTTOM of the
      // terminal instead of right under the greeting (the old short
      // frame that made LiTT look constrained at startup).
      const idleComposerRow = grid.findIndex((l) => l.includes("›"));
      expect(idleComposerRow, "composer missing in idle frame").toBeGreaterThanOrEqual(30 - 12);
    } finally {
      inst.unmount();
    }
  });

  /**
   * A code fence with a long language tag inside a narrow (phone) column
   * must render as a ONE-row rule. It used to overflow the measure, Ink
   * wrapped it into a second physical row the height estimate never
   * counted, and the frame scrolled — "corrupted code block".
   */
  it("long fence language tags never widen a narrow frame", async () => {
    const longTag = [
      "Here is the config:",
      "```typescript-module-augmentation-very-long-tag",
      "const x = 1;",
      "```",
      "Done.",
    ].join("\n");
    const out = makeStdout(42, 24);
    const inst = render(
      React.createElement(LiTTShell, defaultProps({
        messages: [msg({ id: "a1", role: "assistant", content: longTag })],
      })),
      { stdout: out, stdin: makeStdin(), exitOnCtrlC: false, patchConsole: false, interactive: true },
    );
    try {
      await waitForBytes(() => out.bytes, "Here is the config");
      await new Promise((r) => setTimeout(r, 150));
      inst.unmount();
      await new Promise((r) => setTimeout(r, 100));
      assertCleanFrame(emulate(out.bytes), 42, {
        // Narrow viewport: the status bar carries model · locus instead of
        // the project strip, and the composer must still be on screen.
        footer: ["›"],
        body: ["Here is the config:", "const x = 1;"],
      });
    } finally {
      inst.unmount();
    }
  });
});

