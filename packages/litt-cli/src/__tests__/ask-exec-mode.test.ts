import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROVIDERS } from "@litt/models";
import {
  runAgentLoop,
  createShellExecutor,
  RuntimeStore,
  CommandExecutor,
  ExecutionGateway,
  ToolRegistry,
} from "@litt/agent-core";
import {
  askCommand,
  isCodeGenPrompt,
  parseAskArgs,
  resolveAskExecMode,
} from "../commands/ask.js";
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
  vi.stubEnv("LITT_MODEL_CHAT", "");
  vi.stubEnv("LITT_MODEL_CODE", "");
  vi.stubEnv("LITT_MODEL_AGENT", "");
  vi.stubEnv("LITT_EXEC_MODE", "");
  vi.stubEnv("LITT_ASK_YES", "");
  vi.stubEnv("OPENROUTER_MODEL", "");
  vi.stubEnv("LITT_OLLAMA_URL", "http://127.0.0.1:11434");
  resetLocalLaneCache();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/tags")) {
      return Response.json({ models: [{ name: "qwen3:4b" }, { name: "qwen3:4b-instruct" }] });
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

describe("ask execution-mode classification", () => {
  it("classifies code generation requests as code", () => {
    expect(isCodeGenPrompt("Write a Python calculator")).toBe(true);
    expect(isCodeGenPrompt("Implement a REST client in TypeScript")).toBe(true);
    expect(isCodeGenPrompt("Create a regex that validates emails")).toBe(true);
    expect(isCodeGenPrompt("Please write a function to parse CSV")).toBe(true);
    expect(isCodeGenPrompt("Can you generate a bash script for backups")).toBe(true);
  });

  it("keeps project-bound requests on the agent lane", () => {
    expect(isCodeGenPrompt("Write a function in src/parser.ts")).toBe(false);
    expect(isCodeGenPrompt("Fix the bug in calculator.py")).toBe(false);
    expect(isCodeGenPrompt("Create a test for the login flow")).toBe(false);
    expect(isCodeGenPrompt("Write tests for src/foo.ts")).toBe(false);
    expect(isCodeGenPrompt("Implement the migration for the database")).toBe(false);
    expect(isCodeGenPrompt("Deploy a script to the server")).toBe(false);
  });

  it("resolveAskExecMode: explicit wins, then codegen, then chat, else agent", () => {
    expect(resolveAskExecMode("hello", "agent")).toBe("agent");
    expect(resolveAskExecMode("Write a Python calculator", "chat")).toBe("chat");
    expect(resolveAskExecMode("Write a Python calculator")).toBe("code");
    expect(resolveAskExecMode("Hello, how are you?")).toBe("chat");
    expect(resolveAskExecMode("What is the capital of France?")).toBe("chat");
    expect(resolveAskExecMode("Inspect the project status")).toBe("agent");
    expect(resolveAskExecMode("Explain the build error")).toBe("agent");
    expect(resolveAskExecMode("How do I fix the failing test?")).toBe("agent");
  });

  it("treats an explicit file action as execution even when the payload looks like code", () => {
    // The literal content is not a code-generation signal. Zero-tool lanes
    // cannot perform the action and used to report a false COMPLETE.
    expect(
      resolveAskExecMode(
        "Create a file named w.txt containing exactly one line: installed-cli-ok. Then read w.txt back and confirm its contents.",
      ),
    ).toBe("agent");
    expect(resolveAskExecMode("write notes.md with 'pnpm install the cli'")).toBe("agent");
  });

  it("routes explicit execution to the agent lane", () => {
    // Live failure: this request was classified CHAT (zero tools), the model
    // answered with a fabricated version, and the run reported complete.
    expect(resolveAskExecMode("Run `node --version` and report the output.")).toBe("agent");
    expect(resolveAskExecMode("Run node --version in the project and report the exact version string.")).toBe("agent");
    expect(resolveAskExecMode("Execute `pnpm test` in this repo")).toBe("agent");
    // Advisory phrasing never triggers the execution route (covered in
    // @litt/agent-core's detectExecRequest tests).
    expect(resolveAskExecMode("Hello, how are you?")).toBe("chat");
  });

  it("keeps a question-shaped workspace request on the agent lane", () => {
    // Live false refusal (2026-12-09): "List the actual directory contents."
    // reads like a question, so it was classified chat, stripped of every
    // tool, given the "no filesystem" system prompt, and answered with
    // "I cannot list ... I do not have access to the file system" — while
    // the same request in the cockpit listed 125 real entries.
    expect(resolveAskExecMode("List the actual directory contents.")).toBe("agent");
    expect(resolveAskExecMode("What files are in this directory?")).toBe("agent");
    expect(resolveAskExecMode("Can you read README.md and summarize it?")).toBe("agent");
    // Pure conversation keeps the zero-tool lane.
    expect(resolveAskExecMode("What is a monad?")).toBe("chat");
    expect(resolveAskExecMode("Explain closures in JavaScript")).toBe("chat");
  });

  it("routes a conversational question with a prohibition clause to chat", () => {
    // Release-blocking defect (2026-12-05): "Explain what a REST API is in
    // three sentences. Do not modify any files or execute commands." was
    // classified AGENT because "execute commands" matched detectExecRequest
    // and the prohibition clause tripped the conversational evidence screen.
    // The run entered project execution, attempted project.run twice without
    // a command argument, and never answered.
    expect(
      resolveAskExecMode(
        "Explain what a REST API is in three sentences. Do not modify any files or execute commands.",
      ),
    ).toBe("chat");
    expect(
      resolveAskExecMode("What is a REST API? Do not run any commands or modify files."),
    ).toBe("chat");
    // A prohibition that distributes over a list negates every member:
    // "run the tests" is still execution when NOT coordinated under a
    // negation.
    expect(resolveAskExecMode("Explain X, but run the tests.")).toBe("agent");
  });
});

describe("parseAskArgs", () => {
  it("extracts mode flags and --yes", () => {
    expect(parseAskArgs(["--code", "Write", "a", "calculator"])).toEqual({
      question: "Write a calculator", execMode: "code", yes: false,
      session: undefined, newSession: false, sessionsList: false, format: "text", conflict: false,
    });
    expect(parseAskArgs(["--agent", "--yes", "Create file x"])).toEqual({
      question: "Create file x", execMode: "agent", yes: true,
      session: undefined, newSession: false, sessionsList: false, format: "text", conflict: false,
    });
    expect(parseAskArgs(["--exec", "chat", "hi there"])).toEqual({
      question: "hi there", execMode: "chat", yes: false,
      session: undefined, newSession: false, sessionsList: false, format: "text", conflict: false,
    });
    expect(parseAskArgs(["just", "a", "question"])).toEqual({
      question: "just a question", execMode: undefined, yes: false,
      session: undefined, newSession: false, sessionsList: false, format: "text", conflict: false,
    });
  });

  it("extracts session flags", () => {
    expect(parseAskArgs(["--session", "daily", "--chat", "remember this"])).toEqual({
      question: "remember this", execMode: "chat", yes: false,
      session: "daily", newSession: false, sessionsList: false, format: "text", conflict: false,
    });
    expect(parseAskArgs(["--resume", "work", "--new", "fresh start"])).toEqual({
      question: "fresh start", execMode: undefined, yes: false,
      session: "work", newSession: true, sessionsList: false, format: "text", conflict: false,
    });
    expect(parseAskArgs(["--sessions"])).toEqual({
      question: "", execMode: undefined, yes: false,
      session: undefined, newSession: false, sessionsList: true, format: "text", conflict: false,
    });
  });

  it("extracts --prompt-file and keeps it out of the question", () => {
    expect(parseAskArgs(["--chat", "--prompt-file", "/tmp/p.txt"])).toEqual({
      question: "", execMode: "chat", yes: false,
      session: undefined, promptFile: "/tmp/p.txt",
      newSession: false, sessionsList: false, format: "text", conflict: false,
    });
    expect(parseAskArgs(["--prompt-file", "/tmp/p.txt", "--json"])).toEqual({
      question: "", execMode: undefined, yes: false,
      session: undefined, promptFile: "/tmp/p.txt",
      newSession: false, sessionsList: false, format: "json", conflict: false,
    });
  });
});

describe("exec-mode tool surface", () => {
  it("CHAT gets zero tools, a chat system prompt, and directAnswer", async () => {
    expect(await askCommand(["Hello,", "how", "are", "you?"], session)).toBe(0);
    const options = vi.mocked(runAgentLoop).mock.calls.at(-1)?.[1];
    expect(options?.tools.list()).toHaveLength(0);
    expect(options?.directAnswer).toBe(true);
    expect(options?.systemPrompt).toContain("CHAT mode");
  });

  it("CODE gets zero tools and a code system prompt", async () => {
    expect(await askCommand(["Write", "a", "Python", "calculator"], session)).toBe(0);
    const options = vi.mocked(runAgentLoop).mock.calls.at(-1)?.[1];
    expect(options?.tools.list()).toHaveLength(0);
    expect(options?.directAnswer).toBe(true);
    expect(options?.systemPrompt).toContain("CODE mode");
  });

  it("AGENT keeps the full tool surface and no directAnswer", async () => {
    // "project structure" stays on the model path — "project status"
    // is now a deterministic git-status direct op and never reaches
    // runAgentLoop.
    expect(await askCommand(["--agent", "Inspect", "the", "project", "structure"], session)).toBe(0);
    const options = vi.mocked(runAgentLoop).mock.calls.at(-1)?.[1];
    expect(options?.tools.list().length).toBeGreaterThan(0);
    expect(options?.tools.get("project.inspect_package")).toBeTruthy();
    expect(options?.directAnswer).toBeFalsy();
    expect(options?.systemPrompt).toBeUndefined();
  });

  it("explicit --chat overrides codegen classification", async () => {
    expect(await askCommand(["--chat", "Write", "a", "Python", "calculator"], session)).toBe(0);
    const options = vi.mocked(runAgentLoop).mock.calls.at(-1)?.[1];
    expect(options?.tools.list()).toHaveLength(0);
    expect(options?.systemPrompt).toContain("CHAT mode");
  });

  it("LITT_EXEC_MODE env selects the lane", async () => {
    vi.stubEnv("LITT_EXEC_MODE", "agent");
    expect(await askCommand(["Hello,", "how", "are", "you?"], session)).toBe(0);
    const options = vi.mocked(runAgentLoop).mock.calls.at(-1)?.[1];
    expect(options?.tools.list().length).toBeGreaterThan(0);
  });
});

describe("per-mode model selection", () => {
  it("LITT_MODEL_<MODE> overrides LITT_MODEL for that lane", async () => {
    vi.stubEnv("LITT_MODEL_CODE", "qwen3:4b");
    expect(await askCommand(["Write", "a", "Python", "calculator"], session)).toBe(0);
    const chat = fetchMock.mock.calls.find(([url]) => url.endsWith("/v1/chat/completions"));
    expect(JSON.parse(chat![1]!.body as string).model).toBe("qwen3:4b");
  });

  it("mode env does not leak into other lanes", async () => {
    vi.stubEnv("LITT_MODEL_CODE", "qwen3:4b");
    expect(await askCommand(["Hello,", "how", "are", "you?"], session)).toBe(0);
    const chat = fetchMock.mock.calls.find(([url]) => url.endsWith("/v1/chat/completions"));
    expect(JSON.parse(chat![1]!.body as string).model).toBe("qwen3:4b-instruct");
  });
});
