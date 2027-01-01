// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { WorkspaceTransport } from "./workspace-transport";

vi.mock("./llm-tool-calling", async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  callLLMWithTools: vi.fn(),
}));
vi.mock("@/lib/metering", () => ({
  emitUsageEvent: vi.fn(async () => ({})),
  getMeteringContext: vi.fn(() => null),
  runWithMeteringContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/action-runtime/tool-runtime", async (original) => ({
  ...(await original() as Record<string, unknown>),
  recordActionToolStarted: vi.fn(async () => ({})),
  recordActionToolCompleted: vi.fn(async () => ({})),
  recordActionToolFailed: vi.fn(async () => ({})),
  markActionToolRunPersistenceDegraded: vi.fn(async () => undefined),
}));

import {
  countConsecutiveSuccessfulReadOnly,
  exactInsertLiteral,
  filterMutationOnlyToolDefs,
  runAgentLoopV2,
} from "./agent-loop-v2";
import { callLLMWithTools } from "./llm-tool-calling";

/**
 * Golden run 4 (staging ad3cc8ae, 2027-01-01): the exact-literal
 * follow-up edit looped 33 varied-input read-only calls across 11
 * build-guard model switches and never mutated, while runs 3 and 5
 * read 5 times then patched on step 6. The identical-call detector
 * missed varied offsets; the streak breaker excluded read-only
 * tools in build-guarded runs; the guard's model exclusion never
 * removed the serving free models from the route plan.
 */
describe("exact-literal read-loop escalation (golden run 4)", () => {
  it("counts consecutive successful read-only records across tools", () => {
    const rec = (toolId: string, success: boolean, mutating: boolean) =>
      ({ toolId, inputsHash: "h", resultHash: "r", step: 1, success, mutating }) as never;
    expect(countConsecutiveSuccessfulReadOnly([
      rec("files.list", true, false),
      rec("files.read", true, false),
      rec("code.readFile", true, false),
    ])).toBe(3);
    expect(countConsecutiveSuccessfulReadOnly([
      rec("files.read", true, false),
      rec("files.write", true, true),
      rec("files.read", true, false),
    ])).toBe(1);
    expect(countConsecutiveSuccessfulReadOnly([
      rec("files.read", true, false),
      rec("files.read", false, false),
    ])).toBe(0);
  });

  it("extracts only include-exactly literals and filters to file writers", () => {
    expect(exactInsertLiteral(
      "Update the footer to include exactly: Golden Acceptance follow-up verified. Keep the rest unchanged.",
    )).toBe("Golden Acceptance follow-up verified");
    expect(exactInsertLiteral("Make the footer nicer")).toBeNull();
    expect(filterMutationOnlyToolDefs([
      { id: "files.read" }, { id: "apply_patch" }, { id: "files.write" }, { id: "preview.status" },
    ]).map((d) => d.id)).toEqual(["apply_patch", "files.write"]);
  });

  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("refuses varied-offset re-reads, escalates to mutation-only offers, and lands the literal", async () => {
    const original = "<html><body><footer>Ember Roast</footer></body></html>";
    const files = new Map([["index.html", original]]);
    const transport = {
      workspaceId: "ws-test",
      userId: "u-test",
      workspaceRoot: "/tmp/test",
      projectId: "p-test",
      createCheckpointBeforeMutation: vi.fn().mockResolvedValue(null),
      readFile: vi.fn(async (p: string) => {
        const content = files.get(p);
        if (content === undefined) throw new Error(`404 not found: ${p}`);
        return { content, size: content.length };
      }),
      writeFile: vi.fn(async (p: string, content: string) => {
        files.set(p, content);
        return { saved: true };
      }),
      applyPatch: vi.fn(async (p: string, patches: Array<{ search: string; replace: string }>) => {
        let content = files.get(p) ?? "";
        for (const patch of patches) content = content.replace(patch.search, patch.replace);
        files.set(p, content);
        return { saved: true };
      }),
      listFiles: vi.fn(async () => ({
        entries: [{ name: "index.html", type: "file" }],
      })),
    } as unknown as WorkspaceTransport;

    const reply = (id: string, toolId: string, inputs: Record<string, unknown>) => ({
      text: "",
      toolCalls: [{ toolCallId: id, toolId, inputs }],
      finishReason: "tool_calls",
      model: "test-model",
      provider: "openrouter",
    });
    const patchInputs = {
      projectId: "p-test",
      path: "index.html",
      patches: [{
        search: "</footer>",
        replace: "<p>Golden Acceptance follow-up verified</p></footer>",
      }],
    };
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(reply("tc-1", "files.list", { projectId: "p-test", path: "." }))
      .mockResolvedValueOnce(reply("tc-2", "files.read", { projectId: "p-test", path: "index.html" }))
      .mockResolvedValueOnce(reply("tc-3", "files.read", { projectId: "p-test", path: "index.html", offset: 10 }))
      // Varied-input re-reads past the streak limit: two nudges, then
      // escalation — none of these three reads may execute.
      .mockResolvedValueOnce(reply("tc-4", "files.read", { projectId: "p-test", path: "index.html", offset: 20 }))
      .mockResolvedValueOnce(reply("tc-5", "code.readFile", { projectId: "p-test", path: "index.html" }))
      .mockResolvedValueOnce(reply("tc-6", "files.read", { projectId: "p-test", path: "index.html", offset: 30 }))
      .mockResolvedValueOnce(reply("tc-7", "apply_patch", patchInputs))
      .mockResolvedValueOnce({
        text: "Done — footer updated.",
        toolCalls: [],
        finishReason: "stop",
        model: "test-model",
        provider: "openrouter",
      });

    const result = await runAgentLoopV2(
      "Update the existing Ember Roast site footer to include exactly: Golden Acceptance follow-up verified. Keep the rest of the site unchanged and save the edit to index.html.",
      transport,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "auto",
        enableBuildFix: false,
        buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 },
      },
    );

    // Mutation landed and literal verification passed.
    expect(files.get("index.html")).toContain("Golden Acceptance follow-up verified");
    expect(result.failedHonestly).toBeUndefined();
    expect(result.cancelled).toBeFalsy();
    // Only the first three reads executed; the loop was refused.
    const executedReads = result.toolCalls.filter(
      (c) => (c.toolId === "files.read" || c.toolId === "code.readFile") && c.success,
    );
    expect(executedReads.length).toBeLessThanOrEqual(2);
    // The step after escalation offered file-writing tools only.
    const calls = vi.mocked(callLLMWithTools).mock.calls;
    const escalatedOffer = calls[6][2] as Array<{ id: string }>;
    expect(escalatedOffer.length).toBeGreaterThan(0);
    expect(escalatedOffer.every((d) =>
      ["apply_patch", "files.write", "files.patch", "code.writeFile", "code.refactor", "site.compose", "site.patch"].includes(d.id),
    )).toBe(true);
    expect(result.events.some(
      (e) => e.type === "status" && e.summary.includes("offering file-writing tools only"),
    )).toBe(true);
  });
});
