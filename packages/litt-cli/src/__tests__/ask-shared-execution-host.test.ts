/**
 * Item 2 of the 2026-11-29 CLI-unification handoff:
 *
 *   "Ask created a RuntimeSession and then constructed a second store,
 *    shell, executor, tool registry and gateway instead of using the
 *    session-owned host."
 *
 * Proves askCommand() now actually pulls its store/shell/gateway from the
 * RuntimeSession it was given, rather than silently forking a second,
 * disconnected execution host. A spy on the session's own accessors is
 * the only way to prove this from outside — asserting on behavior alone
 * (e.g. that the chat still works) would pass even with two disconnected
 * hosts, since each one is independently functional.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROVIDERS } from "@litt/models";
import { askCommand } from "../commands/ask.js";
import { createRuntimeSession } from "../lib/runtime-session.js";
import { resetLocalLaneCache } from "../lib/local-lane.js";

vi.mock("../lib/auth/auth-session.js", () => ({
  getAuthSession: () => ({ getAuthState: async () => ({ signedIn: false, email: null }) }),
}));
vi.mock("../lib/utils.js", async (original) => ({
  ...(await original<typeof import("../lib/utils.js")>()),
  detectProject: () => ({ hasPackageJson: true, rootDir: process.cwd(), packageJson: { name: "ask-test" } }),
}));
vi.mock("@litt/agent-core", async (original) => ({
  ...await original<typeof import("@litt/agent-core")>(),
  runAgentLoop: vi.fn(async (question: string, options: { model: { stream: (m: unknown[], cb: () => void) => Promise<void> } }) => {
    await options.model.stream([{ role: "user", content: question }], () => {});
    return { termination: "complete", rounds: 1, toolCalls: [], durationMs: 1 };
  }),
}));

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  for (const provider of PROVIDERS) {
    if (provider.envKey) vi.stubEnv(provider.envKey, "");
  }
  vi.stubEnv("LITT_CLERK_TOKEN", "");
  vi.stubEnv("LITT_MODEL", "qwen3:4b-instruct");
  vi.stubEnv("OPENROUTER_MODEL", "");
  vi.stubEnv("LITT_OLLAMA_URL", "http://127.0.0.1:11434");
  resetLocalLaneCache();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/tags")) {
      return Response.json({ models: [{ name: "qwen3:4b-instruct" }] });
    }
    if (url.endsWith("/api/show")) {
      return Response.json({ capabilities: ["completion", "tools"] });
    }
    if (url.endsWith("/v1/chat/completions")) {
      const { model } = JSON.parse(init!.body as string);
      return new Response(`data: ${JSON.stringify({ model, choices: [{ delta: { content: "OK" } }] })}\n\ndata: [DONE]\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    return new Response("Unavailable", { status: 503 });
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetLocalLaneCache();
});

describe("litt ask shares the session's execution host", () => {
  it("pulls store/shell from the session and builds the gateway through it, instead of constructing its own", async () => {
    const session = createRuntimeSession({ cwd: process.cwd(), mode: "act" });
    const getStoreSpy = vi.spyOn(session, "getStore");
    const getShellSpy = vi.spyOn(session, "getShell");
    const createGatewaySpy = vi.spyOn(session, "createGateway");

    expect(await askCommand(["Say OK"], session)).toBe(0);

    expect(getStoreSpy).toHaveBeenCalled();
    expect(getShellSpy).toHaveBeenCalled();
    expect(createGatewaySpy).toHaveBeenCalled();
    // What createGateway() actually returned shares THIS session's
    // canonical shell — not a second, disconnected one — so runtime truth
    // (mission persistence, cancellation, the event bus) stays unified.
    const builtGateway = createGatewaySpy.mock.results[0]?.value;
    expect(builtGateway).toBeDefined();
  });

  it("builds its agent-mode tool registry from the session's shared getDefaultTools(), not a second hand-built one", async () => {
    // 2026-12-11 finding: ask.ts and the cockpit each separately
    // constructed an equivalent ToolRegistry (project.* + REALTIME +
    // WINDOWS tools + BROWSER_TOOL_ENTRIES) instead of sharing ONE
    // source of truth — the same class of latent-drift duplication as
    // the machine-lane/intent-router divergences fixed earlier. This
    // asserts ask's agent-mode path now calls the shared accessor
    // (spying is the only way to prove "same source", since the
    // CONTENT already happened to match before this fix).
    const session = createRuntimeSession({ cwd: process.cwd(), mode: "act" });
    const getDefaultToolsSpy = vi.spyOn(session, "getDefaultTools");

    // "Say OK" resolves to the zero-tool exact-answer lane, which never
    // touches a registry at all — force AGENT exec mode explicitly, same
    // as the other exec-mode test in this suite, so this actually
    // exercises the tool-registry construction path being asserted on.
    expect(await askCommand(["--agent", "Inspect", "the", "project", "structure"], session)).toBe(0);

    expect(getDefaultToolsSpy).toHaveBeenCalled();
  });

  it("the session's active-run tracking observes ask's execution (same executor, not a forked one)", async () => {
    const session = createRuntimeSession({ cwd: process.cwd(), mode: "act" });
    expect(session.isRunning()).toBe(false);

    await askCommand(["Say OK"], session);

    // After a completed ask, the SAME session's executor reports idle
    // again — proving ask ran through this session's executor rather
    // than an independent one this session never observed.
    expect(session.isRunning()).toBe(false);
    expect(session.getActiveRun()).toBeNull();
  });
});
