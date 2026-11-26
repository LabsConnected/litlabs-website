import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  compactHistory,
  createSession,
  listSessions,
  loadSession,
  saveSession,
  sessionIdForName,
  sessionPriorMessages,
  sessionsDir,
  type AskSessionMessage,
} from "../lib/ask-session.js";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "litt-ask-session-"));
  // os.homedir() reads $HOME on POSIX and %USERPROFILE% on Windows.
  vi.stubEnv("HOME", tmpHome);
  vi.stubEnv("USERPROFILE", tmpHome);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("sessionIdForName", () => {
  it("accepts plain names", () => {
    expect(sessionIdForName("daily")).toBe("daily");
    expect(sessionIdForName("chat-2026_11.26")).toBe("chat-2026_11.26");
  });

  it("hashes names that could escape the sessions dir", () => {
    for (const bad of ["../evil", "a/b", "a\\b", "..", "x".repeat(100)]) {
      const id = sessionIdForName(bad);
      expect(id).toMatch(/^s-[0-9a-f]{16}$/);
      expect(id).not.toContain("/");
      expect(id).not.toContain("\\");
    }
  });

  it("returns empty for blank names", () => {
    expect(sessionIdForName("   ")).toBe("");
  });
});

describe("session persistence", () => {
  it("saves and loads a session roundtrip", () => {
    const s = createSession("daily", "/repo", "chat", "litt-hermes-fast:4k");
    s.messages.push(
      { role: "user", content: "hi", ts: 1 },
      { role: "assistant", content: "hello", ts: 2 },
    );
    saveSession(s);

    const loaded = loadSession("daily");
    expect(loaded).not.toBeNull();
    expect(loaded!.id).toBe("daily");
    expect(loaded!.cwd).toBe("/repo");
    expect(loaded!.execMode).toBe("chat");
    expect(loaded!.messages).toHaveLength(2);
    expect(loaded!.messages[1].content).toBe("hello");
  });

  it("writes under ~/.litt/pocket-sessions and never outside it", () => {
    const s = createSession("../escape", "/repo");
    saveSession(s);
    expect(fs.existsSync(sessionsDir())).toBe(true);
    for (const f of fs.readdirSync(sessionsDir())) {
      expect(f).toMatch(/\.json$/);
      expect(f).not.toContain("..");
    }
    expect(loadSession("../escape")).not.toBeNull(); // same hashed id resolves back
  });

  it("returns null for missing or corrupt sessions", () => {
    expect(loadSession("nope")).toBeNull();
    const dir = sessionsDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "bad.json"), "{not json");
    expect(loadSession("bad")).toBeNull();
  });

  it("lists sessions newest-first with previews", () => {
    const a = createSession("alpha", "/a");
    a.messages.push({ role: "user", content: "first question about cats", ts: 1 });
    saveSession(a);
    const b = createSession("beta", "/b");
    b.messages.push({ role: "user", content: "second question about dogs", ts: 2 });
    saveSession(b);
    // Force deterministic ordering by rewriting updatedAt.
    const la = loadSession("alpha")!;
    la.updatedAt = "2026-01-01T00:00:00.000Z";
    saveSession(la);
    const lb = loadSession("beta")!;
    lb.updatedAt = "2026-01-02T00:00:00.000Z";
    saveSession(lb);

    const list = listSessions();
    expect(list.map((s) => s.name)).toEqual(["beta", "alpha"]);
    expect(list[0].preview).toContain("dogs");
    expect(list[1].turns).toBe(0); // one user msg, no assistant yet
  });
});

describe("compactHistory", () => {
  const msgs = (n: number): AskSessionMessage[] =>
    Array.from({ length: n }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `message-${i} ` + "x".repeat(100),
      ts: i,
    }));

  it("returns everything when it fits", () => {
    const { messages, dropped } = compactHistory(msgs(4), 10000);
    expect(dropped).toBe(0);
    expect(messages).toHaveLength(4);
  });

  it("keeps the first user turn and the newest turns under budget", () => {
    const history = msgs(20);
    const { messages, dropped } = compactHistory(history, 10); // ~40 chars budget → tiny
    expect(dropped).toBeGreaterThan(0);
    // First message is the anchor (first user turn).
    expect(messages[0].role).toBe("user");
    expect(messages[0].content).toContain("message-0");
    // A marker records the elision.
    expect(messages.some((m) => m.content.includes("omitted to fit the context window"))).toBe(true);
    // Newest turn survives.
    expect(messages[messages.length - 1].content).toContain("message-19");
  });

  it("hard-caps oversized single messages", () => {
    const huge: AskSessionMessage[] = [
      { role: "user", content: "u".repeat(20000), ts: 1 },
      { role: "assistant", content: "ok", ts: 2 },
    ];
    const { messages } = compactHistory(huge, 100000);
    expect(messages[0].content.length).toBeLessThan(6500);
    expect(messages[0].content).toContain("truncated");
  });

  it("sessionPriorMessages only yields user/assistant roles", () => {
    const s = createSession("x", "/r");
    s.messages.push(
      { role: "user", content: "q1", ts: 1 },
      { role: "assistant", content: "a1", ts: 2 },
    );
    const prior = sessionPriorMessages(s);
    expect(prior).toEqual([
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
    ]);
  });
});
