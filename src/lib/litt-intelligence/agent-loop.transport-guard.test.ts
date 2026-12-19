import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Transport guard for the V1 pre-LLM auto-inspection (Larry's live
 * failure, 2026-12-18 23:08 ET).
 *
 * "I'll see what all you can do" trips the engineering keyword
 * "see what", so the inspection tried to run four workspace tools.
 * The messages route passed NO transport, every tool failed closed
 * with "This tool requires an active project workspace", and those
 * four guaranteed failures were recorded as the run's work log:
 * "0 of 4 steps complete — failed". The inspection is an enrichment,
 * never a job — without a transport it must not run at all, and with
 * a transport it must run against that transport.
 */

const registry = vi.hoisted(() => ({
  execute: vi.fn(),
}));

vi.mock("./tool-registry", () => ({
  toolRegistry: registry,
  isWorkspaceTool: () => true,
}));

import { runAgentLoop, messageNeedsAutoInspection } from "./agent-loop";

const WORKSPACE_ERROR = "This tool requires an active project workspace";

function okResult(toolId: string) {
  switch (toolId) {
    case "project.scan":
      return {
        summary: {
          languages: ["TypeScript"],
          frameworks: ["Next.js"],
          packageManagers: ["pnpm"],
          deploymentTargets: [],
          dependencyCount: 3,
          testFramework: "vitest",
          testCount: 2,
          riskCount: 0,
          openWorkCount: 0,
          capabilities: [],
        },
      };
    case "git.status":
      return { branch: "main", hasChanges: false, status: "clean", recentCommits: "abc1234" };
    case "files.read":
      return { path: "package.json", lines: 12, content: "{}" };
    case "files.list":
      return { path: ".", items: [{ name: "index.html", type: "file", path: "index.html" }] };
    default:
      return {};
  }
}

beforeEach(() => {
  registry.execute.mockReset();
  // Mirror the real registry's fail-closed contract: workspace tools
  // throw the workspace error when no transport is supplied.
  registry.execute.mockImplementation(async (toolId: string, _inputs: unknown, ctx: { transport?: unknown }) => {
    if (!ctx?.transport) {
      return { ok: false, error: WORKSPACE_ERROR };
    }
    return { ok: true, result: okResult(toolId) };
  });
});

describe("runAgentLoop — transport guard", () => {
  it("runs NO tools and records NO steps when no transport exists (Larry's exact words)", async () => {
    const result = await runAgentLoop("I'll see what all you can do", "proj-home", "prompt");
    expect(result.ranTools).toBe(false);
    expect(result.toolExecutions).toEqual([]);
    expect(result.enrichedPrompt).toBe("prompt");
    expect(registry.execute).not.toHaveBeenCalled();

    // The guard itself, on a message that IS inspection-shaped:
    // intent without a transport still runs nothing.
    const shaped = await runAgentLoop("check the project status", "proj-home", "prompt");
    expect(shaped.ranTools).toBe(false);
    expect(shaped.toolExecutions).toEqual([]);
    expect(registry.execute).not.toHaveBeenCalled();
  });

  it("runs the inspection against the transport when one exists — no workspace-error step", async () => {
    const transport = { projectId: "proj-home", userId: "user-1" } as never;
    // Project-directed status phrase: still inspection-shaped after
    // the walk2 D6 narrowing ("see what" counts when the message
    // names the project). The capability sentence "I'll see what
    // all you can do" no longer arms the sweep at all — see the
    // messageNeedsAutoInspection cases below.
    const result = await runAgentLoop("see what state the project is in", "proj-home", "prompt", transport);
    expect(result.ranTools).toBe(true);
    expect(result.toolExecutions.length).toBe(4);
    for (const exec of result.toolExecutions) {
      expect(exec.success).toBe(true);
      expect(exec.summary).not.toContain(WORKSPACE_ERROR);
    }
    // Every call carried the transport through.
    for (const call of registry.execute.mock.calls) {
      expect(call[2]?.transport).toBe(transport);
    }
  });

  it("still inspects engineering questions when a transport exists (counter-battery)", async () => {
    const transport = { projectId: "proj-1", userId: "user-1" } as never;
    const result = await runAgentLoop("check the project status", "proj-1", "prompt", transport);
    expect(result.ranTools).toBe(true);
    expect(result.toolExecutions.length).toBeGreaterThan(0);
    expect(result.toolExecutions.every((e) => e.success)).toBe(true);
  });
});

describe("messageNeedsAutoInspection", () => {
  it("flags inspection-shaped messages", () => {
    expect(messageNeedsAutoInspection("check the project status")).toBe(true);
    expect(messageNeedsAutoInspection("see what state the project is in")).toBe(true);
  });

  it("leaves plain conversation alone — no transport is ever connected for it", () => {
    expect(messageNeedsAutoInspection("hello, how are you today")).toBe(false);
    expect(messageNeedsAutoInspection("thanks, that looks great")).toBe(false);
  });

  it("walk2 D6: status phrases no longer arm the sweep for non-project remarks", () => {
    // The 'see what' trap: a capability sentence, not a project
    // question — the narrowed phrases require a project-directed
    // message, so this no longer flags (the route's capability
    // path answers it, as before).
    expect(messageNeedsAutoInspection("I'll see what all you can do")).toBe(false);
    // Larry's two sentences from the 2026-12-19 walk.
    expect(messageNeedsAutoInspection("what's needed to get you fixed up properly")).toBe(false);
    expect(messageNeedsAutoInspection("I was all needed to get you fixed up properly")).toBe(false);
    // The same phrases stay armed when the message IS about the project.
    expect(messageNeedsAutoInspection("what's needed for the project")).toBe(true);
    expect(messageNeedsAutoInspection("where do things stand with the deploy")).toBe(true);
  });
});
