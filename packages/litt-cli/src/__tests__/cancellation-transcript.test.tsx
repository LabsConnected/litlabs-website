/**
 * Cancelled-turn TRANSCRIPT lifecycle — Android U4 physical regression.
 *
 * Observed on the device (2026-12-07): after cancelling the repository
 * analysis, the conversation transcript kept showing a live
 * "Thinking · 20.1s" clock. Controller/shell state had settled, but the
 * assistant message was still `status: "streaming"` with empty content,
 * so AssistantMessage rendered the live Thinking indicator forever.
 *
 * These tests cover the transcript half of the lifecycle, not just the
 * controller half (cancellation-lifecycle.test.ts):
 *   - a cancelled turn finalizes its assistant record with a settled
 *     cancellation body and can never render Thinking again;
 *   - late deltas / late lane finalizes cannot rewrite it;
 *   - a cancel never clobbers a turn that already answered;
 *   - a concurrent newer streaming turn is untouched;
 *   - the cancelled status survives a session save/load round-trip.
 *
 * Rendering uses the real exported ChatMessageView over a PassThrough
 * (same isolated Ink harness as chat-transcript-streaming-visibility).
 */

import React from "react";
import { PassThrough } from "node:stream";
import { render } from "ink";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ChatTranscriptStore,
  formatCancellationMessage,
  restoredStatus,
} from "../ink/chat-transcript-store.js";
import { ChatMessageView } from "../ink/chat-transcript.js";
import { loadSession, saveSession } from "../lib/session-store.js";
import type { ChatMessage } from "../ink/cockpit-store.js";

const stripAnsi = (s: string) =>
  s.replace(/\x1B(?:\][^\x07]*\x07|\[[0-9;?]*[ -/]*[@-~])/g, "");

function mount(msg: ChatMessage) {
  let out = "";
  const stdout = new PassThrough() as PassThrough & { columns?: number; rows?: number; isTTY?: boolean };
  stdout.columns = 80;
  stdout.rows = 20;
  stdout.isTTY = true;
  stdout.on("data", (c: Buffer) => { out += c.toString(); });

  const instance = render(React.createElement(ChatMessageView, { msg }), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    patchConsole: false,
    interactive: true,
  });

  return {
    frame: () => stripAnsi(out),
    async waitFrame(ms = 4000) {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (out.length > 0) return true;
        await new Promise((r) => setTimeout(r, 25));
      }
      return false;
    },
    unmount: () => instance.unmount(),
  };
}

function baseMsg(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: "chat_1",
    role: "assistant",
    content: "",
    ts: Date.now(),
    status: "streaming",
    resolvedModel: "litt-fast:2k",
    servedModel: null,
    ...overrides,
  };
}

/** Open a streaming assistant message the way a lane does. */
function startTurn(store: ChatTranscriptStore, question: string): { user: string; assistant: string } {
  const user = store.add({ role: "user", content: question, ts: Date.now(), status: "complete" });
  const assistant = store.add({ role: "assistant", content: "", ts: Date.now(), status: "streaming" });
  return { user, assistant };
}

describe("cancelled turn — transcript settlement", () => {
  it("finalizes an empty streaming message with a settled cancellation body", () => {
    const store = new ChatTranscriptStore();
    const { assistant } = startTurn(store, "Analyse this repository");

    expect(store.cancel(assistant, { durationMs: 20_100 })).toBe(true);

    const msg = store.find(assistant)!;
    expect(msg.status).toBe("cancelled");
    expect(msg.content).toBe("Cancelled by user · 20.1s");
    expect(msg.durationMs).toBe(20_100);
    // The clock's source of truth: the message is no longer streaming.
    expect(msg.status).not.toBe("streaming");
  });

  it("keeps already-streamed prose and appends the cancellation marker", () => {
    const store = new ChatTranscriptStore();
    const { assistant } = startTurn(store, "Analyse this repository");
    store.appendDelta(assistant, "Reading src/ink/controller.ts");

    store.cancel(assistant, { durationMs: 5_000 });

    const msg = store.find(assistant)!;
    expect(msg.status).toBe("cancelled");
    expect(msg.content).toContain("Reading src/ink/controller.ts");
    expect(msg.content).toContain("Cancelled by user · 5.0s");
  });

  it("late deltas and a late lane finalize cannot rewrite the cancellation", () => {
    const store = new ChatTranscriptStore();
    const { assistant } = startTurn(store, "Analyse this repository");
    store.cancel(assistant, { durationMs: 20_100 });

    // The aborted lane keeps streaming, then reports complete/failed.
    store.appendDelta(assistant, "late token");
    store.finalize(assistant, { content: "LiTT returned an empty response.", status: "error" });
    store.finalize(assistant, { content: "Repository analysed.", status: "complete" });

    const msg = store.find(assistant)!;
    expect(msg.status).toBe("cancelled");
    expect(msg.content).toBe("Cancelled by user · 20.1s");
    expect(store.snapshot().filter((m) => m.role === "assistant")).toHaveLength(1);
  });

  it("a cancel never clobbers a turn that already answered", () => {
    const store = new ChatTranscriptStore();
    const { assistant } = startTurn(store, "what is 2+2*100");
    store.finalize(assistant, { content: "400", status: "complete" });

    expect(store.cancel(assistant, { durationMs: 1_000 })).toBe(false);

    const msg = store.find(assistant)!;
    expect(msg.status).toBe("complete");
    expect(msg.content).toBe("400");
  });

  it("cancelling an older run leaves a newer streaming run untouched", () => {
    const store = new ChatTranscriptStore();
    const first = startTurn(store, "Analyse this repository");
    const second = startTurn(store, "what is 2+2*100");
    store.appendDelta(second.assistant, "400");

    store.cancel(first.assistant, { durationMs: 20_100 });

    const newer = store.find(second.assistant)!;
    expect(newer.status).toBe("streaming");
    expect(newer.content).toBe("400");
    expect(store.find(first.assistant)!.status).toBe("cancelled");
  });

  it("an unknown id is a no-op (cancel cannot guess a target)", () => {
    const store = new ChatTranscriptStore();
    const { assistant } = startTurn(store, "hello");
    store.appendDelta(assistant, "hi");

    expect(store.cancel("chat_does_not_exist", { durationMs: 1_000 })).toBe(false);
    expect(store.cancel("", { durationMs: 1_000 })).toBe(false);
    expect(store.find(assistant)!.status).toBe("streaming");
  });
});

describe("cancelled turn — survives session reload", () => {
  let dir = "";
  let previous: string | undefined;

  beforeEach(() => {
    previous = process.env.LITT_SESSIONS_FILE;
    dir = mkdtempSync(join(tmpdir(), "litt-cancel-transcript-"));
    process.env.LITT_SESSIONS_FILE = join(dir, "sessions.json");
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.LITT_SESSIONS_FILE;
    else process.env.LITT_SESSIONS_FILE = previous;
    rmSync(dir, { recursive: true, force: true });
  });

  it("persists the cancellation status and restores it as cancelled", () => {
    const store = new ChatTranscriptStore();
    const { assistant } = startTurn(store, "Analyse this repository");
    store.cancel(assistant, { durationMs: 20_100 });
    store.finalize(assistant, { content: "late answer", status: "complete" }); // must be ignored

    const saved = saveSession({
      project: "Canonical-2026",
      cwd: "/repo",
      branch: "main",
      mode: "act",
      routingMode: "auto",
      selectedModel: null,
      summary: "Analyse this repository",
      messages: store.snapshot().map((m) => ({
        role: m.role,
        content: m.content,
        status: m.status,
        ts: m.ts,
      })),
    });

    const loaded = loadSession(saved.id)!;
    const restored = loaded.messages.find((m) => m.role === "assistant")!;
    expect(restored.status).toBe("cancelled");
    expect(restored.content).toBe("Cancelled by user · 20.1s");
    expect(restoredStatus(restored.status)).toBe("cancelled");
  });

  it("restores legacy statuses without inventing cancellations", () => {
    expect(restoredStatus("complete")).toBe("complete");
    expect(restoredStatus("error")).toBe("error");
    expect(restoredStatus("streaming")).toBe("complete");
    expect(restoredStatus("cancelled")).toBe("cancelled");
  });
});

describe("cancelled turn — transcript rendering", () => {
  it("renders a settled cancellation, never the live Thinking clock", async () => {
    const m = mount(baseMsg({ status: "cancelled", content: "", durationMs: 20_100 }));
    expect(await m.waitFrame()).toBe(true);
    const frame = m.frame();
    m.unmount();

    expect(frame, `got: ${JSON.stringify(frame)}`).toContain("Cancelled by user · 20.1s");
    expect(frame).not.toContain("Thinking");
    // No streaming cursor on a settled turn.
    expect(frame).not.toContain("▋");
  });

  it("renders a restored cancellation whose empty body fell back to the canonical line", async () => {
    // SessionMessage carries no durationMs — a reloaded cancellation still
    // renders as a settled state, not as a spinner or a blank body.
    const restored: ChatMessage = {
      ...baseMsg({ status: "cancelled", content: "" }),
      id: "chat_restored",
    };
    const m = mount(restored);
    expect(await m.waitFrame()).toBe(true);
    const frame = m.frame();
    m.unmount();

    expect(frame).toContain("Cancelled by user");
    expect(frame).not.toContain("Thinking");
  });

  it("renderer never adds a Thinking indicator to a cancelled message with partial prose", async () => {
    const m = mount(baseMsg({
      status: "cancelled",
      content: "Reading package.json\n\nCancelled by user · 4.2s",
      durationMs: 4_200,
    }));
    expect(await m.waitFrame()).toBe(true);
    const frame = m.frame();
    m.unmount();

    expect(frame).toContain("Reading package.json");
    expect(frame).toContain("Cancelled by user · 4.2s");
    expect(frame).not.toContain("Thinking");
  });

  it("formatCancellationMessage is the single canonical wording", () => {
    expect(formatCancellationMessage()).toBe("Cancelled by user");
    expect(formatCancellationMessage(20_100)).toBe("Cancelled by user · 20.1s");
    expect(formatCancellationMessage(0)).toBe("Cancelled by user · 0.0s");
  });
});
