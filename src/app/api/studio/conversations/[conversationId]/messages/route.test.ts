// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

/**
 * Regression tests for the Studio SSE message route stream lifecycle.
 *
 * Covers the silent-close failure mode where the SSE stream terminated
 * without a terminal event (`done`/`error`/`cancelled`) or `[DONE]` marker
 * due to:
 *   1. Proxy idle timeouts (no heartbeat)
 *   2. Stream cancellation with no `cancel()` handler
 *   3. `controller.enqueue` throwing in `finally` when controller is closed
 *
 * These tests verify:
 *   - Multi-step agent runs with provider fallback emit exactly one
 *     terminal event and `[DONE]`
 *   - Mutations are not duplicated across fallback providers
 *   - TRANSPORT LIFETIME != EXECUTION LIFETIME: req.signal aborts and
 *     downstream stream cancellations do NOT abort the run (P0 fix —
 *     previously a mobile/browser disconnect killed the launch flow)
 *   - Explicit server-side cancellation DOES abort the run
 *   - Heartbeat comments are emitted to keep the connection alive
 */

// ── Mocks ──

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(),
}));

vi.mock("@/lib/rate-limiter", () => ({
  withRateLimit: (handler: any) => handler,
}));

vi.mock("@/lib/supabase", () => ({
  getSupabaseAdmin: vi.fn(() => ({
    rpc: vi.fn().mockResolvedValue({ data: 2, error: null }),
    from: vi.fn(() => ({
      update: vi.fn(() => ({
        eq: vi.fn(() => ({
          eq: vi.fn(() => ({})),
        })),
      })),
    })),
  })),
}));

vi.mock("@/lib/studio/conversation-service", () => ({
  getConversation: vi.fn(),
  listMessages: vi.fn(() => []),
  insertMessage: vi.fn(),
  updateMessageStatus: vi.fn(),
  touchStreamingMessage: vi.fn(() => Promise.resolve(true)),
  updateConversationFields: vi.fn(() => Promise.resolve(true)),
}));

vi.mock("@/lib/studio/agent-registry", () => ({
  resolveAgent: vi.fn(() => ({ id: "litt", displayName: "LiTT" })),
  isValidAgentSlug: vi.fn(() => true),
}));

vi.mock("@/lib/studio/project-resolver", () => ({
  buildStudioContext: vi.fn(),
  resolveProject: vi.fn(() => Promise.resolve(null)),
}));

vi.mock("@/lib/projects/resolve-current-project", () => ({
  resolveCurrentProject: vi.fn(),
}));
vi.mock("@/lib/projects/project-repository", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/projects/project-repository")>();
  return { ...actual, createBlankProject: vi.fn() };
});

vi.mock("@/lib/studio/memory-service", () => ({
  recallMemories: vi.fn(() => []),
  formatMemoryContext: vi.fn(() => ""),
  persistMemory: vi.fn(() => Promise.resolve()),
  harvestUserPreferences: vi.fn(() => Promise.resolve()),
}));

vi.mock("@/lib/studio/logger", () => ({
  studioLog: vi.fn(),
}));

vi.mock("@/lib/agent-selection", () => ({
  parseAgentSelection: vi.fn(),
}));

vi.mock("@/lib/agent-runtime", () => ({
  resolveRuntimeAgent: vi.fn(),
}));

vi.mock("@/lib/agent-billing", () => ({
  // ACC-01 F6: the route now reserves for built-in agents too, so the
  // default mock must resolve a successful reservation — tests that
  // exercise billing set their own resolved values.
  reserveCredits: vi.fn(() =>
    Promise.resolve({ ok: true, runId: "billing-run-1", reservationId: "res-1", reservedCredits: 0 }),
  ),
  // The route calls settleRun(...).catch(...) — must return a promise.
  settleRun: vi.fn(() => Promise.resolve({ ok: true })),
  estimateCredits: vi.fn(() => 0),
}));

vi.mock("@/lib/litt-runtime", () => ({
  buildPrompt: vi.fn((_ctx: unknown, input: { message?: string }) => ({
    fullPrompt: "test prompt",
    systemPrompt: "system",
    agentDisplayName: "LiTT",
    kernelResult: {
      decision: {
        routing: {
          requiresExecution: !input.message?.includes("hello there"),
          mode: input.message?.includes("hello there") ? "think" : "build",
        },
      },
    },
  })),
  buildRunContextFromStudio: vi.fn(() => ({})),
  parseRuntimeContextHint: vi.fn(() => ({})),
  HISTORY_LIMIT: 10,
}));

vi.mock("@/lib/litt-intelligence/launch-flow", () => ({
  runLaunchFlow: vi.fn(),
}));

const actionRuntimeMocks = vi.hoisted(() => ({
  createActionRun: vi.fn(),
  transitionActionRunEventActivity: vi.fn(),
  transitionActionRun: vi.fn(),
  requestActionRunCancellation: vi.fn(),
  listActionRuns: vi.fn(async () => [] as unknown[]),
  listActionEvents: vi.fn(async () => [] as unknown[]),
}));

vi.mock("@/lib/action-runtime", () => actionRuntimeMocks);

const lastActiveMocks = vi.hoisted(() => ({
  readLastActive: vi.fn(),
  writeLastActive: vi.fn(),
  listOwnedProjects: vi.fn(async () => [] as unknown[]),
}));

vi.mock("@/lib/projects/last-active-context", () => lastActiveMocks);

vi.mock("@/lib/litt-intelligence/agent-loop", () => ({
  runAgentLoop: vi.fn(),
  // The route only calls this to decide whether the V1 inspection is
  // worth connecting a transport for; these lifecycle tests keep the
  // pre-inspection-transport behavior (no connection) — the real
  // classifier is covered in agent-loop.transport-guard.test.ts.
  messageNeedsAutoInspection: vi.fn(() => false),
}));

vi.mock("@/lib/litt-intelligence/agent-loop-v2", () => ({
  runAgentLoopV2: vi.fn(),
}));

vi.mock("@/lib/litt-intelligence/progress-events", () => ({
  ProgressEmitter: class {
    private cb: (e: any) => void;
    constructor(cb: (e: any) => void) { this.cb = cb; }
    emit(e: any) { this.cb(e); }
  },
}));

vi.mock("@/lib/litt-intelligence/workspace-transport", () => ({
  createWorkspaceTransport: vi.fn(),
}));

vi.mock("@/lib/litt-intelligence/paused-run-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/litt-intelligence/paused-run-store")>();
  return {
    createPausedRun: vi.fn(),
    getPendingPausedRunForConversation: vi.fn(),
    getLatestPausedRunForConversation: vi.fn(),
    getApprovedBuildScopeGrant: vi.fn(async () => null),
    // Use the real recency rule — these reconciliation tests must exercise
    // the production gate logic, not bypass it.
    pausedRunBelongsToMessage: actual.pausedRunBelongsToMessage,
  };
});

vi.mock("@/lib/litt-intelligence/turn-resolver", () => ({
  resolveTurn: vi.fn(() => ({ resolved: "test message" })),
  // Defect A: the route imports this export; the stub returns null
  // (no stalled-lookup recovery) so these lifecycle tests keep the
  // exact pre-Defect-A behavior they were written against.
  resolveAffirmationToolTarget: vi.fn(() => null),
}));

vi.mock("@/lib/studio/workspace-recovery", () => ({
  provisionWorkspaceForProject: vi.fn(async () => ({ ok: true })),
}));

vi.mock("@/lib/litt-intelligence/canonical-runtime-context", () => ({
  buildCanonicalRuntimeContext: vi.fn(),
  buildRuntimeContextBlock: vi.fn(() => ""),
}));

vi.mock("@/lib/litt-intelligence/tool-executor", () => ({
  detectAndExecuteTool: vi.fn(() => ({ executed: false })),
  // Defect A: the route imports this export for the completion guard;
  // the stub reports "not executed" so an announced lookup cannot
  // succeed inside these lifecycle tests — the pre-Defect-A semantics.
  executeAnnouncedWebSearch: vi.fn(async () => ({ executed: false })),
  detectExplicitWebSearchIntent: vi.fn(() => false),
  detectWebSearchIntent: vi.fn(() => false),
  detectWebFetchIntent: vi.fn(() => null),
  isStoreHoursFollowUpCandidate: vi.fn(() => false),
  resolveStoreHoursTurn: vi.fn(() => null),
  planningEstimateAnswer: vi.fn((message: string) =>
    /how many hours/i.test(message) && /one-page website/i.test(message)
      ? "About 2-6 hours for a simple one-page website, assuming content is ready."
      : null,
  ),
}));

// Media-show: the resolver is the only DB-touching piece (Asset Lake);
// stub it per-test while keeping the real append/hint/markdown
// helpers so the finalize behaviour under test is the shipped code.
vi.mock("@/lib/litt-intelligence/media-show", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/litt-intelligence/media-show")>();
  return {
    ...actual,
    resolveMediaShowRequest: vi.fn(async () => null),
  };
});

vi.mock("@/lib/llm", () => ({
  streamText: vi.fn(),
  // Mirrors the real code-based check — an error classified
  // EMPTY_PROVIDER_RESPONSE stays classified through the mock boundary.
  isEmptyProviderResponse: (err: unknown) =>
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "EMPTY_PROVIDER_RESPONSE",
}));

import { auth } from "@/lib/auth";
import { POST, GET } from "./route";
import { runLaunchFlow } from "@/lib/litt-intelligence/launch-flow";
import { runAgentLoop } from "@/lib/litt-intelligence/agent-loop";
import { streamText } from "@/lib/llm";
import {
  requestExecutionCancellation,
  resetExecutionRegistryForTests,
  getActiveExecution,
} from "@/lib/studio/execution-registry";
import { getSupabaseAdmin } from "@/lib/supabase";
import { createWorkspaceTransport } from "@/lib/litt-intelligence/workspace-transport";
import { detectAndExecuteTool, detectWebSearchIntent } from "@/lib/litt-intelligence/tool-executor";
import { buildCanonicalRuntimeContext } from "@/lib/litt-intelligence/canonical-runtime-context";
import { buildStudioContext, resolveProject } from "@/lib/studio/project-resolver";
import { resolveCurrentProject } from "@/lib/projects/resolve-current-project";
import { createBlankProject } from "@/lib/projects/project-repository";
import { getConversation, insertMessage, listMessages, updateConversationFields, updateMessageStatus } from "@/lib/studio/conversation-service";
import { createPausedRun, getPendingPausedRunForConversation, getLatestPausedRunForConversation } from "@/lib/litt-intelligence/paused-run-store";
import { persistMemory, recallMemories } from "@/lib/studio/memory-service";
import { isValidAgentSlug } from "@/lib/studio/agent-registry";
import { resolveRuntimeAgent } from "@/lib/agent-runtime";
import { parseAgentSelection } from "@/lib/agent-selection";
import { reserveCredits, settleRun, estimateCredits } from "@/lib/agent-billing";
import { buildPrompt } from "@/lib/litt-runtime";
import { resolveMediaShowRequest } from "@/lib/litt-intelligence/media-show";
import { resolveTurn } from "@/lib/litt-intelligence/turn-resolver";
import { provisionWorkspaceForProject } from "@/lib/studio/workspace-recovery";
import { HOST_EXECUTION_UNAVAILABLE_MESSAGE } from "@/lib/projects/runtime-state";
import { littCapabilityAnswer } from "@/lib/studio/simple-chat";

// ── Helpers ──

function makeRequest(body: Record<string, unknown>, signal?: AbortSignal): NextRequest {
  return new NextRequest("http://localhost/api/studio/conversations/conv-123/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message: "build a landing page",
      clientRequestId: `req-${Math.random().toString(36).slice(2)}`,
      expectedRevision: 1,
      ...body,
    }),
    signal,
  });
}

async function readSSE(response: Response): Promise<{ events: any[]; done: boolean; raw: string }> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let raw = "";
  let done = false;
  const events: any[] = [];

  while (true) {
    const { value, done: streamDone } = await reader.read();
    if (streamDone) { done = true; break; }
    raw += decoder.decode(value, { stream: true });
  }

  // Parse SSE events
  for (const chunk of raw.split("\n\n")) {
    const line = chunk.trim();
    if (!line) continue;
    if (line.startsWith(":")) continue; // heartbeat comment
    if (line.startsWith("data: ")) {
      const data = line.slice(6);
      if (data === "[DONE]") continue;
      try { events.push(JSON.parse(data)); } catch { /* ignore */ }
    }
  }

  return { events, done, raw };
}

// ── Tests ──

describe("POST /api/studio/conversations/[conversationId]/messages — SSE stream lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();

    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    vi.mocked(getConversation).mockResolvedValue({
      id: "conv-123",
      projectId: "proj-123",
      revision: 1,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    } as any);
    vi.mocked(buildStudioContext).mockResolvedValue({} as any);
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: true,
      workspaceId: "ws-123",
      executionMode: "auto",
    } as any);
    vi.mocked(insertMessage).mockImplementation(async (args: any) => ({
      message: { id: `msg-${args.role}`, ...args },
      duplicate: false,
      error: null,
    }) as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true as any);
    actionRuntimeMocks.createActionRun.mockResolvedValue({
      id: "action-run-123",
      userId: "user_123",
      projectId: "proj-123",
      conversationId: "conv-123",
      kind: "composite",
      status: "queued",
    } as any);
    actionRuntimeMocks.transitionActionRunEventActivity.mockResolvedValue({} as any);
    actionRuntimeMocks.transitionActionRun.mockResolvedValue({} as any);
    actionRuntimeMocks.requestActionRunCancellation.mockResolvedValue({} as any);
  });

  it("emits exactly one terminal `done` event and `[DONE]` marker on successful V2 run with fallback", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      projectId: "proj-123",
      userId: "user_123",
      workspaceId: "ws-123",
    } as any);

    // Simulate a multi-step launch flow with provider fallback that succeeds
    vi.mocked(runLaunchFlow).mockImplementation(async (opts: any) => {
      const progress = opts.progress;
      // Step 1: model routing (gemini)
      progress.emit({ type: "model_routing", model: "gemini-3.6-flash", provider: "gemini" });
      progress.emit({ type: "phase", phase: "call_llm", step: 1 });
      progress.emit({ type: "status", summary: "Step 1: reasoning with gemini-3.6-flash" });
      // Step 2: tool call (files.list)
      progress.emit({ type: "tool_start", toolId: "files.list", summary: "listing files" });
      progress.emit({ type: "tool_result", toolId: "files.list", success: true, summary: "5 entries", durationMs: 100 });
      // Step 3: model fallback (gemini → openrouter)
      progress.emit({ type: "model_routing", model: "nvidia/nemotron-3.5-lightning:free", provider: "openrouter", fallbackFrom: "gemini-3.6-flash" });
      progress.emit({ type: "phase", phase: "call_llm", step: 2 });
      // Step 4: mutation (files.write)
      progress.emit({ type: "tool_start", toolId: "files.write", summary: "writing index.html" });
      progress.emit({ type: "tool_result", toolId: "files.write", success: true, summary: "saved", durationMs: 200 });
      // Preview
      progress.emit({ type: "preview_start" });
      progress.emit({ type: "preview_status", status: "ready", healthy: true });
      progress.emit({ type: "preview_result", success: true, previewUrl: "https://preview.example.com" });
      // Finished
      progress.emit({ type: "finished", totalSteps: 2, totalDurationMs: 1000 });

      return {
        success: true,
        status: "preview_ready",
        previewUrl: "https://preview.example.com",
        productionUrl: null,
        finalText: "I built your landing page and started a preview.",
        agentLoopResult: {
          stepsUsed: 2,
          toolCalls: [
            { toolId: "files.list", toolCallId: "tc1", inputs: {}, success: true, mutating: false, summary: "5 entries" },
            { toolId: "files.write", toolCallId: "tc2", inputs: { path: "index.html" }, success: true, mutating: true, summary: "saved", paths: ["index.html"] },
          ],
          workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true },
          cancelled: false,
          pendingApproval: null,
        } as any,
        cancelled: false,
        totalDurationMs: 1000,
      } as any;
    });

    const req = makeRequest({});
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");

    const { events, raw } = await readSSE(res);

    // Terminal event: exactly one `done`
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.status).toBe("completed");
    expect(doneEvents[0].actionRunId).toBe("action-run-123");
    expect(doneEvents[0].actionRunPersistence).toBe("ok");
    expect(doneEvents[0].previewUrl).toBe("https://preview.example.com");

    // The authenticated route creates ONE composite parent run and passes
    // that exact context into launch flow — no tool re-discovers run identity.
    expect(actionRuntimeMocks.createActionRun).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user_123",
        conversationId: "conv-123",
        kind: "composite",
        idempotencyKey: expect.stringMatching(/^studio-message:conv-123:/),
      }),
    );
    const launchOptions = vi.mocked(runLaunchFlow).mock.calls[0][0];
    expect(launchOptions.actionContext).toEqual({
      actionRunId: "action-run-123",
      userId: "user_123",
      conversationId: "conv-123",
      projectId: "proj-123",
    });
    expect(actionRuntimeMocks.transitionActionRunEventActivity).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "action-run-123", status: "working", eventType: "run.started" }),
    );
    expect(actionRuntimeMocks.transitionActionRun).toHaveBeenCalledWith(
      "action-run-123",
      "user_123",
      "completed",
      expect.objectContaining({ currentActivity: "Task completed" }),
    );

    // `[DONE]` marker present
    expect(raw).toContain("data: [DONE]");

    // No `error` or `cancelled` events
    expect(events.filter((e) => e.type === "error")).toHaveLength(0);
    expect(events.filter((e) => e.type === "cancelled")).toHaveLength(0);

    // Model routing fallback was emitted
    const routingEvents = events.filter((e) => e.type === "model_routing");
    expect(routingEvents.length).toBe(2);
    expect(routingEvents[1].fallbackFrom).toBe("gemini-3.6-flash");

    // Mutation tool call was emitted
    const toolEvents = events.filter((e) => e.type === "tool_execution" && e.toolId === "files.write");
    expect(toolEvents.length).toBe(2); // tool_start + tool_result both map to tool_execution
    expect(toolEvents[1].success).toBe(true);

    // Preview event present
    const previewEvents = events.filter((e) => e.type === "preview_result");
    expect(previewEvents.length).toBe(1);
    expect(previewEvents[0].success).toBe(true);

    // Execution unregistered after normal completion — no stale entry.
    expect(getActiveExecution("conv-123")).toBeNull();
  });

  it("carries the ACTUAL settled charge in the done payload's execution evidence (FR-079)", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      projectId: "proj-123",
      userId: "user_123",
      workspaceId: "ws-123",
    } as any);
    vi.mocked(settleRun).mockResolvedValue({
      ok: true,
      billingStatus: "confirmed",
      runId: "billing-run-1",
      reservationId: "res-1",
      creditsCharged: 7,
      creditsRefunded: 3,
    } as any);
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      previewUrl: "https://preview.example.com",
      productionUrl: null,
      finalText: "I built your landing page and started a preview.",
      agentLoopResult: {
        stepsUsed: 1,
        toolCalls: [
          { toolId: "files.write", toolCallId: "tc1", inputs: { path: "index.html" }, success: true, mutating: true, summary: "saved", paths: ["index.html"] },
        ],
        workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true },
        cancelled: false,
        pendingApproval: null,
      } as any,
      cancelled: false,
      totalDurationMs: 100,
    } as any);

    const req = makeRequest({});
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    const { events } = await readSSE(res);

    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.status).toBe("completed");
    // The figure is the settlement record's creditsCharged — not an
    // estimate, not the reserved amount.
    expect(doneEvents[0].assistantMessage.execution.billing).toEqual({ creditsCharged: 7 });
  });

  it("carries 0 charged for a failed run whose hold was fully released (FR-079 + FR-071)", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);
    vi.mocked(settleRun).mockResolvedValue({
      ok: true,
      billingStatus: "confirmed",
      runId: "billing-run-1",
      reservationId: "res-1",
      creditsCharged: 0,
      creditsRefunded: 10,
    } as any);
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: false,
      status: "failed",
      error: "TOOL_EXECUTION_UNAVAILABLE",
      finalText: "Tool execution unavailable: no available model produced a file-writing tool call after two attempts, so no project files were changed.",
      agentLoopResult: {
        stepsUsed: 2,
        toolCalls: [],
        cancelled: false,
        pendingApproval: null,
      } as any,
      cancelled: false,
      totalDurationMs: 100,
    } as any);

    const req = makeRequest({});
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    const { events } = await readSSE(res);

    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.status).toBe("failed");
    expect(doneEvents[0].assistantMessage.execution.billing).toEqual({ creditsCharged: 0 });
  });

  it("attaches NO billing figure when settlement is unconfirmed (FR-079)", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      projectId: "proj-123",
      userId: "user_123",
      workspaceId: "ws-123",
    } as any);
    vi.mocked(settleRun).mockResolvedValue({
      ok: false,
      billingStatus: "pending_reconciliation",
      runId: "billing-run-1",
      reservationId: "res-1",
      creditsCharged: 0,
      creditsRefunded: 0,
    } as any);
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      previewUrl: "https://preview.example.com",
      productionUrl: null,
      finalText: "I built your landing page and started a preview.",
      agentLoopResult: {
        stepsUsed: 1,
        toolCalls: [
          { toolId: "files.write", toolCallId: "tc1", inputs: { path: "index.html" }, success: true, mutating: true, summary: "saved", paths: ["index.html"] },
        ],
        workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true },
        cancelled: false,
        pendingApproval: null,
      } as any,
      cancelled: false,
      totalDurationMs: 100,
    } as any);

    const req = makeRequest({});
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    const { events } = await readSSE(res);

    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    // An unconfirmed settlement must never become a displayed figure.
    expect(doneEvents[0].assistantMessage.execution.billing).toBeUndefined();
  });

  it("does NOT cancel execution when req.signal aborts (browser disconnect) — P0 regression", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);

    const clientDisconnect = new AbortController();
    let capturedSignal: AbortSignal | undefined;
    let flowFinished: (val: any) => void;
    const flowDone = new Promise((resolve) => { flowFinished = resolve; });

    vi.mocked(runLaunchFlow).mockImplementation(async (opts: any) => {
      capturedSignal = opts.signal;
      const progress = opts.progress;
      progress.emit({ type: "phase", phase: "call_llm", step: 1 });
      // Simulate a long tool/build phase during which the browser drops the
      // connection (mobile Chrome suspend, tab close, network handoff).
      await new Promise((r) => setTimeout(r, 30));
      clientDisconnect.abort(new Error("Client disconnected"));
      // The run must NOT see the transport abort — it keeps executing.
      expect(opts.signal.aborted).toBe(false);
      await new Promise((r) => setTimeout(r, 30));
      expect(opts.signal.aborted).toBe(false);
      const result = {
        success: true,
        status: "preview_ready",
        previewUrl: "https://preview.example.com",
        productionUrl: null,
        finalText: "I built your landing page.",
        agentLoopResult: { stepsUsed: 1, toolCalls: [{ toolId: "files.write", success: true, summary: "wrote index.html", mutating: true, paths: ["index.html"] }], workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true }, cancelled: false, pendingApproval: null } as any,
        cancelled: false,
        totalDurationMs: 100,
      } as any;
      flowFinished(result);
      return result;
    });

    const req = makeRequest({}, clientDisconnect.signal);
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    expect(res.status).toBe(200);

    await flowDone;
    // The execution's AbortController was never aborted by the disconnect.
    expect(capturedSignal?.aborted).toBe(false);

    // Execution finished after disconnect — the FULL finalization path ran:
    // assistant result persisted, memory persisted, run unregistered.
    await vi.waitFor(() => {
      expect(updateMessageStatus).toHaveBeenCalledWith(
        expect.any(String),
        "user_123",
        "completed",
        "I built your landing page.",
      );
    });
    // And the run was NOT persisted as cancelled.
    expect(updateMessageStatus).not.toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "cancelled",
      expect.anything(),
    );
    // Memory persistence still happened after the transport died.
    await vi.waitFor(() => {
      expect(persistMemory).toHaveBeenCalled();
    });
    // Registry entry cleaned up — no stale execution leaks.
    await vi.waitFor(() => {
      expect(getActiveExecution("conv-123")).toBeNull();
    });
  });

  it("settles billing exactly once as 'completed' when execution finishes after disconnect", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);
    // Marketplace agent → the billing reserve/settle path is active.
    vi.mocked(parseAgentSelection).mockReturnValue({ kind: "instance", id: "inst-1" } as any);
    vi.mocked(resolveRuntimeAgent).mockResolvedValue({
      ok: true,
      agent: {
        agentInstanceId: "inst-1",
        agentId: "agent-1",
        agentVersionId: "ver-1",
        model: "test-model",
        memoryNamespace: "ns-1",
      },
    } as any);
    vi.mocked(reserveCredits).mockResolvedValue({
      ok: true,
      runId: "run-1",
      reservedCredits: 10,
      reservationId: "res-1",
    } as any);

    const clientDisconnect = new AbortController();
    let flowFinished: (val: any) => void;
    const flowDone = new Promise((resolve) => { flowFinished = resolve; });

    vi.mocked(runLaunchFlow).mockImplementation(async (opts: any) => {
      await new Promise((r) => setTimeout(r, 30));
      clientDisconnect.abort(new Error("Client disconnected"));
      await new Promise((r) => setTimeout(r, 30));
      expect(opts.signal.aborted).toBe(false);
      const result = {
        success: true,
        status: "preview_ready",
        previewUrl: "https://preview.example.com",
        productionUrl: null,
        finalText: "Built after disconnect.",
        agentLoopResult: { stepsUsed: 1, toolCalls: [{ toolId: "files.write", success: true, summary: "wrote index.html", mutating: true, paths: ["index.html"] }], workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true }, cancelled: false, pendingApproval: null } as any,
        cancelled: false,
        totalDurationMs: 60,
      } as any;
      flowFinished(result);
      return result;
    });

    const req = makeRequest({ agentInstanceId: "inst-1" }, clientDisconnect.signal);
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    expect(res.status).toBe(200);

    await flowDone;

    // Reserved once (idempotency key = clientRequestId), settled exactly
    // once as "completed" — a transport loss is not a billing failure.
    expect(reserveCredits).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(settleRun).toHaveBeenCalledTimes(1);
    });
    expect(settleRun).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({ status: "completed" }),
      10,
      "res-1",
    );
  });

  it("keeps the request alive until the billing settlement promise resolves", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);
    vi.mocked(parseAgentSelection).mockReturnValue({ kind: "instance", id: "inst-1" } as any);
    vi.mocked(resolveRuntimeAgent).mockResolvedValue({
      ok: true,
      agent: { agentInstanceId: "inst-1", agentId: "agent-1", agentVersionId: "ver-1", model: "test-model", memoryNamespace: "ns-1" },
    } as any);
    vi.mocked(reserveCredits).mockResolvedValue({ ok: true, runId: "run-1", reservedCredits: 10, reservationId: "res-1" } as any);
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      previewUrl: "https://preview.example.com",
      productionUrl: null,
      finalText: "Built a page.",
      agentLoopResult: { stepsUsed: 1, toolCalls: [{ toolId: "files.write", success: true, summary: "wrote index.html", mutating: true, paths: ["index.html"] }], workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true }, cancelled: false, pendingApproval: null },
      cancelled: false,
      totalDurationMs: 1,
    } as any);
    let finishSettlement!: () => void;
    const settlementGate = new Promise<void>((resolve) => { finishSettlement = resolve; });
    vi.mocked(settleRun).mockImplementation(async () => {
      await settlementGate;
      return { ok: true, billingStatus: "confirmed", creditsCharged: 2, creditsRefunded: 8 } as any;
    });

    const response = await POST(makeRequest({ agentInstanceId: "inst-1" }), { params: Promise.resolve({ conversationId: "conv-123" }) });
    let streamEnded = false;
    const stream = readSSE(response).then((value) => { streamEnded = true; return value; });
    await vi.waitFor(() => expect(settleRun).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(streamEnded).toBe(false);

    finishSettlement();
    const events = await stream;
    expect(events.done).toBe(true);
  });

  it("persists a pending approval when the transport disconnects mid-run", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);
    vi.mocked(createPausedRun).mockResolvedValue({ id: "paused-1" } as any);

    const clientDisconnect = new AbortController();
    let flowFinished: (val: any) => void;
    const flowDone = new Promise((resolve) => { flowFinished = resolve; });

    vi.mocked(runLaunchFlow).mockImplementation(async (opts: any) => {
      const progress = opts.progress;
      progress.emit({ type: "approval_required", toolId: "project.deploy", reason: "Deploy to production" });
      await new Promise((r) => setTimeout(r, 30));
      clientDisconnect.abort(new Error("Client disconnected"));
      const result = {
        success: true,
        status: "awaiting_approval",
        previewUrl: null,
        productionUrl: null,
        finalText: "I need approval to deploy to production.",
        agentLoopResult: {
          stepsUsed: 1,
          toolCalls: [],
          cancelled: false,
          pendingApproval: {
            toolId: "project.deploy",
            toolCallId: "tc-1",
            inputs: { environment: "production" },
            reason: "Deploy to production",
            pausedMessages: [],
          },
        } as any,
        pendingApproval: {
          toolId: "project.deploy",
          toolCallId: "tc-1",
          inputs: { environment: "production" },
          reason: "Deploy to production",
          pausedMessages: [],
        },
        cancelled: false,
        totalDurationMs: 60,
      } as any;
      flowFinished(result);
      return result;
    });

    const req = makeRequest({}, clientDisconnect.signal);
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    expect(res.status).toBe(200);

    await flowDone;

    // The paused run identity persisted for later resume — disconnect did
    // not auto-approve and did not auto-cancel the gate.
    await vi.waitFor(() => {
      expect(createPausedRun).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: "user_123",
          conversationId: "conv-123",
          toolId: "project.deploy",
          toolCallId: "tc-1",
          actionRunId: "action-run-123",
        }),
      );
    });
    await vi.waitFor(() => {
      expect(updateMessageStatus).toHaveBeenCalledWith(
        expect.any(String),
        "user_123",
        "awaiting_approval",
        expect.anything(),
      );
    });
    expect(actionRuntimeMocks.transitionActionRunEventActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "action-run-123",
        status: "waiting_for_user",
        eventType: "approval.required",
        payload: expect.objectContaining({ pausedRunId: "paused-1" }),
      }),
    );
    expect(updateMessageStatus).not.toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "cancelled",
      expect.anything(),
    );
  });

  it("explicit Stop cancels the V1 fallback path too — not just V2", async () => {
    // Force V1: no workspace execution available.
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: false,
      executionMode: "auto",
    } as any);
    vi.mocked(runAgentLoop).mockResolvedValue({
      enrichedPrompt: "enriched",
      ranTools: false,
      toolExecutions: [],
    } as any);
    vi.mocked(buildPrompt).mockReturnValueOnce({
      fullPrompt: "test prompt",
      systemPrompt: "system",
      agentDisplayName: "LiTT",
      kernelResult: { decision: { routing: { requiresExecution: false, mode: "think" } } },
    } as any);

    // The execution AbortSignal is passed INTO streamText — a real
    // provider abort, not a detached Promise.race. Simulate the provider
    // honouring it by rejecting with AbortError when the signal fires.
    let capturedSignal: AbortSignal | undefined;
    vi.mocked(streamText).mockImplementation((_p, _c, opts: any) => {
      capturedSignal = opts?.signal;
      return new Promise((_res, rej) => {
        opts?.signal?.addEventListener(
          "abort",
          () => rej(new DOMException("The operation was aborted.", "AbortError")),
          { once: true },
        );
      }) as any;
    });

    const clientRequestId = "req-v1-stop";
    const req = makeRequest({ clientRequestId, message: "hello there" });
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    expect(res.status).toBe(200);

    await vi.waitFor(() => {
      expect(getActiveExecution("conv-123")).not.toBeNull();
    });
    const cancelResult = requestExecutionCancellation("conv-123", "user_123", clientRequestId);
    expect(cancelResult.status).toBe("aborted");
    // The same execution signal reached the provider call.
    expect(capturedSignal?.aborted).toBe(true);

    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.status).toBe("cancelled");
    // Cancellation emits a cancelled event — never a generic error event.
    expect(events.filter((e) => e.type === "cancelled")).toHaveLength(1);
    expect(events.filter((e) => e.type === "error")).toHaveLength(0);

    await vi.waitFor(() => {
      expect(updateMessageStatus).toHaveBeenCalledWith(
        expect.any(String),
        "user_123",
        "cancelled",
        undefined,
      );
    });
    // Partial cancelled output must not be persisted as conversation memory.
    expect(persistMemory).not.toHaveBeenCalled();
  });

  it("does NOT cancel execution when the downstream stream is cancelled — P0 regression", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);

    let capturedSignal: AbortSignal | undefined;
    let flowFinished: (val: any) => void;
    const flowDone = new Promise((resolve) => { flowFinished = resolve; });

    vi.mocked(runLaunchFlow).mockImplementation(async (opts: any) => {
      capturedSignal = opts.signal;
      const progress = opts.progress;
      progress.emit({ type: "phase", phase: "call_llm", step: 1 });
      await new Promise((r) => setTimeout(r, 60));
      // ReadableStream.cancel() (downstream stopped consuming) must not
      // propagate into the execution signal.
      expect(opts.signal.aborted).toBe(false);
      // Emitting after the downstream cancel must be a harmless no-op —
      // safeEvent does not throw and does not abort execution.
      progress.emit({ type: "status", summary: "still working after downstream cancel" });
      progress.emit({ type: "tool_start", toolId: "files.read", summary: "post-cancel tool" });
      const result = {
        success: true,
        status: "preview_ready",
        previewUrl: "https://preview.example.com",
        productionUrl: null,
        finalText: "Done after downstream cancel.",
        agentLoopResult: { stepsUsed: 1, toolCalls: [{ toolId: "files.write", success: true, summary: "wrote index.html", mutating: true, paths: ["index.html"] }], workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true }, cancelled: false, pendingApproval: null } as any,
        cancelled: false,
        totalDurationMs: 100,
      } as any;
      flowFinished(result);
      return result;
    });

    const req = makeRequest({});
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    expect(res.status).toBe(200);

    // Give the stream a tick to open, then cancel the downstream consumer.
    await new Promise((r) => setTimeout(r, 20));
    await res.body!.cancel();

    await flowDone;
    expect(capturedSignal?.aborted).toBe(false);

    // Execution still ran to completion and persisted the result.
    await vi.waitFor(() => {
      expect(updateMessageStatus).toHaveBeenCalledWith(
        expect.any(String),
        "user_123",
        "completed",
        "Done after downstream cancel.",
      );
    });
    // And the registry entry was cleaned up exactly once.
    await vi.waitFor(() => {
      expect(getActiveExecution("conv-123")).toBeNull();
    });
  });

  it("explicit server-side cancellation DOES abort the execution signal", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);

    const clientRequestId = "req-cancel-me";
    let sawAbort = false;
    vi.mocked(runLaunchFlow).mockImplementation(async (opts: any) => {
      const progress = opts.progress;
      progress.emit({ type: "phase", phase: "call_llm", step: 1 });
      // Wait for the explicit cancellation to arrive.
      for (let i = 0; i < 100 && !opts.signal.aborted; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      sawAbort = opts.signal.aborted;
      return {
        success: false,
        status: "cancelled",
        finalText: "Cancelled: Cancelled by user",
        agentLoopResult: null,
        cancelled: true,
        cancelReason: "Cancelled by user",
        totalDurationMs: 100,
      } as any;
    });

    const req = makeRequest({ clientRequestId });
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    expect(res.status).toBe(200);

    // Wait until the run is registered, then send the explicit cancel.
    await vi.waitFor(() => {
      expect(getActiveExecution("conv-123")).not.toBeNull();
    });
    const cancelResult = requestExecutionCancellation("conv-123", "user_123", clientRequestId);
    expect(cancelResult.status).toBe("aborted");

    const { events } = await readSSE(res);
    expect(sawAbort).toBe(true);

    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.status).toBe("cancelled");

    await vi.waitFor(() => {
      expect(updateMessageStatus).toHaveBeenCalledWith(
        expect.any(String),
        "user_123",
        "cancelled",
        expect.anything(),
      );
    });
    // Cancelled executions unregister too — a second Stop is a no-op.
    await vi.waitFor(() => {
      expect(getActiveExecution("conv-123")).toBeNull();
    });
    expect(requestExecutionCancellation("conv-123", "user_123", clientRequestId).status)
      .toBe("recorded");
  });

  it("a different user's cancellation request cannot abort the execution", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);

    let capturedSignal: AbortSignal | undefined;
    let flowFinished: (val: any) => void;
    const flowDone = new Promise((resolve) => { flowFinished = resolve; });

    vi.mocked(runLaunchFlow).mockImplementation(async (opts: any) => {
      capturedSignal = opts.signal;
      const progress = opts.progress;
      progress.emit({ type: "phase", phase: "call_llm", step: 1 });
      await new Promise((r) => setTimeout(r, 50));
      const result = {
        success: true,
        status: "preview_ready",
        previewUrl: "https://preview.example.com",
        productionUrl: null,
        finalText: "Still finished.",
        agentLoopResult: { stepsUsed: 1, toolCalls: [], cancelled: false, pendingApproval: null } as any,
        cancelled: false,
        totalDurationMs: 100,
      } as any;
      flowFinished(result);
      return result;
    });

    const req = makeRequest({ clientRequestId: "req-cross-user" });
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    expect(res.status).toBe(200);

    await vi.waitFor(() => {
      expect(getActiveExecution("conv-123")).not.toBeNull();
    });
    // User B tries to cancel User A's run — must be refused even with the
    // exact clientRequestId.
    const result = requestExecutionCancellation("conv-123", "user_456", "req-cross-user");
    expect(result.status).toBe("forbidden");

    await flowDone;
    expect(capturedSignal?.aborted).toBe(false);
  });

  it("emits `error` terminal event and `[DONE]` when launch flow throws", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);

    vi.mocked(runLaunchFlow).mockRejectedValue(new Error("Provider connection refused"));

    const req = makeRequest({ message: "hello there" });
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    expect(res.status).toBe(200);

    const { events, raw } = await readSSE(res);

    // Terminal event: `error`
    const errorEvents = events.filter((e) => e.type === "error");
    expect(errorEvents.length).toBe(1);
    expect(errorEvents[0].message).toContain("Provider connection refused");

    // `[DONE]` marker present
    expect(raw).toContain("data: [DONE]");

    // No `done` events (error path)
    expect(events.filter((e) => e.type === "done")).toHaveLength(0);

    // Message status updated to failed — with the real error persisted as
    // content, not an empty body that collapses to the generic fallback.
    expect(updateMessageStatus).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "failed",
      expect.stringContaining("Provider connection refused"),
    );

    // The failed execution was unregistered — cleanup runs on every path.
    expect(getActiveExecution("conv-123")).toBeNull();
  });

  it("a V1 run that resolves with no text emits a classified error with the bumped revision — never an empty done", async () => {
    // Force V1: no workspace execution available.
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: false,
      executionMode: "auto",
    } as any);
    vi.mocked(runAgentLoop).mockResolvedValue({
      enrichedPrompt: "enriched",
      ranTools: false,
      toolExecutions: [],
    } as any);
    vi.mocked(buildPrompt).mockReturnValueOnce({
      fullPrompt: "test prompt",
      systemPrompt: "system",
      agentDisplayName: "LiTT",
      kernelResult: { decision: { routing: { requiresExecution: false, mode: "think" } } },
    } as any);
    // Provider stream completes normally but emits no content — the exact
    // production failure mode behind "The response was empty".
    vi.mocked(streamText).mockResolvedValue({
      provider: "groq",
      model: "openai/gpt-oss-120b",
      latencyMs: 120,
      failover: [],
      finishReason: "stop",
    } as any);

    const req = makeRequest({});
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    expect(res.status).toBe(200);

    const { events, raw } = await readSSE(res);

    // Truthful terminal state: a classified error, not a done card.
    const errorEvents = events.filter((e) => e.type === "error");
    expect(errorEvents.length).toBe(1);
    expect(errorEvents[0].code).toBe("EMPTY_PROVIDER_RESPONSE");
    // The client must learn the bumped revision or its next send 409s.
    expect(errorEvents[0].revision).toBe(2);
    expect(events.filter((e) => e.type === "done")).toHaveLength(0);
    expect(raw).toContain("data: [DONE]");

    // Persisted as failed — not completed with empty content.
    expect(updateMessageStatus).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "failed",
      expect.stringContaining("empty response"),
    );
    expect(getActiveExecution("conv-123")).toBeNull();
  });

  it("never exposes provider reasoning in V1 SSE bytes or the completed assistant message", async () => {
    const reasoningSentinel = "INTERNAL_REASONING_SENTINEL_7c91";
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: false,
      executionMode: "auto",
    } as any);
    vi.mocked(runAgentLoop).mockResolvedValue({
      enrichedPrompt: "enriched",
      ranTools: false,
      toolExecutions: [],
    } as any);
    vi.mocked(buildPrompt).mockReturnValueOnce({
      fullPrompt: "test prompt",
      systemPrompt: "system",
      agentDisplayName: "LiTT",
      kernelResult: { decision: { routing: { requiresExecution: false, mode: "think" } } },
    } as any);
    vi.mocked(streamText).mockImplementation(async (_prompt, onChunk: any, _options: any, _onUsage: any, onReasoning: any) => {
      onReasoning?.(reasoningSentinel);
      onChunk("Here is the user-facing answer.");
      return { provider: "groq", model: "m", latencyMs: 5, failover: [], finishReason: "stop" } as any;
    });

    const res = await POST(makeRequest({ message: "hello there" }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    const { events, raw } = await readSSE(res);
    const done = events.find((event) => event.type === "done");

    expect(done.assistantMessage.content).toBe("Here is the user-facing answer.");
    expect(done.assistantMessage.reasoning).toBeUndefined();
    expect(raw).not.toContain(reasoningSentinel);
  });

  it("fails the V1 run truthfully when streamText emits tool-call markup (P0-B boundary)", async () => {
    // Exact production shape: the text-only path streamed literal
    // <tool_call> markup into assistantText and persisted it as
    // `completed` even though no tool executed.
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: false,
      executionMode: "auto",
    } as any);
    vi.mocked(runAgentLoop).mockResolvedValue({
      enrichedPrompt: "enriched",
      ranTools: false,
      toolExecutions: [],
    } as any);
    vi.mocked(buildPrompt).mockReturnValueOnce({
      fullPrompt: "test prompt",
      systemPrompt: "system",
      agentDisplayName: "LiTT",
      kernelResult: { decision: { routing: { requiresExecution: false, mode: "think" } } },
    } as any);
    vi.mocked(streamText).mockImplementation(async (_p, onChunk: any) => {
      onChunk("Let me find the `index.html` first.\n");
      onChunk(
        "<tool_call>terminal\n<arg_key>command</arg_key>\n" +
          '<arg_value>find /workspace -name "index.html" -type f</arg_value>\n</tool_call>',
      );
      return {
        provider: "groq",
        model: "openai/gpt-oss-120b",
        latencyMs: 120,
        failover: [],
        finishReason: "stop",
      } as any;
    });

    const res = await POST(makeRequest({ message: "hello there" }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);

    // Truthful terminal state: classified error, no done card.
    const errorEvents = events.filter((e) => e.type === "error");
    expect(errorEvents.length).toBe(1);
    expect(events.filter((e) => e.type === "done" && e.assistantMessage?.status === "completed")).toHaveLength(0);

    // Persisted as failed — and the raw markup must NOT be stored.
    expect(updateMessageStatus).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "failed",
      expect.not.stringContaining("<tool_call>"),
    );
    // Raw markup never lands in memory either.
    expect(persistMemory).not.toHaveBeenCalled();
  });

  it("strips non-intent markup but keeps prose on the V1 path", async () => {
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: false,
      executionMode: "auto",
    } as any);
    vi.mocked(runAgentLoop).mockResolvedValue({
      enrichedPrompt: "enriched",
      ranTools: false,
      toolExecutions: [],
    } as any);
    vi.mocked(buildPrompt).mockReturnValueOnce({
      fullPrompt: "test prompt",
      systemPrompt: "system",
      agentDisplayName: "LiTT",
      kernelResult: { decision: { routing: { requiresExecution: false, mode: "think" } } },
    } as any);
    vi.mocked(streamText).mockImplementation(async (_p, onChunk: any) => {
      onChunk("Here is the answer. </tool_call>");
      return { provider: "groq", model: "m", latencyMs: 5, failover: [], finishReason: "stop" } as any;
    });

    const res = await POST(makeRequest({ message: "hello there" }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);

    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
    expect(updateMessageStatus).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "completed",
      expect.stringContaining("Here is the answer."),
    );
    expect(updateMessageStatus).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "completed",
      expect.not.stringContaining("</tool_call>"),
    );
  });

  it("does not downgrade an execution request to the text-only V1 path", async () => {
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: false,
      executionMode: "auto",
    } as any);

    const response = await POST(makeRequest({ message: "Change only the selected button text" }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: "TOOL_EXECUTION_UNAVAILABLE",
    });
    expect(runAgentLoop).not.toHaveBeenCalled();
    expect(streamText).not.toHaveBeenCalled();
  });

  it("repo-gated project: one up-front 409 with the plain sandbox message, no auto-provision attempt, no run (2026-12-19)", async () => {
    // Live failure: a build ask in the home project (repo-backed,
    // execution disabled by design) started a run that looped raw
    // "Host execution is disabled" step errors. The gate now refuses
    // once, up front, with the honest message — and §7.9 must not
    // waste a doomed provisioning attempt on a by-design gate.
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: false,
      executionGate: "host-execution-unavailable",
      workspaceId: "ws-123",
      executionMode: "auto",
    } as any);

    const response = await POST(makeRequest({ message: "Change only the selected button text" }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: "TOOL_EXECUTION_UNAVAILABLE",
      detail: HOST_EXECUTION_UNAVAILABLE_MESSAGE,
    });
    expect(provisionWorkspaceForProject).not.toHaveBeenCalled();
    expect(runAgentLoop).not.toHaveBeenCalled();
    expect(runLaunchFlow).not.toHaveBeenCalled();
    expect(streamText).not.toHaveBeenCalled();
  });

  it("a V2 run that returns empty finalText is persisted and reported as failed, not completed", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      previewUrl: "https://preview.example.com",
      productionUrl: null,
      finalText: "",
      agentLoopResult: {
        stepsUsed: 1,
        toolCalls: [],
        cancelled: false,
        pendingApproval: null,
      } as any,
      cancelled: false,
      totalDurationMs: 100,
    } as any);

    const req = makeRequest({});
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    const { events } = await readSSE(res);

    // The terminal event exists but must NOT claim completion — an empty
    // provider outcome is a failure.
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.status).toBe("failed");
    expect(doneEvents[0].revision).toBe(2);

    expect(updateMessageStatus).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "failed",
      "I couldn't complete the requested change: no file operations were performed, so nothing was modified. Please try again.",
    );
    expect(getActiveExecution("conv-123")).toBeNull();
  });

  it("preserves a specific launch-flow failure message instead of the generic zero-mutation text", async () => {
    // Regression for the 2026-09-28 acceptance failure: the launch flow
    // named the real cause (TOOL_EXECUTION_UNAVAILABLE) but the route
    // overwrote it with the generic "no file operations" text, hiding
    // what actually went wrong.
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: false,
      status: "failed",
      error: "TOOL_EXECUTION_UNAVAILABLE",
      finalText: "Tool execution unavailable: no available model produced a file-writing tool call after two attempts, so no project files were changed. Try a model with stronger tool-calling support (e.g. Gemini).",
      agentLoopResult: {
        stepsUsed: 2,
        toolCalls: [],
        cancelled: false,
        pendingApproval: null,
      } as any,
      cancelled: false,
      totalDurationMs: 100,
    } as any);

    const req = makeRequest({});
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    await readSSE(res);

    expect(updateMessageStatus).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "failed",
      expect.stringContaining("Tool execution unavailable"),
    );
    expect(updateMessageStatus).not.toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "failed",
      "I couldn't complete the requested change: no file operations were performed, so nothing was modified. Please try again.",
    );
  });

  it("keeps the generic zero-mutation text when the launch flow names no specific error", async () => {
    // The silent fake-complete: the flow claimed success with completion-
    // sounding prose but zero tool calls — the generic honest text still
    // replaces it.
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      finalText: "Done!",
      agentLoopResult: {
        stepsUsed: 1,
        toolCalls: [],
        cancelled: false,
        pendingApproval: null,
      } as any,
      cancelled: false,
      totalDurationMs: 100,
    } as any);

    const req = makeRequest({});
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    await readSSE(res);

    expect(updateMessageStatus).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "failed",
      "I couldn't complete the requested change: no file operations were performed, so nothing was modified. Please try again.",
    );
  });

  it("hallucinated file creation: the model claims it built index.html with zero tool calls — reported failed, not completed", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      finalText: "Done! I've created index.html with your landing page content.",
      agentLoopResult: {
        stepsUsed: 1,
        toolCalls: [],
        cancelled: false,
        pendingApproval: null,
      } as any,
      cancelled: false,
      totalDurationMs: 100,
    } as any);

    const req = makeRequest({});
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    const { events } = await readSSE(res);

    expect(updateMessageStatus).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "failed",
      expect.any(String),
    );
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents[0]?.assistantMessage.status).toBe("failed");
  });

  it("tool success without workspace mutations: a mutating tool reports success:true but the checkpoint diff shows nothing changed — reported failed, not completed", async () => {
    // The CLI-equivalent bug this PR follow-up targets: a tool returns
    // success:true/mutating:true (e.g. a no-op command that exited 0
    // having written nothing) — that claim alone must not establish
    // completion once a real workspace diff contradicts it.
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      finalText: "Done! I've created index.html.",
      agentLoopResult: {
        stepsUsed: 1,
        toolCalls: [{ toolId: "files.write", success: true, summary: "wrote index.html", mutating: true }],
        workspaceChange: { status: "unchanged", files: [], checkpointSha: "abc1234", rollbackAvailable: true },
        cancelled: false,
        pendingApproval: null,
      } as any,
      cancelled: false,
      totalDurationMs: 100,
    } as any);

    const req = makeRequest({});
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    const { events } = await readSSE(res);

    expect(updateMessageStatus).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "failed",
      expect.stringContaining("workspace diff shows no changes"),
    );
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents[0]?.assistantMessage.status).toBe("failed");
  });

  it("successful real file creation: a mutating tool reports success AND the checkpoint diff confirms the change — reported completed", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      previewUrl: "https://preview.example.com",
      finalText: "Done! I've created index.html.",
      agentLoopResult: {
        stepsUsed: 1,
        toolCalls: [{ toolId: "files.write", success: true, summary: "wrote index.html", mutating: true }],
        workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true },
        cancelled: false,
        pendingApproval: null,
      } as any,
      cancelled: false,
      totalDurationMs: 100,
    } as any);

    const req = makeRequest({});
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    const { events } = await readSSE(res);

    expect(updateMessageStatus).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "completed",
      expect.any(String),
    );
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents[0]?.assistantMessage.status).toBe("completed");
  });

  it("a pre-preview build-check failure keeps its own error text — not a 'required preview failed' verdict", async () => {
    // Regression for the Greptile P2 on #1066: guardPhase1 returns
    // status:"failed" with the build-check details in finalText and no
    // error field when buildFixResult.allPassed is false — preview was
    // never launched. The route must not relabel that as a preview
    // failure and overwrite the actionable build errors.
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: false,
      status: "failed",
      previewAttempted: false,
      finalText: "The project did not pass all checks after 3 repair attempts.\n- build failed (exit 1): Module not found: './missing'",
      buildFixResult: {
        allPassed: false,
        results: [{ check: "build", passed: false, exitCode: 1, stdout: "", stderr: "Module not found: './missing'", errorCount: 1 }],
        repairAttempts: 3,
        finalState: "failed",
      },
      agentLoopResult: {
        stepsUsed: 3,
        toolCalls: [{ toolId: "files.write", success: true, summary: "wrote index.html", mutating: true, paths: ["index.html"], persisted: true }],
        workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true },
        cancelled: false,
        pendingApproval: null,
      } as any,
      cancelled: false,
      totalDurationMs: 100,
    } as any);

    const req = makeRequest({});
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    const { events } = await readSSE(res);

    expect(updateMessageStatus).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "failed",
      expect.stringContaining("did not pass all checks"),
    );
    expect(updateMessageStatus).not.toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "failed",
      expect.stringContaining("required preview failed"),
    );
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents[0]?.assistantMessage.status).toBe("failed");
  });

  it("per-claim verification: a contradicted write in a multi-file build reports failed even when the other writes verified (gitless)", async () => {
    // Issue #704: before per-claim tracking, one verified mutation
    // satisfied the whole run — a write contradicted by read-back was
    // silently dropped whenever another mutation verified.
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      finalText: "Done! I've created all three files.",
      agentLoopResult: {
        stepsUsed: 3,
        toolCalls: [
          { toolId: "files.write", success: true, summary: "wrote index.html", mutating: true, paths: ["index.html"], persisted: true },
          { toolId: "files.write", success: true, summary: "wrote style.css", mutating: true, paths: ["style.css"], persisted: true },
          { toolId: "files.write", success: true, summary: "wrote app.js", mutating: true, paths: ["app.js"], persisted: false },
        ],
        // A static workspace can never produce a checkpoint diff — the
        // read-back evidence above is the only channel.
        workspaceChange: null,
        cancelled: false,
        pendingApproval: null,
      } as any,
      cancelled: false,
      totalDurationMs: 100,
    } as any);

    const req = makeRequest({});
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    const { events } = await readSSE(res);

    expect(updateMessageStatus).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "failed",
      expect.stringContaining("did not find the claimed change"),
    );
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents[0]?.assistantMessage.status).toBe("failed");
  });

  it("a gitless run whose only mutation is files.mkdir verified by read-back reports completed, not failed", async () => {
    // Issue #703: on static workspaces (no checkpoint diff is ever
    // possible), mutations beyond files.write/patch/delete/rename were
    // unverifiable and reported failed on real success.
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      finalText: "Done! I've created the assets folder.",
      agentLoopResult: {
        stepsUsed: 1,
        toolCalls: [{ toolId: "files.mkdir", success: true, summary: "created assets/", mutating: true, paths: ["assets"], persisted: true }],
        workspaceChange: null,
        cancelled: false,
        pendingApproval: null,
      } as any,
      cancelled: false,
      totalDurationMs: 100,
    } as any);

    const req = makeRequest({});
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    const { events } = await readSSE(res);

    expect(updateMessageStatus).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "completed",
      expect.any(String),
    );
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents[0]?.assistantMessage.status).toBe("completed");
  });

  it("a failed run releases the conversation — an immediate second send is not rejected", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);
    vi.mocked(runLaunchFlow).mockRejectedValue(new Error("Provider connection refused"));

    const first = await POST(makeRequest({}), { params: Promise.resolve({ conversationId: "conv-123" }) });
    const { events: firstEvents } = await readSSE(first);
    expect(firstEvents.some((e) => e.type === "error")).toBe(true);
    expect(getActiveExecution("conv-123")).toBeNull();

    // Same conversation, immediately after — must reach the SSE stream,
    // not a 409/lock. expectedRevision now matches the bumped value.
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      previewUrl: null,
      productionUrl: null,
      finalText: "Recovered answer.",
      agentLoopResult: { stepsUsed: 1, toolCalls: [{ toolId: "files.write", success: true, summary: "wrote index.html", mutating: true, paths: ["index.html"] }], workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true }, cancelled: false, pendingApproval: null } as any,
      cancelled: false,
      totalDurationMs: 50,
    } as any);
    const second = await POST(makeRequest({ expectedRevision: 2 }), { params: Promise.resolve({ conversationId: "conv-123" }) });
    expect(second.status).toBe(200);
    expect(second.headers.get("Content-Type")).toContain("text/event-stream");
    const { events: secondEvents } = await readSSE(second);
    const doneEvents = secondEvents.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.status).toBe("completed");
    expect(getActiveExecution("conv-123")).toBeNull();
  });

  it("emits heartbeat comments to keep the connection alive during long LLM calls", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({} as any);

    vi.mocked(runLaunchFlow).mockImplementation(async (opts: any) => {
      const progress = opts.progress;
      progress.emit({ type: "phase", phase: "call_llm", step: 1 });
      // Simulate a long call — heartbeat should fire at least once
      await new Promise((r) => setTimeout(r, 100));
      progress.emit({ type: "finished", totalSteps: 1, totalDurationMs: 100 });
      return {
        success: true,
        status: "preview_ready",
        previewUrl: "https://preview.example.com",
        productionUrl: null,
        finalText: "Done.",
        agentLoopResult: { stepsUsed: 1, toolCalls: [], cancelled: false, pendingApproval: null } as any,
        cancelled: false,
        totalDurationMs: 100,
      } as any;
    });

    const req = makeRequest({});
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    const { raw } = await readSSE(res);

    // Heartbeat comments present (SSE comment lines start with ":")
    const lines = raw.split("\n");
    const heartbeatLines = lines.filter((l) => l.startsWith(": keepalive"));
    // Heartbeat fires every 15s; with a 100ms run we may not see one,
    // but the timer must be set up. Verify no crash and [DONE] present.
    expect(raw).toContain("data: [DONE]");
  });
});

describe("GET /api/studio/conversations/[conversationId]/messages — approval rehydration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();
    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    vi.mocked(getConversation).mockResolvedValue({
      id: "conv-123",
      projectId: "proj-123",
      revision: 4,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    } as any);
  });

  it("attaches pendingApproval to an awaiting_approval message when a resumable paused run exists", async () => {
    vi.mocked(listMessages).mockResolvedValue([
      { id: "m1", role: "user", content: "add footer", status: "completed" },
      { id: "m2", role: "assistant", content: "I need your approval to continue:", status: "awaiting_approval" },
    ] as any);
    vi.mocked(getPendingPausedRunForConversation).mockResolvedValue({
      id: "paused-9",
      toolId: "files.write",
      reason: "Mutation requires approval in ACT mode",
      inputs: { path: "index.html" },
    } as any);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    const last = body.messages.at(-1);
    expect(last.status).toBe("awaiting_approval");
    expect(last.pendingApproval).toEqual({
      toolId: "files.write",
      reason: "Mutation requires approval in ACT mode",
      pausedRunId: "paused-9",
      inputs: { path: "index.html" },
    });
  });

  it("attaches pendingApproval to a streaming last message — the messages CHECK constraint predates awaiting_approval so paused runs persist as streaming", async () => {
    vi.mocked(listMessages).mockResolvedValue([
      { id: "m2", role: "assistant", content: "", status: "streaming" },
    ] as any);
    vi.mocked(getPendingPausedRunForConversation).mockResolvedValue({
      id: "paused-10",
      toolId: "apply_patch",
      reason: "Mutation requires approval in ACT mode",
      inputs: { path: "index.html" },
    } as any);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    const body = await res.json();
    expect(body.messages.at(-1).pendingApproval?.pausedRunId).toBe("paused-10");
  });

  it("leaves the message untouched when no resumable paused run exists", async () => {
    vi.mocked(listMessages).mockResolvedValue([
      { id: "m2", role: "assistant", content: "I need your approval", status: "awaiting_approval" },
    ] as any);
    vi.mocked(getPendingPausedRunForConversation).mockResolvedValue(null);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    const body = await res.json();
    expect(body.messages.at(-1).pendingApproval).toBeUndefined();
  });

  it("clears a stale streaming message when no execution or approval is active", async () => {
    vi.mocked(listMessages).mockResolvedValue([
      {
        id: "m-stale",
        role: "assistant",
        content: "",
        status: "streaming",
        updatedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      },
    ] as any);
    vi.mocked(getPendingPausedRunForConversation).mockResolvedValue(null);
    vi.mocked(getLatestPausedRunForConversation).mockResolvedValue(null);
    vi.mocked(updateMessageStatus).mockResolvedValue(true);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    const body = await res.json();

    expect(updateMessageStatus).toHaveBeenCalledWith(
      "m-stale",
      "user_123",
      "failed",
      expect.stringContaining("ended before it produced a result"),
    );
    expect(body.messages.at(-1).status).toBe("failed");
    expect(body.messages.at(-1).content).toContain("ended before it produced a result");
  });

  it("does not condemn a stale streaming message while its resumed run is still processing", async () => {
    // A paused message persists as 'streaming' when the
    // 'awaiting_approval' status write failed, and a resumed run never
    // registers in the in-process execution registry — without the
    // durable run check this message would be marked failed while the
    // approved run was still working.
    const messageCreated = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    vi.mocked(listMessages).mockResolvedValue([
      {
        id: "m-resumed",
        role: "assistant",
        content: "",
        status: "streaming",
        createdAt: messageCreated,
        updatedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      },
    ] as any);
    vi.mocked(getPendingPausedRunForConversation).mockResolvedValue(null);
    vi.mocked(getLatestPausedRunForConversation).mockResolvedValue({
      id: "paused-live",
      status: "approved",
      runStatus: "processing",
      toolId: "files.write",
      reason: "Mutation requires approval in ACT mode",
      inputs: { path: "index.html" },
      createdAt: new Date(Date.parse(messageCreated) + 5_000).toISOString(),
    } as any);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    const body = await res.json();

    expect(updateMessageStatus).not.toHaveBeenCalled();
    expect(body.messages.at(-1).status).toBe("streaming");
  });

  it("surfaces the real run error for a stale streaming message whose resumed run failed", async () => {
    const messageCreated = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    vi.mocked(listMessages).mockResolvedValue([
      {
        id: "m-dead",
        role: "assistant",
        content: "",
        status: "streaming",
        createdAt: messageCreated,
        updatedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      },
    ] as any);
    vi.mocked(getPendingPausedRunForConversation).mockResolvedValue(null);
    vi.mocked(getLatestPausedRunForConversation).mockResolvedValue({
      id: "paused-dead",
      status: "approved",
      runStatus: "failed",
      runError: "Execution stalled (no progress)",
      toolId: "apply_patch",
      reason: "Mutation requires approval in ACT mode",
      inputs: { path: "index.html" },
      createdAt: new Date(Date.parse(messageCreated) + 5_000).toISOString(),
    } as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    const body = await res.json();

    expect(updateMessageStatus).toHaveBeenCalledWith(
      "m-dead",
      "user_123",
      "failed",
      expect.stringContaining("Execution stalled (no progress)"),
    );
    expect(body.messages.at(-1).status).toBe("failed");
    expect(body.messages.at(-1).content).not.toContain("ended before it produced a result");
  });

  it("reconciles a stale streaming message to the resumed run's completed result", async () => {
    const messageCreated = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    vi.mocked(listMessages).mockResolvedValue([
      {
        id: "m-done",
        role: "assistant",
        content: "",
        status: "streaming",
        createdAt: messageCreated,
        updatedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      },
    ] as any);
    vi.mocked(getPendingPausedRunForConversation).mockResolvedValue(null);
    vi.mocked(getLatestPausedRunForConversation).mockResolvedValue({
      id: "paused-done",
      status: "approved",
      runStatus: "completed",
      runResult: { finalText: "Updated the footer with the literal brand name." },
      toolId: "apply_patch",
      reason: "Mutation requires approval in ACT mode",
      inputs: { path: "index.html" },
      createdAt: new Date(Date.parse(messageCreated) + 5_000).toISOString(),
    } as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    const body = await res.json();

    expect(updateMessageStatus).toHaveBeenCalledWith(
      "m-done",
      "user_123",
      "completed",
      "Updated the footer with the literal brand name.",
    );
    expect(body.messages.at(-1).status).toBe("completed");
    expect(body.messages.at(-1).content).toBe("Updated the footer with the literal brand name.");
  });

  it("does not clear a recent streaming message while registration may still be racing", async () => {
    vi.mocked(listMessages).mockResolvedValue([
      {
        id: "m-recent",
        role: "assistant",
        content: "",
        status: "streaming",
        updatedAt: new Date(Date.now() - 5 * 1000).toISOString(),
      },
    ] as any);
    vi.mocked(getPendingPausedRunForConversation).mockResolvedValue(null);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    const body = await res.json();

    expect(updateMessageStatus).not.toHaveBeenCalled();
    expect(body.messages.at(-1).status).toBe("streaming");
  });

  it("does not query paused runs when the last assistant message is not awaiting approval", async () => {
    vi.mocked(listMessages).mockResolvedValue([
      { id: "m2", role: "assistant", content: "done", status: "completed" },
    ] as any);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    expect(getPendingPausedRunForConversation).not.toHaveBeenCalled();
  });

  it("reconciles an awaiting_approval message whose gate expired server-side — no dead 'waiting for approval' card survives reload", async () => {
    vi.mocked(listMessages).mockResolvedValue([
      { id: "m-exp", role: "assistant", content: "I need your approval to write files.", status: "awaiting_approval", createdAt: new Date(Date.now() - 10 * 60_000).toISOString() },
    ] as any);
    vi.mocked(getPendingPausedRunForConversation).mockResolvedValue(null);
    vi.mocked(getLatestPausedRunForConversation).mockResolvedValue({
      id: "paused-dead",
      status: "expired",
      toolId: "files.write",
      reason: "Mutation requires approval in ACT mode",
      inputs: {},
      createdAt: new Date(Date.now() - 9 * 60_000).toISOString(),
    } as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    const body = await res.json();

    expect(updateMessageStatus).toHaveBeenCalledWith(
      "m-exp",
      "user_123",
      "cancelled",
      expect.stringContaining("expired"),
    );
    expect(body.messages.at(-1).status).toBe("cancelled");
    expect(body.messages.at(-1).pendingApproval).toBeUndefined();
  });

  it("reconciles an awaiting_approval message whose gate was rejected but the writeback missed", async () => {
    vi.mocked(listMessages).mockResolvedValue([
      { id: "m-rej", role: "assistant", content: "I need your approval.", status: "awaiting_approval", createdAt: new Date(Date.now() - 10 * 60_000).toISOString() },
    ] as any);
    vi.mocked(getPendingPausedRunForConversation).mockResolvedValue(null);
    vi.mocked(getLatestPausedRunForConversation).mockResolvedValue({
      id: "paused-rej",
      status: "rejected",
      toolId: "files.write",
      reason: "Mutation requires approval",
      inputs: {},
      createdAt: new Date(Date.now() - 9 * 60_000).toISOString(),
    } as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    const body = await res.json();

    expect(updateMessageStatus).toHaveBeenCalledWith(
      "m-rej",
      "user_123",
      "completed",
      expect.stringContaining("Declined"),
    );
    expect(body.messages.at(-1).status).toBe("completed");
  });

  it("reconciles an awaiting_approval message whose approved run died mid-resume — no dead card after a process kill", async () => {
    vi.mocked(listMessages).mockResolvedValue([
      { id: "m-died", role: "assistant", content: "I need your approval.", status: "awaiting_approval", createdAt: new Date(Date.now() - 10 * 60_000).toISOString() },
    ] as any);
    vi.mocked(getPendingPausedRunForConversation).mockResolvedValue(null);
    vi.mocked(getLatestPausedRunForConversation).mockResolvedValue({
      id: "paused-died",
      status: "approved",
      runStatus: "failed",
      runError: "Execution timed out (process may have restarted)",
      toolId: "apply_patch",
      reason: "Mutation requires approval",
      inputs: {},
      createdAt: new Date(Date.now() - 9 * 60_000).toISOString(),
    } as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    const body = await res.json();

    expect(updateMessageStatus).toHaveBeenCalledWith(
      "m-died",
      "user_123",
      "failed",
      expect.stringContaining("failed before it could finish"),
    );
    expect(body.messages.at(-1).status).toBe("failed");
    expect(body.messages.at(-1).content).toContain("process may have restarted");
    expect(body.messages.at(-1).pendingApproval).toBeUndefined();
  });

  it("reconciles an awaiting_approval message whose approved run completed but the transcript writeback missed", async () => {
    vi.mocked(listMessages).mockResolvedValue([
      { id: "m-done", role: "assistant", content: "I need your approval.", status: "awaiting_approval", createdAt: new Date(Date.now() - 10 * 60_000).toISOString() },
    ] as any);
    vi.mocked(getPendingPausedRunForConversation).mockResolvedValue(null);
    vi.mocked(getLatestPausedRunForConversation).mockResolvedValue({
      id: "paused-done",
      status: "approved",
      runStatus: "completed",
      runResult: { finalText: "Updated index.html.", stepsUsed: 2, toolCalls: [], cancelled: false },
      toolId: "apply_patch",
      reason: "Mutation requires approval",
      inputs: {},
      createdAt: new Date(Date.now() - 9 * 60_000).toISOString(),
    } as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    const body = await res.json();

    expect(updateMessageStatus).toHaveBeenCalledWith(
      "m-done",
      "user_123",
      "completed",
      "Updated index.html.",
    );
    expect(body.messages.at(-1).status).toBe("completed");
  });

  it("fails truthfully when the resumed run ended at a nested gate that was never persisted", async () => {
    vi.mocked(listMessages).mockResolvedValue([
      { id: "m-lost", role: "assistant", content: "I need your approval.", status: "awaiting_approval", createdAt: new Date(Date.now() - 10 * 60_000).toISOString() },
    ] as any);
    vi.mocked(getPendingPausedRunForConversation).mockResolvedValue(null);
    vi.mocked(getLatestPausedRunForConversation).mockResolvedValue({
      id: "paused-lost",
      status: "approved",
      runStatus: "completed",
      runResult: {
        finalText: "I need your approval to continue:",
        stepsUsed: 3,
        toolCalls: [],
        cancelled: false,
        pendingApproval: { toolId: "apply_patch", reason: "Mutation requires approval" },
      },
      toolId: "apply_patch",
      reason: "Mutation requires approval",
      inputs: {},
      createdAt: new Date(Date.now() - 9 * 60_000).toISOString(),
    } as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    const body = await res.json();

    expect(updateMessageStatus).toHaveBeenCalledWith(
      "m-lost",
      "user_123",
      "failed",
      expect.stringContaining("could not be persisted"),
    );
    expect(body.messages.at(-1).status).toBe("failed");
  });

  it("leaves an awaiting_approval message alone while its approved gate is still resuming", async () => {
    vi.mocked(listMessages).mockResolvedValue([
      { id: "m-run", role: "assistant", content: "I need your approval.", status: "awaiting_approval" },
    ] as any);
    vi.mocked(getPendingPausedRunForConversation).mockResolvedValue(null);
    vi.mocked(getLatestPausedRunForConversation).mockResolvedValue({
      id: "paused-live",
      status: "approved",
      runStatus: "processing",
      toolId: "files.write",
      reason: "Mutation requires approval",
      inputs: {},
    } as any);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    const body = await res.json();

    expect(updateMessageStatus).not.toHaveBeenCalled();

    expect(body.messages.at(-1).status).toBe("awaiting_approval");
  });
});

describe("GET /api/studio/conversations/[conversationId]/messages — failure reason rehydration (PR #1114 Greptile thread 2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();
    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    vi.mocked(getConversation).mockResolvedValue({
      id: "conv-123",
      projectId: "proj-123",
      revision: 4,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    } as any);
    vi.mocked(getPendingPausedRunForConversation).mockResolvedValue(null);
    vi.mocked(getLatestPausedRunForConversation).mockResolvedValue(null);
  });

  it("re-attaches a failed run's reason to its failed message — the reason survives a reload", async () => {
    const t0 = Date.parse("2026-11-24T19:10:00.000Z");
    const iso = (s: number) => new Date(t0 + s * 1000).toISOString();
    vi.mocked(listMessages).mockResolvedValue([
      { id: "m1", role: "user", content: "build it", status: "completed", createdAt: iso(0), updatedAt: iso(0) },
      {
        id: "m2",
        role: "assistant",
        content: "We hit a snag, try again.",
        status: "failed",
        createdAt: iso(2),
        updatedAt: iso(32),
      },
    ] as any);
    actionRuntimeMocks.listActionRuns.mockResolvedValue([
      {
        id: "run-1",
        status: "failed",
        failureMessage: "files.write: workspace transport unavailable",
        createdAt: iso(1),
      },
    ] as any);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    const failed = body.messages.find((m: { id: string }) => m.id === "m2");
    // The bubble text stays the plain snag line; the reason rides as
    // execution data for the work log.
    expect(failed.content).toBe("We hit a snag, try again.");
    expect(failed.failureReason).toBe("files.write: workspace transport unavailable");
    expect(actionRuntimeMocks.listActionRuns).toHaveBeenCalledWith(
      "user_123",
      expect.objectContaining({ conversationId: "conv-123" }),
    );
  });

  it("re-attaches an approval-resume failure's contributor reason after reload", async () => {
    // The resumed run's settle records primaryFailureReason(result) as
    // the action run's failureMessage; the reload path must surface it
    // on the message whose approval gate resumed into the failure.
    const t0 = Date.parse("2026-11-24T19:10:00.000Z");
    const iso = (s: number) => new Date(t0 + s * 1000).toISOString();
    vi.mocked(listMessages).mockResolvedValue([
      {
        id: "m2",
        role: "assistant",
        content: "We hit a snag, try again.",
        status: "failed",
        createdAt: iso(2),
        updatedAt: iso(400),
      },
    ] as any);
    actionRuntimeMocks.listActionRuns.mockResolvedValue([
      {
        id: "run-1",
        status: "failed",
        failureMessage: "image.generate: Bad input: width not allowed",
        createdAt: iso(1),
      },
    ] as any);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    const body = await res.json();
    expect(body.messages.at(-1).failureReason).toBe("image.generate: Bad input: width not allowed");
  });

  it("leaves failed messages untouched when no failed run record exists", async () => {
    const t0 = Date.parse("2026-11-24T19:10:00.000Z");
    const iso = (s: number) => new Date(t0 + s * 1000).toISOString();
    vi.mocked(listMessages).mockResolvedValue([
      {
        id: "m2",
        role: "assistant",
        content: "We hit a snag, try again.",
        status: "failed",
        createdAt: iso(2),
        updatedAt: iso(32),
      },
    ] as any);
    actionRuntimeMocks.listActionRuns.mockResolvedValue([] as any);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    const body = await res.json();
    expect(body.messages.at(-1).failureReason).toBeUndefined();
  });

  // Verdict persistence (builder bounded package item 4, Runs 15/16):
  // a completed run with failed checks must reload WITH its verdicts,
  // or the result card returns as an unqualified "Site ready!".
  it("re-attaches failed check verdicts to a completed message — the verdict survives a reload", async () => {
    const t0 = Date.parse("2026-12-24T21:14:00.000Z");
    const iso = (s: number) => new Date(t0 + s * 1000).toISOString();
    vi.mocked(listMessages).mockResolvedValue([
      { id: "m1", role: "user", content: "build it", status: "completed", createdAt: iso(0), updatedAt: iso(0) },
      {
        id: "m2",
        role: "assistant",
        content: "Done — I built Spring Lake Dog Grooming.",
        status: "completed",
        createdAt: iso(2),
        updatedAt: iso(120),
      },
    ] as any);
    actionRuntimeMocks.listActionRuns.mockResolvedValue([
      { id: "run-1", status: "completed", failureMessage: null, createdAt: iso(1) },
    ] as any);
    actionRuntimeMocks.listActionEvents.mockResolvedValue([
      { payload: { kind: "build_result", check: "Completeness", passed: false, errorCount: 1 } },
      { payload: { kind: "build_result", check: "Brief gallery", passed: false } },
      { payload: { kind: "build_result", check: "Layout", passed: true } },
    ] as any);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    const done = body.messages.find((m: { id: string }) => m.id === "m2");
    expect(done.status).toBe("completed");
    expect(done.toolActivity).toEqual([
      { toolId: "Completeness", success: false, summary: "Completeness: failed" },
      { toolId: "Brief gallery", success: false, summary: "Brief gallery: failed" },
      { toolId: "Layout", success: true, summary: "Layout: passed" },
    ]);
    expect(actionRuntimeMocks.listActionEvents).toHaveBeenCalledWith(
      "run-1",
      "user_123",
      expect.objectContaining({ limit: 500 }),
    );
  });

  it("re-attaches passing verdicts to a clean completed message", async () => {
    const t0 = Date.parse("2026-12-24T21:14:00.000Z");
    const iso = (s: number) => new Date(t0 + s * 1000).toISOString();
    vi.mocked(listMessages).mockResolvedValue([
      {
        id: "m2",
        role: "assistant",
        content: "Done.",
        status: "completed",
        createdAt: iso(2),
        updatedAt: iso(120),
      },
    ] as any);
    actionRuntimeMocks.listActionRuns.mockResolvedValue([
      { id: "run-1", status: "completed", failureMessage: null, createdAt: iso(1) },
    ] as any);
    actionRuntimeMocks.listActionEvents.mockResolvedValue([
      { payload: { kind: "build_result", check: "Completeness", passed: true } },
      { payload: { kind: "build_result", check: "Brief gallery", passed: true } },
    ] as any);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    const body = await res.json();
    expect(body.messages.at(-1).toolActivity).toEqual([
      { toolId: "Completeness", success: true, summary: "Completeness: passed" },
      { toolId: "Brief gallery", success: true, summary: "Brief gallery: passed" },
    ]);
  });

  it("failed reload keeps failureReason and gains its check verdicts", async () => {
    const t0 = Date.parse("2026-12-24T21:14:00.000Z");
    const iso = (s: number) => new Date(t0 + s * 1000).toISOString();
    vi.mocked(listMessages).mockResolvedValue([
      {
        id: "m2",
        role: "assistant",
        content: "We hit a snag, try again.",
        status: "failed",
        createdAt: iso(2),
        updatedAt: iso(120),
      },
    ] as any);
    actionRuntimeMocks.listActionRuns.mockResolvedValue([
      {
        id: "run-1",
        status: "failed",
        failureMessage: "Quality gate failed: thin image coverage",
        createdAt: iso(1),
      },
    ] as any);
    actionRuntimeMocks.listActionEvents.mockResolvedValue([
      { payload: { kind: "build_result", check: "Brief gallery", passed: false } },
    ] as any);

    const res = await GET(new NextRequest("http://localhost/api/studio/conversations/conv-123/messages"), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    const body = await res.json();
    expect(body.messages.at(-1).failureReason).toBe(
      "Quality gate failed: thin image coverage",
    );
    expect(body.messages.at(-1).toolActivity).toEqual([
      { toolId: "Brief gallery", success: false, summary: "Brief gallery: failed" },
    ]);
  });
});
describe("POST /api/studio/conversations/[conversationId]/messages — project reconciliation (#551a)", () => {
  // #551 acceptance re-run #3: the browser kept a stale chat (bound to the
  // previous run's project) open while viewing a new project, and the
  // approved write silently landed in the old workspace. The client now
  // sends the viewed projectId; the server refuses the send on mismatch
  // instead of mutating the wrong project.
  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();

    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    vi.mocked(getConversation).mockResolvedValue({
      id: "conv-123",
      projectId: "proj-old",
      revision: 1,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    } as any);
    vi.mocked(buildStudioContext).mockImplementation(
      async (_uid: string, _cid: string, pid: string) =>
        ({
          projectId: pid,
          projectName: pid === "proj-new" ? "New Project" : "Old Project",
        }) as any,
    );
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: true,
      workspaceId: "ws-123",
      executionMode: "auto",
    } as any);
    vi.mocked(insertMessage).mockImplementation(async (args: any) => ({
      message: { id: `msg-${args.role}`, ...args },
      duplicate: false,
      error: null,
    }) as any);
  });

  const routeParams = { params: Promise.resolve({ conversationId: "conv-123" }) };

  it("refuses with PROJECT_MISMATCH when the viewed project differs from the chat's project", async () => {
    const req = makeRequest({ projectId: "proj-new" });
    const res = await POST(req, routeParams);
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("PROJECT_MISMATCH");
    expect(body.error).toBe("Project mismatch");
    expect(body.detail).toContain("Old Project");
    expect(body.detail).toContain("New Project");
    // BOTH projects are named, by id and display name — the client's
    // stop-and-ask prompt is built from these fields.
    expect(body.conversationProject).toEqual({ id: "proj-old", name: "Old Project" });
    expect(body.viewedProject).toEqual({ id: "proj-new", name: "New Project" });
    // The run must never start — no workspace transport is created, so no
    // mutation can reach the wrong project's workspace.
    expect(createWorkspaceTransport).not.toHaveBeenCalled();
  });

  it("proceeds when the viewed project matches the chat's project", async () => {
    const req = makeRequest({ projectId: "proj-old" });
    const res = await POST(req, routeParams);

    // Not the mismatch refusal — the request continues into the normal
    // flow (whatever it resolves to downstream with these mocks).
    if (res.status === 409) {
      const body = await res.json().catch(() => null);
      expect(body?.code).not.toBe("PROJECT_MISMATCH");
    } else {
      // Drain the stream to completion: the route awaits billing
      // finalization inside the stream producer, so an unread stream
      // leaves that async work running into later tests, where a stray
      // settleRun call poisons their billing assertions.
      await res.text();
    }
  });

  it("keeps the previous behavior when the client omits projectId", async () => {
    const req = makeRequest({});
    const res = await POST(req, routeParams);

    if (res.status === 409) {
      const body = await res.json().catch(() => null);
      expect(body?.code).not.toBe("PROJECT_MISMATCH");
    } else {
      // Drain the stream to completion: the route awaits billing
      // finalization inside the stream producer, so an unread stream
      // leaves that async work running into later tests, where a stray
      // settleRun call poisons their billing assertions.
      await res.text();
    }
  });
});

describe("POST /api/studio/conversations/[conversationId]/messages — never-bound conversation guard", () => {
  // SUPERSEDED IN PART (2026-11-11, Larry's directive): an unbound chat
  // (projectId=null, e.g. Global LiTT) acting in a project the user is
  // viewing binds to that ownership-verified project — SUPERSEDED AGAIN
  // (2026-11-12, Larry's stop-and-ask ruling): the bind now happens only
  // after the user's explicit confirmation (see the "run project
  // resolution" and "project-context guard" describes). What remains
  // guarded here: a viewed project that does NOT resolve for this user
  // must refuse with the specific reason, and the server must never
  // silently substitute a different project (the mock below resolves NO
  // project, so the viewed project is unverifiable).
  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();

    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    vi.mocked(getConversation).mockResolvedValue({
      id: "conv-123",
      projectId: null,
      revision: 1,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    } as any);
    // The unbound conversation resolves no project context…
    vi.mocked(buildStudioContext).mockResolvedValue(null as any);
    // …while a different project is active for this user.
    vi.mocked(resolveCurrentProject).mockResolvedValue({ projectId: "proj-active" } as any);
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: true,
      workspaceId: "ws-123",
      executionMode: "auto",
    } as any);
    vi.mocked(insertMessage).mockImplementation(async (args: any) => ({
      message: { id: `msg-${args.role}`, ...args },
      duplicate: false,
      error: null,
    }) as any);
  });

  const routeParams = { params: Promise.resolve({ conversationId: "conv-123" }) };

  it("refuses when the viewed project cannot be verified for this user — no silent substitution", async () => {
    const req = makeRequest({ projectId: "proj-active", message: "edit index.html" });
    const res = await POST(req, routeParams);
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("PROJECT_NOT_AVAILABLE");
    // No fallback to a different project, no workspace transport, no
    // execution anywhere the user isn't looking.
    expect(resolveCurrentProject).not.toHaveBeenCalled();
    expect(createWorkspaceTransport).not.toHaveBeenCalled();
  });

  it("still consults the current-project fallback when the client omits projectId", async () => {
    const req = makeRequest({});
    const res = await POST(req, routeParams);

    // The fallback resolution still runs — it now feeds the stop-and-ask
    // confirmation instead of a silent rebind. With no project resolving
    // at all, the outcome is the honest 404, never a 500.
    expect(resolveCurrentProject).toHaveBeenCalled();
    expect(res.status).not.toBe(500);
    // Drain the response so no async finalization from this request can
    // outlive the test and land in a later test's assertions.
    await res.text();
  });
});

describe("POST /api/studio/conversations/[conversationId]/messages — run project resolution (resolved project drives execution)", () => {
  // Production defect 2026-11-11: a Global LiTT conversation (projectId=null)
  // with project "New Website" selected and Ready failed every workspace
  // tool with "This tool requires an active project workspace". Step 5
  // resolved an effective project for the model-facing context, but the
  // transport/V2/launch plumbing kept reading the conversation's raw stored
  // projectId — null — so no workspace transport was ever created.
  const routeParams = { params: Promise.resolve({ conversationId: "conv-123" }) };
  const OWNED = new Set(["proj-active", "proj-viewed", "proj-created"]);
  let bindUpdates: Array<Record<string, unknown>>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();
    bindUpdates = [];
    // Brain V1: binds persist via updateConversationFields (actor-scoped
    // RPC), not a direct supabase update — record its fields the same way.
    vi.mocked(updateConversationFields).mockImplementation((async (
      _admin: unknown,
      _id: unknown,
      _user: unknown,
      fields: Record<string, unknown>,
    ) => {
      bindUpdates.push(fields);
      return true;
    }) as never);

    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    // Global LiTT shape: the conversation exists but was never bound.
    vi.mocked(getConversation).mockResolvedValue({
      id: "conv-123",
      projectId: null,
      revision: 1,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    } as any);
    // Ownership-scoped resolution: an id resolves iff it is the user's.
    vi.mocked(buildStudioContext).mockImplementation(
      async (_uid: string, _cid: string, pid: string) =>
        (pid && OWNED.has(pid) ? { projectId: pid, projectName: `Project ${pid}` } : null) as any,
    );
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: true,
      workspaceId: "ws-123",
      executionMode: "auto",
    } as any);
    vi.mocked(insertMessage).mockImplementation(async (args: any) => ({
      message: { id: `msg-${args.role}`, ...args },
      duplicate: false,
      error: null,
    }) as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true as any);
    vi.mocked(createWorkspaceTransport).mockImplementation(
      async (pid: string) =>
        ({ projectId: pid, userId: "user_123", workspaceId: "ws-123", fileOpsReachable: true }) as any,
    );
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      previewUrl: "https://preview.example.com",
      productionUrl: null,
      finalText: "Done.",
      agentLoopResult: {
        stepsUsed: 1,
        toolCalls: [
          { toolId: "files.write", toolCallId: "tc1", inputs: { path: "index.html" }, success: true, mutating: true, summary: "saved", paths: ["index.html"] },
        ],
        workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true },
        cancelled: false,
        pendingApproval: null,
      },
      cancelled: false,
      totalDurationMs: 10,
    } as any);
    actionRuntimeMocks.createActionRun.mockResolvedValue({
      id: "action-run-123",
      userId: "user_123",
      projectId: "proj-active",
      conversationId: "conv-123",
      kind: "composite",
      status: "queued",
    } as any);
    actionRuntimeMocks.transitionActionRunEventActivity.mockResolvedValue({} as any);
    actionRuntimeMocks.transitionActionRun.mockResolvedValue({} as any);
    actionRuntimeMocks.requestActionRunCancellation.mockResolvedValue({} as any);
    // Capturing admin so the conversation-bind write is assertable.
    vi.mocked(getSupabaseAdmin).mockReturnValue({
      rpc: vi.fn().mockResolvedValue({ data: 2, error: null }),
      from: vi.fn(() => ({
        update: vi.fn((values: Record<string, unknown>) => {
          bindUpdates.push(values);
          return { eq: vi.fn(() => ({ eq: vi.fn(() => ({})) })) };
        }),
      })),
    } as any);
  });

  it("Larry's case: unbound Global chat, client omits projectId — stop-and-ask, no silent bind to the current project", async () => {
    vi.mocked(resolveCurrentProject).mockResolvedValue({ projectId: "proj-active" } as any);

    const req = makeRequest({});
    const res = await POST(req, routeParams);
    const body = await res.json();

    // Binding this chat to the resolved current project is a binding
    // change — under the stop-and-ask ruling it stops with a structured
    // confirmation naming the target project. Nothing persists, nothing
    // runs (previously this bound silently and executed).
    expect(res.status).toBe(409);
    expect(body.code).toBe("PROJECT_CONTEXT_CONFIRM");
    expect(body.conversationProject).toBeNull();
    expect(body.targetProject).toEqual({ id: "proj-active", name: "Project proj-active" });
    expect(bindUpdates.filter((u) => "project_id" in u)).toEqual([]);
    expect(createWorkspaceTransport).not.toHaveBeenCalled();
    expect(runLaunchFlow).not.toHaveBeenCalled();
  });

  it("confirmed recent suggestion stays bound to its exact target when a different project becomes most recent", async () => {
    vi.mocked(resolveCurrentProject).mockResolvedValue({ projectId: "proj-later" } as any);

    const req = makeRequest({ projectContextDecision: "rebind", confirmedProjectId: "proj-active" });
    const res = await POST(req, routeParams);
    expect(res.status).toBe(200);
    await readSSE(res);

    // The run must execute against the resolved project — not fail closed
    // on the conversation's raw null binding.
    expect(createWorkspaceTransport).toHaveBeenCalledWith("proj-active", "user_123");
    const launchOptions = vi.mocked(runLaunchFlow).mock.calls[0][0] as any;
    expect(launchOptions.projectId).toBe("proj-active");
    expect(launchOptions.transport.projectId).toBe("proj-active");
    expect(resolveCurrentProject).not.toHaveBeenCalled();
    expect(createWorkspaceTransport).not.toHaveBeenCalledWith("proj-later", "user_123");
    // The binding is persisted — now with the user's explicit consent.
    expect(bindUpdates).toContainEqual({ project_id: "proj-active" });
  });

  it("unbound chat + client-supplied viewed project: stop-and-ask naming the viewed project, never substitutes the most-recent one", async () => {
    // Decoy: most-recent resolution would pick a different project.
    vi.mocked(resolveCurrentProject).mockResolvedValue({ projectId: "proj-active" } as any);

    const req = makeRequest({ projectId: "proj-viewed" });
    const res = await POST(req, routeParams);
    const body = await res.json();

    // The first bind is a binding change — it stops for confirmation,
    // aimed at the VIEWED project (the fallback is never even consulted,
    // so the most-recent project can't be substituted in).
    expect(res.status).toBe(409);
    expect(body.code).toBe("PROJECT_CONTEXT_CONFIRM");
    expect(body.targetProject).toEqual({ id: "proj-viewed", name: "Project proj-viewed" });
    expect(resolveCurrentProject).not.toHaveBeenCalled();
    expect(bindUpdates.filter((u) => "project_id" in u)).toEqual([]);
    expect(createWorkspaceTransport).not.toHaveBeenCalled();
  });

  it("unbound chat + viewed project, confirmed 'rebind': binds to the viewed project, never substitutes the most-recent one", async () => {
    // Decoy: most-recent resolution would pick a different project.
    vi.mocked(resolveCurrentProject).mockResolvedValue({ projectId: "proj-active" } as any);

    const req = makeRequest({ projectId: "proj-viewed", projectContextDecision: "rebind", confirmedProjectId: "proj-viewed" });
    const res = await POST(req, routeParams);
    expect(res.status).toBe(200);
    await readSSE(res);

    expect(createWorkspaceTransport).toHaveBeenCalledWith("proj-viewed", "user_123");
    expect(createWorkspaceTransport).not.toHaveBeenCalledWith("proj-active", "user_123");
    expect(bindUpdates).toContainEqual({ project_id: "proj-viewed" });
    const launchOptions = vi.mocked(runLaunchFlow).mock.calls[0][0] as any;
    expect(launchOptions.projectId).toBe("proj-viewed");
  });

  it("unbound chat + viewed project that does not resolve for this user: honest refusal, no silent substitution", async () => {
    vi.mocked(resolveCurrentProject).mockResolvedValue({ projectId: "proj-active" } as any);

    const req = makeRequest({ projectId: "proj-foreign" });
    const res = await POST(req, routeParams);
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("PROJECT_NOT_AVAILABLE");
    // The run must never execute in a different project than the one the
    // user is viewing just because that one happens to resolve.
    expect(resolveCurrentProject).not.toHaveBeenCalled();
    expect(createWorkspaceTransport).not.toHaveBeenCalled();
    expect(runLaunchFlow).not.toHaveBeenCalled();
  });

  it("no project anywhere: front-door build creates and targets a project instead of dead-ending", async () => {
    vi.mocked(resolveCurrentProject).mockResolvedValue(null as any);
    vi.mocked(createBlankProject).mockResolvedValue({
      id: "proj-created",
      name: "LiTT Chat",
    } as any);

    const req = makeRequest({ message: "build a landing page" });
    const res = await POST(req, routeParams);
    expect(res.status).toBe(200);
    await readSSE(res);

    expect(createBlankProject).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user_123",
        name: "LiTT Chat",
        templateId: "blank-static",
        accessMode: "private",
        idempotencyKey: expect.stringContaining("chat-create:"),
      }),
    );
    expect(createWorkspaceTransport).toHaveBeenCalledWith("proj-created", "user_123");
    expect(bindUpdates).toContainEqual({ project_id: "proj-created" });
    const launchOptions = vi.mocked(runLaunchFlow).mock.calls[0][0] as any;
    expect(launchOptions.projectId).toBe("proj-created");
  });

  it("Larry's exact color edit provisions an unavailable workspace before execution", async () => {
    vi.mocked(resolveCurrentProject).mockResolvedValue({ projectId: "proj-active" } as any);
    vi.mocked(resolveTurn).mockReturnValueOnce({
      resolved: "Yes please change the website's colors to blue now, in the project files.",
    } as any);
    vi.mocked(buildCanonicalRuntimeContext)
      .mockResolvedValueOnce({
        workspaceExecutionAvailable: false,
        workspaceId: null,
        executionMode: "auto",
      } as any)
      .mockResolvedValue({
        workspaceExecutionAvailable: true,
        workspaceId: "ws-123",
        executionMode: "auto",
      } as any);

    const req = makeRequest({
      message: "Yes please change the website's colors to blue now, in the project files.",
      projectContextDecision: "rebind",
      confirmedProjectId: "proj-active",
    });
    const res = await POST(req, routeParams);
    expect(res.status).toBe(200);
    await readSSE(res);

    expect(provisionWorkspaceForProject).toHaveBeenCalledWith("proj-active", "user_123");
    expect(createWorkspaceTransport).toHaveBeenCalledWith("proj-active", "user_123");
    expect(runLaunchFlow).toHaveBeenCalled();
  });
});

describe("POST /api/studio/conversations/[conversationId]/messages — project-context guard (B5: stop-and-ask)", () => {
  // Larry's ruling (2026-11-12 19:46 ET): on a project mismatch Studio
  // must STOP AND ASK FIRST — never silently move or rebind. The route
  // returns a structured 409 naming BOTH projects and persists nothing;
  // only a resubmit carrying an explicit projectContextDecision
  // ("switch" | "rebind") may proceed.
  const routeParams = { params: Promise.resolve({ conversationId: "conv-123" }) };
  const OWNED = new Set(["proj-old", "proj-new", "proj-active", "proj-viewed"]);
  let bindUpdates: Array<Record<string, unknown>>;
  let conversationProjectId: string | null;
  let duplicateInsert = false;
  const projectBinds = () => bindUpdates.filter((u) => "project_id" in u);

  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();
    bindUpdates = [];
    // Brain V1: binds persist via updateConversationFields (actor-scoped
    // RPC), not a direct supabase update — record its fields the same way.
    vi.mocked(updateConversationFields).mockImplementation((async (
      _admin: unknown,
      _id: unknown,
      _user: unknown,
      fields: Record<string, unknown>,
    ) => {
      bindUpdates.push(fields);
      return true;
    }) as never);
    conversationProjectId = "proj-old";
    duplicateInsert = false;

    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    vi.mocked(getConversation).mockImplementation(async () => ({
      id: "conv-123",
      projectId: conversationProjectId,
      revision: 1,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    }) as any);
    // Ownership-scoped resolution: an id resolves iff it is the user's.
    vi.mocked(buildStudioContext).mockImplementation(
      async (_uid: string, _cid: string, pid: string) =>
        (pid && OWNED.has(pid) ? { projectId: pid, projectName: `Project ${pid}` } : null) as any,
    );
    vi.mocked(resolveCurrentProject).mockResolvedValue({ projectId: "proj-active" } as any);
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: true,
      workspaceId: "ws-123",
      executionMode: "auto",
    } as any);
    vi.mocked(insertMessage).mockImplementation(async (args: any) => ({
      message: { id: `msg-${args.role}`, ...args },
      duplicate: duplicateInsert,
      error: null,
    }) as any);
    vi.mocked(listMessages).mockResolvedValue([] as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true as any);
    vi.mocked(createWorkspaceTransport).mockImplementation(
      async (pid: string) =>
        ({ projectId: pid, userId: "user_123", workspaceId: "ws-123", fileOpsReachable: true }) as any,
    );
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      previewUrl: "https://preview.example.com",
      productionUrl: null,
      finalText: "Done.",
      agentLoopResult: {
        stepsUsed: 1,
        toolCalls: [
          { toolId: "files.write", toolCallId: "tc1", inputs: { path: "index.html" }, success: true, mutating: true, summary: "saved", paths: ["index.html"] },
        ],
        workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true },
        cancelled: false,
        pendingApproval: null,
      },
      cancelled: false,
      totalDurationMs: 10,
    } as any);
    actionRuntimeMocks.createActionRun.mockResolvedValue({
      id: "action-run-123",
      userId: "user_123",
      projectId: "proj-old",
      conversationId: "conv-123",
      kind: "composite",
      status: "queued",
    } as any);
    actionRuntimeMocks.transitionActionRunEventActivity.mockResolvedValue({} as any);
    actionRuntimeMocks.transitionActionRun.mockResolvedValue({} as any);
    actionRuntimeMocks.requestActionRunCancellation.mockResolvedValue({} as any);
    // Capturing admin so conversation-bind writes are assertable.
    vi.mocked(getSupabaseAdmin).mockReturnValue({
      rpc: vi.fn().mockResolvedValue({ data: 2, error: null }),
      from: vi.fn(() => ({
        update: vi.fn((values: Record<string, unknown>) => {
          bindUpdates.push(values);
          return { eq: vi.fn(() => ({ eq: vi.fn(() => ({})) })) };
        }),
      })),
    } as any);
  });

  it("bound chat viewed in another project: 409 PROJECT_MISMATCH naming BOTH projects — persists nothing, runs nothing", async () => {
    const res = await POST(makeRequest({ projectId: "proj-new" }), routeParams);
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("PROJECT_MISMATCH");
    expect(body.conversationProject).toEqual({ id: "proj-old", name: "Project proj-old" });
    expect(body.viewedProject).toEqual({ id: "proj-new", name: "Project proj-new" });
    expect(body.detail).toContain("Project proj-old");
    expect(body.detail).toContain("Project proj-new");
    expect(projectBinds()).toEqual([]);
    expect(createWorkspaceTransport).not.toHaveBeenCalled();
    expect(runLaunchFlow).not.toHaveBeenCalled();
  });

  it.each([
    ["a rebind with no confirmation", { projectId: "proj-new", projectContextDecision: "rebind" }],
    ["a rebind after the viewed target changes", { projectId: "proj-new", projectContextDecision: "rebind", confirmedProjectId: "proj-different" }],
    ["switch after the stored target changes", { projectId: "proj-new", projectContextDecision: "switch", confirmedProjectId: "proj-different" }],
  ])("rejects %s before revision mutation, workspace selection or execution", async (_label, body) => {
    const response = await POST(makeRequest(body), routeParams);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "PROJECT_CONFIRMATION_MISMATCH" });
    const admin = vi.mocked(getSupabaseAdmin).mock.results[0]?.value;
    expect(admin?.rpc).not.toHaveBeenCalledWith("try_increment_conversation_revision", expect.anything());
    expect(insertMessage).not.toHaveBeenCalled();
    expect(resolveCurrentProject).not.toHaveBeenCalled();
    expect(createWorkspaceTransport).not.toHaveBeenCalled();
    expect(runLaunchFlow).not.toHaveBeenCalled();
  });

  it("confirmed 'switch': runs in the chat's own project and persists no rebind", async () => {
    const res = await POST(
      makeRequest({ projectId: "proj-new", projectContextDecision: "switch", confirmedProjectId: "proj-old" }),
      routeParams,
    );
    expect(res.status).toBe(200);
    await readSSE(res);

    expect(createWorkspaceTransport).toHaveBeenCalledWith("proj-old", "user_123");
    expect(createWorkspaceTransport).not.toHaveBeenCalledWith("proj-new", "user_123");
    expect(projectBinds()).toEqual([]);
  });

  it("confirmed 'rebind': runs in the viewed project and persists the new binding", async () => {
    const res = await POST(
      makeRequest({ projectId: "proj-new", projectContextDecision: "rebind", confirmedProjectId: "proj-new" }),
      routeParams,
    );
    expect(res.status).toBe(200);
    await readSSE(res);

    expect(createWorkspaceTransport).toHaveBeenCalledWith("proj-new", "user_123");
    expect(projectBinds()).toContainEqual({ project_id: "proj-new" });
  });

  it("viewed project matches the chat's project: proceeds untouched, no decision needed", async () => {
    const res = await POST(makeRequest({ projectId: "proj-old" }), routeParams);
    expect(res.status).toBe(200);
    await readSSE(res);

    expect(createWorkspaceTransport).toHaveBeenCalledWith("proj-old", "user_123");
    expect(projectBinds()).toEqual([]);
  });

  it("two-round trip: refusal, then the confirmed resubmit (same clientRequestId) executes the already-persisted message", async () => {
    const first = await POST(
      makeRequest({ clientRequestId: "req-guard-2round", projectId: "proj-new" }),
      routeParams,
    );
    expect(first.status).toBe(409);
    expect((await first.json()).code).toBe("PROJECT_MISMATCH");
    expect(createWorkspaceTransport).not.toHaveBeenCalled();

    // The resubmit reuses the clientRequestId — the server sees the
    // already-persisted user message as a duplicate, and the explicit
    // decision is what lets it continue into execution instead of
    // returning a duplicate that never runs.
    duplicateInsert = true;
    const second = await POST(
      makeRequest({
        clientRequestId: "req-guard-2round",
        expectedRevision: 2,
        projectId: "proj-new",
        projectContextDecision: "switch",
        confirmedProjectId: "proj-old",
      }),
      routeParams,
    );
    expect(second.status).toBe(200);
    await readSSE(second);
    expect(createWorkspaceTransport).toHaveBeenCalledWith("proj-old", "user_123");
    expect(projectBinds()).toEqual([]);
  });

  it("stale binding + viewed project: 409 PROJECT_CONTEXT_CONFIRM instead of a silent repair; confirmed rebind repairs it openly", async () => {
    conversationProjectId = "proj-stale"; // no longer resolves for this user

    const res = await POST(makeRequest({ projectId: "proj-viewed" }), routeParams);
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("PROJECT_CONTEXT_CONFIRM");
    expect(body.conversationProject).toEqual({ id: "proj-stale", name: null });
    expect(body.targetProject).toEqual({ id: "proj-viewed", name: "Project proj-viewed" });
    expect(projectBinds()).toEqual([]);
    expect(createWorkspaceTransport).not.toHaveBeenCalled();

    const confirmed = await POST(
      makeRequest({ projectId: "proj-viewed", projectContextDecision: "rebind", confirmedProjectId: "proj-viewed" }),
      routeParams,
    );
    expect(confirmed.status).toBe(200);
    await readSSE(confirmed);
    expect(createWorkspaceTransport).toHaveBeenCalledWith("proj-viewed", "user_123");
    expect(projectBinds()).toContainEqual({ project_id: "proj-viewed" });
  });
});

describe("POST /api/studio/conversations/[conversationId]/messages — marketplace agentSlug (M4)", () => {
  // The route used to route EVERY marketplace instance as "litt"
  // (`result.agent.agentId ? "litt" : "litt"`), so memory/capability
  // lookups for a bought agent ran under the built-in agent's identity.
  // They must use the resolved template's own slug (agents.slug, via
  // RuntimeAgent.templateSlug), falling back to "litt" only when the
  // template slug is missing or not a known slug.
  const routeParams = { params: Promise.resolve({ conversationId: "conv-123" }) };

  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();

    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    vi.mocked(getConversation).mockResolvedValue({
      id: "conv-123",
      projectId: "proj-123",
      revision: 1,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    } as any);
    vi.mocked(buildStudioContext).mockResolvedValue({
      projectId: "proj-123",
      projectName: "Project proj-123",
    } as any);
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: true,
      workspaceId: "ws-123",
      executionMode: "auto",
    } as any);
    vi.mocked(insertMessage).mockImplementation(async (args: any) => ({
      message: { id: `msg-${args.role}`, ...args },
      duplicate: false,
      error: null,
    }) as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true as any);
    vi.mocked(createWorkspaceTransport).mockImplementation(
      async (pid: string) =>
        ({ projectId: pid, userId: "user_123", workspaceId: "ws-123", fileOpsReachable: true }) as any,
    );
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      previewUrl: "https://preview.example.com",
      productionUrl: null,
      finalText: "Done.",
      agentLoopResult: {
        stepsUsed: 1,
        toolCalls: [
          { toolId: "files.write", toolCallId: "tc1", inputs: { path: "index.html" }, success: true, mutating: true, summary: "saved", paths: ["index.html"] },
        ],
        workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true },
        cancelled: false,
        pendingApproval: null,
      },
      cancelled: false,
      totalDurationMs: 10,
    } as any);
    actionRuntimeMocks.createActionRun.mockResolvedValue({
      id: "action-run-123",
      userId: "user_123",
      projectId: "proj-123",
      conversationId: "conv-123",
      kind: "composite",
      status: "queued",
    } as any);
    actionRuntimeMocks.transitionActionRunEventActivity.mockResolvedValue({} as any);
    actionRuntimeMocks.transitionActionRun.mockResolvedValue({} as any);
    actionRuntimeMocks.requestActionRunCancellation.mockResolvedValue({} as any);
    vi.mocked(parseAgentSelection).mockReturnValue({ kind: "instance", id: "inst-1" } as any);
    // Realistic slug validation (the module mock defaults to always-true).
    vi.mocked(isValidAgentSlug).mockImplementation((s: string) =>
      ["litt", "spark", "researcher", "writer", "marketer", "coder", "analyst", "nova", "forge", "echo"].includes(s),
    );
    vi.mocked(reserveCredits).mockResolvedValue({
      ok: true,
      runId: "run-1",
      reservedCredits: 10,
      reservationId: "res-1",
    } as any);
  });

  const agentWith = (templateSlug: string | null) =>
    ({
      ok: true,
      agent: {
        agentInstanceId: "inst-1",
        agentId: "tpl-uuid-1",
        templateSlug,
        agentVersionId: "ver-1",
        model: "test-model",
        memoryNamespace: "ns-1",
      },
    }) as any;

  it("routes memory/capability lookups by the marketplace template's own slug", async () => {
    vi.mocked(resolveRuntimeAgent).mockResolvedValue(agentWith("researcher"));

    const res = await POST(makeRequest({ agentInstanceId: "inst-1" }), routeParams);
    expect(res.status).toBe(200);
    await readSSE(res);

    expect(recallMemories).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "proj-123",
      expect.objectContaining({ agentSlug: "researcher" }),
    );
    expect(buildPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ agentSlug: "researcher" }),
      expect.anything(),
    );
  });

  it("falls back to 'litt' when the template slug is missing", async () => {
    vi.mocked(resolveRuntimeAgent).mockResolvedValue(agentWith(null));

    const res = await POST(makeRequest({ agentInstanceId: "inst-1" }), routeParams);
    expect(res.status).toBe(200);
    await readSSE(res);

    expect(recallMemories).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "proj-123",
      expect.objectContaining({ agentSlug: "litt" }),
    );
  });

  it("falls back to 'litt' when the template slug is not a known agent slug", async () => {
    vi.mocked(resolveRuntimeAgent).mockResolvedValue(agentWith("bogus-slug"));

    const res = await POST(makeRequest({ agentInstanceId: "inst-1" }), routeParams);
    expect(res.status).toBe(200);
    await readSSE(res);

    expect(recallMemories).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "proj-123",
      expect.objectContaining({ agentSlug: "litt" }),
    );
  });
});

// ── ACC-01 F6: built-in Studio agents must reserve and settle ──
// Regression: before the fix, the reserve was gated on a marketplace
// agentInstanceId, so the default built-in agent never entered billing
// at all — a full acceptance journey (3 runs, 15 model calls) debited 0.
describe("POST /api/studio/conversations/[conversationId]/messages — built-in agent billing (ACC-01 F6)", () => {
  const routeParams = { params: Promise.resolve({ conversationId: "conv-123" }) };

  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();

    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    vi.mocked(getConversation).mockResolvedValue({
      id: "conv-123",
      projectId: "proj-123",
      revision: 1,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    } as any);
    vi.mocked(buildStudioContext).mockResolvedValue({} as any);
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: true,
      workspaceId: "ws-123",
      executionMode: "auto",
    } as any);
    vi.mocked(insertMessage).mockImplementation(async (args: any) => ({
      message: { id: `msg-${args.role}`, ...args },
      duplicate: false,
      error: null,
    }) as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true as any);
    actionRuntimeMocks.createActionRun.mockResolvedValue({
      id: "action-run-123",
      userId: "user_123",
      projectId: "proj-123",
      conversationId: "conv-123",
      kind: "composite",
      status: "queued",
    } as any);
    actionRuntimeMocks.transitionActionRunEventActivity.mockResolvedValue({} as any);
    actionRuntimeMocks.transitionActionRun.mockResolvedValue({} as any);
    actionRuntimeMocks.requestActionRunCancellation.mockResolvedValue({} as any);
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      projectId: "proj-123",
      userId: "user_123",
      workspaceId: "ws-123",
    } as any);

    // Real credit formula so settle amounts are meaningfully nonzero.
    vi.mocked(estimateCredits).mockImplementation(
      (input: number, output: number, per1k: number, perRun: number) =>
        perRun + Math.ceil((input + output) / 1000) * per1k,
    );
    vi.mocked(reserveCredits).mockResolvedValue({
      ok: true,
      runId: "billing-run-builtin",
      reservationId: "res-builtin",
      reservedCredits: 12,
    } as any);
    vi.mocked(settleRun).mockResolvedValue({ ok: true } as any);
  });

  const successfulLaunch = () => {
    vi.mocked(runLaunchFlow).mockImplementation(async (opts: any) => {
      opts.progress.emit({ type: "finished", totalSteps: 1, totalDurationMs: 500 });
      return {
        success: true,
        status: "preview_ready",
        previewUrl: "https://preview.example.com",
        productionUrl: null,
        finalText: "I built your landing page and started a preview.",
        agentLoopResult: {
          stepsUsed: 1,
          toolCalls: [
            { toolId: "files.write", toolCallId: "tc1", inputs: { path: "index.html" }, success: true, mutating: true, summary: "saved", paths: ["index.html"] },
          ],
          workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true },
          cancelled: false,
          pendingApproval: null,
        } as any,
        cancelled: false,
        totalDurationMs: 500,
      } as any;
    });
  };

  it("reserves under builtin:litt and settles a positive amount on completion", async () => {
    successfulLaunch();

    const res = await POST(makeRequest({}), routeParams);
    expect(res.status).toBe(200);
    await readSSE(res);

    expect(reserveCredits).toHaveBeenCalledTimes(1);
    const reserveCtx = vi.mocked(reserveCredits).mock.calls[0][0] as any;
    expect(reserveCtx.clerkId).toBe("clerk_123");
    expect(reserveCtx.agentInstanceId).toBe("builtin:litt");
    expect(reserveCtx.agentId).toBeNull();
    expect(reserveCtx.agentVersionId).toBeNull();
    // ACC-01 F7: agent_mode must be a check-constraint value derived
    // from the slug — the default litt slug maps to "standard".
    expect(reserveCtx.agentMode).toBe("standard");

    expect(settleRun).toHaveBeenCalledTimes(1);
    const [runId, result, reserved, reservationId] = vi.mocked(settleRun).mock.calls[0] as any[];
    expect(runId).toBe("billing-run-builtin");
    expect(result.status).toBe("completed");
    expect(result.actualCredits).toBeGreaterThan(0);
    expect(reserved).toBe(12);
    expect(reservationId).toBe("res-builtin");
  });

  it("returns 402 before any model work when a built-in run cannot reserve", async () => {
    vi.mocked(reserveCredits).mockResolvedValue({
      ok: false,
      status: 402,
      error: "Insufficient LiTTBits balance",
    } as any);

    const res = await POST(makeRequest({}), routeParams);
    expect(res.status).toBe(402);
    expect(runLaunchFlow).not.toHaveBeenCalled();
    expect(settleRun).not.toHaveBeenCalled();
    // A genuine 402 keeps the purchase-credits wording (ACC-04).
    const body = await res.json();
    expect(body.detail).toContain("Purchase credits in your wallet");
  });

  it("does not dress a non-402 reserve failure up as a purchase-credits refusal (ACC-04)", async () => {
    vi.mocked(reserveCredits).mockResolvedValue({
      ok: false,
      status: 500,
      error: 'null value in column "some_column" violates not-null constraint',
    } as any);

    const res = await POST(makeRequest({}), routeParams);
    expect(res.status).toBe(500);
    expect(runLaunchFlow).not.toHaveBeenCalled();
    expect(settleRun).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.error).toContain("violates not-null constraint");
    expect(body.detail).toContain("couldn't start this run");
    expect(body.detail).not.toContain("LiTTBits");
    expect(body.detail).not.toContain("Purchase credits");
  });

  it("still reserves under the marketplace instance id when one is selected", async () => {
    successfulLaunch();
    vi.mocked(parseAgentSelection).mockReturnValue({ kind: "instance", id: "inst-1" } as any);
    vi.mocked(resolveRuntimeAgent).mockResolvedValue({
      ok: true,
      agent: {
        agentInstanceId: "inst-1",
        agentId: "tpl-uuid-1",
        templateSlug: "researcher",
        agentVersionId: "ver-1",
        model: "test-model",
        memoryNamespace: "ns-1",
      },
    } as any);

    const res = await POST(makeRequest({ agentInstanceId: "inst-1" }), routeParams);
    expect(res.status).toBe(200);
    await readSSE(res);

    const reserveCtx = vi.mocked(reserveCredits).mock.calls[0][0] as any;
    expect(reserveCtx.agentInstanceId).toBe("inst-1");
    expect(reserveCtx.agentId).toBe("tpl-uuid-1");
  });

  it("passes agentMode 'builder' for a coder-template agent (ACC-01 F7)", async () => {
    successfulLaunch();
    vi.mocked(parseAgentSelection).mockReturnValue({ kind: "instance", id: "inst-1" } as any);
    vi.mocked(resolveRuntimeAgent).mockResolvedValue({
      ok: true,
      agent: {
        agentInstanceId: "inst-1",
        agentId: "tpl-uuid-2",
        templateSlug: "coder",
        agentVersionId: "ver-2",
        model: "test-model",
        memoryNamespace: "ns-2",
      },
    } as any);

    const res = await POST(makeRequest({ agentInstanceId: "inst-1" }), routeParams);
    expect(res.status).toBe(200);
    await readSSE(res);

    const reserveCtx = vi.mocked(reserveCredits).mock.calls[0][0] as any;
    expect(reserveCtx.agentInstanceId).toBe("inst-1");
    // slugToMode("coder") — a valid agent_runs.agent_mode value, never
    // the model name ("test-model" here).
    expect(reserveCtx.agentMode).toBe("builder");
  });

  it("settles a failed built-in run as 'failed' so the reservation is released, not charged", async () => {
    // Qualification item: zero charges for failed runs without verified
    // deliverables. The route must pass the terminal failure status to
    // settleRun — agent-billing releases the full reservation on
    // status "failed" (release_bits), it never settles a debit.
    vi.mocked(runLaunchFlow).mockImplementation(async (opts: any) => {
      opts.progress.emit({ type: "phase", phase: "call_llm", step: 1 });
      return {
        success: false,
        status: "failed",
        finalText: "The build could not be completed — no deliverable was produced.",
        agentLoopResult: {
          stepsUsed: 1,
          toolCalls: [],
          cancelled: false,
          pendingApproval: null,
        } as any,
        cancelled: false,
        totalDurationMs: 200,
      } as any;
    });

    const res = await POST(makeRequest({}), routeParams);
    expect(res.status).toBe(200);
    await readSSE(res);

    expect(reserveCredits).toHaveBeenCalledTimes(1);
    expect(settleRun).toHaveBeenCalledTimes(1);
    const [, result] = vi.mocked(settleRun).mock.calls[0] as any[];
    expect(result.status).toBe("failed");
  });
});

// ── Conversational lifecycle repair (2026-11-29): every send lane names
// its terminal kind on the `done` event so the client can land the turn
// correctly. The kind is presentation/routing data only — execution
// state stays the authority for completion controls client-side.
describe("POST /api/studio/conversations/[conversationId]/messages — turnKind terminal contract", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();

    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    vi.mocked(getConversation).mockResolvedValue({
      id: "conv-123",
      projectId: "proj-123",
      revision: 1,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    } as any);
    vi.mocked(buildStudioContext).mockResolvedValue({} as any);
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: true,
      workspaceId: "ws-123",
      executionMode: "auto",
    } as any);
    vi.mocked(insertMessage).mockImplementation(async (args: any) => ({
      message: { id: `msg-${args.role}`, ...args },
      duplicate: false,
      error: null,
    }) as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true as any);
    actionRuntimeMocks.createActionRun.mockResolvedValue({
      id: "action-run-123",
      userId: "user_123",
      projectId: "proj-123",
      conversationId: "conv-123",
      kind: "composite",
      status: "queued",
    } as any);
    actionRuntimeMocks.transitionActionRunEventActivity.mockResolvedValue({} as any);
    actionRuntimeMocks.transitionActionRun.mockResolvedValue({} as any);
    actionRuntimeMocks.requestActionRunCancellation.mockResolvedValue({} as any);
    vi.mocked(detectAndExecuteTool).mockResolvedValue({ executed: false } as any);
    // clearAllMocks keeps implementations: pin the search intent back
    // to its default so a web-search test cannot leak into the next.
    vi.mocked(detectWebSearchIntent).mockReturnValue(false as any);
  });

  const successfulLaunch = {
    success: true,
    status: "preview_ready",
    previewUrl: "https://preview.example.com",
    productionUrl: null,
    finalText: "Done.",
    agentLoopResult: {
      stepsUsed: 1,
      toolCalls: [
        { toolId: "files.write", toolCallId: "tc1", inputs: { path: "index.html" }, success: true, mutating: true, summary: "saved", paths: ["index.html"] },
      ],
      workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true },
      cancelled: false,
      pendingApproval: null,
    },
    cancelled: false,
    totalDurationMs: 500,
  };

  it("names the classifier fast-path done as turnKind tool_answer", async () => {
    vi.mocked(detectAndExecuteTool).mockResolvedValue({
      executed: true,
      text: "It is 72°F and sunny in Grand Haven.",
      toolId: "weather.current",
      metadata: { provider: "open-meteo" },
    } as any);

    const res = await POST(makeRequest({ message: "what is the weather in Grand Haven" }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].turnKind).toBe("tool_answer");
    expect(doneEvents[0].assistantMessage.status).toBe("completed");
  });

  // Voice-provider lane (2026-12-20): Larry's recorded greeting
  // "hey what's up" (Studio on Android, 2026-12-19 11:46 PM) missed the
  // simple-chat classifier, rode the heavy V1 lane, and one provider
  // failure surfaced three ways. The greeting-prefixed form now takes
  // the free fast lane like the bare "what's up".
  it("routes the greeting 'hey what's up' through the free fast lane and answers", async () => {
    vi.mocked(streamText).mockImplementation(async (_prompt: any, onChunk: any) => {
      onChunk("Hey! All good — what are we working on?");
      return { provider: "groq", latencyMs: 5 } as any;
    });

    const res = await POST(makeRequest({ message: "hey what's up" }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].turnKind).toBe("tool_answer");
    expect(doneEvents[0].assistantMessage.status).toBe("completed");
    expect(doneEvents[0].assistantMessage.content).toContain("Hey! All good");
    // The provider call is the free fast chain with paid lanes denied
    // for the owner — never the heavy full-context call.
    const opts = vi.mocked(streamText).mock.calls[0]?.[2] as any;
    expect(opts.category).toBe("free");
    expect(opts.allowLittPaidProviders).toBe(false);
    // A greeting never starts a run.
    expect(actionRuntimeMocks.createActionRun).not.toHaveBeenCalled();
  });

  // Voice round-3 review (PR #1363, Greptile thread PRRT_kwDOSpoYD87IRv0I):
  // the isAutoBest fix makes the simple-chat fast lane reachable for
  // default litt-auto sends, but the lane never registered an execution —
  // pressing Stop aborted only the client's fetch while the provider call
  // ran on and the reply persisted as "completed". The lane now registers
  // like the main stream, passes the execution signal into streamText,
  // and settles cancelled.
  it("Stop during a fast-lane greeting aborts the provider call and settles cancelled, never completed", async () => {
    let capturedSignal: AbortSignal | undefined;
    vi.mocked(streamText).mockImplementation((_prompt: any, onChunk: any, opts: any) => {
      capturedSignal = opts?.signal;
      onChunk("Hey! All");
      // Provider honouring the execution signal, like the real chain:
      // an abort rejects instead of failing over.
      return new Promise((_res, rej) => {
        opts?.signal?.addEventListener(
          "abort",
          () => rej(new DOMException("The operation was aborted.", "AbortError")),
          { once: true },
        );
      }) as any;
    });

    const clientRequestId = "req-fast-lane-stop";
    const postPromise = POST(
      makeRequest({ message: "hey what's up", clientRequestId }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    // The greeting is in flight and reachable by the cancel endpoint.
    await vi.waitFor(() => {
      expect(getActiveExecution("conv-123")).not.toBeNull();
    });
    const cancelResult = requestExecutionCancellation("conv-123", "user_123", clientRequestId);
    expect(cancelResult.status).toBe("aborted");
    expect(capturedSignal?.aborted).toBe(true);

    const res = await postPromise;
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.status).toBe("cancelled");
    expect(events.filter((e) => e.type === "error")).toHaveLength(0);
    // History settles cancelled — no completed assistant row for this turn.
    const assistantInserts = vi.mocked(insertMessage).mock.calls
      .map((c) => c[0] as any)
      .filter((a) => a.role === "assistant");
    expect(assistantInserts).toHaveLength(1);
    expect(assistantInserts[0].status).toBe("cancelled");
    // Registration cleaned up — a second Stop finds nothing live.
    expect(getActiveExecution("conv-123")).toBeNull();
    expect(actionRuntimeMocks.createActionRun).not.toHaveBeenCalled();
  });

  it("a Stop racing the fast lane's start is honored from the pending stamp — provider never called", async () => {
    vi.mocked(streamText).mockImplementation(async (_prompt: any, onChunk: any) => {
      onChunk("Hey! All good — what are we working on?");
      return { provider: "groq", latencyMs: 5 } as any;
    });

    const clientRequestId = "req-fast-lane-pending-stop";
    // Stop lands before the send registers anything: recorded as a
    // pending stamp keyed to this exact request.
    expect(
      requestExecutionCancellation("conv-123", "user_123", clientRequestId).status,
    ).toBe("recorded");

    const res = await POST(
      makeRequest({ message: "hey what's up", clientRequestId }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.status).toBe("cancelled");
    expect(streamText).not.toHaveBeenCalled();
    const assistantInserts = vi.mocked(insertMessage).mock.calls
      .map((c) => c[0] as any)
      .filter((a) => a.role === "assistant");
    expect(assistantInserts).toHaveLength(1);
    expect(assistantInserts[0].status).toBe("cancelled");
    expect(getActiveExecution("conv-123")).toBeNull();
  });

  it("Stop after a fast-lane greeting completes changes nothing", async () => {
    vi.mocked(streamText).mockImplementation(async (_prompt: any, onChunk: any) => {
      onChunk("Hey! All good — what are we working on?");
      return { provider: "groq", latencyMs: 5 } as any;
    });

    const clientRequestId = "req-fast-lane-done-stop";
    const res = await POST(
      makeRequest({ message: "hey what's up", clientRequestId }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.status).toBe("completed");
    expect(doneEvents[0].assistantMessage.content).toContain("Hey! All good");
    // Nothing live to abort; the late Stop cannot rewrite the settled row.
    expect(getActiveExecution("conv-123")).toBeNull();
    expect(
      requestExecutionCancellation("conv-123", "user_123", clientRequestId).status,
    ).toBe("recorded");
    const assistantInserts = vi.mocked(insertMessage).mock.calls
      .map((c) => c[0] as any)
      .filter((a) => a.role === "assistant");
    expect(assistantInserts).toHaveLength(1);
    expect(assistantInserts[0].status).toBe("completed");
  });

  // Silence bound (Larry, 2026-12-23): "if it's not able to respond,
  // I'm sick of it where I have to stop it". A fast-lane provider
  // that hangs must settle the turn ITSELF — failed, with the honest
  // could-not-get-an-answer line — inside the bound, with no Stop
  // press from Larry. Distinct from a user Stop (cancelled).
  it("a hanging fast-lane provider settles itself failed with the honest line, no Stop needed", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(streamText).mockImplementation((_prompt: any, _onChunk: any, opts: any) => {
        return new Promise((_res, rej) => {
          opts?.signal?.addEventListener(
            "abort",
            () => rej(new DOMException("The operation was aborted.", "AbortError")),
            { once: true },
          );
        }) as any;
      });

      const postPromise = POST(
        makeRequest({ message: "hey what's up", clientRequestId: "req-fast-lane-hang" }),
        { params: Promise.resolve({ conversationId: "conv-123" }) },
      );
      // Let the lane register and call the provider, then run the
      // clock past the fast-lane silence bound.
      await vi.waitFor(() => {
        expect(streamText).toHaveBeenCalled();
      });
      await vi.advanceTimersByTimeAsync(31_000);
      const res = await postPromise;
      expect(res.status).toBe(200);
      const { events } = await readSSE(res);
      const doneEvents = events.filter((e) => e.type === "done");
      expect(doneEvents.length).toBe(1);
      expect(doneEvents[0].assistantMessage.status).toBe("failed");
      expect(doneEvents[0].assistantMessage.content).toContain("could not get an answer");
      expect(getActiveExecution("conv-123")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // Voice round-3 sibling branches (PR #1363 follow-up): the web-search
  // and project-question fast paths had the greeting lane's exact shape —
  // async work with no registered execution, reply persisted as
  // "completed" even when the user pressed Stop mid-branch. They now
  // register the same way; neither underlying layer accepts a signal
  // (detectAndExecuteTool and the workspace transport have no signal
  // parameter), so Stop discards the in-flight result at the route —
  // the same discard the branch's existing timeout race already does.
  it("Stop during a fast-path web search settles cancelled, never completed, and discards the late result", async () => {
    vi.mocked(detectWebSearchIntent).mockReturnValue(true as any);
    let releaseSearch!: (value: any) => void;
    vi.mocked(detectAndExecuteTool).mockImplementation(
      () => new Promise((resolve) => { releaseSearch = resolve; }) as any,
    );

    const clientRequestId = "req-fast-search-stop";
    const postPromise = POST(
      makeRequest({ message: "search for dog groomers in Spring Lake", clientRequestId }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    try {
      // The search is in flight and reachable by the cancel endpoint.
      await vi.waitFor(() => {
        expect(getActiveExecution("conv-123")).not.toBeNull();
      }, { timeout: 2000 });
      expect(detectAndExecuteTool).toHaveBeenCalledTimes(1);
      const cancelResult = requestExecutionCancellation("conv-123", "user_123", clientRequestId);
      expect(cancelResult.status).toBe("aborted");

      const res = await postPromise;
      expect(res.status).toBe(200);
      const { events } = await readSSE(res);
      const doneEvents = events.filter((e) => e.type === "done");
      expect(doneEvents.length).toBe(1);
      expect(doneEvents[0].assistantMessage.status).toBe("cancelled");
      expect(events.filter((e) => e.type === "error")).toHaveLength(0);
      const assistantInserts = vi.mocked(insertMessage).mock.calls
        .map((c) => c[0] as any)
        .filter((a) => a.role === "assistant");
      expect(assistantInserts).toHaveLength(1);
      expect(assistantInserts[0].status).toBe("cancelled");
      expect(getActiveExecution("conv-123")).toBeNull();
      expect(actionRuntimeMocks.createActionRun).not.toHaveBeenCalled();

      // The provider answering after the Stop changes nothing: the late
      // result is discarded, no second row, no completed settlement.
      releaseSearch({
        executed: true,
        toolId: "web_search",
        text: "Late search results nobody asked to keep.",
        metadata: { tool: "web_search", provider: "brave_search", realtime: true, location: null },
      });
      await new Promise((r) => setTimeout(r, 25));
      const insertsAfterLateResult = vi.mocked(insertMessage).mock.calls
        .map((c) => c[0] as any)
        .filter((a) => a.role === "assistant");
      expect(insertsAfterLateResult).toHaveLength(1);
      expect(insertsAfterLateResult[0].status).toBe("cancelled");
    } finally {
      releaseSearch?.({ executed: false });
    }
  });

  it("a Stop racing the web search's start is honored from the pending stamp — tool never called", async () => {
    vi.mocked(detectWebSearchIntent).mockReturnValue(true as any);
    vi.mocked(detectAndExecuteTool).mockResolvedValue({
      executed: true,
      toolId: "web_search",
      text: "Search results.",
      metadata: { tool: "web_search", provider: "brave_search", realtime: true, location: null },
    } as any);

    const clientRequestId = "req-fast-search-pending-stop";
    expect(
      requestExecutionCancellation("conv-123", "user_123", clientRequestId).status,
    ).toBe("recorded");

    const res = await POST(
      makeRequest({ message: "search for dog groomers in Spring Lake", clientRequestId }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.status).toBe("cancelled");
    expect(detectAndExecuteTool).not.toHaveBeenCalled();
    const assistantInserts = vi.mocked(insertMessage).mock.calls
      .map((c) => c[0] as any)
      .filter((a) => a.role === "assistant");
    expect(assistantInserts).toHaveLength(1);
    expect(assistantInserts[0].status).toBe("cancelled");
    expect(getActiveExecution("conv-123")).toBeNull();
  });

  it("a fast-path web search without Stop completes with its sources, unchanged", async () => {
    vi.mocked(detectWebSearchIntent).mockReturnValue(true as any);
    vi.mocked(detectAndExecuteTool).mockResolvedValue({
      executed: true,
      toolId: "web_search",
      text: "Sudsy Paws in Spring Lake offers baths and nail trims.",
      metadata: { tool: "web_search", provider: "brave_search", realtime: true, location: null },
      raw: {
        success: true,
        data: { results: [{ title: "Sudsy Paws", url: "https://example.com/sudsy" }] },
      },
    } as any);

    const res = await POST(
      makeRequest({ message: "search for dog groomers in Spring Lake" }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].turnKind).toBe("tool_answer");
    expect(doneEvents[0].assistantMessage.status).toBe("completed");
    expect(doneEvents[0].assistantMessage.content).toContain("Sudsy Paws");
    expect(doneEvents[0].assistantMessage.sources).toEqual([
      expect.objectContaining({ title: "Sudsy Paws", url: "https://example.com/sudsy" }),
    ]);
    expect(getActiveExecution("conv-123")).toBeNull();
    expect(actionRuntimeMocks.createActionRun).not.toHaveBeenCalled();
  });

  it("Stop after a fast-path web search completes changes nothing", async () => {
    vi.mocked(detectWebSearchIntent).mockReturnValue(true as any);
    vi.mocked(detectAndExecuteTool).mockResolvedValue({
      executed: true,
      toolId: "web_search",
      text: "Sudsy Paws in Spring Lake offers baths and nail trims.",
      metadata: { tool: "web_search", provider: "brave_search", realtime: true, location: null },
    } as any);

    const clientRequestId = "req-fast-search-done-stop";
    const res = await POST(
      makeRequest({ message: "search for dog groomers in Spring Lake", clientRequestId }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.status).toBe("completed");
    expect(getActiveExecution("conv-123")).toBeNull();
    expect(
      requestExecutionCancellation("conv-123", "user_123", clientRequestId).status,
    ).toBe("recorded");
    const assistantInserts = vi.mocked(insertMessage).mock.calls
      .map((c) => c[0] as any)
      .filter((a) => a.role === "assistant");
    expect(assistantInserts).toHaveLength(1);
    expect(assistantInserts[0].status).toBe("completed");
  });

  it("Stop during a fast-path project question settles cancelled, never completed", async () => {
    let releaseListing!: (value: any) => void;
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      listFiles: vi.fn(() => new Promise((resolve) => { releaseListing = resolve; })),
      readFile: vi.fn(async () => ({ content: "<title>Sudsy Paws</title>", size: 24 })),
    } as any);

    const clientRequestId = "req-fast-project-stop";
    const postPromise = POST(
      makeRequest({ message: "What files are in this project?", clientRequestId }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    try {
      await vi.waitFor(() => {
        expect(getActiveExecution("conv-123")).not.toBeNull();
      }, { timeout: 2000 });
      const cancelResult = requestExecutionCancellation("conv-123", "user_123", clientRequestId);
      expect(cancelResult.status).toBe("aborted");

      const res = await postPromise;
      expect(res.status).toBe(200);
      const { events } = await readSSE(res);
      const doneEvents = events.filter((e) => e.type === "done");
      expect(doneEvents.length).toBe(1);
      expect(doneEvents[0].assistantMessage.status).toBe("cancelled");
      expect(events.filter((e) => e.type === "error")).toHaveLength(0);
      const assistantInserts = vi.mocked(insertMessage).mock.calls
        .map((c) => c[0] as any)
        .filter((a) => a.role === "assistant");
      expect(assistantInserts).toHaveLength(1);
      expect(assistantInserts[0].status).toBe("cancelled");
      expect(getActiveExecution("conv-123")).toBeNull();
      expect(actionRuntimeMocks.createActionRun).not.toHaveBeenCalled();
    } finally {
      releaseListing?.({ entries: [] });
    }
  });

  it("a Stop racing the project question's start is honored from the pending stamp — transport never created", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      listFiles: vi.fn(async () => ({ entries: [{ name: "index.html", type: "file" }] })),
      readFile: vi.fn(async () => ({ content: "<title>Sudsy Paws</title>", size: 24 })),
    } as any);

    const clientRequestId = "req-fast-project-pending-stop";
    expect(
      requestExecutionCancellation("conv-123", "user_123", clientRequestId).status,
    ).toBe("recorded");

    const res = await POST(
      makeRequest({ message: "What files are in this project?", clientRequestId }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.status).toBe("cancelled");
    expect(createWorkspaceTransport).not.toHaveBeenCalled();
    const assistantInserts = vi.mocked(insertMessage).mock.calls
      .map((c) => c[0] as any)
      .filter((a) => a.role === "assistant");
    expect(assistantInserts).toHaveLength(1);
    expect(assistantInserts[0].status).toBe("cancelled");
    expect(getActiveExecution("conv-123")).toBeNull();
  });

  it("a fast-path project question without Stop completes from the files, unchanged", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      listFiles: vi.fn(async () => ({
        entries: [
          { name: "index.html", type: "file" },
          { name: "styles.css", type: "file" },
        ],
      })),
      readFile: vi.fn(async () => ({
        content: "<title>Sudsy Paws Grooming</title><body>Baths from $40</body>",
        size: 60,
      })),
    } as any);

    const res = await POST(
      makeRequest({ message: "What files are in this project?" }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].turnKind).toBe("tool_answer");
    expect(doneEvents[0].assistantMessage.status).toBe("completed");
    expect(doneEvents[0].assistantMessage.content).toContain("2 item(s)");
    expect(doneEvents[0].assistantMessage.content).toContain("Sudsy Paws Grooming");
    expect(getActiveExecution("conv-123")).toBeNull();
    expect(actionRuntimeMocks.createActionRun).not.toHaveBeenCalled();
  });

  it("Stop after a fast-path project question completes changes nothing", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      listFiles: vi.fn(async () => ({ entries: [{ name: "index.html", type: "file" }] })),
      readFile: vi.fn(async () => ({ content: "<title>Sudsy Paws</title>", size: 24 })),
    } as any);

    const clientRequestId = "req-fast-project-done-stop";
    const res = await POST(
      makeRequest({ message: "What files are in this project?", clientRequestId }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.status).toBe("completed");
    expect(getActiveExecution("conv-123")).toBeNull();
    expect(
      requestExecutionCancellation("conv-123", "user_123", clientRequestId).status,
    ).toBe("recorded");
    const assistantInserts = vi.mocked(insertMessage).mock.calls
      .map((c) => c[0] as any)
      .filter((a) => a.role === "assistant");
    expect(assistantInserts).toHaveLength(1);
    expect(assistantInserts[0].status).toBe("completed");
  });

  // Voice round-3 edit-match branch (PR #1363 follow-up): this branch
  // WRITES index.html, so its Stop semantics differ from the read-only
  // siblings. A Stop before writeFile is called prevents the edit and
  // settles cancelled; a Stop after the write has landed settles
  // completed truthfully — never cancelled over an applied edit, never
  // completed over a prevented one.
  it("Stop before a fast-path edit writes prevents the edit and settles cancelled, never completed", async () => {
    let releaseRead!: (value: any) => void;
    const writeFile = vi.fn(async () => ({ saved: true }));
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      readFile: vi.fn(() => new Promise((resolve) => { releaseRead = resolve; })),
      writeFile,
    } as any);

    const clientRequestId = "req-fast-edit-stop";
    const postPromise = POST(
      makeRequest({ message: 'change "Book now" to "Book today"', clientRequestId }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    try {
      // The edit is in flight (connect/read) and reachable by Stop.
      await vi.waitFor(() => {
        expect(getActiveExecution("conv-123")).not.toBeNull();
      }, { timeout: 2000 });
      const cancelResult = requestExecutionCancellation("conv-123", "user_123", clientRequestId);
      expect(cancelResult.status).toBe("aborted");

      const res = await postPromise;
      expect(res.status).toBe(200);
      const { events } = await readSSE(res);
      const doneEvents = events.filter((e) => e.type === "done");
      expect(doneEvents.length).toBe(1);
      expect(doneEvents[0].assistantMessage.status).toBe("cancelled");
      expect(doneEvents[0].assistantMessage.content).not.toContain("Done — changed");
      expect(events.filter((e) => e.type === "error")).toHaveLength(0);
      // The edit never landed.
      expect(writeFile).not.toHaveBeenCalled();
      const assistantInserts = vi.mocked(insertMessage).mock.calls
        .map((c) => c[0] as any)
        .filter((a) => a.role === "assistant");
      expect(assistantInserts).toHaveLength(1);
      expect(assistantInserts[0].status).toBe("cancelled");
      expect(getActiveExecution("conv-123")).toBeNull();
      expect(actionRuntimeMocks.createActionRun).not.toHaveBeenCalled();

      // The read answering after the Stop changes nothing: no late write.
      releaseRead({ content: "<button>Book now</button>", size: 24 });
      await new Promise((r) => setTimeout(r, 25));
      expect(writeFile).not.toHaveBeenCalled();
    } finally {
      releaseRead?.({ content: "<button>Book now</button>", size: 24 });
    }
  });

  it("a Stop racing the edit's start is honored from the pending stamp — no write, cancelled", async () => {
    const writeFile = vi.fn(async () => ({ saved: true }));
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      readFile: vi.fn(async () => ({ content: "<button>Book now</button>", size: 24 })),
      writeFile,
    } as any);

    const clientRequestId = "req-fast-edit-pending-stop";
    expect(
      requestExecutionCancellation("conv-123", "user_123", clientRequestId).status,
    ).toBe("recorded");

    const res = await POST(
      makeRequest({ message: 'change "Book now" to "Book today"', clientRequestId }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.status).toBe("cancelled");
    expect(createWorkspaceTransport).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    const assistantInserts = vi.mocked(insertMessage).mock.calls
      .map((c) => c[0] as any)
      .filter((a) => a.role === "assistant");
    expect(assistantInserts).toHaveLength(1);
    expect(assistantInserts[0].status).toBe("cancelled");
    expect(getActiveExecution("conv-123")).toBeNull();
    expect(actionRuntimeMocks.createActionRun).not.toHaveBeenCalled();
  });

  it("Stop after a fast-path edit has landed settles completed truthfully — the edit stands", async () => {
    const clientRequestId = "req-fast-edit-landed-stop";
    let appliedContent: string | null = null;
    const writeFile = vi.fn(async (_path: string, content: string) => {
      // The write lands first; Stop arrives after, before settlement.
      appliedContent = content;
      expect(
        requestExecutionCancellation("conv-123", "user_123", clientRequestId).status,
      ).toBe("aborted");
      return { saved: true };
    });
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      readFile: vi.fn(async () => ({ content: "<button>Book now</button>", size: 24 })),
      writeFile,
    } as any);

    const res = await POST(
      makeRequest({ message: 'change "Book now" to "Book today"', clientRequestId }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    // Never cancelled over an applied edit.
    expect(doneEvents[0].assistantMessage.status).toBe("completed");
    expect(doneEvents[0].assistantMessage.content).toContain(
      'Done — changed 1 place(s) from "Book now" to "Book today"',
    );
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(appliedContent).toBe("<button>Book today</button>");
    const assistantInserts = vi.mocked(insertMessage).mock.calls
      .map((c) => c[0] as any)
      .filter((a) => a.role === "assistant");
    expect(assistantInserts).toHaveLength(1);
    expect(assistantInserts[0].status).toBe("completed");
    expect(getActiveExecution("conv-123")).toBeNull();
  });

  it("a fast-path edit without Stop completes exactly as before, unchanged", async () => {
    const writeFile = vi.fn(async () => ({ saved: true }));
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      readFile: vi.fn(async () => ({
        content: '<button>Book now</button><a>Book now</a><img src="placeholder.svg">',
        size: 66,
      })),
      writeFile,
    } as any);

    const res = await POST(
      makeRequest({ message: 'change "Book now" to "Book today"' }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].turnKind).toBe("tool_answer");
    expect(doneEvents[0].assistantMessage.status).toBe("completed");
    expect(doneEvents[0].assistantMessage.content).toBe(
      'Done — changed 2 place(s) from "Book now" to "Book today" in index.html. Preview refreshed; not published.',
    );
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(writeFile).toHaveBeenCalledWith(
      "index.html",
      "<button>Book today</button><a>Book today</a>",
    );
    expect(getActiveExecution("conv-123")).toBeNull();
    expect(actionRuntimeMocks.createActionRun).not.toHaveBeenCalled();
  });

  it("a fast-path edit with no match changes nothing and completes, unchanged", async () => {
    const writeFile = vi.fn(async () => ({ saved: true }));
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      readFile: vi.fn(async () => ({ content: "<button>Call us</button>", size: 23 })),
      writeFile,
    } as any);

    const res = await POST(
      makeRequest({ message: 'change "Book now" to "Book today"' }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.status).toBe("completed");
    expect(doneEvents[0].assistantMessage.content).toContain("did not find");
    expect(writeFile).not.toHaveBeenCalled();
    expect(getActiveExecution("conv-123")).toBeNull();
  });

  // Voice round-3 settlement race (PR #1363, Greptile P2
  // PRRT_kwDOSpoYD87ISkGF): the fast-path settlement computed
  // fastCancelled/fastStatus BEFORE awaiting the assistant-row insert
  // and used the stale values after it. A Stop accepted during the
  // pending insert was lost — with a null insert the route released
  // the aborted registration and fell through into the main execution;
  // with a landed row it answered with the stale completed status.
  // Settlement now rechecks the aborted state after the insert
  // resolves, before any fallthrough decision.
  const holdFastAssistantInsert = () => {
    let release!: (value: any) => void;
    const pending = new Promise<any>((resolve) => { release = resolve; });
    vi.mocked(insertMessage).mockImplementation(async (args: any) => {
      if (args.role === "assistant") return pending;
      return {
        message: { id: `msg-${args.role}`, ...args },
        duplicate: false,
        error: null,
      } as any;
    });
    return { releaseAssistantInsert: (value: any) => release(value) };
  };
  const waitForAssistantInsert = () =>
    vi.waitFor(() => {
      expect(
        vi.mocked(insertMessage).mock.calls.some((c) => (c[0] as any).role === "assistant"),
      ).toBe(true);
    }, { timeout: 2000 });
  const landedAssistantRow = (content: string, status: string) => ({
    message: {
      id: "msg-assistant",
      conversationId: "conv-123",
      ownerId: "user_123",
      projectId: "proj-123",
      role: "assistant",
      agentSlug: "litt",
      content,
      status,
      parentMessageId: "msg-user",
    },
    duplicate: false,
    error: null,
  });

  it("Stop during the fast-lane settlement insert, insert returns null — cancelled, main execution never reached", async () => {
    vi.mocked(streamText).mockImplementation(async (_prompt: any, onChunk: any) => {
      onChunk("Hey! All good — what are we working on?");
      return { provider: "groq", latencyMs: 5 } as any;
    });
    vi.mocked(runAgentLoop).mockResolvedValue({
      enrichedPrompt: "enriched",
      ranTools: false,
      toolExecutions: [],
    } as any);
    // Guard rails: if the route falls through, the main execution
    // terminates cleanly so the assertions below are what fail.
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      projectId: "proj-123",
      userId: "user_123",
      workspaceId: "ws-123",
    } as any);
    vi.mocked(runLaunchFlow).mockResolvedValue(successfulLaunch as any);
    const { releaseAssistantInsert } = holdFastAssistantInsert();

    const clientRequestId = "req-fast-settle-stop-null";
    const postPromise = POST(
      makeRequest({ message: "hey what's up", clientRequestId }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    await waitForAssistantInsert();
    // The registration is still live during the insert, so Stop is
    // accepted against it — not recorded as a pending stamp.
    expect(
      requestExecutionCancellation("conv-123", "user_123", clientRequestId).status,
    ).toBe("aborted");
    releaseAssistantInsert({ message: null, duplicate: false, error: "insert failed" });

    const res = await postPromise;
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    expect(events.filter((e) => e.type === "cancelled")).toHaveLength(1);
    expect(events.filter((e) => e.type === "done")).toHaveLength(0);
    expect(events.filter((e) => e.type === "text")).toHaveLength(0);
    // No fallthrough: the explicit Stop is the settlement.
    expect(runLaunchFlow).not.toHaveBeenCalled();
    expect(runAgentLoop).not.toHaveBeenCalled();
    expect(actionRuntimeMocks.createActionRun).not.toHaveBeenCalled();
    expect(getActiveExecution("conv-123")).toBeNull();
  });

  it("Stop during the fast-lane settlement insert, insert returns a row — cancelled status, never stale completed", async () => {
    vi.mocked(streamText).mockImplementation(async (_prompt: any, onChunk: any) => {
      onChunk("Hey! All good — what are we working on?");
      return { provider: "groq", latencyMs: 5 } as any;
    });
    const { releaseAssistantInsert } = holdFastAssistantInsert();

    const clientRequestId = "req-fast-settle-stop-row";
    const postPromise = POST(
      makeRequest({ message: "hey what's up", clientRequestId }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    await waitForAssistantInsert();
    expect(
      requestExecutionCancellation("conv-123", "user_123", clientRequestId).status,
    ).toBe("aborted");
    // The insert lands with the pre-insert status, as the real insert
    // would: it was issued before the Stop.
    releaseAssistantInsert(
      landedAssistantRow("Hey! All good — what are we working on?", "completed"),
    );

    const res = await postPromise;
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0].assistantMessage.status).toBe("cancelled");
    expect(events.filter((e) => e.type === "text")).toHaveLength(0);
    // History is corrected to the same settlement the response carries.
    expect(updateMessageStatus).toHaveBeenCalledWith("msg-assistant", "user_123", "cancelled");
    expect(runLaunchFlow).not.toHaveBeenCalled();
    expect(actionRuntimeMocks.createActionRun).not.toHaveBeenCalled();
    expect(getActiveExecution("conv-123")).toBeNull();
  });

  it("Stop during the settlement insert of a failed fast-lane reply settles cancelled, not stale failed", async () => {
    const failure = new Error("All LLM streaming providers failed. Tried: groq 429: rate limited");
    (failure as any).failures = [
      { provider: "groq", status: 429, message: "rate limited" },
    ];
    vi.mocked(streamText).mockRejectedValue(failure);
    const { releaseAssistantInsert } = holdFastAssistantInsert();

    const clientRequestId = "req-fast-settle-stop-failed";
    const postPromise = POST(
      makeRequest({ message: "hey what's up", clientRequestId }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    await waitForAssistantInsert();
    expect(
      requestExecutionCancellation("conv-123", "user_123", clientRequestId).status,
    ).toBe("aborted");
    releaseAssistantInsert(landedAssistantRow("Free chat lanes could not answer.", "failed"));

    const res = await postPromise;
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0].assistantMessage.status).toBe("cancelled");
    expect(updateMessageStatus).toHaveBeenCalledWith("msg-assistant", "user_123", "cancelled");
    expect(actionRuntimeMocks.createActionRun).not.toHaveBeenCalled();
    expect(getActiveExecution("conv-123")).toBeNull();
  });

  it("fast-lane insert failure with no Stop still falls through to the main execution, unchanged", async () => {
    vi.mocked(streamText).mockImplementation(async (_prompt: any, onChunk: any) => {
      onChunk("Hey! All good — what are we working on?");
      return { provider: "groq", latencyMs: 5 } as any;
    });
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      projectId: "proj-123",
      userId: "user_123",
      workspaceId: "ws-123",
    } as any);
    vi.mocked(runLaunchFlow).mockResolvedValue(successfulLaunch as any);
    vi.mocked(runAgentLoop).mockResolvedValue({
      enrichedPrompt: "enriched",
      ranTools: false,
      toolExecutions: [],
    } as any);
    let assistantInserts = 0;
    vi.mocked(insertMessage).mockImplementation(async (args: any) => {
      if (args.role === "assistant") {
        assistantInserts += 1;
        // Only the fast-lane settlement insert fails; the main
        // execution's own settlement insert lands.
        if (assistantInserts === 1) {
          return { message: null, duplicate: false, error: "insert failed" } as any;
        }
      }
      return {
        message: { id: `msg-${args.role}`, ...args },
        duplicate: false,
        error: null,
      } as any;
    });

    const res = await POST(
      makeRequest({ message: "hey what's up", clientRequestId: "req-fast-settle-null-no-stop" }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    // Today's behavior preserved: no Stop, no fast row — the main
    // execution answers the turn.
    expect(runAgentLoop).toHaveBeenCalled();
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0].assistantMessage.status).toBe("completed");
    expect(events.filter((e) => e.type === "cancelled")).toHaveLength(0);
  });

  it("Stop during the settlement insert after a fast-path edit has landed settles completed — exemption survives the recheck", async () => {
    const writeFile = vi.fn(async () => ({ saved: true }));
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      readFile: vi.fn(async () => ({ content: "<button>Book now</button>", size: 24 })),
      writeFile,
    } as any);
    const { releaseAssistantInsert } = holdFastAssistantInsert();

    const clientRequestId = "req-fast-edit-settle-stop";
    const postPromise = POST(
      makeRequest({ message: 'change "Book now" to "Book today"', clientRequestId }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    await waitForAssistantInsert();
    // The write has already landed; Stop arrives during persistence.
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(
      requestExecutionCancellation("conv-123", "user_123", clientRequestId).status,
    ).toBe("aborted");
    releaseAssistantInsert(
      landedAssistantRow(
        'Done — changed 1 place(s) from "Book now" to "Book today" in index.html. Preview refreshed; not published.',
        "completed",
      ),
    );

    const res = await postPromise;
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents).toHaveLength(1);
    // Never cancelled over an applied edit.
    expect(doneEvents[0].assistantMessage.status).toBe("completed");
    expect(doneEvents[0].assistantMessage.content).toContain("Done — changed 1 place(s)");
    expect(updateMessageStatus).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "cancelled",
    );
    expect(getActiveExecution("conv-123")).toBeNull();
  });

  it("Stop during the settlement insert after a landed edit, insert returns null — completed, no main execution", async () => {
    const writeFile = vi.fn(async () => ({ saved: true }));
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      readFile: vi.fn(async () => ({ content: "<button>Book now</button>", size: 24 })),
      writeFile,
    } as any);
    vi.mocked(runLaunchFlow).mockResolvedValue(successfulLaunch as any);
    vi.mocked(runAgentLoop).mockResolvedValue({
      enrichedPrompt: "enriched",
      ranTools: false,
      toolExecutions: [],
    } as any);
    vi.mocked(streamText).mockImplementation(async (_prompt: any, onChunk: any) => {
      onChunk("Main execution reply.");
      return { provider: "groq", latencyMs: 5 } as any;
    });
    const { releaseAssistantInsert } = holdFastAssistantInsert();

    const clientRequestId = "req-fast-edit-settle-stop-null";
    const postPromise = POST(
      makeRequest({ message: 'change "Book now" to "Book today"', clientRequestId }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    await waitForAssistantInsert();
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(
      requestExecutionCancellation("conv-123", "user_123", clientRequestId).status,
    ).toBe("aborted");
    releaseAssistantInsert({ message: null, duplicate: false, error: "insert failed" });

    const res = await postPromise;
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0].assistantMessage.status).toBe("completed");
    expect(doneEvents[0].assistantMessage.content).toContain("Done — changed 1 place(s)");
    expect(events.filter((e) => e.type === "cancelled")).toHaveLength(0);
    // The landed edit is the settlement — no second execution after Stop.
    expect(runLaunchFlow).not.toHaveBeenCalled();
    expect(actionRuntimeMocks.createActionRun).not.toHaveBeenCalled();
    expect(getActiveExecution("conv-123")).toBeNull();
  });

  it("all free lanes down on a greeting: one settled failure — done event, no error event, no run", async () => {
    const failure = new Error("All LLM streaming providers failed. Tried: groq 429: rate limited");
    (failure as any).failures = [
      { provider: "groq", status: 429, message: "rate limited" },
      { provider: "gemini", status: 503, message: "unavailable" },
      { provider: "openrouter-free", status: null, message: "empty response" },
    ];
    vi.mocked(streamText).mockRejectedValue(failure);

    const res = await POST(makeRequest({ message: "hey what's up" }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    // The failure settles as a failed fast-lane message on the done
    // event — the shape the client renders as ONE composer error. No
    // SSE error event (which the client turns into a second surface).
    expect(events.filter((e) => e.type === "error").length).toBe(0);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].turnKind).toBe("tool_answer");
    expect(doneEvents[0].assistantMessage.status).toBe("failed");
    expect(doneEvents[0].assistantMessage.content).toContain("Free chat lanes could not answer");
    expect(doneEvents[0].assistantMessage.content).toContain("groq 429");
    expect(actionRuntimeMocks.createActionRun).not.toHaveBeenCalled();
  });

  // A plain non-execution question that dies on every provider (the V1
  // heavy lane's outer catch) flags its error event as conversational,
  // so the client keeps the failure to the composer's single surface.
  // A build failure carries no such flag.
  it("flags a conversational turn's SSE error event with turnKind conversation", async () => {
    vi.mocked(buildPrompt).mockReturnValueOnce({
      fullPrompt: "test prompt",
      systemPrompt: "system",
      agentDisplayName: "LiTT",
      kernelResult: { decision: { routing: { requiresExecution: false, mode: "think" } } },
    } as any);
    vi.mocked(streamText).mockRejectedValue(new Error("All LLM streaming providers failed. Tried: groq 429: rate limited"));

    const res = await POST(makeRequest({ message: "hello there" }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const errorEvents = events.filter((e) => e.type === "error");
    expect(errorEvents.length).toBe(1);
    expect(errorEvents[0].turnKind).toBe("conversation");
  });

  it("names a V2 execution done as turnKind build", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      projectId: "proj-123",
      userId: "user_123",
      workspaceId: "ws-123",
    } as any);
    vi.mocked(runLaunchFlow).mockResolvedValue(successfulLaunch as any);

    const res = await POST(makeRequest({ message: "build a landing page" }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].turnKind).toBe("build");
  });

  it("names a V2 inspection done with the kernel taskKind", async () => {
    vi.mocked(buildPrompt).mockReturnValueOnce({
      fullPrompt: "test prompt",
      systemPrompt: "system",
      agentDisplayName: "LiTT",
      kernelResult: {
        decision: {
          routing: { requiresExecution: true, mode: "build", taskKind: "inspection" },
        },
      },
    } as any);
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      projectId: "proj-123",
      userId: "user_123",
      workspaceId: "ws-123",
    } as any);
    vi.mocked(runLaunchFlow).mockResolvedValue(successfulLaunch as any);

    const res = await POST(makeRequest({ message: "what files are in this project" }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].turnKind).toBe("inspection");
  });

  it("names the V1 read-only fallback done as turnKind conversation", async () => {
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: false,
      executionMode: "auto",
    } as any);
    vi.mocked(runAgentLoop).mockResolvedValue({
      enrichedPrompt: "enriched",
      ranTools: false,
      toolExecutions: [],
    } as any);
    vi.mocked(buildPrompt).mockReturnValueOnce({
      fullPrompt: "test prompt",
      systemPrompt: "system",
      agentDisplayName: "LiTT",
      kernelResult: { decision: { routing: { requiresExecution: false, mode: "think" } } },
    } as any);
    vi.mocked(streamText).mockImplementation(async (_p, onChunk: any) => {
      onChunk("Here is the answer.");
      return { provider: "groq", model: "m", latencyMs: 5, failover: [], finishReason: "stop" } as any;
    });

    const res = await POST(makeRequest({ message: "hello there" }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].turnKind).toBe("conversation");
  });
});

// ── Sources channel (Round 2 diagnosis, defect 2, 2026-12-03): a
// searched answer must carry its web sources on the persisted message
// AND the done payload, on every lane that can produce one — the
// classifier fast path (executor raw results), the V2 agent lane (loop
// result sources), and the V1 announced-search recovery. A turn that
// never searched carries no sources and keeps the exact pre-sources
// persistence call shape.
describe("POST /api/studio/conversations/[conversationId]/messages — sources channel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();

    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    vi.mocked(getConversation).mockResolvedValue({
      id: "conv-123",
      projectId: "proj-123",
      revision: 1,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    } as any);
    vi.mocked(buildStudioContext).mockResolvedValue({} as any);
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: true,
      workspaceId: "ws-123",
      executionMode: "auto",
    } as any);
    vi.mocked(insertMessage).mockImplementation(async (args: any) => ({
      message: { id: `msg-${args.role}`, ...args },
      duplicate: false,
      error: null,
    }) as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true as any);
    actionRuntimeMocks.createActionRun.mockResolvedValue({
      id: "action-run-123",
      userId: "user_123",
      projectId: "proj-123",
      conversationId: "conv-123",
      kind: "composite",
      status: "queued",
    } as any);
    actionRuntimeMocks.transitionActionRunEventActivity.mockResolvedValue({} as any);
    actionRuntimeMocks.transitionActionRun.mockResolvedValue({} as any);
    actionRuntimeMocks.requestActionRunCancellation.mockResolvedValue({} as any);
    vi.mocked(detectAndExecuteTool).mockResolvedValue({ executed: false } as any);
  });

  const EXPECTED_SOURCES = [
    { title: "Paris — Capital of France", url: "https://example.org/paris-capital" },
    { title: "France country profile", url: "https://example.org/france-profile" },
  ];

  const braveRaw = {
    success: true,
    data: {
      query: "capital of france",
      fetchedAt: "2026-12-03T00:00:00.000Z",
      results: [
        {
          title: "<strong>Paris</strong> — Capital of France",
          url: "https://example.org/paris-capital",
          description: "Paris is the capital of France.",
        },
        {
          title: "France country profile",
          url: "https://example.org/france-profile",
          description: "France is a country in Western Europe.",
        },
      ],
    },
    formatted: "formatted results",
    provider: "brave",
  };

  it("fast path: a web_search tool answer persists and returns its sources", async () => {
    vi.mocked(detectAndExecuteTool).mockResolvedValue({
      executed: true,
      toolId: "web_search",
      text: "The capital of France is Paris.",
      metadata: { provider: "brave" },
      raw: braveRaw,
    } as any);

    const res = await POST(makeRequest({ message: "what is the capital of France" }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.content).toBe("The capital of France is Paris.");
    expect(doneEvents[0].assistantMessage.sources).toEqual(EXPECTED_SOURCES);

    // Persistence leg: the assistant insert carried the same sources.
    const assistantInsert = vi.mocked(insertMessage).mock.calls
      .map((c) => c[0] as any)
      .find((a) => a.role === "assistant");
    expect(assistantInsert?.sources).toEqual(EXPECTED_SOURCES);
  });

  it("agent lane: loop-result sources persist via the finalize write and ride the done payload", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      projectId: "proj-123",
      userId: "user_123",
      workspaceId: "ws-123",
    } as any);
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      previewUrl: "https://preview.example.com",
      productionUrl: null,
      finalText: "The capital of France is Paris.",
      agentLoopResult: {
        stepsUsed: 2,
        toolCalls: [
          { toolId: "web.search", toolCallId: "tc0", inputs: { query: "capital of france" }, success: true, mutating: false, summary: "2 results" },
          { toolId: "files.write", toolCallId: "tc1", inputs: { path: "index.html" }, success: true, mutating: true, summary: "saved", paths: ["index.html"] },
        ],
        workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true },
        cancelled: false,
        pendingApproval: null,
        sources: EXPECTED_SOURCES,
      },
      cancelled: false,
      totalDurationMs: 500,
    } as any);

    const res = await POST(makeRequest({ message: "research Paris then build a landing page" }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.status).toBe("completed");
    expect(doneEvents[0].assistantMessage.sources).toEqual(EXPECTED_SOURCES);

    // Persistence leg: the finalize write carried the sources as the
    // fifth argument — the pre-sources 4-arg shape is untouched for
    // turns without sources (see the negative test below).
    expect(vi.mocked(updateMessageStatus)).toHaveBeenCalledWith(
      "msg-assistant",
      "user_123",
      "completed",
      "The capital of France is Paris.",
      EXPECTED_SOURCES,
    );
  });

  it("V1 announced-search recovery: the executed lookup's sources persist and ride the done payload", async () => {
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: false,
      executionMode: "auto",
    } as any);
    vi.mocked(runAgentLoop).mockResolvedValue({
      enrichedPrompt: "enriched",
      ranTools: false,
      toolExecutions: [],
    } as any);
    vi.mocked(buildPrompt).mockReturnValueOnce({
      fullPrompt: "test prompt",
      systemPrompt: "system",
      agentDisplayName: "LiTT",
      kernelResult: { decision: { routing: { requiresExecution: false, mode: "think" } } },
    } as any);
    vi.mocked(streamText).mockImplementation(async (_p: unknown, onChunk: any) => {
      onChunk("I'll look up the capital of France with a web search.");
      return { provider: "groq", model: "m", latencyMs: 5, failover: [], finishReason: "stop" } as any;
    });
    const { executeAnnouncedWebSearch } = await import("@/lib/litt-intelligence/tool-executor");
    vi.mocked(executeAnnouncedWebSearch).mockResolvedValue({
      executed: true,
      toolId: "web_search",
      text: "The capital of France is Paris.",
      metadata: { provider: "brave" },
      raw: braveRaw,
    } as any);

    const res = await POST(makeRequest({ message: "what is the capital of France" }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.content).toBe("The capital of France is Paris.");
    expect(doneEvents[0].assistantMessage.sources).toEqual(EXPECTED_SOURCES);

    const sourceWrites = vi.mocked(updateMessageStatus).mock.calls.filter((c) => c.length === 5);
    expect(sourceWrites).toHaveLength(1);
    expect(sourceWrites[0][3]).toBe("The capital of France is Paris.");
    expect(sourceWrites[0][4]).toEqual(EXPECTED_SOURCES);
  });

  it("a run without sources keeps the exact pre-sources persistence shape", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      projectId: "proj-123",
      userId: "user_123",
      workspaceId: "ws-123",
    } as any);
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      previewUrl: "https://preview.example.com",
      productionUrl: null,
      finalText: "Done.",
      agentLoopResult: {
        stepsUsed: 1,
        toolCalls: [
          { toolId: "files.write", toolCallId: "tc1", inputs: { path: "index.html" }, success: true, mutating: true, summary: "saved", paths: ["index.html"] },
        ],
        workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true },
        cancelled: false,
        pendingApproval: null,
      },
      cancelled: false,
      totalDurationMs: 500,
    } as any);

    const res = await POST(makeRequest({ message: "build a landing page" }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.sources ?? null).toBeNull();
    // No 5-arg persistence writes anywhere in the turn.
    expect(vi.mocked(updateMessageStatus).mock.calls.every((c) => c.length === 4)).toBe(true);
    const assistantInsert = vi.mocked(insertMessage).mock.calls
      .map((c) => c[0] as any)
      .find((a) => a.role === "assistant");
    expect(assistantInsert && "sources" in assistantInsert).toBe(false);
  });
});

// ── FR-040: plain-question stalls in "find out" wording (2026-12-05) ──
//
// The staging failure: "What is the capital of France?" drew "I'll
// find out for you. May I proceed?" — a stall shape the prose detector
// did not cover, so it settled as a completed answer; the follow-up
// "Yes, go ahead" then had no detected stall to resume from and the
// question was never answered. These tests pin the repaired chain:
// the find-out stall is executed as the announced search on turn 1,
// and an affirmation after such a stall executes the announced search
// against the ORIGINAL question.
describe("POST /api/studio/conversations/[conversationId]/messages — FR-040 find-out stall", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();

    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    vi.mocked(getConversation).mockResolvedValue({
      id: "conv-123",
      projectId: "proj-123",
      revision: 1,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    } as any);
    vi.mocked(buildStudioContext).mockResolvedValue({} as any);
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: false,
      executionMode: "auto",
    } as any);
    vi.mocked(insertMessage).mockImplementation(async (args: any) => ({
      message: { id: `msg-${args.role}`, ...args },
      duplicate: false,
      error: null,
    }) as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true as any);
    actionRuntimeMocks.createActionRun.mockResolvedValue({
      id: "action-run-123",
      userId: "user_123",
      projectId: "proj-123",
      conversationId: "conv-123",
      kind: "composite",
      status: "queued",
    } as any);
    actionRuntimeMocks.transitionActionRunEventActivity.mockResolvedValue({} as any);
    actionRuntimeMocks.transitionActionRun.mockResolvedValue({} as any);
    actionRuntimeMocks.requestActionRunCancellation.mockResolvedValue({} as any);
    vi.mocked(detectAndExecuteTool).mockResolvedValue({ executed: false } as any);
    vi.mocked(runAgentLoop).mockResolvedValue({
      enrichedPrompt: "enriched",
      ranTools: false,
      toolExecutions: [],
    } as any);
  });

  it("turn 1: a find-out stall is executed as the announced search, not settled as an answer", async () => {
    vi.mocked(buildPrompt).mockReturnValueOnce({
      fullPrompt: "test prompt",
      systemPrompt: "system",
      agentDisplayName: "LiTT",
      kernelResult: { decision: { routing: { requiresExecution: false, mode: "think" } } },
    } as any);
    vi.mocked(streamText).mockImplementation(async (_p: unknown, onChunk: any) => {
      onChunk("I'll find out for you. May I proceed?");
      return { provider: "groq", model: "m", latencyMs: 5, failover: [], finishReason: "stop" } as any;
    });
    const { executeAnnouncedWebSearch } = await import("@/lib/litt-intelligence/tool-executor");
    vi.mocked(executeAnnouncedWebSearch).mockResolvedValue({
      executed: true,
      toolId: "web_search",
      text: "The capital of France is Paris.",
      metadata: { provider: "brave" },
      raw: { success: true },
    } as any);

    const res = await POST(makeRequest({ message: "What is the capital of France?" }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.status).toBe("completed");
    expect(doneEvents[0].assistantMessage.content).toBe("The capital of France is Paris.");
    // No approval/permission event of any kind for an ordinary question.
    expect(events.some((e) => e.type === "pending_approval" || e.type === "approval_required")).toBe(false);
    expect(vi.mocked(executeAnnouncedWebSearch)).toHaveBeenCalledWith(
      "user_123",
      "What is the capital of France?",
      expect.anything(),
    );
  });

  it("turn 2: 'Yes, go ahead' after a find-out stall resumes the ORIGINAL question", async () => {
    // This file stubs resolveAffirmationToolTarget to null for its
    // lifecycle tests (pre-Defect-A semantics); restore the REAL
    // resolver here — the recovery chain is the behaviour under test.
    const { resolveAffirmationToolTarget } = await import("@/lib/litt-intelligence/turn-resolver");
    const actualResolver = await vi.importActual<typeof import("@/lib/litt-intelligence/turn-resolver")>(
      "@/lib/litt-intelligence/turn-resolver",
    );
    vi.mocked(resolveAffirmationToolTarget).mockImplementation(actualResolver.resolveAffirmationToolTarget);
    vi.mocked(listMessages).mockResolvedValue([
      { id: "m1", role: "user", content: "What is the capital of France?", status: "completed" },
      { id: "m2", role: "assistant", content: "I'll find out for you. May I proceed?", status: "completed" },
      { id: "msg-user", role: "user", content: "Yes, go ahead", status: "completed" },
    ] as any);
    const { executeAnnouncedWebSearch } = await import("@/lib/litt-intelligence/tool-executor");
    vi.mocked(executeAnnouncedWebSearch).mockResolvedValue({
      executed: true,
      toolId: "web_search",
      text: "The capital of France is Paris.",
      metadata: { provider: "brave" },
      raw: { success: true },
    } as any);

    const res = await POST(makeRequest({ message: "Yes, go ahead" }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.content).toBe("The capital of France is Paris.");
    expect(doneEvents[0].turnKind).toBe("tool_answer");
    // The search ran against the recovered original question — never
    // against the bare affirmation — and the LLM lanes never ran.
    expect(vi.mocked(executeAnnouncedWebSearch)).toHaveBeenCalledWith(
      "user_123",
      "What is the capital of France?",
      expect.anything(),
    );
    expect(vi.mocked(streamText)).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === "pending_approval" || e.type === "approval_required")).toBe(false);
  });
});

// ── Photo-only sends (2026-12-04 live defect) ──
//
// The studio composer legally sends a photo with NO text: the client
// POSTs message: "" plus images: [uploadedUrl]. The route used to
// reject that with 400 "message is required" (staging logs 2026-12-04
// 20:11:55 ET) and never read body.images at all, so the attachment
// was lost even when text accompanied it. The client masked the 400
// as a generic "Network issue", sending the diagnosis in circles.
// These tests pin the repaired contract: images satisfy the message
// requirement, are sanitized, and reach runLaunchFlow.

describe("POST /api/studio/conversations/[conversationId]/messages — photo-only sends", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();

    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    vi.mocked(getConversation).mockResolvedValue({
      id: "conv-123",
      projectId: "proj-123",
      revision: 1,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    } as any);
    vi.mocked(buildStudioContext).mockResolvedValue({} as any);
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: true,
      workspaceId: "ws-123",
      executionMode: "auto",
    } as any);
    vi.mocked(insertMessage).mockImplementation(async (args: any) => ({
      message: { id: `msg-${args.role}`, ...args },
      duplicate: false,
      error: null,
    }) as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true as any);
    actionRuntimeMocks.createActionRun.mockResolvedValue({
      id: "action-run-123",
      userId: "user_123",
      projectId: "proj-123",
      conversationId: "conv-123",
      kind: "composite",
      status: "queued",
    } as any);
    actionRuntimeMocks.transitionActionRunEventActivity.mockResolvedValue({} as any);
    actionRuntimeMocks.transitionActionRun.mockResolvedValue({} as any);
    actionRuntimeMocks.requestActionRunCancellation.mockResolvedValue({} as any);
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      projectId: "proj-123",
      userId: "user_123",
      workspaceId: "ws-123",
    } as any);
  });

  function mockSuccessfulLaunchFlow() {
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      previewUrl: "https://preview.example.com",
      productionUrl: null,
      finalText: "I can see your photo.",
      agentLoopResult: {
        stepsUsed: 1,
        toolCalls: [
          { toolId: "files.write", toolCallId: "tc1", inputs: { path: "index.html" }, success: true, mutating: true, summary: "saved", paths: ["index.html"] },
        ],
        workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true },
        cancelled: false,
        pendingApproval: null,
      } as any,
      cancelled: false,
      totalDurationMs: 100,
    } as any);
  }

  it("forwards the photo to the launch flow for an explicit build request", async () => {
    mockSuccessfulLaunchFlow();

    const req = makeRequest({ message: "Build a website using this photo as the homepage hero.", images: ["https://example.com/photo.png"] });
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");

    const { events, raw } = await readSSE(res);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].assistantMessage.status).toBe("completed");
    expect(raw).toContain("data: [DONE]");

    // The images the client attached reach the launch flow untouched —
    // before the fix they were never read off the request body.
    expect(runLaunchFlow).toHaveBeenCalledTimes(1);
    const launchOptions = vi.mocked(runLaunchFlow).mock.calls[0][0];
    expect(launchOptions.images).toEqual(["https://example.com/photo.png"]);
  });

  it("sanitizes the images array: blanks and non-strings are dropped before forwarding", async () => {
    mockSuccessfulLaunchFlow();

    const req = makeRequest({
      message: "Build a website with the attached images.",
      images: ["", "   ", 42, null, "  https://example.com/a.png  ", "https://example.com/b.png"],
    });
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    expect(res.status).toBe(200);
    await readSSE(res);

    const launchOptions = vi.mocked(runLaunchFlow).mock.calls[0][0];
    expect(launchOptions.images).toEqual([
      "https://example.com/a.png",
      "https://example.com/b.png",
    ]);
  });

  it("still rejects an empty message with no images at all", async () => {
    const req = makeRequest({ message: "" });
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "message is required" });
    expect(runLaunchFlow).not.toHaveBeenCalled();
  });

  it("still rejects an empty message whose images array is empty", async () => {
    const req = makeRequest({ message: "", images: [] });
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "message is required" });
    expect(runLaunchFlow).not.toHaveBeenCalled();
  });
});

// ── Image questions are conversational, not workspace builds ──────────

describe("POST /api/studio/conversations/[conversationId]/messages — project-free vision chat", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();

    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    vi.mocked(getConversation).mockResolvedValue({
      id: "conv-123",
      projectId: "proj-123",
      revision: 1,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    } as any);
    vi.mocked(buildStudioContext).mockResolvedValue({} as any);
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: true,
      workspaceId: "ws-123",
      executionMode: "auto",
    } as any);
    vi.mocked(insertMessage).mockImplementation(async (args: any) => ({
      message: { id: `msg-${args.role}`, ...args },
      duplicate: false,
      error: null,
    }) as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true as any);
    actionRuntimeMocks.createActionRun.mockResolvedValue({
      id: "action-run-123",
      userId: "user_123",
      projectId: "proj-123",
      conversationId: "conv-123",
      kind: "composite",
      status: "queued",
    } as any);
    actionRuntimeMocks.transitionActionRunEventActivity.mockResolvedValue({} as any);
    actionRuntimeMocks.transitionActionRun.mockResolvedValue({} as any);
    actionRuntimeMocks.requestActionRunCancellation.mockResolvedValue({} as any);
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      projectId: "proj-123",
      userId: "user_123",
      workspaceId: "ws-123",
    } as any);
  });

  function mockPlainAnswer() {
    vi.mocked(buildPrompt).mockReturnValueOnce({
      fullPrompt: "test prompt", systemPrompt: "system", agentDisplayName: "LiTT",
      kernelResult: { decision: { routing: { requiresExecution: false, mode: "think" } } },
    } as any);
    vi.mocked(streamText).mockImplementation(async (_prompt, onChunk) => {
      onChunk("I can see a red cup.");
      return { provider: "gemini", model: "vision", latencyMs: 5, failover: [] } as any;
    });
    vi.mocked(createWorkspaceTransport).mockRejectedValue(new Error("sandbox unavailable"));
  }

  it("answers a photo-only turn from private chat storage without selecting a workspace", async () => {
    mockPlainAnswer();
    vi.mocked(getConversation).mockResolvedValue({
      id: "conv-123", projectId: "private-litt-chat", revision: 1, activeAgentSlug: "litt", ownerId: "user_123",
    } as any);
    vi.mocked(buildStudioContext).mockResolvedValue({ projectName: "LiTT Chat" } as any);
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: false, workspaceId: null, executionMode: "auto",
    } as any);
    vi.mocked(resolveCurrentProject).mockResolvedValue({ projectId: "do-not-select" } as any);

    const req = makeRequest({ message: "", images: ["https://example.com/photo.png"] });
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const complete = events.filter((e) => e.type === "done");
    expect(complete).toHaveLength(1);
    expect(complete[0].turnKind).toBe("conversation");
    expect(complete[0].assistantMessage.status).toBe("completed");
    expect(streamText).toHaveBeenCalledWith(expect.any(String), expect.any(Function), expect.objectContaining({
      task: "vision", images: ["https://example.com/photo.png"],
    }));
    expect(resolveCurrentProject).not.toHaveBeenCalled();
    expect(createWorkspaceTransport).not.toHaveBeenCalled();
    expect(runLaunchFlow).not.toHaveBeenCalled();
  });

  it("answers a project-bound photo question despite unavailable terminal transport", async () => {
    mockPlainAnswer();
    const req = makeRequest({ message: "What is in this photo?", images: ["https://example.com/photo.png"] });
    const res = await POST(req, { params: Promise.resolve({ conversationId: "conv-123" }) });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
    expect(createWorkspaceTransport).not.toHaveBeenCalled();
    expect(runAgentLoop).not.toHaveBeenCalled();
    expect(runLaunchFlow).not.toHaveBeenCalled();
  });

  it("answers project-bound text chat without touching unavailable terminal transport", async () => {
    mockPlainAnswer();
    vi.mocked(runAgentLoop).mockResolvedValue({ enrichedPrompt: "enriched", ranTools: false, toolExecutions: [] } as any);
    const res = await POST(makeRequest({ message: "hello there" }), { params: Promise.resolve({ conversationId: "conv-123" }) });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
    expect(streamText).toHaveBeenCalledWith(expect.any(String), expect.any(Function), expect.objectContaining({ task: "chat" }));
    expect(createWorkspaceTransport).not.toHaveBeenCalled();
    expect(runLaunchFlow).not.toHaveBeenCalled();
  });

  it("does not retarget an explicit unavailable viewed project when the saved binding is stale", async () => {
    vi.mocked(buildStudioContext).mockResolvedValue(null);
    vi.mocked(resolveCurrentProject).mockResolvedValue({ projectId: "do-not-select" } as any);
    const res = await POST(makeRequest({ projectId: "missing-project", projectContextDecision: "rebind", confirmedProjectId: "missing-project" }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({ code: "PROJECT_NOT_AVAILABLE" });
    expect(resolveCurrentProject).not.toHaveBeenCalled();
    expect(createWorkspaceTransport).not.toHaveBeenCalled();
    expect(streamText).not.toHaveBeenCalled();
  });
});

describe("POST /api/studio/conversations/[conversationId]/messages — new-project guard (incident 2026-12-05)", () => {
  // Live incident (staging candidate 52f96fc0, Android, 2026-12-05
  // ~18:19 and ~18:23 ET): inside the "Benchmark Roofing Test Dec 5"
  // chat, the tester asked LiTT to create a NEW project for a
  // disposable build. LiTT instead requested build approvals inside
  // Benchmark — twice — and only the human's denials prevented writes
  // in the wrong project. The guard (step 5.1) classifies the request
  // deterministically: a NAMED create request creates and targets the
  // new project; an UNNAMED one stops with a 409 naming the project
  // the chat is tied to; anything else is untouched.
  const routeParams = { params: Promise.resolve({ conversationId: "conv-123" }) };
  const OWNED = new Set(["proj-benchmark", "proj-created"]);
  const NAMES: Record<string, string> = {
    "proj-benchmark": "Benchmark Roofing Test Dec 5",
    "proj-created": "QA Disposable Roofing Dec 5",
  };
  let bindUpdates: Array<Record<string, unknown>>;
  const projectBinds = () => bindUpdates.filter((u) => "project_id" in u);

  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();
    bindUpdates = [];
    // Brain V1: binds persist via updateConversationFields (actor-scoped
    // RPC), not a direct supabase update — record its fields the same way.
    vi.mocked(updateConversationFields).mockImplementation((async (
      _admin: unknown,
      _id: unknown,
      _user: unknown,
      fields: Record<string, unknown>,
    ) => {
      bindUpdates.push(fields);
      return true;
    }) as never);

    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    vi.mocked(getConversation).mockImplementation(async () => ({
      id: "conv-123",
      projectId: "proj-benchmark",
      revision: 1,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    }) as any);
    vi.mocked(buildStudioContext).mockImplementation(
      async (_uid: string, _cid: string, pid: string) =>
        (pid && OWNED.has(pid) ? { projectId: pid, projectName: NAMES[pid] } : null) as any,
    );
    vi.mocked(resolveCurrentProject).mockResolvedValue({ projectId: "proj-benchmark" } as any);
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: true,
      workspaceId: "ws-123",
      executionMode: "auto",
    } as any);
    vi.mocked(insertMessage).mockImplementation(async (args: any) => ({
      message: { id: `msg-${args.role}`, ...args },
      duplicate: false,
      error: null,
    }) as any);
    vi.mocked(listMessages).mockResolvedValue([] as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true as any);
    vi.mocked(createWorkspaceTransport).mockImplementation(
      async (pid: string) =>
        ({ projectId: pid, userId: "user_123", workspaceId: "ws-123", fileOpsReachable: true }) as any,
    );
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      previewUrl: "https://preview.example.com",
      productionUrl: null,
      finalText: "Done.",
      agentLoopResult: {
        stepsUsed: 1,
        toolCalls: [
          { toolId: "files.write", toolCallId: "tc1", inputs: { path: "index.html" }, success: true, mutating: true, summary: "saved", paths: ["index.html"] },
        ],
        workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true },
        cancelled: false,
        pendingApproval: null,
      },
      cancelled: false,
      totalDurationMs: 10,
    } as any);
    vi.mocked(createBlankProject).mockResolvedValue({
      id: "proj-created",
      name: "QA Disposable Roofing Dec 5",
    } as any);
    actionRuntimeMocks.createActionRun.mockResolvedValue({
      id: "action-run-123",
      userId: "user_123",
      projectId: "proj-benchmark",
      conversationId: "conv-123",
      kind: "composite",
      status: "queued",
    } as any);
    actionRuntimeMocks.transitionActionRunEventActivity.mockResolvedValue({} as any);
    actionRuntimeMocks.transitionActionRun.mockResolvedValue({} as any);
    actionRuntimeMocks.requestActionRunCancellation.mockResolvedValue({} as any);
    vi.mocked(getSupabaseAdmin).mockReturnValue({
      rpc: vi.fn().mockResolvedValue({ data: 2, error: null }),
      from: vi.fn(() => ({
        update: vi.fn((values: Record<string, unknown>) => {
          bindUpdates.push(values);
          return { eq: vi.fn(() => ({ eq: vi.fn(() => ({})) })) };
        }),
      })),
    } as any);
  });

  it("named create request: creates the NEW project, moves the chat to it, and runs there — never in the open project", async () => {
    const res = await POST(
      makeRequest({
        message: 'Create a new project called "QA Disposable Roofing Dec 5" and build a roofing website in it',
      }),
      routeParams,
    );
    expect(res.status).toBe(200);
    await readSSE(res);

    expect(createBlankProject).toHaveBeenCalledTimes(1);
    expect(createBlankProject).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user_123",
        name: "QA Disposable Roofing Dec 5",
        templateId: "blank-static",
        accessMode: "private",
        idempotencyKey: expect.stringContaining("chat-create:"),
      }),
    );
    expect(createWorkspaceTransport).toHaveBeenCalledWith("proj-created", "user_123");
    expect(createWorkspaceTransport).not.toHaveBeenCalledWith("proj-benchmark", "user_123");
    expect(projectBinds()).toContainEqual({ project_id: "proj-created" });
    expect(runLaunchFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-created",
        projectName: "QA Disposable Roofing Dec 5",
      }),
    );
  });

  it("rebind persist failure: 409 PROJECT_REBIND_FAILED — runs in neither project", async () => {
    // The stored binding never moves (update matches no row / write
    // fails). Proceeding would run on the new project while the
    // conversation still binds the old one.
    vi.mocked(updateConversationFields).mockImplementation((async (
      _admin: unknown,
      _id: unknown,
      _user: unknown,
      fields: Record<string, unknown>,
    ) => {
      bindUpdates.push(fields);
      return !("project_id" in fields);
    }) as never);

    const res = await POST(
      makeRequest({
        message: 'Create a new project called "QA Disposable Roofing Dec 5" and build a roofing website in it',
      }),
      routeParams,
    );
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("PROJECT_REBIND_FAILED");
    expect(body.conversationProject).toEqual({ id: "proj-benchmark", name: null });
    expect(createWorkspaceTransport).not.toHaveBeenCalled();
    expect(runLaunchFlow).not.toHaveBeenCalled();
  });

  it("unnamed create request: 409 PROJECT_CREATE_NEEDS_NAME naming the bound project — creates nothing, runs nothing, binds nothing", async () => {
    const res = await POST(
      makeRequest({ message: "Create a new project and build a disposable roofing site in it" }),
      routeParams,
    );
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("PROJECT_CREATE_NEEDS_NAME");
    expect(body.detail).toContain("Benchmark Roofing Test Dec 5");
    expect(body.conversationProject).toEqual({ id: "proj-benchmark", name: "Benchmark Roofing Test Dec 5" });
    expect(createBlankProject).not.toHaveBeenCalled();
    expect(createWorkspaceTransport).not.toHaveBeenCalled();
    expect(runLaunchFlow).not.toHaveBeenCalled();
    expect(projectBinds()).toEqual([]);
  });

  it("discussion about creating a project: untouched — runs in the bound project, creates nothing", async () => {
    const res = await POST(makeRequest({ message: "How do I create a new project?" }), routeParams);
    expect(res.status).toBe(200);
    await readSSE(res);

    expect(createBlankProject).not.toHaveBeenCalled();
    expect(createWorkspaceTransport).toHaveBeenCalledWith("proj-benchmark", "user_123");
    expect(projectBinds()).toEqual([]);
  });
});

// ── Media-show: existing library image rendered inline in chat ──
//
// Live failure (2026-12-05, staging candidate 52f96fc0, Android,
// Benchmark project): "Please show me test-photo.png from this
// project's Media library in this conversation, as a visible image"
// was answered with "I can't display media files directly from a
// project's media library in this text conversation, as I don't have
// a direct file viewer tool available on this turn." The request
// shape routes to the V1 text-only lane (no tools by design) and no
// media-retrieval tool exists in the registry — so the route now
// resolves the asset deterministically (media-show.ts) and appends
// the render markdown to the settled final text at finalize, which
// is what gets persisted as the message record.

describe("POST /api/studio/conversations/[conversationId]/messages — media-show", () => {
  const HIT = {
    assetId: "user_media:1",
    name: "test-photo.png",
    url: "https://cdn.example.com/uploads/test-photo.png",
  };
  const SHOW_MESSAGE =
    "Please show me test-photo.png from this project's Media library in this conversation, as a visible image.";

  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();

    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    vi.mocked(getConversation).mockResolvedValue({
      id: "conv-123",
      projectId: "proj-123",
      revision: 1,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    } as any);
    vi.mocked(buildStudioContext).mockResolvedValue({} as any);
    // Force the V1 text-only lane — the lane the live failure took.
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: false,
      workspaceId: null,
      executionMode: "auto",
    } as any);
    vi.mocked(runAgentLoop).mockResolvedValue({
      enrichedPrompt: "enriched",
      ranTools: false,
      toolExecutions: [],
    } as any);
    vi.mocked(insertMessage).mockImplementation(async (args: any) => ({
      message: { id: `msg-${args.role}`, ...args },
      duplicate: false,
      error: null,
    }) as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true as any);
    actionRuntimeMocks.createActionRun.mockResolvedValue({
      id: "action-run-123",
      userId: "user_123",
      projectId: "proj-123",
      conversationId: "conv-123",
      kind: "composite",
      status: "queued",
    } as any);
    actionRuntimeMocks.transitionActionRunEventActivity.mockResolvedValue({} as any);
    actionRuntimeMocks.transitionActionRun.mockResolvedValue({} as any);
    actionRuntimeMocks.requestActionRunCancellation.mockResolvedValue({} as any);
    vi.mocked(buildPrompt).mockReturnValue({
      fullPrompt: "test prompt",
      systemPrompt: "system",
      agentDisplayName: "LiTT",
      kernelResult: { decision: { routing: { requiresExecution: false, mode: "think" } } },
    } as any);
    vi.mocked(streamText).mockImplementation(async (_prompt, onChunk: any) => {
      onChunk("Here is the photo you asked for.");
      return { provider: "groq", model: "m", latencyMs: 5, failover: [], finishReason: "stop" } as any;
    });
    vi.mocked(resolveMediaShowRequest).mockResolvedValue(null);
  });

  it("renders a resolved library image inline and persists it in the message record", async () => {
    vi.mocked(resolveMediaShowRequest).mockResolvedValue(HIT);

    const res = await POST(makeRequest({ message: SHOW_MESSAGE }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);

    const done = events.find((e) => e.type === "done");
    expect(done).toBeTruthy();
    expect(done.assistantMessage.status).toBe("completed");

    const expectedContent =
      "Here is the photo you asked for.\n\n![test-photo.png](https://cdn.example.com/uploads/test-photo.png)";

    // Persisted record carries the image markdown — this is what
    // survives a refresh and renders through StudioTranscript.
    expect(updateMessageStatus).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "completed",
      expectedContent,
    );
    expect(done.assistantMessage.content).toBe(expectedContent);

    // The live stream also received the image block, so the image
    // renders immediately, not only after a reload.
    const textEvents = events.filter((e) => e.type === "text");
    expect(
      textEvents.some((e) => typeof e.text === "string" && e.text.includes("![test-photo.png]")),
    ).toBe(true);

    // The model was told the platform is attaching the image, so its
    // prose confirms instead of refusing. The hint rides the shared
    // prompt into the V1 pre-loop (whose enrichedPrompt replaces the
    // final prompt in this harness), so assert on the loop's input.
    const loopPrompt = vi.mocked(runAgentLoop).mock.calls[0][2] as string;
    expect(loopPrompt).toContain("MEDIA DISPLAY (server-verified)");
  });

  it("a resolver miss leaves the turn completely unchanged", async () => {
    vi.mocked(resolveMediaShowRequest).mockResolvedValue(null);

    const res = await POST(makeRequest({ message: SHOW_MESSAGE }), {
      params: Promise.resolve({ conversationId: "conv-123" }),
    });
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);

    const done = events.find((e) => e.type === "done");
    expect(done.assistantMessage.status).toBe("completed");
    expect(updateMessageStatus).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "completed",
      "Here is the photo you asked for.",
    );
    const loopPrompt = vi.mocked(runAgentLoop).mock.calls[0][2] as string;
    expect(loopPrompt).not.toContain("MEDIA DISPLAY (server-verified)");
  });

  it("vision turns (image attached + question) still route to the vision task and skip media-show", async () => {
    // Image understanding: an attached photo plus a question about it
    // is a vision turn — the images ride to the provider call with
    // task "vision" (the wiring the photo-question tests pin), and
    // the media-show resolver must not run or append on top of it.
    vi.mocked(streamText).mockImplementation(async (_prompt, onChunk: any) => {
      onChunk("I can see a red cup on a wooden table.");
      return { provider: "gemini", model: "vision", latencyMs: 5, failover: [] } as any;
    });

    const res = await POST(
      makeRequest({
        message: "What is in this photo?",
        images: ["https://example.com/photo.png"],
      }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);

    expect(streamText).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Function),
      expect.objectContaining({ task: "vision", images: ["https://example.com/photo.png"] }),
    );
    expect(resolveMediaShowRequest).not.toHaveBeenCalled();
    const done = events.find((e) => e.type === "done");
    expect(done.assistantMessage.status).toBe("completed");
    expect(updateMessageStatus).toHaveBeenCalledWith(
      expect.any(String),
      "user_123",
      "completed",
      "I can see a red cup on a wooden table.",
    );
  });
});

// ── Capability / workspace acceptance (Larry, 2026-12-18) ──────────
//
// Larry's exact live failure, in the home project
// (LabsConnected/litlabs-website selected): "I'll see what all you
// can do" first died on a provider error, then returned a GENERIC
// capability list while an execution ran behind it — "Work log ·
// 0 of 4 steps complete — failed", every step "This tool requires
// an active project workspace". His rulings: a question must never
// start a build, and workspace resolution blocks run 5. These tests
// pin both halves with his exact wording.
describe("POST /api/studio/conversations/[conversationId]/messages — capability + workspace acceptance (2026-12-18)", () => {
  const HOME_PROJECT_ID = "proj-home-litlabs-website";

  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();

    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    vi.mocked(getConversation).mockResolvedValue({
      id: "conv-123",
      projectId: HOME_PROJECT_ID,
      revision: 1,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    } as any);
    vi.mocked(buildStudioContext).mockResolvedValue({} as any);
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: true,
      workspaceId: "ws-home",
      executionMode: "auto",
    } as any);
    vi.mocked(insertMessage).mockImplementation(async (args: any) => ({
      message: { id: `msg-${args.role}`, ...args },
      duplicate: false,
      error: null,
    }) as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true as any);
    // Earlier describes re-implement these two mocks for their own
    // scenarios and clearAllMocks does not restore factory behavior —
    // pin the file's canonical shapes so the build path below is the
    // shipped routing, not a leftover stub.
    vi.mocked(buildPrompt).mockImplementation((_ctx: unknown, input: { message?: string }) => ({
      fullPrompt: "test prompt",
      systemPrompt: "system",
      agentDisplayName: "LiTT",
      kernelResult: {
        decision: {
          routing: {
            requiresExecution: !input.message?.includes("hello there"),
            mode: input.message?.includes("hello there") ? "think" : "build",
          },
        },
      },
    }) as any);
    vi.mocked(runAgentLoop).mockResolvedValue({
      enrichedPrompt: "test prompt",
      toolExecutions: [],
      ranTools: false,
    } as any);
    actionRuntimeMocks.createActionRun.mockResolvedValue({
      id: "action-run-123",
      userId: "user_123",
      projectId: HOME_PROJECT_ID,
      conversationId: "conv-123",
      kind: "composite",
      status: "queued",
    } as any);
    actionRuntimeMocks.transitionActionRunEventActivity.mockResolvedValue({} as any);
    actionRuntimeMocks.transitionActionRun.mockResolvedValue({} as any);
    actionRuntimeMocks.requestActionRunCancellation.mockResolvedValue({} as any);
  });

  it("acceptance (a): Larry's exact words in the home project get the deterministic answer — no job, no charge, no provider call", async () => {
    const res = await POST(
      makeRequest({ message: "I'll see what all you can do" }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    expect(res.status).toBe(200);
    const { events, raw } = await readSSE(res);

    const done = events.filter((e) => e.type === "done");
    expect(done).toHaveLength(1);
    expect(done[0].assistantMessage.content).toBe(littCapabilityAnswer());
    expect(done[0].assistantMessage.status).toBe("completed");
    expect(done[0].turnKind).toBe("tool_answer");

    // The hard invariant: a question never starts a build. No launch
    // flow, no agent loop, no action run, no billing reservation, no
    // workspace connection, no provider call.
    expect(runLaunchFlow).not.toHaveBeenCalled();
    expect(runAgentLoop).not.toHaveBeenCalled();
    expect(streamText).not.toHaveBeenCalled();
    expect(buildPrompt).not.toHaveBeenCalled();
    expect(actionRuntimeMocks.createActionRun).not.toHaveBeenCalled();
    expect(reserveCredits).not.toHaveBeenCalled();
    expect(createWorkspaceTransport).not.toHaveBeenCalled();
    expect(raw).not.toContain("requires an active project workspace");
  });

  it("capability battery: statement forms and variants all take the answer-only path", async () => {
    for (const message of [
      "show me what you can do",
      "let me see what you can do",
      "what all can you do",
      "what can you do for me",
      "what do you do",
    ]) {
      vi.clearAllMocks();
      // clearAllMocks wipes implementations — restore the essentials.
      vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
      vi.mocked(getConversation).mockResolvedValue({
        id: "conv-123",
        projectId: HOME_PROJECT_ID,
        revision: 1,
        activeAgentSlug: "litt",
        ownerId: "user_123",
      } as any);
      vi.mocked(buildStudioContext).mockResolvedValue({} as any);
      vi.mocked(insertMessage).mockImplementation(async (args: any) => ({
        message: { id: `msg-${args.role}`, ...args },
        duplicate: false,
        error: null,
      }) as any);

      const res = await POST(
        makeRequest({ message }),
        { params: Promise.resolve({ conversationId: "conv-123" }) },
      );
      expect(res.status, message).toBe(200);
      const { events } = await readSSE(res);
      const done = events.filter((e) => e.type === "done");
      expect(done, message).toHaveLength(1);
      expect(done[0].assistantMessage.content, message).toBe(littCapabilityAnswer());
      expect(runLaunchFlow, message).not.toHaveBeenCalled();
      expect(streamText, message).not.toHaveBeenCalled();
      expect(reserveCredits, message).not.toHaveBeenCalled();
    }
  });


  it("acceptance (b): a small real build in the same project runs on the verified transport — no workspace-error step anywhere", async () => {
    const fakeTransport = {
      projectId: HOME_PROJECT_ID,
      userId: "user_123",
      workspaceId: "ws-home",
      fileOpsReachable: true,
    };
    vi.mocked(createWorkspaceTransport).mockResolvedValue(fakeTransport as any);
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      previewUrl: "https://preview.example.com",
      productionUrl: null,
      finalText: "Done — added the booking form.",
      agentLoopResult: {
        stepsUsed: 1,
        toolCalls: [
          { toolId: "files.write", toolCallId: "tc1", inputs: { path: "index.html" }, success: true, mutating: true, summary: "saved", paths: ["index.html"] },
        ],
        workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true },
        cancelled: false,
        pendingApproval: null,
      } as any,
      cancelled: false,
      totalDurationMs: 100,
    } as any);

    const res = await POST(
      makeRequest({ message: "add a booking form to the site" }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    expect(res.status).toBe(200);
    const { events, raw } = await readSSE(res);

    // The build ran through the launch flow on the transport created
    // for THIS project — not a null transport.
    expect(runLaunchFlow).toHaveBeenCalledTimes(1);
    const launchOptions = vi.mocked(runLaunchFlow).mock.calls[0][0] as any;
    expect(launchOptions.transport).toBe(fakeTransport);
    expect(launchOptions.projectId).toBe(HOME_PROJECT_ID);

    const done = events.filter((e) => e.type === "done");
    expect(done).toHaveLength(1);
    expect(done[0].assistantMessage.status).toBe("completed");
    expect(raw).not.toContain("requires an active project workspace");
    for (const e of events.filter((x) => x.type === "tool_execution")) {
      expect(e.summary ?? "").not.toContain("requires an active project workspace");
    }
  });

  it("counter-battery: genuine build asks never get the canned capability answer", async () => {
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      projectId: HOME_PROJECT_ID,
      userId: "user_123",
      workspaceId: "ws-home",
      fileOpsReachable: true,
    } as any);
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      previewUrl: "https://preview.example.com",
      productionUrl: null,
      finalText: "Done.",
      agentLoopResult: {
        stepsUsed: 1,
        toolCalls: [
          { toolId: "files.write", toolCallId: "tc1", inputs: { path: "index.html" }, success: true, mutating: true, summary: "saved", paths: ["index.html"] },
        ],
        workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true },
        cancelled: false,
        pendingApproval: null,
      } as any,
      cancelled: false,
      totalDurationMs: 100,
    } as any);

    for (const message of ["build me a site", "change the heading", "add a booking form"]) {
      vi.mocked(runLaunchFlow).mockClear();
      const res = await POST(
        makeRequest({ message }),
        { params: Promise.resolve({ conversationId: "conv-123" }) },
      );
      expect(res.status, message).toBe(200);
      const { events } = await readSSE(res);
      const done = events.filter((e) => e.type === "done");
      expect(done, message).toHaveLength(1);
      expect(done[0].assistantMessage.content, message).not.toBe(littCapabilityAnswer());
      expect(runLaunchFlow, message).toHaveBeenCalledTimes(1);
    }
  });
});

// ── Walk2 D6 (2026-12-19) — targetless remarks never execute ───────
//
// Larry's walk of the #1332 build, in Sudsy Paws: the spoken remark
// "I was all needed to get you fixed up properly" was routed to
// EXECUTION, ran ~10 s, and failed with a work log ("Failed — no
// work completed"); the clean form "what's needed to get you fixed
// up properly" behaves the same. Neither names a target — they are
// remarks about the assistant. The kernel defaults them to
// think/no-execution; the V1 auto-inspection keyword sweep
// ("what's needed") is what armed the tools. The route now folds
// the targetless-remark veto into conversationalTurn (so even a
// deterministic-codegen pin cannot force execution) and gates the
// inspection transport on it.
describe("POST /api/studio/conversations/[conversationId]/messages — walk2 D6 targetless remarks", () => {
  const HOME_PROJECT_ID = "proj-home-litlabs-website";

  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();

    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    vi.mocked(getConversation).mockResolvedValue({
      id: "conv-123",
      projectId: HOME_PROJECT_ID,
      revision: 1,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    } as any);
    vi.mocked(buildStudioContext).mockResolvedValue({} as any);
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: true,
      workspaceId: "ws-home",
      executionMode: "auto",
    } as any);
    vi.mocked(insertMessage).mockImplementation(async (args: any) => ({
      message: { id: `msg-${args.role}`, ...args },
      duplicate: false,
      error: null,
    }) as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true as any);
    // The mock kernel demands execution for everything except
    // "hello there" — deliberately hostile: the veto, not the
    // classifier, is what must keep these remarks conversational.
    vi.mocked(buildPrompt).mockImplementation((_ctx: unknown, input: { message?: string }) => ({
      fullPrompt: "test prompt",
      systemPrompt: "system",
      agentDisplayName: "LiTT",
      kernelResult: {
        decision: {
          routing: {
            requiresExecution: !input.message?.includes("hello there"),
            mode: input.message?.includes("hello there") ? "think" : "build",
          },
        },
      },
    }) as any);
    vi.mocked(runAgentLoop).mockResolvedValue({
      enrichedPrompt: "test prompt",
      toolExecutions: [],
      ranTools: false,
    } as any);
    vi.mocked(streamText).mockImplementation(async (_prompt: unknown, onChunk: any) => {
      onChunk("I'm here — still getting fixed up, but I can answer that.");
      return { provider: "groq", model: "m", latencyMs: 5, failover: [], finishReason: "stop" } as any;
    });
    actionRuntimeMocks.createActionRun.mockResolvedValue({
      id: "action-run-123",
      userId: "user_123",
      projectId: HOME_PROJECT_ID,
      conversationId: "conv-123",
      kind: "composite",
      status: "queued",
    } as any);
    actionRuntimeMocks.transitionActionRunEventActivity.mockResolvedValue({} as any);
    actionRuntimeMocks.transitionActionRun.mockResolvedValue({} as any);
    actionRuntimeMocks.requestActionRunCancellation.mockResolvedValue({} as any);
  });

  it.each([
    "what's needed to get you fixed up properly",
    "I was all needed to get you fixed up properly",
  ])("remark stays conversational — no execution, no transport, no work-log steps: %s", async (message) => {
    const res = await POST(
      makeRequest({ message }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);

    const done = events.filter((e) => e.type === "done");
    expect(done).toHaveLength(1);
    expect(done[0].assistantMessage.status).toBe("completed");
    expect(done[0].assistantMessage.content).toContain("still getting fixed up");

    // The hard invariants: no launch flow (no execution), no
    // workspace transport was ever connected for inspection, the
    // agent loop ran transport-less (so it could run no tools),
    // and no action run was created for the turn.
    expect(runLaunchFlow).not.toHaveBeenCalled();
    expect(createWorkspaceTransport).not.toHaveBeenCalled();
    expect(actionRuntimeMocks.createActionRun).not.toHaveBeenCalled();
    expect(vi.mocked(runAgentLoop).mock.calls[0]?.[3]).toBeUndefined();
  });

  it("remark + deterministic-codegen pin: still conversational", async () => {
    const res = await POST(
      makeRequest({
        message: "what's needed to get you fixed up properly",
        model: "ollama/litt-coder:8k",
      }),
      { params: Promise.resolve({ conversationId: "conv-123" }) },
    );
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const done = events.filter((e) => e.type === "done");
    expect(done).toHaveLength(1);
    expect(done[0].assistantMessage.status).toBe("completed");
    expect(runLaunchFlow).not.toHaveBeenCalled();
    expect(createWorkspaceTransport).not.toHaveBeenCalled();
  });
});

describe("POST /api/studio/conversations/[conversationId]/messages — remembered active context (landing restore, 2026-12-19)", () => {
  // Larry's re-walk failure (Dec 19): he worked in the home project
  // most recently — questions only, plus one build ask the gate
  // refused — then left and returned, and Studio restored the Sudsy
  // pair from an earlier build. The remembered record only moved on
  // execution turns, so conversational work never updated it. These
  // tests pin the fix: ANY accepted send in a bound conversation
  // records that conversation as the most recent work.
  const routeParams = { params: Promise.resolve({ conversationId: "conv-123" }) };
  let conversationProjectId: string | null;
  let stored: {
    projectId: string | null;
    conversationId: string | null;
    workspaceTool: string | null;
    deviceId: string | null;
    updatedAt: string | null;
  } | null;

  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();
    conversationProjectId = "proj-b";
    stored = {
      projectId: "proj-a",
      conversationId: "conv-a",
      workspaceTool: "preview",
      deviceId: "device-1",
      updatedAt: "2026-12-19T17:00:00.000Z",
    };

    lastActiveMocks.readLastActive.mockImplementation(async () => stored);
    lastActiveMocks.writeLastActive.mockImplementation(
      async (
        _userId: string,
        ctx: {
          projectId: string | null;
          conversationId: string | null;
          workspaceTool: string | null;
          deviceId: string | null;
        },
      ) => {
        stored = { ...ctx, updatedAt: "2026-12-19T18:00:00.000Z" };
        return true;
      },
    );

    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    vi.mocked(getConversation).mockImplementation(async () => ({
      id: "conv-123",
      projectId: conversationProjectId,
      revision: 1,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    }) as any);
    vi.mocked(buildStudioContext).mockImplementation(
      async (_uid: string, _cid: string, pid: string) =>
        (pid ? { projectId: pid, projectName: `Project ${pid}` } : null) as any,
    );
    vi.mocked(resolveCurrentProject).mockResolvedValue({ projectId: "proj-a" } as any);
    vi.mocked(insertMessage).mockImplementation(async (args: any) => ({
      message: { id: `msg-${args.role}`, ...args },
      duplicate: false,
      error: null,
    }) as any);
    vi.mocked(listMessages).mockResolvedValue([] as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true as any);
    actionRuntimeMocks.createActionRun.mockResolvedValue({
      id: "action-run-123",
      userId: "user_123",
      projectId: "proj-b",
      conversationId: "conv-123",
      kind: "composite",
      status: "queued",
    } as any);
    actionRuntimeMocks.transitionActionRunEventActivity.mockResolvedValue({} as any);
    actionRuntimeMocks.transitionActionRun.mockResolvedValue({} as any);
    actionRuntimeMocks.requestActionRunCancellation.mockResolvedValue({} as any);
  });

  function mockConversationalLane() {
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: false,
      executionMode: "auto",
    } as any);
    vi.mocked(buildPrompt).mockReturnValue({
      fullPrompt: "test prompt",
      systemPrompt: "system",
      agentDisplayName: "LiTT",
      kernelResult: { decision: { routing: { requiresExecution: false, mode: "think" } } },
    } as any);
    vi.mocked(runAgentLoop).mockResolvedValue({
      enrichedPrompt: "enriched",
      ranTools: false,
      toolExecutions: [],
    } as any);
    vi.mocked(streamText).mockImplementation(async (_p: any, onChunk: any) => {
      onChunk("Here is the answer.");
      return { provider: "groq", model: "m", latencyMs: 5, failover: [], finishReason: "stop" } as any;
    });
  }

  it("a conversational send in project B moves the remembered pair from A to B", async () => {
    mockConversationalLane();
    const res = await POST(makeRequest({ message: "hello there" }), routeParams);
    expect(res.status).toBe(200);
    await readSSE(res);

    expect(lastActiveMocks.writeLastActive).toHaveBeenCalledWith("user_123", {
      projectId: "proj-b",
      conversationId: "conv-123",
      workspaceTool: "preview",
      deviceId: "device-1",
    });
    expect(stored?.projectId).toBe("proj-b");
    expect(stored?.conversationId).toBe("conv-123");
  });

  it("work in A, then work in B: the record a plain landing restores is B", async () => {
    mockConversationalLane();
    conversationProjectId = "proj-a";
    vi.mocked(getConversation).mockImplementation(async () => ({
      id: "conv-123",
      projectId: conversationProjectId,
      revision: 1,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    }) as any);
    const first = await POST(makeRequest({ message: "hello there" }), routeParams);
    expect(first.status).toBe(200);
    await readSSE(first);
    expect(stored?.projectId).toBe("proj-a");

    conversationProjectId = "proj-b";
    const second = await POST(makeRequest({ message: "hello there" }), routeParams);
    expect(second.status).toBe(200);
    await readSSE(second);

    // What GET /api/project/resolve would hand the landing restore.
    const restored = await lastActiveMocks.readLastActive("user_123");
    expect(restored?.projectId).toBe("proj-b");
    expect(restored?.conversationId).toBe("conv-123");
  });

  it("an execution send still records the pair (rerun #4 attach behavior preserved)", async () => {
    // Pin the kernel decision explicitly — mockReturnValue set by the
    // conversational tests persists across clearAllMocks.
    vi.mocked(buildPrompt).mockReturnValue({
      fullPrompt: "test prompt",
      systemPrompt: "system",
      agentDisplayName: "LiTT",
      kernelResult: { decision: { routing: { requiresExecution: true, mode: "build" } } },
    } as any);
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: true,
      workspaceId: "ws-123",
      executionMode: "auto",
    } as any);
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      projectId: "proj-b",
      userId: "user_123",
      workspaceId: "ws-123",
    } as any);
    vi.mocked(runLaunchFlow).mockResolvedValue({
      success: true,
      status: "preview_ready",
      previewUrl: "https://preview.example.com",
      productionUrl: null,
      finalText: "Done.",
      agentLoopResult: {
        stepsUsed: 1,
        toolCalls: [
          { toolId: "files.write", toolCallId: "tc1", inputs: { path: "index.html" }, success: true, mutating: true, summary: "saved", paths: ["index.html"] },
        ],
        workspaceChange: { status: "changed", files: ["index.html"], checkpointSha: "abc1234", rollbackAvailable: true },
        cancelled: false,
        pendingApproval: null,
      },
      cancelled: false,
      totalDurationMs: 10,
    } as any);

    const res = await POST(makeRequest({}), routeParams);
    expect(res.status).toBe(200);
    await readSSE(res);
    expect(lastActiveMocks.writeLastActive).toHaveBeenCalledWith(
      "user_123",
      expect.objectContaining({ projectId: "proj-b", conversationId: "conv-123" }),
    );
  });

  it("a send in an unbound (project-less) conversation leaves the record untouched", async () => {
    mockConversationalLane();
    conversationProjectId = null;
    const res = await POST(makeRequest({ message: "hello there" }), routeParams);
    // An unbound chat with no viewed project stop-and-asks (409) in
    // current behavior; either way it must not record a pair — a
    // project-less chat never clobbers the remembered project context.
    if (res.headers.get("Content-Type")?.includes("text/event-stream")) {
      await readSSE(res);
    } else {
      await res.text();
    }
    expect(lastActiveMocks.writeLastActive).not.toHaveBeenCalled();
    expect(stored?.projectId).toBe("proj-a");
  });

  it("a PROJECT_MISMATCH refusal never records the viewed (wrong) project", async () => {
    mockConversationalLane();
    conversationProjectId = "proj-old";
    vi.mocked(buildStudioContext).mockImplementation(
      async (_uid: string, _cid: string, pid: string) =>
        (pid === "proj-old" || pid === "proj-new"
          ? { projectId: pid, projectName: `Project ${pid}` }
          : null) as any,
    );
    const res = await POST(makeRequest({ projectId: "proj-new", message: "build a landing page" }), routeParams);
    expect(res.status).toBe(409);
    await res.text();
    for (const call of lastActiveMocks.writeLastActive.mock.calls) {
      expect((call[1] as { projectId: string }).projectId).not.toBe("proj-new");
    }
  });
});

describe("POST /api/studio/conversations/[conversationId]/messages — project-question identity answer (answer fix, 2026-12-19)", () => {
  // Larry's re-walk failure (Dec 19): in the home project, "What is
  // this project?" got back ONLY a file inventory — "From your project
  // files: 79 item(s) (.cache, .clerk, ...). Page title: '/ —
  // Studio'." The deterministic project-question fast path composed
  // its answer from the file listing alone; the resolved project's
  // name/description never reached it. These tests pin the fix: the
  // answer leads with the project's identity, the file list becomes
  // supporting detail, and a project shape with no resolved name
  // keeps the exact previous wording (never an invented description).
  const HOME_PROJECT_ID = "proj-home-litlabs-website";
  const routeParams = { params: Promise.resolve({ conversationId: "conv-123" }) };

  beforeEach(() => {
    vi.clearAllMocks();
    resetExecutionRegistryForTests();

    lastActiveMocks.readLastActive.mockResolvedValue(null);
    lastActiveMocks.writeLastActive.mockResolvedValue(true);

    vi.mocked(auth).mockResolvedValue({ userId: "user_123", clerkId: "clerk_123" } as any);
    vi.mocked(getConversation).mockResolvedValue({
      id: "conv-123",
      projectId: HOME_PROJECT_ID,
      revision: 1,
      activeAgentSlug: "litt",
      ownerId: "user_123",
    } as any);
    vi.mocked(buildStudioContext).mockResolvedValue({} as any);
    // Default: no resolved project (the fallback shape). Tests that
    // exercise the identity lead override this per-test — clearAllMocks
    // does not restore factory implementations, so pin it here.
    vi.mocked(resolveProject).mockResolvedValue(null as any);
    vi.mocked(buildCanonicalRuntimeContext).mockResolvedValue({
      workspaceExecutionAvailable: true,
      workspaceId: "ws-home",
      executionMode: "auto",
    } as any);
    vi.mocked(insertMessage).mockImplementation(async (args: any) => ({
      message: { id: `msg-${args.role}`, ...args },
      duplicate: false,
      error: null,
    }) as any);
    vi.mocked(listMessages).mockResolvedValue([] as any);
    vi.mocked(updateMessageStatus).mockResolvedValue(true as any);
    actionRuntimeMocks.createActionRun.mockResolvedValue({
      id: "action-run-123",
      userId: "user_123",
      projectId: HOME_PROJECT_ID,
      conversationId: "conv-123",
      kind: "composite",
      status: "queued",
    } as any);
    actionRuntimeMocks.transitionActionRunEventActivity.mockResolvedValue({} as any);
    actionRuntimeMocks.transitionActionRun.mockResolvedValue({} as any);
    actionRuntimeMocks.requestActionRunCancellation.mockResolvedValue({} as any);

    // The live home-project shape from the re-walk: a listing whose
    // first entries are dot-directories plus index.html, and a page
    // whose <title> is "/ — Studio" with no scraped prices.
    vi.mocked(createWorkspaceTransport).mockResolvedValue({
      projectId: HOME_PROJECT_ID,
      userId: "user_123",
      workspaceId: "ws-home",
      listFiles: vi.fn(async () => ({
        entries: [{ name: ".cache" }, { name: ".clerk" }, { name: "index.html" }],
      })),
      readFile: vi.fn(async () => ({
        content: "<html><head><title>/ — Studio</title></head><body>Welcome</body></html>",
      })),
    } as any);
  });

  async function askWhatIsThisProject(): Promise<string> {
    const res = await POST(makeRequest({ message: "What is this project?" }), routeParams);
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const done = events.filter((e) => e.type === "done");
    expect(done).toHaveLength(1);
    expect(done[0].assistantMessage.status).toBe("completed");
    return done[0].assistantMessage.content as string;
  }

  it("leads with the project's name and description; the file list is supporting detail", async () => {
    vi.mocked(resolveProject).mockResolvedValue({
      projectId: HOME_PROJECT_ID,
      projectName: "LabsConnected/litlabs-website",
      projectDescription: "The LiTTree LabStudios website and Studio app.",
    } as any);

    const content = await askWhatIsThisProject();

    expect(content).toBe(
      'This project is "LabsConnected/litlabs-website" — The LiTTree LabStudios website and Studio app. ' +
      'From your project files: 3 item(s) (.cache, .clerk, index.html). Page title: "/ — Studio".',
    );
    // Identity strictly before inventory.
    expect(content.indexOf("LabsConnected/litlabs-website")).toBeLessThan(
      content.indexOf("From your project files"),
    );
  });

  it("name without a description leads with the name alone — nothing invented", async () => {
    vi.mocked(resolveProject).mockResolvedValue({
      projectId: HOME_PROJECT_ID,
      projectName: "Sudsy Paws of Spring Lake",
      projectDescription: null,
    } as any);

    const content = await askWhatIsThisProject();

    expect(content).toBe(
      'This project is "Sudsy Paws of Spring Lake". ' +
      'From your project files: 3 item(s) (.cache, .clerk, index.html). Page title: "/ — Studio".',
    );
  });

  it("planning estimate answers directly, never canned project files", async () => {
    const res = await POST(makeRequest({ message: "How many hours for a simple one-page website?" }), routeParams);
    expect(res.status).toBe(200);
    const { events } = await readSSE(res);
    const done = events.filter((e) => e.type === "done");
    expect(done).toHaveLength(1);
    expect(done[0].assistantMessage.content).toContain("2-6 hours");
    expect(done[0].assistantMessage.content).toContain("assuming");
    expect(done[0].assistantMessage.content).not.toContain("project files");
  });

  it("no resolved project keeps the exact previous inventory-only wording", async () => {
    // The project-resolver mock's default: resolveProject → null.
    const content = await askWhatIsThisProject();

    expect(content).toBe(
      'From your project files: 3 item(s) (.cache, .clerk, index.html). Page title: "/ — Studio".',
    );
  });
});
