/**
 * Regression test for POCKETOS defect #001: `litt ask` must resolve the
 * project workspace from --cwd/LITT_CWD/process.cwd, not from the
 * directory the CLI binary happens to live in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PROVIDERS } from "@litt/models";
import { askCommand } from "../commands/ask.js";
import { createRuntimeSession } from "../lib/runtime-session.js";
import { resetLocalLaneCache } from "../lib/local-lane.js";

let capturedOptions: Record<string, unknown> | null = null;
let detectProjectCalls: string[] = [];

vi.mock("../lib/auth/auth-session.js", () => ({
  getAuthSession: () => ({ getAuthState: async () => ({ signedIn: false, email: null }) }),
}));
vi.mock("../lib/utils.js", async (original) => ({
  ...(await original<typeof import("../lib/utils.js")>()),
  detectProject: (startDir?: string) => {
    detectProjectCalls.push(startDir ?? "");
    return {
      hasPackageJson: true,
      rootDir: startDir ?? process.cwd(),
      packageJson: { name: "workspace-resolution-test" },
      gitBranch: "main",
      isSelfInstall: false,
    };
  },
}));
vi.mock("@litt/agent-core", async (original) => ({
  ...(await original<typeof import("@litt/agent-core")>()),
  runAgentLoop: vi.fn(async (_question: string, options: Record<string, unknown>) => {
    capturedOptions = options;
    return { termination: "complete", rounds: 0, toolCalls: [], durationMs: 1 };
  }),
}));

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  capturedOptions = null;
  detectProjectCalls = [];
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
  fetchMock = vi.fn(async (url: string) => {
    if (url.endsWith("/api/tags")) {
      return Response.json({ models: [{ name: "qwen3:4b-instruct" }] });
    }
    if (url.endsWith("/api/show")) {
      return Response.json({ capabilities: ["completion", "tools"] });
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

describe("askCommand workspace resolution", () => {
  it("uses LITT_CWD for project detection and agent cwd, not process.cwd", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "litt-ask-ws-"));
    fs.writeFileSync(path.join(workspace, "package.json"), JSON.stringify({ name: "workspace-resolution-test" }));
    const previous = process.env.LITT_CWD;
    process.env.LITT_CWD = workspace;
    try {
      const session = createRuntimeSession({ cwd: process.cwd(), mode: "act" });
      expect(await askCommand(["Inspect the current workspace"], session)).toBe(0);
      expect(capturedOptions).not.toBeNull();
      expect(detectProjectCalls[0]).toBe(workspace);
      expect(capturedOptions!.cwd).toBe(workspace);
      expect((capturedOptions!.projectContext as { root?: string }).root).toBe(workspace);
    } finally {
      if (previous === undefined) delete process.env.LITT_CWD;
      else process.env.LITT_CWD = previous;
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("rebinds an injected session rooted elsewhere so writes land in the resolved workspace", async () => {
    // index.ts resolves session commands through resolveActiveProject(),
    // which falls back to the most recent project when cwd has no
    // package.json. askCommand's standalone-workspace policy says the
    // caller's cwd IS the workspace — reusing that session wrote files
    // into the unrelated recent project (observed on Android Termux:
    // calc.js landed in ~/litt-canonical while the task ran in ~/litt-qual).
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "litt-ask-ws-"));
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "litt-ask-elsewhere-"));
    fs.writeFileSync(path.join(workspace, "package.json"), JSON.stringify({ name: "workspace-resolution-test" }));
    const targetName = `probe-${Date.now()}.txt`;
    const previous = process.env.LITT_CWD;
    process.env.LITT_CWD = workspace;
    try {
      const session = createRuntimeSession({ cwd: elsewhere, mode: "act" });
      const code = await askCommand(["--yes", `create ${targetName} containing hello`], session);
      expect(code).toBe(0);
      expect(fs.existsSync(path.join(workspace, targetName))).toBe(true);
      expect(fs.existsSync(path.join(elsewhere, targetName))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.LITT_CWD;
      else process.env.LITT_CWD = previous;
      fs.rmSync(workspace, { recursive: true, force: true });
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("executes fully deterministic local work without a reachable model or a write in the recent workspace", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "litt-ask-direct-ws-"));
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "litt-ask-direct-elsewhere-"));
    vi.stubEnv("LITT_CWD", workspace);
    vi.stubEnv("LITT_TARGET_OVERRIDE", "local");
    vi.stubEnv("OLLAMA_ROUTE_STRICT", "");
    fetchMock.mockRejectedValue(new Error("no model service in this fixture"));
    try {
      const session = createRuntimeSession({ cwd: elsewhere, mode: "act" });
      const targetName = "deterministic-probe.js";
      const code = await askCommand(["--yes", "create deterministic-probe.js containing " +
        "\x60console.log(42)\x60 then run it"], session);

      expect(code).toBe(0);
      expect(fs.readFileSync(path.join(workspace, targetName), "utf8").trim()).toBe("console.log(42)");
      expect(fs.existsSync(path.join(elsewhere, targetName))).toBe(false);
      expect(console.log).toHaveBeenCalledWith("42");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(capturedOptions).toBeNull();
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("preserves the execution gateway's PLAN-mode write denial without a model", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "litt-ask-direct-plan-"));
    vi.stubEnv("LITT_CWD", workspace);
    vi.stubEnv("LITT_TARGET_OVERRIDE", "local");
    vi.stubEnv("OLLAMA_ROUTE_STRICT", "");
    fetchMock.mockRejectedValue(new Error("no model service in this fixture"));
    try {
      const session = createRuntimeSession({ cwd: workspace, mode: "plan" });
      expect(await askCommand(["--yes", "create blocked.txt containing hello"], session)).toBe(1);
      expect(fs.existsSync(path.join(workspace, "blocked.txt"))).toBe(false);
      expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/project\.write_file:.*plan/i));
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
