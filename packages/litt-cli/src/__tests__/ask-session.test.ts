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
  saveSessionTurn,
  scopedSessionId,
  sessionIdForName,
  sessionPriorMessages,
  sessionsDir,
  workspaceKey,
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
  it("saves and loads a session roundtrip (workspace-scoped)", () => {
    const s = createSession("daily", "/repo", "chat", "litt-hermes-fast:4k");
    s.messages.push(
      { role: "user", content: "hi", ts: 1 },
      { role: "assistant", content: "hello", ts: 2 },
    );
    saveSession(s);

    const loaded = loadSession("daily", "/repo");
    expect(loaded).not.toBeNull();
    expect(loaded!.id).toBe(scopedSessionId("daily", "/repo"));
    expect(loaded!.name).toBe("daily");
    expect(loaded!.cwd).toBe("/repo");
    expect(loaded!.execMode).toBe("chat");
    expect(loaded!.messages).toHaveLength(2);
    expect(loaded!.messages[1].content).toBe("hello");
  });

  it("scopes the same session name per workspace — no cross-project leakage", () => {
    const a = createSession("shared", "/proj-a");
    a.messages.push({ role: "user", content: "secret of project A", ts: 1 });
    saveSession(a);

    // Same name in a different workspace resolves to a different file.
    expect(loadSession("shared", "/proj-b")).toBeNull();
    const b = createSession("shared", "/proj-b");
    b.messages.push({ role: "user", content: "project B context", ts: 1 });
    saveSession(b);

    expect(loadSession("shared", "/proj-a")!.messages[0].content).toContain("project A");
    expect(loadSession("shared", "/proj-b")!.messages[0].content).toContain("project B");
    expect(scopedSessionId("shared", "/proj-a")).not.toBe(scopedSessionId("shared", "/proj-b"));
    // Workspace key is case-insensitive on the path.
    expect(workspaceKey("/Proj-A")).toBe(workspaceKey("/proj-a"));
  });

  it("migrates a legacy flat session file into the scoped namespace", () => {
    // Simulate a pre-phase-3 flat file: <name>.json with matching cwd.
    const dir = sessionsDir();
    fs.mkdirSync(dir, { recursive: true });
    const legacy = {
      id: "olddaily",
      name: "olddaily",
      cwd: "/repo",
      execMode: "chat",
      model: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      messages: [{ role: "user", content: "legacy question", ts: 1 }],
    };
    fs.writeFileSync(path.join(dir, "olddaily.json"), JSON.stringify(legacy));

    const loaded = loadSession("olddaily", "/repo");
    expect(loaded).not.toBeNull();
    expect(loaded!.id).toBe(scopedSessionId("olddaily", "/repo"));
    expect(loaded!.messages[0].content).toBe("legacy question");
    // Flat file removed, scoped file present.
    expect(fs.existsSync(path.join(dir, "olddaily.json"))).toBe(false);
    expect(fs.existsSync(path.join(dir, `${scopedSessionId("olddaily", "/repo")}.json`))).toBe(true);
  });

  it("refuses a legacy session recorded against a different workspace", () => {
    const dir = sessionsDir();
    fs.mkdirSync(dir, { recursive: true });
    const legacy = {
      id: "foreign",
      name: "foreign",
      cwd: "/other-project",
      execMode: "agent",
      model: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      messages: [{ role: "user", content: "do not leak this", ts: 1 }],
    };
    fs.writeFileSync(path.join(dir, "foreign.json"), JSON.stringify(legacy));

    // Loading from /repo must NOT adopt the foreign-workspace session.
    expect(loadSession("foreign", "/repo")).toBeNull();
    // The legacy file is preserved untouched (not migrated/deleted).
    expect(fs.existsSync(path.join(dir, "foreign.json"))).toBe(true);
    // Loading from its own workspace still works and migrates.
    const own = loadSession("foreign", "/other-project");
    expect(own).not.toBeNull();
    expect(own!.messages[0].content).toBe("do not leak this");
  });

  it("merges concurrent turns instead of silently overwriting (saveSessionTurn)", () => {
    // Process A loads the session.
    const a = createSession("race", "/repo");
    a.messages.push({ role: "user", content: "A-question", ts: 1 });
    saveSessionTurn(a);

    // Process B loads the same session (sees A's turn).
    const b = loadSession("race", "/repo")!;
    expect(b.messages).toHaveLength(1);

    // A appends and saves.
    a.messages.push({ role: "assistant", content: "A-answer", ts: 2 });
    saveSessionTurn(a);

    // B (stale base) appends its own turn and saves — must merge, not clobber.
    b.messages.push({ role: "user", content: "B-question", ts: 3 });
    saveSessionTurn(b);

    const final = loadSession("race", "/repo")!;
    const contents = final.messages.map((m) => m.content);
    expect(contents).toContain("A-question");
    expect(contents).toContain("A-answer");   // A's turn survived
    expect(contents).toContain("B-question"); // B's turn appended
    expect(final.messages).toHaveLength(3);
  });

  it("writes under ~/.litt/pocket-sessions and never outside it", () => {
    const s = createSession("../escape", "/repo");
    saveSession(s);
    expect(fs.existsSync(sessionsDir())).toBe(true);
    for (const f of fs.readdirSync(sessionsDir())) {
      expect(f).toMatch(/\.json$/);
      expect(f).not.toContain("..");
    }
    expect(loadSession("../escape", "/repo")).not.toBeNull(); // same hashed id resolves back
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
    // Force deterministic ordering by rewriting updatedAt on disk —
    // saveSession always stamps updatedAt=now, so the timestamps must be
    // patched into the JSON files directly.
    const patchUpdatedAt = (name: string, cwd: string, updatedAt: string) => {
      const file = path.join(sessionsDir(), `${scopedSessionId(name, cwd)}.json`);
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { updatedAt: string };
      raw.updatedAt = updatedAt;
      fs.writeFileSync(file, JSON.stringify(raw, null, 2), "utf8");
    };
    patchUpdatedAt("alpha", "/a", "2026-01-01T00:00:00.000Z");
    patchUpdatedAt("beta", "/b", "2026-01-02T00:00:00.000Z");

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

  it("labels assistant turns from failed/incomplete runs (stale-failure guard)", () => {
    const history: AskSessionMessage[] = [
      { role: "user", content: "check the package", ts: 1 },
      { role: "assistant", content: "The file was not found.", ts: 2, termination: "failed" },
      { role: "user", content: "try again", ts: 3 },
      { role: "assistant", content: "Found it: v1.2.3", ts: 4, termination: "complete" },
    ];
    const { messages } = compactHistory(history, 100000);
    const failed = messages.find((m) => m.content.includes("file was not found"));
    expect(failed).toBeDefined();
    expect(failed!.content).toContain("[Earlier run ended failed");
    const ok = messages.find((m) => m.content.includes("Found it"));
    expect(ok!.content).not.toContain("[Earlier run ended");
  });
});
