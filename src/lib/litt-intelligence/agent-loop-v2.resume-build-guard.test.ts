// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { WorkspaceTransport } from "./workspace-transport";

/**
 * P0 R2 (execution integrity) — resume/recovery parity for the build
 * capability guard (audit D5).
 *
 * The defect: the initial loop, when a model emits tool calls but no
 * file writes for a bounded window, rules that model out and switches
 * to the next build-capable model. The resumed loop failed the run
 * outright at the same threshold — a resumed build served by a weak
 * fallback model had no escape (Acceptance Run 1 restart, 2026-11-26:
 * "The resumed build made no successful file writes in 3 steps").
 *
 * The contract these tests pin:
 *   - a write-less window in a resumed build fires the same
 *     build_model_incompatible evidence, excludes the serving model,
 *     and continues the SAME run on the next eligible build model;
 *   - the escape is bounded by the registry's build-model chain: when
 *     every build-capable model has been ruled out, the run ends with
 *     NO_BUILD_CAPABLE_MODEL — it never switches forever;
 *   - context and completed work survive the switch (the conversation
 *     is one loop state; only the requested model changes).
 */

vi.mock("./llm-tool-calling", async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  callLLMWithTools: vi.fn(),
}));
vi.mock("@/lib/action-runtime/tool-runtime", async (original) => ({
  ...(await original() as Record<string, unknown>),
  recordActionToolStarted: vi.fn(async () => ({})),
  recordActionToolCompleted: vi.fn(async () => ({})),
  recordActionToolFailed: vi.fn(async () => ({})),
  markActionToolRunPersistenceDegraded: vi.fn(async () => undefined),
}));
// Enrichment determinism: no stock image ever resolves, so the
// enrichment pass degrades to its placeholder path without network.
vi.mock("@/lib/site-enrich/resolver", () => ({
  resolveSlotImage: vi.fn(async () => null),
  // Run-6: enrich consults the candidate list first; no stock
  // candidates exist in these fixtures, so the list is empty and
  // the single-pick path above carries the run.
  resolveSlotCandidates: vi.fn(async () => []),
}));

import { resumeAgentLoopV2, type ResumeInput } from "./agent-loop-v2";
import { buildAssistantToolCallMessage, buildToolResultMessage, callLLMWithTools } from "./llm-tool-calling";

const PAGE = [
  "<!DOCTYPE html>",
  // The viewport meta is part of the page a conforming model writes —
  // without it the enrich responsive floor inserts one and the
  // byte-equality assertions below stop measuring loop fidelity.
  '<html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sunny Crust Bakery</title>',
  "<style>body { background: #ffffff; color: #1c1917; }</style>",
  "</head><body><h1>Sunny Crust Bakery</h1><p>Fresh from the oven.</p></body></html>",
].join("\n");

function makeTransport() {
  const files = new Map<string, string>();
  for (let i = 1; i <= 40; i++) files.set(`page-${i}.html`, PAGE);
  const transport = {
    workspaceId: "ws-test",
    userId: "u-test",
    workspaceRoot: "/tmp/test",
    projectId: "p-test",
    lastCheckpointError: null as string | null,
    // Static (gitless) workspace: checkpoint creation is "not
    // applicable" — null with no recorded error.
    createCheckpointBeforeMutation: vi.fn(async () => null),
    readFile: vi.fn(async (p: string) => {
      const content = files.get(p);
      if (content === undefined) throw new Error(`404 not found: ${p}`);
      return { content, size: content.length };
    }),
    writeFile: vi.fn(async (p: string, content: string) => {
      files.set(p, content);
      return { saved: true };
    }),
    mkdir: vi.fn(async () => ({ created: true })),
    listFiles: vi.fn(async (dir: string) => ({
      entries: [...files.keys()]
        .filter((k) => (dir === "." || dir === "" ? !k.includes("/") : k.startsWith(`${dir}/`)))
        .map((k) => ({ name: k.split("/").pop() as string, type: "file" })),
    })),
    gitStatus: vi.fn(async () => ({
      branch: "main",
      ahead: 0,
      behind: 0,
      staged: [],
      modified: [],
      untracked: [],
      clean: true,
    })),
  } as unknown as WorkspaceTransport;
  return { transport, files };
}

function resumeInput(): ResumeInput {
  const assistantMsg = buildAssistantToolCallMessage(
    [{ toolId: "files.mkdir", toolCallId: "tc-0", inputs: { path: "assets" } }],
    "Building the bakery site.",
    undefined,
  );
  return {
    pausedMessages: [
      { role: "user", content: "Build a one-page website for a bakery called Sunny Crust Bakery" },
      assistantMsg,
    ],
    toolId: "files.mkdir",
    toolCallId: "tc-0",
    inputs: { path: "assets" },
    decision: "approved",
    config: {
      model: "test-model",
      systemPrompt: "You are LiTT.",
      userId: "u-test",
      executionMode: "auto" as const,
      enableBuildFix: false,
      isStaticWorkspace: true,
      maxSteps: 40,
      buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 },
    },
    stepsUsedBeforePause: 1,
    hadInterveningMutation: false,
  };
}

function readStep(model: string, provider: string, n: number) {
  return {
    text: "",
    toolCalls: [{ toolCallId: `tc-read-${n}`, toolId: "files.read", inputs: { projectId: "p-test", path: `page-${n}.html` } }],
    finishReason: "tool_calls",
    model,
    provider,
  };
}

describe("P0 R2 — resumed build guard switches models instead of failing", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("rules out the write-less model and completes on the switched model", async () => {
    const { transport, files } = makeTransport();
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(readStep("cohere/north-mini-code:free", "openrouter", 1))
      .mockResolvedValueOnce(readStep("cohere/north-mini-code:free", "openrouter", 2))
      .mockResolvedValueOnce(readStep("cohere/north-mini-code:free", "openrouter", 3))
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{ toolCallId: "tc-write-1", toolId: "files.write", inputs: { projectId: "p-test", path: "index.html", content: PAGE } }],
        finishReason: "tool_calls",
        model: "gemini-2.5-flash",
        provider: "gemini",
      })
      .mockResolvedValueOnce({
        text: "Your bakery site is ready.",
        toolCalls: [],
        finishReason: "stop",
        model: "gemini-2.5-flash",
        provider: "gemini",
      });

    const result = await resumeAgentLoopV2(resumeInput(), transport);

    // The guard fired once, naming the ruled-out model — the same
    // structured evidence the initial loop produces.
    const incompatible = result.events.filter((e) => e.type === "build_model_incompatible");
    expect(incompatible).toHaveLength(1);
    expect(incompatible[0]).toMatchObject({
      canonicalId: "openrouter-north-mini-code",
      provider: "openrouter",
      stepsObserved: 3,
      reason: "no_file_write_calls_in_window",
    });
    // The next step was routed to the next eligible build model —
    // gemini-flash-latest since the 2026-12-20 demotion of the pinned
    // gemini-2.5-flash (closed to this project's key; see model-registry).
    const fourthCall = vi.mocked(callLLMWithTools).mock.calls[3];
    expect(fourthCall[3]).toMatchObject({ model: "gemini-flash-latest" });
    // The run did NOT die with the old zero-write honest failure: the
    // switched model wrote the page and the run completed.
    expect(result.failedHonestly).toBeUndefined();
    expect(result.modelFailed).toBeUndefined();
    expect(files.get("index.html")).toBe(PAGE);
    // Run-5 settlement (2026-12-19): a completed build's closing text
    // now ends with the verified file-check line (real count from
    // workspace state) — part of the expected final text below.
    // Run-scope diff (independent review of round 3, item 6): a
    // build run also reports its full change set as expected scope,
    // appended after the file-check line.
    expect(result.finalText).toBe("Your bakery site is ready.\n\nFile check: the page is written and on disk — 1 file verified (index.html).\n\nFiles changed by this run: created index.html.");
    // The switch was announced in the run's own event stream.
    expect(
      result.events.some(
        (e) => e.type === "status" && e.summary.includes("Switching build model to"),
      ),
    ).toBe(true);
  });

  it("is bounded: a permanently write-less chain ends in NO_BUILD_CAPABLE_MODEL, never an endless switch loop", async () => {
    const { transport } = makeTransport();
    // The mock honors the guard's hint: whatever model the guard
    // switches to serves the next window — still read-only. The guard
    // must walk the finite registry chain and stop.
    let stepNo = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async (_systemPrompt, _messages, _tools, opts) => {
      const hinted = (opts as { model?: string } | undefined)?.model;
      const model = hinted && hinted !== "test-model" ? hinted : "cohere/north-mini-code:free";
      const provider = model.startsWith("gemini") ? "gemini" : "openrouter";
      stepNo += 1;
      return readStep(model, provider, stepNo);
    });

    const result = await resumeAgentLoopV2(resumeInput(), transport);

    expect(result.modelFailed).toBe("NO_BUILD_CAPABLE_MODEL");
    expect(result.modelFailureText).toContain("No build-capable model is available");
    // The old behavior stopped after ONE window (3 calls) with an
    // honest failure; the escape must try more than one model — and
    // the total must stay bounded well under maxSteps (40): the same
    // 12-model chain the initial loop walks, 3 steps per window.
    const calls = vi.mocked(callLLMWithTools).mock.calls.length;
    expect(calls).toBeGreaterThan(3);
    expect(calls).toBeLessThanOrEqual(36);
    // Every ruled-out window left its evidence event.
    const incompatible = result.events.filter((e) => e.type === "build_model_incompatible");
    expect(incompatible.length).toBeGreaterThanOrEqual(4);
  });
});

describe("J3 repair — resumed guard stands down once a build write has landed", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  // J3's polls all succeeded against a never-started preview: status
  // "stopped" is not "failed", so every result was the byte-identical
  // { success: true, status: "stopped" } payload.
  function withStoppedPreview(transport: WorkspaceTransport) {
    (transport as unknown as Record<string, unknown>).getPreviewStatus = vi.fn(async () => ({
      status: "stopped",
      port: null,
      framework: null,
      command: null,
      startedAt: null,
      lastHealthCheck: null,
      error: null,
      errorCode: null,
      logs: [] as string[],
    }));
    return transport;
  }

  function pollStep(n: number) {
    return {
      text: "",
      toolCalls: [{ toolCallId: `tc-poll-${n}`, toolId: "preview.status", inputs: {} }],
      finishReason: "tool_calls",
      model: "gemini-2.5-flash",
      provider: "gemini",
    };
  }

  it("write lands early in the resume, then polling: the chain is never consumed", async () => {
    const { transport, files } = makeTransport();
    withStoppedPreview(transport);

    // Step 1 writes the page; then 30 preview.status polls — the
    // whole chain's worth of zero-write steps — then prose.
    let step = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async () => {
      step += 1;
      if (step === 1) {
        return {
          text: "",
          toolCalls: [{ toolCallId: "tc-write-1", toolId: "files.write", inputs: { projectId: "p-test", path: "index.html", content: PAGE } }],
          finishReason: "tool_calls",
          model: "gemini-2.5-flash",
          provider: "gemini",
        };
      }
      if (step <= 31) return pollStep(step);
      return {
        text: "Your bakery site is ready.",
        toolCalls: [],
        finishReason: "stop",
        model: "gemini-2.5-flash",
        provider: "gemini",
      };
    });

    const result = await resumeAgentLoopV2(resumeInput(), transport);

    expect(files.get("index.html")).toBe(PAGE);
    expect(result.toolCalls.filter((t) => t.toolId === "preview.status")).toHaveLength(30);
    // The guard never fired after the write: no model ruled out,
    // charged, or switched — and no NO_BUILD_CAPABLE_MODEL.
    expect(result.events.some((e) => e.type === "build_model_incompatible")).toBe(false);
    expect(result.events.some((e) => e.type === "status" && e.summary.includes("Switching build model"))).toBe(false);
    expect(result.modelFailed).toBeUndefined();
    expect(result.failedHonestly).toBeUndefined();
    // Change-set line appended per the run-scope diff (item 6) —
    // see the first test in this file.
    expect(result.finalText).toBe("Your bakery site is ready.\n\nFile check: the page is written and on disk — 1 file verified (index.html).\n\nFiles changed by this run: created index.html.");
  });

  it("write landed BEFORE the pause (history only): polling still cannot trip the guard", async () => {
    const { transport, files } = makeTransport();
    withStoppedPreview(transport);
    // The pre-pause write physically landed in the workspace.
    files.set("index.html", PAGE);

    // pausedMessages carry the completed files.write (assistant call
    // + successful tool result) BEFORE the paused files.mkdir call.
    // No priorToolCalls are passed, so the segment's own tool log has
    // no write: only the history evidence channel
    // (hasSuccessfulFileWriteInHistory) can disarm the guard — the
    // same channel the post-loop verdict consults.
    const writeMsg = buildAssistantToolCallMessage(
      [{ toolId: "files.write", toolCallId: "tc-w1", inputs: { path: "index.html", content: PAGE } }],
      "Writing the page now.",
      undefined,
    );
    const writeResult = buildToolResultMessage({
      toolCallId: "tc-w1",
      toolId: "files.write",
      success: true,
      result: { success: true, path: "index.html", bytesWritten: PAGE.length },
    });
    const mkdirMsg = buildAssistantToolCallMessage(
      [{ toolId: "files.mkdir", toolCallId: "tc-0", inputs: { path: "assets" } }],
      "Adding the assets folder.",
      undefined,
    );
    const input: ResumeInput = {
      ...resumeInput(),
      pausedMessages: [
        { role: "user", content: "Build a one-page website for a bakery called Sunny Crust Bakery" },
        writeMsg,
        writeResult,
        mkdirMsg,
      ],
      stepsUsedBeforePause: 2,
      hadInterveningMutation: true,
    };

    // Twelve polls (four windows' worth), then prose.
    let step = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async () => {
      step += 1;
      if (step <= 12) return pollStep(step);
      return {
        text: "Your bakery site is ready.",
        toolCalls: [],
        finishReason: "stop",
        model: "gemini-2.5-flash",
        provider: "gemini",
      };
    });

    const result = await resumeAgentLoopV2(input, transport);

    // The guard contract: every poll executed, no window tripped, no
    // model ruled out / charged / switched, and the exhaustion
    // verdict never fired — the pre-pause write in history disarmed
    // the guard for the whole segment. (The run's prose finish is
    // separately gated by the resume loop's tool-call requirement,
    // which keys on the segment's own log — production resumes also
    // seed priorToolCalls, so that gate sees the write there. That
    // mechanism is out of this repair's scope; what it must never do
    // is borrow the guard's false sentence, asserted below.)
    expect(result.toolCalls.filter((t) => t.toolId === "preview.status")).toHaveLength(12);
    expect(result.events.some((e) => e.type === "build_model_incompatible")).toBe(false);
    expect(result.events.some((e) => e.type === "status" && e.summary.includes("Switching build model"))).toBe(false);
    expect(result.modelFailed).toBeUndefined();
    expect(result.finalText).not.toContain("none of the available models produced file-writing tool calls");
    expect(result.modelFailureText ?? "").not.toContain("No model produced a file-writing tool call");
  });
});
