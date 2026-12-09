/**
 * P0 — the exact read-only inspection prompt, end to end through `litt ask`.
 *
 * Reported failure (installed runtime 3438ea3cb, Android): "Read package.json
 * using your file tools. Identify the project name and available build
 * scripts. Do not modify anything." failed after 16 rounds / 10 tool calls
 * with "Request NOT satisfied: package.json is unchanged".
 *
 * Required behaviour, asserted here on the exact prompt:
 *   - accurate answer: project name and the available scripts
 *   - successful termination (exit 0, termination complete)
 *   - ZERO mutations (package.json byte-identical, no new files)
 *   - bounded tool calls (one read, no model round-trips)
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PROVIDERS } from "@litt/models";
import { askCommand } from "../commands/ask.js";
import { createRuntimeSession } from "../lib/runtime-session.js";
import { resetLocalLaneCache } from "../lib/local-lane.js";
import { runAgentLoop } from "@litt/agent-core";

const P0_PROMPT =
  "Read package.json using your file tools. Identify the project name and available build scripts. Do not modify anything.";

const PACKAGE_JSON = JSON.stringify(
  {
    name: "p0-probe-app",
    version: "2.4.1",
    scripts: { build: "tsc -p tsconfig.json", test: "vitest run", lint: "eslint ." },
  },
  null,
  2,
);

let repoDir = "";
let logSpy: ReturnType<typeof vi.spyOn>;

vi.mock("../lib/auth/auth-session.js", () => ({
  getAuthSession: () => ({ getAuthState: async () => ({ signedIn: false, email: null }) }),
}));
vi.mock("../lib/utils.js", async (original) => ({
  ...(await original<typeof import("../lib/utils.js")>()),
  detectProject: () => ({
    hasPackageJson: true,
    rootDir: repoDir,
    packageJson: { name: "p0-probe-app", version: "2.4.1" },
  }),
}));
vi.mock("@litt/agent-core", async (original) => ({
  ...(await original<typeof import("@litt/agent-core")>()),
  runAgentLoop: vi.fn(async () => ({
    termination: "complete",
    rounds: 1,
    durationMs: 1,
    usage: { total_tokens: 1 },
    content: "model lane was used",
    toolCalls: [],
  })),
}));

beforeEach(() => {
  repoDir = mkdtempSync(join(tmpdir(), "litt-p0-readonly-"));
  writeFileSync(join(repoDir, "package.json"), PACKAGE_JSON);
  execFileSync("git", ["init", "-q"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["-c", "user.email=t@t.com", "-c", "user.name=t", "add", "."], {
    cwd: repoDir,
    stdio: "ignore",
  });
  execFileSync("git", ["-c", "user.email=t@t.com", "-c", "user.name=t", "commit", "-q", "-m", "init"], {
    cwd: repoDir,
    stdio: "ignore",
  });

  for (const provider of PROVIDERS) {
    if (provider.envKey) vi.stubEnv(provider.envKey, "");
  }
  vi.stubEnv("LITT_CLERK_TOKEN", "");
  vi.stubEnv("LITT_MODEL", "litt-coder:16k");
  vi.stubEnv("LITT_OLLAMA_URL", "http://127.0.0.1:11434");
  resetLocalLaneCache();
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  // No daemon: if the run tried to probe or call a model it would fail here.
  vi.stubGlobal("fetch", vi.fn(async () => {
    throw new TypeError("fetch failed");
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetLocalLaneCache();
  rmSync(repoDir, { recursive: true, force: true });
});

describe("P0: read-only package inspection (exact prompt)", () => {
  it("answers accurately without a model, exits 0, mutates nothing, stays bounded", async () => {
    const before = readFileSync(join(repoDir, "package.json"), "utf8");
    const gitStatus = () =>
      execFileSync("git", ["status", "--porcelain"], { cwd: repoDir, encoding: "utf8" }).trim();
    expect(gitStatus()).toBe("");

    const session = createRuntimeSession({ cwd: repoDir, mode: "act" });
    const code = await askCommand([P0_PROMPT], session);

    // 1. successful termination
    expect(code).toBe(0);

    // 2. accurate answer — the real name and the real scripts
    const printed = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(printed).toContain("p0-probe-app");
    expect(printed).toContain("2.4.1");
    for (const script of ["build", "lint", "test"]) expect(printed).toContain(script);

    // 3. zero mutations
    expect(readFileSync(join(repoDir, "package.json"), "utf8")).toBe(before);
    // Zero tracked mutations: no modified, staged or new project files.
    // (`.litt/` is the run's own state directory, created by the session.)
    expect(gitStatus()).toBe("");

    // 4. bounded: one deterministic read, no model round-trips
    expect(runAgentLoop).not.toHaveBeenCalled();
  });

  it("does not demand a mutation for a negated instruction", async () => {
    // The negation was previously read as "modify package.json", so the
    // post-flight check failed a run that had obeyed it.
    const session = createRuntimeSession({ cwd: repoDir, mode: "act" });
    const code = await askCommand([P0_PROMPT], session);
    expect(code).toBe(0);
  });
});
