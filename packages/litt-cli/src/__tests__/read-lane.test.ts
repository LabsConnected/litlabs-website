/**
 * Tests for the READ lane — bounded read-only project inspection.
 *
 * Tests:
 *   - matchReadTools maps queries to correct canonical tool calls
 *   - executeReadTools runs tools in parallel and preserves order
 *   - formatReadResultsForSynthesis produces evidence-only prompts
 *   - Compound queries trigger synthesis
 *   - Single bounded queries may skip synthesis
 */

import { describe, it, expect } from "vitest";
import {
  matchReadTools,
  executeReadTools,
  formatReadResultsForSynthesis,
  formatDeterministicReadAnswer,
  readCompletionActivityType,
  type ReadToolResult,
} from "../lib/read-lane.js";
import type { ToolResult } from "@litt/agent-core";

const ok = (message: string, data: Record<string, unknown> = {}): ToolResult => ({
  status: "success",
  success: true,
  message,
  data,
});

const fail = (message: string): ToolResult => ({
  status: "failed",
  success: false,
  message,
  data: {},
});

describe("matchReadTools", () => {
  it("maps 'what framework is this' to project.profile", () => {
    const m = matchReadTools("what framework is this");
    expect(m).not.toBeNull();
    expect(m!.calls).toHaveLength(1);
    expect(m!.calls[0].toolId).toBe("project.profile");
  });

  it("maps 'what package manager is this' to project.profile", () => {
    const m = matchReadTools("what package manager is this");
    expect(m).not.toBeNull();
    expect(m!.calls[0].toolId).toBe("project.profile");
  });

  it("maps 'what is the name and version of this project' to one project.profile", () => {
    // Measured live: this exact question ran project.profile successfully
    // (repro@1.0.0), then the model repeated the call until the run was
    // reported failed. A single bounded metadata read has a
    // deterministic formatter, so it must not need synthesis.
    const m = matchReadTools("What is the name and version of this project?");
    expect(m).not.toBeNull();
    expect(m!.calls).toHaveLength(1);
    expect(m!.calls[0].toolId).toBe("project.profile");
    expect(m!.needsSynthesis).toBe(false);
  });

  it("maps 'what files changed' to project.status", () => {
    const m = matchReadTools("what files changed");
    expect(m).not.toBeNull();
    expect(m!.calls[0].toolId).toBe("project.status");
  });

  it("maps 'show recent commits' to project.log", () => {
    const m = matchReadTools("show recent commits");
    expect(m).not.toBeNull();
    expect(m!.calls[0].toolId).toBe("project.log");
  });

  it("maps 'what branch am i on' to project.branch", () => {
    const m = matchReadTools("what branch am i on");
    expect(m).not.toBeNull();
    expect(m!.calls[0].toolId).toBe("project.branch");
  });

  it("maps compound 'tell me the framework and branch' to both tools", () => {
    const m = matchReadTools("tell me the framework and branch");
    expect(m).not.toBeNull();
    expect(m!.calls).toHaveLength(2);
    const toolIds = m!.calls.map((c) => c.toolId).sort();
    expect(toolIds).toEqual(["project.branch", "project.profile"]);
    // Both tools render their own evidence, so a compound query no longer
    // pays a model round-trip to restate two results the runtime can print
    // (a large share of the 32–75s simple-request latency).
    expect(m!.needsSynthesis).toBe(false);
  });

  it("maps 'what framework and branch is this' to both tools", () => {
    const m = matchReadTools("what framework and branch is this");
    expect(m).not.toBeNull();
    expect(m!.calls).toHaveLength(2);
    expect(m!.needsSynthesis).toBe(false);
  });

  it("returns null for unmatched queries", () => {
    expect(matchReadTools("whats up")).toBeNull();
    expect(matchReadTools("fix the bug")).toBeNull();
    expect(matchReadTools("hello")).toBeNull();
  });

  it("single project.profile query does not need synthesis (deterministic answer)", () => {
    const m = matchReadTools("what framework is this");
    expect(m!.needsSynthesis).toBe(false);
  });

  it("single branch query does not need synthesis", () => {
    const m = matchReadTools("what branch am i on");
    expect(m!.needsSynthesis).toBe(false);
  });

  it("single status query does not need synthesis", () => {
    const m = matchReadTools("what files changed");
    expect(m!.needsSynthesis).toBe(false);
  });
});

describe("executeReadTools", () => {
  it("executes tools and returns results in order", async () => {
    const calls = [
      { toolId: "project.branch", args: {}, label: "Get branch" },
      { toolId: "project.inspect_package", args: {}, label: "Inspect package" },
    ];
    const execute = async (toolId: string) =>
      ok(`${toolId} result`, { toolId });
    const results = await executeReadTools(calls, execute);
    expect(results).toHaveLength(2);
    expect(results[0].toolId).toBe("project.branch");
    expect(results[1].toolId).toBe("project.inspect_package");
    expect(results[0].result.success).toBe(true);
    expect(results[1].result.success).toBe(true);
  });

  it("preserves order even with different execution times", async () => {
    const calls = [
      { toolId: "slow", args: {}, label: "Slow tool" },
      { toolId: "fast", args: {}, label: "Fast tool" },
    ];
    const execute = async (toolId: string) => {
      if (toolId === "slow") {
        await new Promise((r) => setTimeout(r, 50));
      }
      return ok(`${toolId} done`);
    };
    const results = await executeReadTools(calls, execute);
    expect(results[0].toolId).toBe("slow");
    expect(results[1].toolId).toBe("fast");
  });

  it("handles mixed success/failure", async () => {
    const calls = [
      { toolId: "good", args: {}, label: "Good" },
      { toolId: "bad", args: {}, label: "Bad" },
    ];
    const execute = async (toolId: string) =>
      toolId === "good" ? ok("worked") : fail("broke");
    const results = await executeReadTools(calls, execute);
    expect(results[0].result.success).toBe(true);
    expect(results[1].result.success).toBe(false);
  });

  it("records timing for each tool", async () => {
    const calls = [{ toolId: "timed", args: {}, label: "Timed" }];
    const execute = async () => {
      await new Promise((r) => setTimeout(r, 20));
      return ok("done");
    };
    const results = await executeReadTools(calls, execute);
    expect(results[0].ms).toBeGreaterThanOrEqual(15);
  });
});

describe("formatReadResultsForSynthesis", () => {
  it("includes original query in synthesis prompt", () => {
    const results = [
      {
        toolId: "project.inspect_package",
        label: "Inspect package",
        result: ok("next.js", { framework: "Next.js" }),
        ms: 10,
      },
    ];
    const prompt = formatReadResultsForSynthesis("what framework is this", results);
    expect(prompt).toContain("what framework is this");
    expect(prompt).toContain("project.inspect_package");
    expect(prompt).toContain("Next.js");
  });

  it("instructs model to use only evidence", () => {
    const results = [
      {
        toolId: "project.branch",
        label: "Get branch",
        result: ok("main", { branch: "main" }),
        ms: 5,
      },
    ];
    const prompt = formatReadResultsForSynthesis("what branch", results);
    expect(prompt).toContain("do not fabricate");
  });

  it("includes multiple tool results for compound queries", () => {
    const results = [
      {
        toolId: "project.inspect_package",
        label: "Inspect package",
        result: ok("next.js", { framework: "Next.js" }),
        ms: 10,
      },
      {
        toolId: "project.branch",
        label: "Get branch",
        result: ok("main", { branch: "main" }),
        ms: 5,
      },
    ];
    const prompt = formatReadResultsForSynthesis("framework and branch", results);
    expect(prompt).toContain("project.inspect_package");
    expect(prompt).toContain("project.branch");
  });
});

describe("formatDeterministicReadAnswer", () => {
  const result = (toolId: string, data: Record<string, unknown>): ReadToolResult => ({
    toolId,
    label: toolId,
    ms: 1,
    result: ok("ok", data),
  });

  it("answers a single project.profile result without a model call", () => {
    const answer = formatDeterministicReadAnswer([
      result("project.profile", {
        root: "/repo",
        dirName: "litlabs-website",
        hasPackageJson: true,
        packageName: "@litlabs1/litt-cli",
        version: "1.0.0",
        framework: "Next.js",
        packageManager: "pnpm",
        hasTsConfig: true,
        isMonorepo: true,
        scripts: ["build", "dev", "test"],
        dependencies: ["next", "react", "zod"],
        dependencyCount: 3,
        workspacePackages: ["@litlabs1/litt-cli", "@litlabs1/models"],
      }),
    ]);
    expect(answer).not.toBeNull();
    expect(answer).toContain("@litlabs1/litt-cli@1.0.0");
    expect(answer).toContain("Next.js");
    expect(answer).toContain("pnpm");
    expect(answer).toContain("TypeScript");
    expect(answer).toContain("monorepo");
    expect(answer).toContain("scripts:");
    expect(answer).toContain("3 dependencies");
  });

  it("reports honestly when no package.json exists", () => {
    const answer = formatDeterministicReadAnswer([
      result("project.profile", {
        dirName: "plain-dir",
        hasPackageJson: false,
        packageName: null,
        version: null,
        framework: null,
        packageManager: null,
        hasTsConfig: false,
        isMonorepo: false,
        scripts: [],
        dependencies: [],
        dependencyCount: 0,
        workspacePackages: [],
      }),
    ]);
    expect(answer).toContain("No package.json");
    expect(answer).toContain("plain-dir");
  });

  it("answers project.branch deterministically", () => {
    expect(formatDeterministicReadAnswer([result("project.branch", { branch: "main" })]))
      .toBe("Current branch: `main`.");
    expect(formatDeterministicReadAnswer([result("project.branch", { branch: null })]))
      .toContain("detached");
  });

  it("answers project.log deterministically", () => {
    const answer = formatDeterministicReadAnswer([
      result("project.log", { commits: ["abc123 fix", "def456 feat"], raw: "" }),
    ]);
    expect(answer).toContain("Recent commits (2)");
    expect(answer).toContain("- abc123 fix");
  });

  it("returns null for compound results (synthesis still required)", () => {
    expect(formatDeterministicReadAnswer([
      result("project.profile", { hasPackageJson: true }),
      result("project.branch", { branch: "main" }),
    ])).toBeNull();
  });
});

// ─── READ completion activity type — the checkmark-vs-neutral bug ───
// Regression for: READ completion was logged as `type: "info"`, which
// the activity renderer treats as a neutral status line rather than the
// completed/checkmark presentation CHAT/MISSION completions already get
// via `type: "agent.complete"`. This proves the SEMANTIC classification
// controller.ts now uses, not a rendered glyph character (the glyph
// mapping for "agent.complete" is already covered by the existing
// semanticOf/SEMANTIC_GLYPH tests in terminal-ux.test.ts).
describe("readCompletionActivityType", () => {
  const succeeded = (toolId: string): ReadToolResult => ({
    toolId, label: toolId, ms: 1, result: ok("done", {}),
  });
  const failed = (toolId: string): ReadToolResult => ({
    toolId, label: toolId, ms: 1,
    result: { status: "failed", success: false, message: "boom", data: {} },
  });

  it("is 'agent.complete' (not 'info') when every read tool succeeds", () => {
    expect(readCompletionActivityType([succeeded("project.status"), succeeded("project.log")]))
      .toBe("agent.complete");
  });

  it("is 'agent.stopped' — not a false 'agent.complete' — when a read tool fails", () => {
    expect(readCompletionActivityType([succeeded("project.status"), failed("project.log")]))
      .toBe("agent.stopped");
  });

  it("is 'agent.stopped' when all read tools fail", () => {
    expect(readCompletionActivityType([failed("project.status")])).toBe("agent.stopped");
  });
});

describe("package identity phrasings", () => {
  it("answers 'what package is this' from the package read, not the model", () => {
    const match = matchReadTools("what package is this");
    expect(match).not.toBeNull();
    expect(match?.calls.map((c) => c.toolId)).toContain("project.profile");
    expect(match?.needsSynthesis).toBe(false);
  });

  it("still answers the longer metadata form deterministically", () => {
    const match = matchReadTools("what is the name and version of this package");
    expect(match?.needsSynthesis).toBe(false);
  });
});
