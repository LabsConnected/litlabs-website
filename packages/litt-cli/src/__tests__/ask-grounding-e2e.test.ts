/**
 * END-TO-END askCommand regressions for the consolidated Android candidate.
 *
 * These run the real askCommand pipeline (arg parsing, lane selection,
 * ExecutionGateway, tool registry, post-flight verification, structured
 * output) and mock ONLY the model loop — the isolated helper tests could
 * not prove that the grounding check is actually wired into a run, nor that
 * the arithmetic fast path wins before any model call.
 *
 * Covered:
 *   1. invented quote beside a real read  → answer replaced, run failed
 *   2. invented quote with NO read        → gated fallback read, replaced
 *   3. a truthful answer with no quotes   → unchanged, run complete
 *   4. named file that cannot be read     → honest failure, no invented text
 *   5. natural-language arithmetic        → 400 with no model call
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROVIDERS } from "@litt/models";
import { askCommand } from "../commands/ask.js";
import { resetLocalLaneCache } from "../lib/local-lane.js";

const APP_JS = "export const answer = 42;\n";
const NOTES_MD = "seed line: cedar-4417\n";

let repoDir = "";
let reply: { content: string; toolCalls: unknown[] };
let modelCalls = 0;

vi.mock("../lib/auth/auth-session.js", () => ({
  getAuthSession: () => ({ getAuthState: async () => ({ signedIn: false, email: null }) }),
}));

vi.mock("../lib/utils.js", async (original) => ({
  ...(await original<typeof import("../lib/utils.js")>()),
  detectProject: () => ({
    hasPackageJson: true,
    rootDir: repoDir,
    packageJson: { name: "ask-grounding-e2e" },
  }),
}));

vi.mock("@litt/agent-core", async (original) => ({
  ...(await original<typeof import("@litt/agent-core")>()),
  runAgentLoop: vi.fn(async () => {
    modelCalls += 1;
    return {
      termination: "complete",
      rounds: 1,
      durationMs: 1,
      usage: { total_tokens: 1 },
      content: reply.content,
      toolCalls: reply.toolCalls,
    };
  }),
}));

function readToolCall(rel: string, content: string): unknown {
  return {
    toolCallId: "tc_read_1",
    toolId: "project.read_file",
    toolName: "read",
    inputs: { path: rel },
    result: {
      status: "success",
      success: true,
      message: `Read ${rel}`,
      data: { content },
    },
    durationMs: 1,
  };
}

let stdout: string[] = [];

function lastResult(): { exitCode: number; termination: string; content: string } {
  const lines = stdout
    .join("")
    .split("\n")
    .filter((line) => line.trim().startsWith("{"));
  const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const result = parsed.filter((entry) => entry.type === "run.result").pop();
  if (!result) throw new Error(`no run.result in stdout: ${stdout.join("")}`);
  return {
    exitCode: Number(result.exitCode),
    termination: String(result.termination),
    content: String(result.content ?? ""),
  };
}

beforeEach(() => {
  modelCalls = 0;
  stdout = [];
  repoDir = mkdtempSync(join(tmpdir(), "litt-ask-grounding-"));
  writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "ask-grounding-e2e" }));
  writeFileSync(join(repoDir, "app.js"), APP_JS);
  writeFileSync(join(repoDir, "notes.md"), NOTES_MD);
  reply = { content: "", toolCalls: [] };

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
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (String(url).endsWith("/api/tags")) {
      return Response.json({ models: [{ name: "qwen3:4b-instruct" }] });
    }
    if (String(url).endsWith("/api/show")) {
      return Response.json({ capabilities: ["completion", "tools"] });
    }
    return new Response("Unavailable", { status: 503 });
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (repoDir) rmSync(repoDir, { recursive: true, force: true });
});

describe("askCommand — file-read grounding", () => {
  it("replaces an invented quote even when the read tool did run", async () => {
    reply = {
      content: "app.js contains:\n\n```\ninvented-0000\n```",
      toolCalls: [readToolCall("app.js", APP_JS)],
    };
    const code = await askCommand(["read app.js and explain the error", "--json"]);
    const result = lastResult();
    expect(code).toBe(1);
    expect(result.termination).toBe("failed");
    expect(result.content).not.toContain("invented-0000");
    expect(result.content).toContain("export const answer = 42;");
  });

  it("reads a named file through the gateway when the model never opened it", async () => {
    reply = {
      content: "notes.md says:\n\n```\nghost-value-77\n```",
      toolCalls: [],
    };
    const code = await askCommand(["read notes.md and explain what it means", "--json"]);
    const result = lastResult();
    expect(code).toBe(1);
    expect(result.content).not.toContain("ghost-value-77");
    expect(result.content).toContain("seed line: cedar-4417");
    // The gated fallback read produced the evidence — the broken answer was
    // rejected, so the model's content did not stand.
    expect(result.termination).toBe("failed");
  });

  it("keeps a truthful answer that quotes nothing", async () => {
    reply = { content: "app.js exports a constant used by the entry point.", toolCalls: [] };
    const code = await askCommand(["read app.js and explain what it means", "--json"]);
    const result = lastResult();
    expect(code).toBe(0);
    expect(result.termination).toBe("complete");
    expect(result.content).toBe(reply.content);
  });

  it("fails honestly for a named file the gateway cannot read", async () => {
    reply = { content: "missing.js says `hello`.", toolCalls: [] };
    const code = await askCommand(["read missing.js and explain what it means", "--json"]);
    const result = lastResult();
    expect(code).toBe(1);
    expect(result.termination).toBe("failed");
    expect(result.content).toContain("Nothing was reconstructed");
    expect(result.content).not.toContain("hello");
  });
});

describe("askCommand — natural-language arithmetic", () => {
  it("answers 25 multiplied by 16 as 400 with no model call", async () => {
    const code = await askCommand(["25 multiplied by 16", "--json"]);
    const result = lastResult();
    expect(code).toBe(0);
    expect(result.content).toBe("400");
    expect(modelCalls).toBe(0);
  });
});
