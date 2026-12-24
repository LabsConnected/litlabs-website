// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { WorkspaceTransport } from "./workspace-transport";

/**
 * Coordination fix (c) — internal-message provenance.
 *
 * Loop-injected continuation/system messages used to enter
 * llmMessages as plain role:"user", indistinguishable from the
 * customer's own instructions — including inside pausedMessages
 * snapshots — so downstream machinery (the R7 leakage check) had
 * no way to tell customer text from execution text. The marker
 * mechanism (NOT PR #1139's nudge, which stays on hold): every
 * loop injection site marks its message origin:"internal"; the
 * marker rides the pause/resume serialization; R7 treats marked
 * content as internal (never customer content, no quoted-content
 * exemption — covered in instruction-leakage.test.ts (c2)/(c3)).
 *
 * This test pins the round trip: a run that receives a loop
 * continuation nudge and then pauses for approval persists the
 * marker in its paused snapshot; the snapshot survives the JSON
 * round trip the paused-run store performs; a resume built from
 * the revived snapshot completes with the marker still attached
 * to the internal message and still absent from the customer's.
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

import { runAgentLoopV2, resumeAgentLoopV2, lastUserRequestText, type ResumeInput } from "./agent-loop-v2";
import { callLLMWithTools, type LLMMessage } from "./llm-tool-calling";

const PAGE =
  // Viewport meta included: without it the enrich responsive floor
  // inserts one and the byte-equality assertions stop measuring the
  // loop behavior this file exists to pin.
  '<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sunny Crust Bakery</title></head>' +
  "<body><h1>Sunny Crust Bakery</h1><p>Fresh from the oven.</p></body></html>";
const REQUEST = "Build a one-page website for a bakery called Sunny Crust Bakery";

function makeTransport() {
  const files = new Map<string, string>();
  const transport = {
    workspaceId: "ws-test",
    userId: "u-test",
    workspaceRoot: "/tmp/test",
    projectId: "p-test",
    createCheckpointBeforeMutation: vi.fn(async (label: string) => ({
      checkpointId: "cp-1",
      label,
      gitSha: "a".repeat(40),
    })),
    readFile: vi.fn(async (p: string) => {
      const content = files.get(p);
      if (content === undefined) throw new Error(`404 not found: ${p}`);
      return { content, size: content.length };
    }),
    writeFile: vi.fn(async (p: string, content: string) => {
      files.set(p, content);
      return { saved: true };
    }),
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
    gitDiff: vi.fn(async () => ({ diff: "" })),
    exec: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", durationMs: 1 })),
  } as unknown as WorkspaceTransport;
  return { transport, files };
}

const actConfig = {
  model: "test-model",
  systemPrompt: "You are LiTT.",
  executionMode: "act" as const,
  enableBuildFix: false,
  isStaticWorkspace: true,
};

describe("internal-message provenance — pause/resume round trip (coordination fix c)", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("marks loop-injected messages, never the customer's, and the marker survives pause → JSON → resume", async () => {
    const { transport, files } = makeTransport();
    // Step 1: the model announces work in prose with no tool call —
    // the loop injects its continuation nudge as role "user".
    // Step 2: the model emits the gated write — the run pauses.
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({
        text: "Now I'll create the bakery page.",
        toolCalls: [],
        finishReason: "stop",
        model: "test-model",
      })
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [
          { toolCallId: "tc-1", toolId: "files.write", inputs: { projectId: "p-test", path: "index.html", content: PAGE } },
        ],
        finishReason: "tool_calls",
        model: "test-model",
      });

    const initial = await runAgentLoopV2(REQUEST, transport, { ...actConfig });
    const pending = initial.pendingApproval;
    expect(pending?.toolId).toBe("files.write");
    if (!pending?.pausedMessages) throw new Error("expected a paused message snapshot");

    const snapshot = pending.pausedMessages;
    const customer = snapshot.find((m) => m.role === "user" && m.content === REQUEST);
    expect(customer).toBeDefined();
    expect(customer?.origin).toBeUndefined();
    const internal = snapshot.filter((m) => m.origin === "internal");
    expect(internal).toHaveLength(1);
    expect(internal[0].role).toBe("user");
    expect(internal[0].content).toContain("announced further work");

    // The paused-run store persists the snapshot as JSON — the
    // marker must survive exactly that round trip.
    const revived = JSON.parse(JSON.stringify(snapshot)) as LLMMessage[];
    expect(revived.find((m) => m.content === REQUEST)?.origin).toBeUndefined();
    expect(revived.filter((m) => m.origin === "internal")).toHaveLength(1);

    // Resume from the revived snapshot: the approved write lands,
    // the run completes, and the final message list still carries
    // the marker on the internal message only.
    vi.mocked(callLLMWithTools).mockResolvedValue({
      text: "Your bakery site is ready.",
      toolCalls: [],
      finishReason: "stop",
      model: "test-model",
    });
    const resume: ResumeInput = {
      pausedMessages: revived,
      toolId: pending.toolId,
      toolCallId: pending.toolCallId,
      inputs: pending.inputs as Record<string, unknown>,
      decision: "approved",
      config: { ...actConfig },
      stepsUsedBeforePause: pending.stepsUsedAtPause ?? 1,
      hadInterveningMutation: pending.hadInterveningMutationAtPause ?? false,
      deferredToolCalls: pending.deferredToolCalls,
    };
    const result = await resumeAgentLoopV2(resume, transport);

    expect(result.pendingApproval).toBeUndefined();
    expect(files.get("index.html")).toBe(PAGE);
    const finalMessages = result.finalMessages ?? [];
    expect(finalMessages.find((m) => m.content === REQUEST)?.origin).toBeUndefined();
    expect(finalMessages.filter((m) => m.origin === "internal")).toHaveLength(1);
  }, 30_000);
});

/**
 * PR #1362 round 16 (Larry order, 2026-12-23): the provenance
 * source is the owner's words only. lastUserRequestText feeds
 * tool execution's userRequestText — the testimonial-provenance
 * trace source — and used to take the latest role:"user"
 * message with no origin check, so a loop-injected
 * continuation/repair prompt (origin:"internal") replaced the
 * customer request: owner-stated testimonials lost their
 * provenance and internal text became a trace source.
 * Rule: the latest OWNER message (role "user", no origin)
 * with text; internal messages are skipped, never returned.
 */

describe("round 16 — lastUserRequestText returns the owner's words, never internal prompts", () => {
  const owner =
    "Build a site for my grooming shop. A customer said: \"Best groomer in Spring Lake, hands down.\"";
  const repairNudge: LLMMessage = {
    role: "user",
    origin: "internal",
    content: "The write was rejected. Emit a corrected files.write now.",
  };

  it("an internal repair nudge after the owner request does not replace it", () => {
    const messages: LLMMessage[] = [
      { role: "user", content: owner },
      { role: "assistant", content: "Building it now." },
      repairNudge,
    ];
    expect(lastUserRequestText(messages)).toBe(owner);
  });

  it("internal text is never the trace source, even stacked", () => {
    const messages: LLMMessage[] = [
      { role: "user", content: owner },
      repairNudge,
      { role: "user", origin: "internal", content: "Continue: finish writing the files." },
    ];
    expect(lastUserRequestText(messages)).toBe(owner);
    expect(lastUserRequestText(messages)).not.toContain("Continue");
  });

  it("a later owner message still wins over an earlier one (latest owner request)", () => {
    const messages: LLMMessage[] = [
      { role: "user", content: owner },
      repairNudge,
      { role: "user", content: "Change the headline to Spring Lake's happiest dogs." },
      repairNudge,
    ];
    expect(lastUserRequestText(messages)).toBe(
      "Change the headline to Spring Lake's happiest dogs.",
    );
  });

  it("internal-only history yields no provenance source", () => {
    expect(lastUserRequestText([repairNudge])).toBeUndefined();
    expect(lastUserRequestText([])).toBeUndefined();
  });

  it("an owner message with no text does not shadow the owner's request", () => {
    const messages: LLMMessage[] = [
      { role: "user", content: owner },
      { role: "user", content: "   " },
      repairNudge,
    ];
    expect(lastUserRequestText(messages)).toBe(owner);
  });
});
