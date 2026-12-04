/**
 * Item 3 of the 2026-11-29 CLI-unification handoff: "Add plain-language
 * live steps and terminal failure receipts including `files changed:
 * none` when appropriate."
 *
 * Drives the REAL askCommand wiring (same production path as
 * ask-tool-result-reporting.test.ts) against an isolated temp git repo
 * so the mission-delta baseline/current comparison is deterministic —
 * no reliance on this package's own working tree being clean at test
 * time.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PROVIDERS } from "@litt/models";
import { askCommand } from "../commands/ask.js";
import { createRuntimeSession } from "../lib/runtime-session.js";
import { resetLocalLaneCache } from "../lib/local-lane.js";

let repoDir = "";
/** Set from inside the mocked runAgentLoop to simulate a write mid-run. */
let fileToWriteDuringRun: string | null = null;

vi.mock("../lib/auth/auth-session.js", () => ({
  getAuthSession: () => ({ getAuthState: async () => ({ signedIn: false, email: null }) }),
}));
vi.mock("../lib/utils.js", async (original) => ({
  ...(await original<typeof import("../lib/utils.js")>()),
  detectProject: () => ({
    hasPackageJson: true,
    rootDir: repoDir,
    packageJson: { name: "ask-files-changed-test" },
  }),
}));
vi.mock("@litt/agent-core", async (original) => ({
  ...(await original<typeof import("@litt/agent-core")>()),
  runAgentLoop: vi.fn(async () => {
    if (fileToWriteDuringRun) {
      writeFileSync(join(repoDir, fileToWriteDuringRun), "written by the simulated agent loop\n");
    }
    return { termination: "complete", rounds: 1, toolCalls: [], durationMs: 1 };
  }),
}));

let logSpy: ReturnType<typeof vi.spyOn>;
let stdoutSpy: ReturnType<typeof vi.spyOn>;

function loggedLines(): string {
  return logSpy.mock.calls.map((call) => String(call[0])).join("\n");
}

function git(...args: string[]): void {
  execFileSync("git", args, { cwd: repoDir, stdio: "ignore" });
}

beforeEach(() => {
  fileToWriteDuringRun = null;
  repoDir = mkdtempSync(join(tmpdir(), "litt-ask-files-changed-"));
  writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "ask-files-changed-test" }));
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
  stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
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

describe("litt ask — files-changed terminal receipt", () => {
  it("says \"Files changed: none\" when the agent made no changes", async () => {
    const session = createRuntimeSession({ cwd: repoDir, mode: "act" });
    expect(await askCommand(["explain the project structure"], session)).toBe(0);
    expect(loggedLines()).toContain("Files changed: none");
  });

  it("reports the actual changed file when the agent wrote one", async () => {
    fileToWriteDuringRun = "notes.txt";
    const session = createRuntimeSession({ cwd: repoDir, mode: "act" });
    expect(await askCommand(["explain the project structure"], session)).toBe(0);
    expect(loggedLines()).toContain("Files changed: 1 (notes.txt)");
    expect(loggedLines()).not.toContain("Files changed: none");
  });

  it("reports a created file when the project is not a Git repository", async () => {
    rmSync(join(repoDir, ".git"), { recursive: true, force: true });
    fileToWriteDuringRun = "notes.txt";

    const session = createRuntimeSession({ cwd: repoDir, mode: "act" });
    expect(await askCommand(["explain the project structure"], session)).toBe(0);

    expect(loggedLines()).toContain("Files changed: 1 (notes.txt)");
    expect(loggedLines()).not.toContain("Files changed: none");
  });

  it("never attributes a pre-existing dirty file to this ask", async () => {
    // Dirty the repo BEFORE the ask runs — pre-existing, not caused by it.
    writeFileSync(join(repoDir, "already-dirty.txt"), "dirty before the ask ever ran\n");
    const session = createRuntimeSession({ cwd: repoDir, mode: "act" });
    expect(await askCommand(["explain the project structure"], session)).toBe(0);
    expect(loggedLines()).toContain("Files changed: none");
  });

  it("includes filesChanged in the structured (--json) result", async () => {
    fileToWriteDuringRun = "notes.txt";
    const session = createRuntimeSession({ cwd: repoDir, mode: "act" });
    expect(await askCommand(["--json", "explain the project structure"], session)).toBe(0);
    const payload = JSON.parse(stdoutSpy.mock.calls.map((c) => String(c[0])).join(""));
    expect(payload.filesChanged).toEqual(["notes.txt"]);
  });

  it("includes non-Git file changes in the structured (--json) result", async () => {
    rmSync(join(repoDir, ".git"), { recursive: true, force: true });
    fileToWriteDuringRun = "notes.txt";

    const session = createRuntimeSession({ cwd: repoDir, mode: "act" });
    expect(await askCommand(["--json", "explain the project structure"], session)).toBe(0);

    const payload = JSON.parse(stdoutSpy.mock.calls.map((c) => String(c[0])).join(""));
    expect(payload.filesChanged).toEqual(["notes.txt"]);
  });
});
