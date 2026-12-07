/**
 * SESSION HISTORY — save / list / select / restore / continue.
 *
 * Physical Android finding (u5.1, 2026-12-06): arrow-key navigation in
 * /resume was unreliable and Enter could restore a conversation other than
 * the highlighted one. Root cause: the picker's key handler read
 * `selectedIdx` from its React closure. SSH/Termux coalesce keystrokes, and
 * Ink dispatches every key in a chunk before React re-renders — so
 * Down,Down,Enter in one chunk moved the highlight with functional updates
 * but Enter still saw index 0 and restored the FIRST row.
 *
 * These tests drive the REAL ResumePicker inside the REAL
 * OverlayKeyboardProvider (real Ink input parsing, real key sequences), and
 * assert the store guarantees the picker relies on: unique ids, newest
 * first with a deterministic tie-break, complete history preserved,
 * cancellation state surviving a reload, and identical titles told apart.
 */

import React from "react";
import { PassThrough } from "node:stream";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ResumePicker } from "../ink/overlays/resume-picker.js";
import { OverlayKeyboardProvider } from "../ink/overlay-manager.js";
import {
  listSessions,
  loadSession,
  newSessionId,
  normalizeMessageTimes,
  resumeLabels,
  saveSession,
  shortSessionId,
  type SessionMessage,
  type SessionSnapshot,
} from "../lib/session-store.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ESC = "\x1b";
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ENTER = "\r";

const ESC_RE = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const stripAnsi = (s: string) => s.replace(ESC_RE, "");

// ─── Store: save / list / restore / continue ────────────────────────

let tempDir: string;
let sessionsFile: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "litt-resume-integration-"));
  sessionsFile = join(tempDir, "sessions.json");
  process.env.LITT_SESSIONS_FILE = sessionsFile;
});

afterEach(() => {
  delete process.env.LITT_SESSIONS_FILE;
  try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const ctx = {
  project: "litt-cli",
  cwd: "C:\\repos\\litt-cli",
  branch: "main",
  mode: "act" as const,
  routingMode: "auto",
  selectedModel: null,
};

function msgs(prefix: string, count = 2, status = "complete"): SessionMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
    content: `${prefix}-${i}`,
    status,
    ts: 1_000 + i,
  }));
}

describe("session history — saving and listing", () => {
  it("round-trips a saved conversation through the real file", () => {
    const saved = saveSession({ ...ctx, summary: "first conversation", messages: msgs("first") });

    const listed = listSessions();
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(saved.id);
    expect(loadSession(saved.id)?.messages.map((m) => m.content)).toEqual(["first-0", "first-1"]);
  });

  it("lists the most recently updated conversation first", () => {
    saveSession({ ...ctx, summary: "older", messages: msgs("older") });
    saveSession({ ...ctx, summary: "newer", messages: msgs("newer") });

    expect(listSessions().map((s) => s.summary)).toEqual(["newer", "older"]);
  });

  it("keeps a deterministic order when two saves land in the same millisecond", () => {
    const a = saveSession({ ...ctx, summary: "same-ms A", messages: msgs("a") });
    const b = saveSession({ ...ctx, summary: "same-ms B", messages: msgs("b") });
    // Force the tie the real device showed (several records in one ms).
    const raw = JSON.parse(readFileSync(sessionsFile, "utf8")) as SessionSnapshot[];
    const stamp = 5_000_000;
    for (const s of raw) s.updatedAt = stamp;
    writeFileSync(sessionsFile, JSON.stringify(raw), "utf8");

    const first = listSessions();
    const second = listSessions();
    expect(first.map((s) => s.id)).toEqual(second.map((s) => s.id));
    expect(new Set(first.map((s) => s.id))).toEqual(new Set([a.id, b.id]));
  });

  it("mints unique ids even for a burst of saves in one millisecond", () => {
    const ids = Array.from({ length: 50 }, () => newSessionId());
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("preserves a long conversation instead of truncating it at 30 messages", () => {
    const transcript = msgs("long", 80);
    const saved = saveSession({ ...ctx, summary: "long conversation", messages: transcript });
    expect(loadSession(saved.id)?.messages).toHaveLength(80);
  });

  it("keeps more than a dozen conversations on disk", () => {
    for (let i = 0; i < 20; i++) saveSession({ ...ctx, summary: `conversation ${i}`, messages: msgs(`c${i}`) });
    expect(listSessions()).toHaveLength(20);
  });

  it("continues a conversation in place — no fork, no lost turns", () => {
    const first = saveSession({ ...ctx, summary: "ongoing", messages: msgs("turn-1") });
    const second = saveSession({
      ...ctx,
      id: first.id,
      summary: "ongoing",
      messages: [...msgs("turn-1"), ...msgs("turn-2", 2, "complete").map((m) => ({ ...m, ts: 2_000 + m.ts }))],
    });

    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(first.createdAt);
    expect(second.updatedAt).toBeGreaterThanOrEqual(first.updatedAt);
    expect(listSessions()).toHaveLength(1);
    expect(loadSession(first.id)?.messages.map((m) => m.content)).toEqual([
      "turn-1-0", "turn-1-1", "turn-2-0", "turn-2-1",
    ]);
  });

  it("preserves the cancelled status and the settled body across a reload", () => {
    const saved = saveSession({
      ...ctx,
      summary: "cancelled turn",
      messages: [
        { role: "user", content: "analyse the repo", status: "complete", ts: 10 },
        { role: "assistant", content: "Cancelled by user · 3.6s", status: "cancelled", ts: 11 },
      ],
    });

    const restored = loadSession(saved.id);
    expect(restored?.messages[1].status).toBe("cancelled");
    expect(restored?.messages[1].content).toBe("Cancelled by user · 3.6s");
  });

  it("never moves a record's updatedAt backwards when the clock steps back", () => {
    const first = saveSession({ ...ctx, summary: "clock skew", messages: msgs("skew") });
    const raw = JSON.parse(readFileSync(sessionsFile, "utf8")) as SessionSnapshot[];
    raw[0].updatedAt = Date.now() + 3_600_000; // record is an hour in the future
    writeFileSync(sessionsFile, JSON.stringify(raw), "utf8");

    const again = saveSession({ ...ctx, id: first.id, summary: "clock skew", messages: msgs("skew") });
    expect(again.updatedAt).toBeGreaterThanOrEqual(raw[0].updatedAt);
  });

  it("gives same-ms message pairs strictly increasing timestamps", () => {
    const normalized = normalizeMessageTimes([
      { role: "user", content: "25 multiplied by 16", status: "complete", ts: 7 },
      { role: "assistant", content: "400", status: "complete", ts: 7 },
    ]);
    expect(normalized[0].ts).toBe(7);
    expect(normalized[1].ts).toBe(8);
  });
});

describe("session history — identical titles", () => {
  it("keeps distinct conversations that share an opening line, with distinct ids", () => {
    // The controller always saves with its conversation id; two conversations
    // that opened identically must stay two records, not merge into one.
    const a = saveSession({ ...ctx, id: newSessionId(), summary: "Analyze this repository", messages: msgs("a") });
    const b = saveSession({ ...ctx, id: newSessionId(), summary: "Analyze this repository", messages: msgs("b") });

    expect(a.id).not.toBe(b.id);
    expect(listSessions()).toHaveLength(2);
  });

  it("adds a short id suffix only to the collided rows", () => {
    const a = saveSession({ ...ctx, id: newSessionId(), summary: "Analyze this repository", messages: msgs("a") });
    const b = saveSession({ ...ctx, id: newSessionId(), summary: "Analyze this repository", messages: msgs("b") });
    saveSession({ ...ctx, summary: "a unique conversation", messages: msgs("c") });

    const sessions = listSessions();
    const labels = resumeLabels(sessions);
    const collided = labels.filter((l) => l.startsWith("Analyze this repository"));
    expect(collided).toHaveLength(2);
    expect(collided[0]).not.toBe(collided[1]);
    expect(collided[0]).toContain(shortSessionId(sessions.find((s) => s.id === a.id || s.id === b.id)!.id));
    expect(labels.find((l) => l.startsWith("a unique conversation"))).toBe("a unique conversation");
  });
});

// ─── Picker: real Ink input path ────────────────────────────────────

interface Picker {
  send: (data: string) => Promise<void>;
  output: () => string;
  selected: SessionSnapshot[];
  cancelled: () => number;
  settle: () => Promise<void>;
  cleanup: () => void;
}

function snap(id: string, summary: string, updatedAt: number): SessionSnapshot {
  return {
    id,
    createdAt: updatedAt - 1_000,
    updatedAt,
    project: "litt-cli",
    cwd: "C:\\repos\\litt-cli",
    branch: "main",
    mode: "act",
    routingMode: "auto",
    selectedModel: null,
    summary,
    messages: [{ role: "user", content: summary, status: "complete", ts: updatedAt }],
  };
}

function mountPicker(sessions: SessionSnapshot[]): Picker {
  const stdin = new PassThrough() as PassThrough & {
    isTTY?: boolean; setRawMode?: (v: boolean) => void; ref?: () => void; unref?: () => void;
  };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};

  let out = "";
  const stdout = new PassThrough() as PassThrough & { columns?: number; rows?: number; isTTY?: boolean };
  stdout.columns = 100;
  stdout.rows = 40;
  stdout.isTTY = true;
  stdout.on("data", (c: Buffer) => { out += c.toString(); });

  const selected: SessionSnapshot[] = [];
  let cancelledCount = 0;

  const instance = render(
    React.createElement(
      OverlayKeyboardProvider,
      { appShortcutHandler: () => {} },
      React.createElement(ResumePicker, {
        sessions,
        onSelect: (s) => { selected.push(s); },
        onCancel: () => { cancelledCount += 1; },
      }),
    ),
    {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    },
  );

  return {
    async send(data: string) {
      stdin.write(data);
      await sleep(90);
    },
    output: () => stripAnsi(out),
    selected,
    cancelled: () => cancelledCount,
    settle: () => sleep(120),
    cleanup: () => {
      instance.unmount();
      stdin.end();
    },
  };
}

const THREE = [
  snap("s_aaa111_newest", "newest conversation", 3_000),
  snap("s_bbb222_middle", "middle conversation", 2_000),
  snap("s_ccc333_oldest", "oldest conversation", 1_000),
];

describe("resume picker — Android key delivery", () => {
  it("restores the highlighted conversation when Down and Enter arrive in one chunk", async () => {
    const picker = mountPicker(THREE);
    try {
      await picker.settle();
      await picker.send(`${DOWN}${DOWN}${ENTER}`);
      await picker.settle();

      expect(picker.selected).toHaveLength(1);
      expect(picker.selected[0].id).toBe(THREE[2].id);
    } finally {
      picker.cleanup();
    }
  });

  it("restores the highlighted conversation when keys arrive separately", async () => {
    const picker = mountPicker(THREE);
    try {
      await picker.settle();
      await picker.send(DOWN);
      await picker.send(DOWN);
      await picker.send(ENTER);
      await picker.settle();

      expect(picker.selected.map((s) => s.id)).toEqual([THREE[2].id]);
    } finally {
      picker.cleanup();
    }
  });

  it("moves up as well as down and clamps at the ends", async () => {
    const picker = mountPicker(THREE);
    try {
      await picker.settle();
      await picker.send(UP);
      await picker.send(ENTER);
      await picker.settle();
      expect(picker.selected[0].id).toBe(THREE[0].id);

      picker.selected.length = 0;
      await picker.send(DOWN);
      await picker.send(DOWN);
      await picker.send(DOWN);
      await picker.send(ENTER);
      await picker.settle();
      expect(picker.selected[0].id).toBe(THREE[2].id);
    } finally {
      picker.cleanup();
    }
  });

  it("closes on Esc without restoring anything", async () => {
    const picker = mountPicker(THREE);
    try {
      await picker.settle();
      await picker.send(ESC);
      await picker.settle();
      // A lone \x1b reaches the overlay twice by design — the raw listener
      // dispatches it immediately and Ink's parser dispatches it too. The
      // app's closeOverlay is idempotent; what matters is that no session
      // was restored.
      expect(picker.cancelled()).toBeGreaterThanOrEqual(1);
      expect(picker.selected).toHaveLength(0);
    } finally {
      picker.cleanup();
    }
  });

  it("shows the newest conversation first and disambiguates identical titles", async () => {
    const sessions = [
      snap("s_dup111_one", "Analyze this repository", 3_000),
      snap("s_dup222_two", "Analyze this repository", 2_000),
      snap("s_uni333_three", "unique title", 1_000),
    ];
    const picker = mountPicker(sessions);
    try {
      await picker.settle();
      const screen = picker.output();
      const firstRow = screen.indexOf("Analyze this repository");
      const uniqueRow = screen.indexOf("unique title");
      expect(firstRow).toBeGreaterThan(-1);
      expect(uniqueRow).toBeGreaterThan(firstRow);
      expect(screen).toContain("one");
      expect(screen).toContain("two");
    } finally {
      picker.cleanup();
    }
  });
});
