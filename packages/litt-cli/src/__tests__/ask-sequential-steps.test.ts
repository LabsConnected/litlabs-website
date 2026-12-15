/**
 * Deterministic sequential decomposition in `litt ask`: a compound
 * "create X, then run Y, then report Z" prompt must run each clause
 * through the agent loop as its own gated step, with prior-step
 * evidence injected into later step prompts. Single-step prompts must
 * keep the single-loop path.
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

vi.mock("../lib/auth/auth-session.js", () => ({
  getAuthSession: () => ({ getAuthState: async () => ({ signedIn: false, email: null }) }),
}));
vi.mock("../lib/utils.js", async (original) => ({
  ...(await original<typeof import("../lib/utils.js")>()),
  detectProject: () => ({
    hasPackageJson: true,
    rootDir: repoDir,
    packageJson: { name: "ask-sequential-test" },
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
      toolCalls: [{
        toolCallId: "tc1",
        toolId: "project.write_file",
        toolName: "write",
        inputs: {},
        result: { status: "success", success: true, message: "Wrote 2 bytes", data: {} },
        durationMs: 1,
      }],
    };
  }),
}));

let logSpy: ReturnType<typeof vi.spyOn>;

function git(...args: string[]): void {
  execFileSync("git", args, { cwd: repoDir, stdio: "ignore" });
}

beforeEach(() => {
  seenPrompts.length = 0;
  repoDir = mkdtempSync(join(tmpdir(), "litt-ask-seq-"));
  writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "ask-sequential-test" }));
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
    if (url.endsWith("/api/tags")) return Response.json({ models: [{ name: "qwen3:4b-instruct" }] });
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

describe("litt ask — sequential decomposition", () => {
  it("runs each clause of a compound request as its own gated step", async () => {
    const session = createRuntimeSession({ cwd: repoDir, mode: "act" });
    // "analyze the findings" is not a direct-op — the request falls through
    // to the model-sequential path, which is what this suite covers.
    const code = await askCommand(
      ["--yes", "create a file called a.txt then analyze the findings then tell me what it printed"],
      session,
    );
    expect(code).toBe(0);
    // The fully-specified write step runs deterministically through the
    // gateway (no model call), and the trailing report is answered from the
    // real captured output; only the analysis step needs the loop.
    expect(existsSync(join(repoDir, "a.txt"))).toBe(true);
    expect(runAgentLoop).toHaveBeenCalledTimes(1);
    expect(seenPrompts[0]).toMatch(/^analyze the findings/);
  });

  it("surfaces the real file contents for a direct read", async () => {
    // Live Android qualification P0: the run reported "43 chars from
    // fixture.txt" but never printed the content, so the requested
    // "seed line" was absent from the answer. The deterministic read must
    // surface the bytes it actually read, with no model call.
    writeFileSync(join(repoDir, "fixture.txt"), "first line\nseed line: cedar-4417\nlast line\n");
    const session = createRuntimeSession({ cwd: repoDir, mode: "act" });
    const code = await askCommand(["read fixture.txt and tell me what the seed line is"], session);
    expect(code).toBe(0);
    expect(runAgentLoop).not.toHaveBeenCalled();
    const printed = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(printed).toContain("seed line: cedar-4417");
  });

  it("injects prior-step tool evidence into later step prompts", async () => {
    const session = createRuntimeSession({ cwd: repoDir, mode: "act" });
    await askCommand(["--yes", "create a.txt then analyze the findings"], session);
    // Step 1 is a direct op, so the first MODEL prompt is step 2 — it must
    // still receive the real tool evidence from the deterministic step.
    expect(seenPrompts[0]).toContain("Completed earlier steps:");
    expect(seenPrompts[0]).toContain("project.write_file");
  });

  it("runs the file a previous step wrote when the next step says 'then run it'", async () => {
    // Step 1 stays on the model path (descriptive content), but the
    // pronoun step must NOT: it resolves to the written file and runs
    // `node calc.js` deterministically through the gateway — no second
    // model call, no literal "it" command.
    vi.mocked(runAgentLoop).mockImplementationOnce(async (prompt: string) => {
      writeFileSync(join(repoDir, "calc.js"), "console.log(6 * 7)");
      return {
        termination: "complete", rounds: 1, durationMs: 1,
        usage: { total_tokens: 1 }, content: "wrote calc.js",
        toolCalls: [{
          toolCallId: "tc1", toolId: "project.write_file", toolName: "write",
          inputs: { path: "calc.js", content: "console.log(6 * 7)" },
          result: { status: "success", success: true, message: "Wrote 18 bytes", data: {} },
          durationMs: 1,
        }],
      };
    });
    const session = createRuntimeSession({ cwd: repoDir, mode: "act" });
    const code = await askCommand(["--yes", "create calc.js that prints forty-two then run it"], session);
    expect(code).toBe(0);
    expect(runAgentLoop).toHaveBeenCalledTimes(1);
    const printed = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(printed).toContain("42");
  });

  it("fails honestly when 'then run it' has no written file to run", async () => {
    vi.mocked(runAgentLoop).mockImplementation(async (prompt: string) => ({
      termination: "complete", rounds: 1, durationMs: 1,
      usage: { total_tokens: 1 }, content: "analyzed", toolCalls: [],
    }));
    const session = createRuntimeSession({ cwd: repoDir, mode: "act" });
    const code = await askCommand(["--yes", "analyze the findings then run it"], session);
    expect(code).not.toBe(0);
    // The pronoun step never reaches the model — it reports the missing
    // target directly instead of executing a literal "it".
    expect(runAgentLoop).toHaveBeenCalledTimes(1);
    const printed = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(printed).toContain("did not create or edit a file");
  });

  it("keeps the single-loop path for non-compound prompts", async () => {
    const session = createRuntimeSession({ cwd: repoDir, mode: "act" });
    await askCommand(["--yes", "explain how the build pipeline works"], session);
    expect(runAgentLoop).toHaveBeenCalledTimes(1);
    expect(seenPrompts[0]).toBe("explain how the build pipeline works");
  });

  it("stops at the first unverified step and reports progress honestly", async () => {
    // Step 1 (direct op) succeeds, so the FIRST model call is step 2 — it
    // must fail and stop the sequence there.
    vi.mocked(runAgentLoop).mockImplementation(async () => ({
      termination: "max_rounds", rounds: 12, durationMs: 1,
      usage: { total_tokens: 1 }, content: "step2 stuck", toolCalls: [],
    }));
    const session = createRuntimeSession({ cwd: repoDir, mode: "act" });
    const code = await askCommand(
      ["--yes", "create a.txt then analyze the findings then tell me what it printed"],
      session,
    );
    expect(code).not.toBe(0);
    // Step 1 ran deterministically (no model call); step 3 must never run
    // once step 2 fails verification.
    expect(runAgentLoop).toHaveBeenCalledTimes(1);
    const printed = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(printed).toContain("Completed 1 of 3 steps");
  });
});
