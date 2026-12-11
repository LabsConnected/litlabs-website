/**
 * LiTT CLI — deterministic lanes must not pay for a provider probe.
 *
 * Measured problem: every `litt ask` probed Ollama (/api/tags + /api/show)
 * before dispatch, even when the request was answered by a lane that never
 * touches a model — direct ops, the read lane, and the identity answer. On
 * Android that probe was the dominant cold-start cost (16.2s before the
 * parallel fix, 8.0s after); a deterministic command should spend NONE of it.
 *
 * These tests count real network probe attempts by stubbing fetch, so they
 * fail if the probe comes back:
 *   - /api/tags requests must be ZERO for direct ops, read lane, identity
 *   - and NON-ZERO for a model-backed request (the bypass must stay narrow)
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PROVIDERS } from "@litt/models";
import { askCommand } from "../commands/ask.js";
import { createRuntimeSession } from "../lib/runtime-session.js";
import { resetLocalLaneCache } from "../lib/local-lane.js";
import { runAgentLoop } from "@litt/agent-core";

let repoDir = "";
const seenPrompts: string[] = [];
let tagProbes = 0;

vi.mock("../lib/auth/auth-session.js", () => ({
  getAuthSession: () => ({ getAuthState: async () => ({ signedIn: false, email: null }) }),
}));
vi.mock("../lib/utils.js", async (original) => ({
  ...(await original<typeof import("../lib/utils.js")>()),
  detectProject: () => ({
    hasPackageJson: true,
    rootDir: repoDir,
    packageJson: { name: "ask-deterministic-no-probe", version: "9.9.9" },
  }),
}));
vi.mock("@litt/agent-core", async (original) => ({
  ...(await original<typeof import("@litt/agent-core")>()),
  runAgentLoop: vi.fn(async (prompt: string) => {
    seenPrompts.push(prompt);
    return {
      termination: "complete",
      rounds: 1,
      durationMs: 1,
      usage: { total_tokens: 1 },
      content: `done: ${prompt.slice(0, 30)}`,
      toolCalls: [],
    };
  }),
}));

let logSpy: ReturnType<typeof vi.spyOn>;

function git(...args: string[]): void {
  execFileSync("git", args, { cwd: repoDir, stdio: "ignore" });
}

beforeEach(() => {
  seenPrompts.length = 0;
  tagProbes = 0;
  repoDir = mkdtempSync(join(tmpdir(), "litt-ask-detprobe-"));
  writeFileSync(
    join(repoDir, "package.json"),
    JSON.stringify({ name: "ask-deterministic-no-probe", version: "9.9.9" }),
  );
  git("init", "-q");
  git("-c", "user.email=t@t.com", "-c", "user.name=t", "add", ".");
  git("-c", "user.email=t@t.com", "-c", "user.name=t", "commit", "-q", "-m", "init");

  for (const provider of PROVIDERS) {
    if (provider.envKey) vi.stubEnv(provider.envKey, "");
  }
  vi.stubEnv("LITT_CLERK_TOKEN", "");
  vi.stubEnv("LITT_MODEL", "qwen3:4b-instruct");
  vi.stubEnv("OPENROUTER_MODEL", "");
  vi.stubEnv("LITT_OLLAMA_URL", "http://127.0.0.1:11434");
  resetLocalLaneCache();
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.endsWith("/api/tags")) {
      tagProbes += 1;
      return Response.json({ models: [{ name: "qwen3:4b-instruct" }] });
    }
    if (url.endsWith("/api/show")) return Response.json({ capabilities: ["completion", "tools"] });
    return new Response("Unavailable", { status: 503 });
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetLocalLaneCache();
  rmSync(repoDir, { recursive: true, force: true });
});

describe("litt ask — zero provider probes for deterministic lanes", () => {
  it("direct op: fully-bound write answers with no probe and no model call", async () => {
    const session = createRuntimeSession({ cwd: repoDir, mode: "act" });
    const code = await askCommand(["--yes", "create notes.txt containing hi"], session);
    expect(code).toBe(0);
    expect(existsSync(join(repoDir, "notes.txt"))).toBe(true);
    expect(runAgentLoop).not.toHaveBeenCalled();
    expect(tagProbes).toBe(0);
  });

  it("read lane: a fully-covered read answers with no probe and no model call", async () => {
    const session = createRuntimeSession({ cwd: repoDir, mode: "act" });
    const code = await askCommand(["what is the name and version of this project?"], session);
    expect(code).toBe(0);
    expect(runAgentLoop).not.toHaveBeenCalled();
    expect(tagProbes).toBe(0);
    const printed = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(printed).toContain("9.9.9");
  });

  it("capability question: registry answer, no model, no provider probe", async () => {
    const session = createRuntimeSession({ cwd: repoDir, mode: "act" });
    const code = await askCommand(["what are your capabilities"], session);
    expect(code).toBe(0);
    expect(runAgentLoop).not.toHaveBeenCalled();
    expect(tagProbes).toBe(0);
    const printed = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(printed).toContain("registered tool");
    expect(printed).toContain("project.write_file");
    expect(printed).not.toContain("R1–R8");
  });

  it("control: a model-backed coding request still probes (the bypass stays narrow)", async () => {
    const session = createRuntimeSession({ cwd: repoDir, mode: "act" });
    const code = await askCommand(["--yes", "write a TypeScript function that adds two numbers"], session);
    expect(code).toBe(0);
    expect(runAgentLoop).toHaveBeenCalled();
    expect(tagProbes).toBeGreaterThan(0);
  });
});
