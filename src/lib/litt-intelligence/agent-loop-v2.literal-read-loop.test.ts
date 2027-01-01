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
  buildReadLoopNudgeResult,
  countConsecutiveSuccessfulReadOnly,
  exactInsertLiteral,
  exactInsertTargetFile,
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

  // PR #1405 review (Greptile): quoted literals followed by a
  // destination sentence, and bare insert verbs, skipped the breaker
  // because extractExpectedLiteral returns null for both shapes.
  it("extracts quoted and bare-append exact literals the shared extractor misses", () => {
    expect(exactInsertLiteral(
      'Update the footer to include exactly: "Golden Acceptance follow-up verified". Keep the rest unchanged and save the edit to index.html.',
    )).toBe("Golden Acceptance follow-up verified");
    expect(exactInsertLiteral('Append exactly: "Open daily" to about.html')).toBe("Open daily");
    expect(exactInsertLiteral("Append exactly: Open daily to about.html")).toBe("Open daily");
    expect(exactInsertLiteral("Keep the footer exactly as it is")).toBeNull();
    // Bare "exactly" as a quantity adverb is not a literal marker.
    expect(exactInsertLiteral("Add exactly three pricing cards to index.html")).toBeNull();
  });

  // PR #1405 review: the reused nudge hardcoded index.html/footer and
  // claimed identical inputs, steering about.html edits to the wrong
  // page (the literal check searches mutated files, so the wrong-page
  // edit could still pass).
  it("aims the literal nudge at the named target file with honest wording", () => {
    expect(exactInsertTargetFile("Update about.html to include exactly: Open daily")).toBe("about.html");
    expect(exactInsertTargetFile(
      "Update the footer to include exactly: Golden Acceptance follow-up verified. Save the edit to index.html.",
    )).toBe("index.html");
    expect(exactInsertTargetFile("Update the footer to include exactly: Open daily")).toBeNull();
    // A filename inside the requested text is content, not the target.
    expect(exactInsertTargetFile(
      'Include exactly: "Read help.html for details" in the index.html footer',
    )).toBe("index.html");
    // Literal text inside the target filename is not stripped.
    expect(exactInsertTargetFile(
      'Update daily.html to include exactly: "daily". Leave index.html unchanged.',
    )).toBe("daily.html");

    const call = { toolCallId: "tc-x", toolId: "files.read", inputs: {} } as never;
    const about = buildReadLoopNudgeResult(
      call, "Update about.html to include exactly: Open daily", { literalLoop: true },
    );
    expect(about.error).toContain("apply_patch on about.html");
    expect(about.error).not.toContain("index.html");
    expect(about.error).not.toContain("identical inputs");

    const unnamed = buildReadLoopNudgeResult(
      call, "Update the footer to include exactly: Open daily", { literalLoop: true },
    );
    expect(unnamed.error).not.toContain("index.html");
  });

  // PR #1405 review: one response carrying four reads after three
  // successful reads burned both nudges, set escalation, and cancelled
  // on the fourth read — before the model ever received the
  // mutation-only offer. The batch must be refused, not cancelled,
  // and the next step must offer file-writing tools only.
  it("does not cancel a multi-read batch before the mutation-only offer", async () => {
    const original = "<html><body><footer>Ember Roast</footer></body></html>";
    const files = new Map([["index.html", original]]);
    const transport = {
      workspaceId: "ws-test",
      userId: "u-test",
      workspaceRoot: "/tmp/test",
      projectId: "p-test",
      createCheckpointBeforeMutation: vi.fn().mockResolvedValue(null),
      readFile: vi.fn(async (path: string) => {
        const content = files.get(path);
        if (content === undefined) throw new Error(`404 not found: ${path}`);
        return { content, size: content.length };
      }),
      writeFile: vi.fn(async (path: string, content: string) => {
        files.set(path, content);
        return { saved: true };
      }),
      applyPatch: vi.fn(async (path: string, patches: Array<{ search: string; replace: string }>) => {
        let content = files.get(path) ?? "";
        for (const patch of patches) content = content.replace(patch.search, patch.replace);
        files.set(path, content);
        return { saved: true };
      }),
      listFiles: vi.fn(async () => ({ entries: [{ name: "index.html", type: "file" }] })),
    } as unknown as WorkspaceTransport;

    const reply = (calls: Array<[string, string, Record<string, unknown>]>) => ({
      text: "",
      toolCalls: calls.map(([toolCallId, toolId, inputs]) => ({ toolCallId, toolId, inputs })),
      finishReason: "tool_calls",
      model: "test-model",
      provider: "openrouter",
    });
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(reply([["tc-1", "files.list", { projectId: "p-test", path: "." }]]))
      .mockResolvedValueOnce(reply([["tc-2", "files.read", { projectId: "p-test", path: "index.html" }]]))
      .mockResolvedValueOnce(reply([["tc-3", "files.read", { projectId: "p-test", path: "index.html", offset: 10 }]]))
      // Four distinct reads in ONE response past the streak limit.
      .mockResolvedValueOnce(reply([
        ["tc-4", "files.read", { projectId: "p-test", path: "index.html", offset: 20 }],
        ["tc-5", "code.readFile", { projectId: "p-test", path: "index.html" }],
        ["tc-6", "files.read", { projectId: "p-test", path: "index.html", offset: 30 }],
        ["tc-7", "files.read", { projectId: "p-test", path: "index.html", offset: 40 }],
      ]))
      .mockResolvedValueOnce(reply([["tc-8", "apply_patch", {
        projectId: "p-test",
        path: "index.html",
        patches: [{
          search: "</footer>",
          replace: "<p>Golden Acceptance follow-up verified</p></footer>",
        }],
      }]]))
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

    expect(result.cancelled).toBeFalsy();
    expect(files.get("index.html")).toContain("Golden Acceptance follow-up verified");
    // The step after the batch offered file-writing tools only.
    const calls = vi.mocked(callLLMWithTools).mock.calls;
    const escalatedOffer = calls[4][2] as Array<{ id: string }>;
    expect(escalatedOffer.length).toBeGreaterThan(0);
    expect(escalatedOffer.every((d) =>
      ["apply_patch", "files.write", "files.patch", "code.writeFile", "code.refactor", "site.compose", "site.patch"].includes(d.id),
    )).toBe(true);
  });
});
