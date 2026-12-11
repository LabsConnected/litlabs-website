/**
 * Historical interleaving — rendered, not just computed.
 *
 * The timeline module attributes activity to settled turns (unit-tested in
 * timeline-interleave.test.ts). This test proves the TRANSCRIPT actually
 * renders that attribution: scrolling back to an earlier exchange shows
 * what ran to produce it, collapsed to one human-readable row.
 *
 * It renders the real, exported TranscriptArea over a PassThrough stdout —
 * no CockpitApp, no runtime session, no model.
 */

import React from "react";
import { PassThrough } from "node:stream";
import { render } from "ink";
import { describe, it, expect } from "vitest";

import { TranscriptArea } from "../ink/shell/transcript.js";
import { activitiesByTurn } from "../ink/timeline.js";
import type { ActivityEntry, ChatMessage } from "../ink/cockpit-store.js";

const stripAnsi = (s: string) =>
  s.replace(/\x1B(?:\][^\x07]*\x07|\[[0-9;?]*[ -/]*[@-~])/g, "");

function msg(
  id: string,
  role: "user" | "assistant",
  ts: number,
  content: string,
): ChatMessage {
  return { id, role, content, ts, status: "complete" };
}

async function renderTranscript(
  messages: ChatMessage[],
  events: ActivityEntry[],
  toolDetails = false,
): Promise<{ frame: () => string; unmount: () => void }> {
  let out = "";
  const stdout = new PassThrough() as PassThrough & {
    columns?: number;
    rows?: number;
    isTTY?: boolean;
  };
  stdout.columns = 80;
  stdout.rows = 24;
  stdout.isTTY = true;
  stdout.on("data", (c: Buffer) => {
    out += c.toString();
  });

  const turnActivities = activitiesByTurn(messages, events);
  const instance = render(
    React.createElement(TranscriptArea, {
      messages,
      events: [],
      turnActivities,
      viewport: {
        start: 0,
        end: messages.length,
        atBottom: true,
        hasAbove: false,
        belowCount: 0,
        fits: true,
      },
      totalRows: messages.length,
      contentWidth: 76,
      mission: null,
      gitModified: 0,
      gitUntracked: 0,
      toolProgress: null,
      toolDetails,
      holoState: "IDLE",
      isProcessing: false,
      executionTarget: "local",
      canonicalMission: null,
      workstream: null,
    }),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      patchConsole: false,
      interactive: true,
    },
  );

  const deadline = Date.now() + 4000;
  while (out.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  return { frame: () => stripAnsi(out), unmount: () => instance.unmount() };
}

describe("TranscriptArea — settled turns carry their activity", () => {
  const messages = [
    msg("u1", "user", 1_000, "Inspect the repo"),
    msg("a1", "assistant", 1_100, "The repo is clean on main."),
    msg("u2", "user", 2_000, "Thanks"),
  ];
  const events = [act("e1", 1_200, "Read package.json"), act("e2", 1_300, "Ran typecheck")];

  function act(id: string, ts: number, text: string): ActivityEntry {
    return { id, ts, type: "tool", text };
  }

  it("renders a collapsed activity row under the settled assistant turn", async () => {
    const { frame, unmount } = await renderTranscript(messages, events);
    const output = frame();
    unmount();

    expect(output).toContain("2 actions · Ran typecheck");
    expect(output).toContain("Ctrl+O to show");
    // The answer itself is still there, above its activity row.
    expect(output).toContain("The repo is clean on main.");
  });

  it("expands the settled turn's entries when details are requested", async () => {
    const { frame, unmount } = await renderTranscript(messages, events, true);
    const output = frame();
    unmount();

    expect(output).toContain("Read package.json");
    expect(output).toContain("Ran typecheck");
  });

  it("renders nothing extra for a turn with no activity", async () => {
    const { frame, unmount } = await renderTranscript(messages, []);
    const output = frame();
    unmount();

    expect(output).not.toContain("action");
    expect(output).toContain("The repo is clean on main.");
  });
});
