import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROVIDERS } from "@litt/models";
import {
  runAgentLoop,
  createShellExecutor,
  RuntimeStore,
  CommandExecutor,
  ExecutionGateway,
  ToolRegistry,
} from "@litt/agent-core";
import { askCommand, isConversationalPrompt, isExactAnswerPrompt, isIdentityQuestion } from "../commands/ask.js";
import { resetLocalLaneCache } from "../lib/local-lane.js";
import type { RuntimeSession } from "../lib/runtime-session.js";

vi.mock("../lib/auth/auth-session.js", () => ({
  getAuthSession: () => ({ getAuthState: async () => ({ signedIn: false, email: null }) }),
}));
vi.mock("../lib/utils.js", async (original) => ({
  ...await original<typeof import("../lib/utils.js")>(),
  detectProject: () => ({ hasPackageJson: true, rootDir: process.cwd(), packageJson: { name: "ask-test" } }),
}));
vi.mock("@litt/agent-core", async (original) => ({
  ...await original<typeof import("@litt/agent-core")>(),
  runAgentLoop: vi.fn(async (question, options) => {
    await options.model.stream([{ role: "user", content: question }], () => {});
    return { termination: "complete", rounds: 1, toolCalls: [], durationMs: 1 };
  }),
}));

let fetchMock: ReturnType<typeof vi.fn>;
// A minimal fake RuntimeSession, built from the SAME real primitives the
// real session wires together — mirrors the contract ask.ts now actually
// depends on (getStore/getShell/createGateway), not the old "just enough
// to satisfy getMode()" fake that let the second-execution-host bug hide.
const fakeShell = createShellExecutor(process.cwd());
const fakeStore = new RuntimeStore();
const fakeExecutor = new CommandExecutor(fakeShell, fakeStore);
// Mirrors the real RuntimeSession.getDefaultTools(): a cached registry ask
// now pulls its agent-mode tool set from, instead of hand-building its own.
const fakeDefaultTools = new ToolRegistry();
const session = {
  installSigintHandler: () => {},
  getMode: () => "act" as const,
  getStore: () => fakeStore,
  getShell: () => fakeShell,
  getDefaultTools: () => fakeDefaultTools,
  createGateway: (tools: ToolRegistry, onApprovalRequired: ConstructorParameters<typeof ExecutionGateway>[0]["onApprovalRequired"]) =>
    new ExecutionGateway({
      tools,
      shell: fakeShell,
      executor: fakeExecutor,
      store: fakeStore,
      projectId: process.cwd(),
      onApprovalRequired,
    }),
} as unknown as RuntimeSession;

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
      return Response.json({ models: [{ name: "qwen3:4b" }, { name: "qwen3:4b-instruct" }, { name: "litt-builder:8k" }, { name: "litt-fast:2k" }] });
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

describe("litt ask explicit model selection", () => {
  it("keeps litt-builder:8k as the built-in default while casual chat serves the fast build", async () => {
    const stateHome = mkdtempSync(join(tmpdir(), "litt-ask-default-"));
    vi.stubEnv("LITT_STATE_HOME", stateHome);
    vi.stubEnv("LITT_MODEL", "");
    try {
      expect(await askCommand(["Say OK"], session)).toBe(0);
      const chat = fetchMock.mock.calls.find(([url]) => url.endsWith("/v1/chat/completions"));
      // The mocked lane installs litt-fast:2k — a casual chat turn on the
      // never-chosen built-in default serves the fast build, not the
      // 3.5 GB builder that only partially fits a 3 GB GPU.
      expect(JSON.parse(chat![1]!.body as string).model).toBe("litt-fast:2k");
      // The configured default display is unchanged — builder stays the
      // resolved default for work that needs it.
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Default: litt-builder:8k (built-in)"));
    } finally {
      rmSync(stateHome, { recursive: true, force: true });
    }
  });

  it("sends the exact installed model through the real runtime and streaming adapter", async () => {
    expect(await askCommand(["Say OK"], session)).toBe(0);
    const chat = fetchMock.mock.calls.find(([url]) => url.endsWith("/v1/chat/completions"));
    expect(chat?.[0]).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(JSON.parse(chat![1]!.body as string).model).toBe("qwen3:4b-instruct");
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Served by: Ollama | Model: qwen3:4b-instruct"));
  });

  it("fails without sending another model when the selected model is missing", async () => {
    vi.stubEnv("LITT_MODEL", "missing:model");
    expect(await askCommand(["Say OK"], session)).toBe(1);
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/v1/chat/completions"))).toBe(false);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("missing:model"));
  });

  it("does not replace a stored Gemini preference with an installed local model", async () => {
    const stateHome = mkdtempSync(join(tmpdir(), "litt-ask-stale-pref-"));
    vi.stubEnv("LITT_STATE_HOME", stateHome);
    vi.stubEnv("LITT_MODEL", "");
    writeFileSync(join(stateHome, "model-prefs.json"), JSON.stringify({
      prefsVersion: 2,
      routingMode: "fixed",
      selectedModel: "gemini-3.5-flash-lite",
      capabilityOverrides: {},
      lastUsedModel: "gemini-3.5-flash-lite",
      showFallbackNotifications: true,
    }));

    try {
      expect(await askCommand(["Say OK"], session)).toBe(1);
      expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/v1/chat/completions"))).toBe(false);
      expect(console.log).toHaveBeenCalledWith(expect.stringMatching(
        /resolution required.*\/model.*No model was substituted/i,
      ));
    } finally {
      rmSync(stateHome, { recursive: true, force: true });
    }
  });
});

describe("litt ask exact-answer tool boundary", () => {
  it("recognizes only literal echo-style asks", () => {
    expect(isExactAnswerPrompt("Reply with exactly: OK")).toBe(true);
    expect(isExactAnswerPrompt("Say with exactly \"LiTT local model works\"")).toBe(true);
    expect(isExactAnswerPrompt("Reply with exactly: OK, then run project.check")).toBe(false);
    expect(isExactAnswerPrompt("Reply with exactly: the project status")).toBe(false);
    expect(isExactAnswerPrompt("Inspect the project and reply with exactly one sentence")).toBe(false);
  });

  it("gives literal echo asks an empty tool surface", async () => {
    expect(await askCommand(["Reply", "with", "exactly:", "OK"], session)).toBe(0);
    const options = vi.mocked(runAgentLoop).mock.calls.at(-1)?.[1];
    expect(options?.tools.list()).toHaveLength(0);
  });

  it("keeps the authorized tool surface for ordinary coding asks", async () => {
    // "Inspect the project structure" is not a fully-parameterized
    // direct op (unlike "project status", which now routes to git
    // status deterministically), so it exercises the model tool surface.
    expect(await askCommand(["Inspect", "the", "project", "structure"], session)).toBe(0);
    const options = vi.mocked(runAgentLoop).mock.calls.at(-1)?.[1];
    expect(options?.tools.list().length).toBeGreaterThan(0);
    expect(options?.tools.get("project.check")).toBeTruthy();
  });
});

describe("litt ask conversational fast path", () => {
  it("classifies greetings and direct prompts as conversational", () => {
    expect(isConversationalPrompt("Hello, how are you?")).toBe(true);
    expect(isConversationalPrompt("Say hello in five words")).toBe(true);
    expect(isConversationalPrompt("What is the capital of France?")).toBe(true);
    expect(isConversationalPrompt("Translate hello to French")).toBe(true);
    expect(isConversationalPrompt("Count to ten")).toBe(true);
    expect(isConversationalPrompt("Explain JavaScript promises")).toBe(true);
    expect(isConversationalPrompt("Explain the build error")).toBe(false);
    expect(isConversationalPrompt("Echo hello")).toBe(true);
  });

  it("keeps tools for repository and coding requests", () => {
    expect(isConversationalPrompt("Inspect the project status")).toBe(false);
    expect(isConversationalPrompt("Explain the build error")).toBe(false);
    expect(isConversationalPrompt("List files in src")).toBe(false);
    expect(isConversationalPrompt("Write a function to parse CSV")).toBe(false);
    expect(isConversationalPrompt("How do I fix the failing test?")).toBe(false);
    expect(isConversationalPrompt("Hello, what is the git status?")).toBe(false);
    // Echo-style openers still keep tools when the payload needs evidence —
    // "then run project.check" is an execution request, not literal echo.
    expect(isConversationalPrompt("Reply with exactly: OK, then run project.check")).toBe(false);
    expect(isConversationalPrompt("")).toBe(false);
  });

  it("gives conversational asks an empty tool surface", async () => {
    expect(await askCommand(["Say", "hello", "in", "five", "words"], session)).toBe(0);
    const options = vi.mocked(runAgentLoop).mock.calls.at(-1)?.[1];
    expect(options?.tools.list()).toHaveLength(0);
  });
});

describe("litt ask identity questions", () => {
  it("recognizes identity questions without swallowing task asks", () => {
    expect(isIdentityQuestion("Who are you?")).toBe(true);
    expect(isIdentityQuestion("Which model and provider are serving this request?")).toBe(true);
    expect(isIdentityQuestion("What model are you?")).toBe(true);
    expect(isIdentityQuestion("Introduce yourself")).toBe(true);
    expect(isIdentityQuestion("What is your name?")).toBe(true);
    expect(isIdentityQuestion("Who are you? Fix the build error.")).toBe(false);
    expect(isIdentityQuestion("Which model should I use for this project?")).toBe(false);
    expect(isIdentityQuestion("Reply with exactly: OK")).toBe(false);
    expect(isIdentityQuestion("Inspect the project status")).toBe(false);
  });

  it("answers identity questions deterministically without calling the model", async () => {
    vi.mocked(runAgentLoop).mockClear();
    expect(
      await askCommand(
        ["Who", "are", "you?", "Which", "model", "and", "provider", "are", "serving", "this", "request?"],
        session,
      ),
    ).toBe(0);
    expect(runAgentLoop).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("LiTTree Lab Studios"));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("qwen3:4b-instruct"));
  });
});
