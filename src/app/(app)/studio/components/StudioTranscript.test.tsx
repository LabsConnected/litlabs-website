import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";

// Capture downloads without touching the DOM download machinery.
const { downloadTextFileMock } = vi.hoisted(() => ({
  downloadTextFileMock: vi.fn(),
}));
vi.mock("@/lib/studio/message-copy", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/studio/message-copy")>();
  return { ...actual, downloadTextFile: downloadTextFileMock };
});

// jsdom does not implement scrollTo — polyfill it for the transcript's
// auto-scroll useEffect.
if (!Element.prototype.scrollTo) {
  Element.prototype.scrollTo = vi.fn();
}

// Mock voice session
vi.mock("@/app/(app)/studio/context/VoiceSessionContext", () => ({
  useVoiceSession: () => ({
    voiceState: "idle",
    isMuted: false,
    startVoice: vi.fn(),
    stopVoice: vi.fn(),
    interrupt: vi.fn(),
    toggleMute: vi.fn(),
    speakText: vi.fn(),
  }),
  VoiceSessionProvider: ({ children }: { children: React.ReactNode }) => children,
}));

// Mock terminal store
vi.mock("@/stores/useTerminalStore", () => ({
  useTerminalStore: () => ({
    isUsable: () => false,
  }),
}));

// Mock litt-context parseJarvisActions
vi.mock("@/lib/litt-context", () => ({
  parseJarvisActions: (text: string) => {
    const match = text.match(/\[cmd:([^\]]+)\]/);
    return match ? [{ command: match[1] }] : [];
  },
}));

// Mock ActionChips
vi.mock("./canvas/ActionChips", () => ({
  ActionChips: () => null,
}));

// Mock UserMessageAvatar
vi.mock("@/components/chat/MessageAvatar", () => ({
  UserMessageAvatar: () => <div data-testid="user-avatar" />,
}));

import StudioTranscript, {
  parseQualityChecklist,
  plainFailureLanes,
  progressSuffixFor,
  BUILD_PROGRESS_SUFFIXES,
  NEUTRAL_PROGRESS_SUFFIXES,
} from "./StudioTranscript";
import { HOST_EXECUTION_UNAVAILABLE_MESSAGE } from "@/lib/projects/runtime-state";
import { formatRunTimestamp } from "../lib/last-run-outcome";
import type { ChatMessage, AgentId } from "../stores/useStudioAgentStore";
import { useExecutionStore, type ExecutionPhase } from "../stores/useExecutionStore";

describe("StudioTranscript — Phase 1.1 functional tests", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders user message when messages exist", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Build a landing page", createdAt: Date.now() },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
    expect(screen.getByText("Build a landing page")).toBeTruthy();
  });

  it("renders assistant response when present", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Hello", createdAt: Date.now() },
      { role: "assistant", content: "I'm ready to help.", createdAt: Date.now() },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
    expect(screen.getByText("I'm ready to help.")).toBeTruthy();
  });

  it("one Copy per settled answer — no hover-toolbar duplicate", () => {
    render(
      <StudioTranscript
        messages={[{ id: "m1", role: "assistant", content: "Settled answer.", createdAt: Date.now() } as ChatMessage]}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
    expect(screen.getAllByRole("button", { name: "Copy answer" })).toHaveLength(1);
    expect(screen.queryByTestId("hover-copy-m1")).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
    // Markdown copy is a different action and says so.
    expect(screen.getByRole("button", { name: "Copy MD" })).toBeTruthy();
  });

  it("does not render internal reasoning stored on a legacy assistant message", () => {
    const reasoningSentinel = "INTERNAL_REASONING_SENTINEL_7c91";
    render(
      <StudioTranscript
        messages={[{
          role: "assistant",
          content: "Here is the user-facing answer.",
          reasoning: reasoningSentinel,
          createdAt: Date.now(),
        }]}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );

    expect(screen.getByText("Here is the user-facing answer.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /thought process/i })).toBeNull();
    expect(screen.queryByText(reasoningSentinel)).toBeNull();
  });

  it("renders no avatar/logo image on assistant rows — the LITT text label is the only identifier (Larry, 2026-11-20)", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Hello", createdAt: Date.now() },
      { role: "assistant", content: "I'm ready to help.", createdAt: Date.now() },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
    const assistantRow = screen.getByTestId("assistant-message");
    // The old robot logo (litt-avatar-64.webp) hanging over the row's
    // left edge is gone entirely — no <img> anywhere in the row.
    expect(assistantRow.querySelector("img")).toBeNull();
    expect(assistantRow.innerHTML).not.toContain("litt-avatar");
    // The text label still identifies the speaker.
    expect(assistantRow.textContent).toContain("LiTT");
    // The user's own avatar is untouched.
    expect(screen.getByTestId("user-avatar")).toBeTruthy();
  });

  it("renders completion summary with explicit mutation categories and recovery feedback", () => {
    render(
      <StudioTranscript
        messages={[{ role: "assistant", content: "Finished the build.", createdAt: Date.now() }]}
        busy={false}
        activeAgentId={"litt" as AgentId}
        completion={{
          changes: { added: 1, modified: 2, deleted: 1, renamed: 1 },
          previewUpdated: true,
          repaired: true,
        }}
        onDismissCompletion={vi.fn()}
        onUndoCompletion={vi.fn()}
        onContinueCompletion={vi.fn()}
      />,
    );

    const completion = screen.getByTestId("studio-completion");
    expect(completion.textContent).toContain("1 created");
    expect(completion.textContent).toContain("2 modified");
    expect(completion.textContent).toContain("1 deleted");
    expect(completion.textContent).toContain("1 renamed");
    expect(completion.textContent).toContain("recovered automatically");
    expect(completion.textContent).toContain("Preview updated");
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
  });

  it("renders nothing (empty) when messages array is empty", () => {
    const { container } = render(
      <StudioTranscript
        messages={[]}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
    // No user message text should be present
    expect(container.textContent?.trim()).toBe("");
  });

  it("shows busy indicator when busy=true and no pending assistant message", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Working...", createdAt: Date.now() },
    ];
    const { container } = render(
      <StudioTranscript
        messages={messages}
        busy={true}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
    // The busy indicator uses animate-pulse dots
    const pulses = container.querySelectorAll(".animate-pulse");
    expect(pulses.length).toBeGreaterThan(0);
  });

  it("does not render hidden opacity-0 controls", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Test", createdAt: Date.now() },
      { role: "assistant", content: "Response", createdAt: Date.now() },
    ];
    const { container } = render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
    // No element should have opacity:0 style
    const allElements = container.querySelectorAll("*");
    allElements.forEach((el) => {
      const style = (el as HTMLElement).style;
      expect(style.opacity).not.toBe("0");
    });
  });

  it("renders agent name label (LiTT) for assistant messages", () => {
    const messages: ChatMessage[] = [
      { role: "assistant", content: "Hi", createdAt: Date.now() },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
    expect(screen.getByText("LiTT")).toBeTruthy();
  });

  it("renders regenerate button on last assistant message when not busy", () => {
    const onRegenerate = vi.fn();
    const messages: ChatMessage[] = [
      { role: "user", content: "Q", createdAt: Date.now() },
      { role: "assistant", content: "A", createdAt: Date.now() },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
        onRegenerateAction={onRegenerate}
      />,
    );
    expect(screen.getByRole("button", { name: /regenerate/i })).toBeTruthy();
  });

  it("does not render regenerate button when busy", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Q", createdAt: Date.now() },
      { role: "assistant", content: "A", createdAt: Date.now() },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={true}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
        onRegenerateAction={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /regenerate/i })).toBeNull();
  });

  it("does not render empty non-streaming assistant bubbles", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Hello", createdAt: Date.now() },
      { role: "assistant", content: "", status: "completed", createdAt: Date.now() },
    ];
    const { container } = render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
    // The empty assistant bubble should be skipped — no "LiTT" label
    // should appear since the only assistant message is empty and not streaming.
    expect(screen.queryByText("LiTT")).toBeNull();
    // Only the user message should be present
    expect(screen.getByText("Hello")).toBeTruthy();
    expect(container.querySelectorAll(".animate-pulse").length).toBe(0);
  });

  it("renders NO bubble for a content-less streaming turn — status lives in the composer header (C+, Larry 2026-12-19)", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Thinking...", createdAt: Date.now() },
      { role: "assistant", content: "", status: "streaming", createdAt: Date.now() },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={true}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
    // The "LiTT is working…" placeholder card is deleted: it was one
    // of three contradicting status surfaces. The C+ composer header
    // carries Thinking now; the bubble appears when content does.
    expect(screen.queryByText(/LiTT is working/i)).toBeNull();
    expect(screen.getByText("Thinking...")).toBeTruthy();
  });

  it("shows Retry button for failed assistant messages", () => {
    const onRegenerate = vi.fn();
    const messages: ChatMessage[] = [
      { role: "user", content: "Q", createdAt: Date.now() },
      { id: "assistant-failed", role: "assistant", content: "Provider unavailable", status: "failed", createdAt: Date.now() },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
        onRegenerateAction={onRegenerate}
      />,
    );
    // Exactly ONE Retry (2026-12-29 duplicate): the persistent
    // always-visible button. The hover toolbar no longer repeats it.
    const retries = screen.getAllByRole("button", { name: /^retry$/i });
    expect(retries).toHaveLength(1);
    fireEvent.click(retries[0]);
    expect(onRegenerate).toHaveBeenCalledWith("assistant-failed");
  });

  it("ACC-05: a long FAILED message is never height-clipped, so its Retry stays fully in view", () => {
    // Acceptance Run 1 on 8935b2a9: a Retry under a failed message was
    // partly overlapped by the work-log bar. Cause: the bubble's
    // collapsible clip (max-h-80) is judged on the RAW message length,
    // while a failed message displays only its short snag line — the
    // clip still applied and crushed the bubble (and the Retry at its
    // bottom edge) against the Execution block below. The owner's
    // standing rule: controls stay fully in view at any scale.
    const onRegenerate = vi.fn();
    const messages: ChatMessage[] = [
      { role: "user", content: "Build my site", createdAt: Date.now() },
      {
        id: "assistant-failed-long",
        role: "assistant",
        content: `partial output ${"x".repeat(700)}`,
        status: "failed",
        createdAt: Date.now(),
      },
    ];
    const { container } = render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
        onRegenerateAction={onRegenerate}
      />,
    );
    const retry = screen.getByTestId("retry-assistant-failed-long");
    expect(retry).toBeTruthy();
    // The only long message on screen is the failed one: NOTHING may
    // carry the collapsible height clip — a clipped failed bubble puts
    // its fade/clip edge exactly where the Retry and the work-log bar
    // begin (the overlap seen live).
    expect(container.querySelectorAll('[class*="max-h-80"]')).toHaveLength(0);
    fireEvent.click(retry);
    expect(onRegenerate).toHaveBeenCalledWith("assistant-failed-long");
  });

  it("keeps Retry visible when the failed assistant has no response text", () => {
    const onRegenerate = vi.fn();
    const messages: ChatMessage[] = [
      { id: "user-1", role: "user", content: "Build my site", createdAt: Date.now() },
      {
        id: "assistant-1",
        role: "assistant",
        content: "",
        status: "failed",
        createdAt: Date.now(),
      },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
        onRegenerateAction={onRegenerate}
      />,
    );

    for (const btn of screen.getAllByRole("button", { name: /retry/i })) {
      fireEvent.click(btn);
    }
    expect(onRegenerate).toHaveBeenCalledWith("assistant-1");
  });

  it("does not show Read button on failed assistant messages", () => {
    const messages: ChatMessage[] = [
      { role: "assistant", content: "Error occurred", status: "failed", createdAt: Date.now() },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /read aloud/i })).toBeNull();
  });

  it("uses message.id as React key, not array index", () => {
    const messages: ChatMessage[] = [
      { id: "msg-1", role: "user", content: "First", createdAt: Date.now() },
      { id: "msg-2", role: "assistant", content: "Second", status: "completed", createdAt: Date.now() },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
    // Both messages should render
    expect(screen.getByText("First")).toBeTruthy();
    expect(screen.getByText("Second")).toBeTruthy();
  });

  it("does not show duplicate busy indicator when last message is streaming", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Q", createdAt: Date.now() },
      { role: "assistant", content: "partial...", status: "streaming", createdAt: Date.now() },
    ];
    const { container } = render(
      <StudioTranscript
        messages={messages}
        busy={true}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
    // The standalone busy indicator should NOT appear since the last
    // message is already streaming (has its own indicator via the bubble).
    // There should be no extra animate-pulse dots beyond what's in the
    // streaming message itself.
    const pulses = container.querySelectorAll(".animate-pulse");
    // The streaming message bubble doesn't use animate-pulse, so there
    // should be zero standalone busy indicators.
    expect(pulses.length).toBe(0);
  });
});

/* ── False-completion regression (Ember Roast V1 Acceptance) ─────── */

/**
 * Production evidence: LiTT replied conversationally to a build request and
 * the transcript displayed "Work log · 1 of 1 steps complete" with no tool
 * call, no file mutation, no build and no deployment.
 *
 * Root cause: the work log counted `message.actions?.length ?? 1`, so any
 * assistant message with text rendered as one completed step.
 */
describe("StudioTranscript — truthful work log", () => {
  const assistant = (over: Partial<ChatMessage> = {}): ChatMessage => ({
    role: "assistant",
    content: "I'm ready to build the Ember Roast site.",
    status: "completed",
    createdAt: Date.now(),
    ...over,
  });

  function renderWith(messages: ChatMessage[]) {
    return render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
  }

  it("renders NO work log for a conversational reply with no execution evidence", () => {
    renderWith([assistant()]);
    expect(screen.queryByTestId("studio-work-log")).toBeNull();
  });

  it("never claims '1 of 1 steps complete' without execution evidence", () => {
    const { container } = renderWith([assistant()]);
    expect(container.textContent).not.toMatch(/1 of 1 steps complete/);
  });

  it("does not count proposed canvas actions as completed steps", () => {
    // `actions` are PROPOSALS the user can click — not work that happened.
    renderWith([assistant({
      actions: [
        { type: "create_file", path: "index.html" },
        { type: "create_file", path: "styles.css" },
      ] as unknown as ChatMessage["actions"],
    })]);
    expect(screen.queryByTestId("studio-work-log")).toBeNull();
  });

  it("reports work not started when a build was requested but nothing ran", () => {
    renderWith([assistant({
      execution: { mode: "build", toolCalls: [] },
    } as Partial<ChatMessage>)]);
    const log = screen.getByTestId("studio-work-log");
    expect(log.textContent).toMatch(/no action taken/i);
    expect(log.textContent).not.toMatch(/complete/i);
  });

  it("reports real step counts from successful tool results", () => {
    renderWith([assistant({
      execution: {
        mode: "build",
        toolCalls: [
          { toolId: "read_file", success: true, mutating: false },
          { toolId: "edit_file", success: true, mutating: true },
        ],
      },
    } as Partial<ChatMessage>)]);
    expect(screen.getByTestId("studio-work-log").textContent).toContain("2 of 2 steps complete");
  });

  it("renders NO work log under a successful chat reply whose only record is a failed probe (Dec 21 story turn)", () => {
    // Larry asked for a story by voice; LiTT told it — and the row
    // still carried "Work log · 0 of 1 steps complete — failed"
    // because the turn's execution record held one failed
    // non-mutating probe (git status, which always fails on a
    // www-hosted static workspace: there is no repository). A probe
    // is not work: no completed step, no mutation, no deployment,
    // no file change — so there is no work log to show.
    renderWith([assistant({
      content: "Marcus had been spinning records since he was fifteen.",
      execution: {
        mode: "build",
        toolCalls: [{ toolId: "git_status", success: false, mutating: false }],
        workspaceChange: { status: "unchanged" },
      },
    } as Partial<ChatMessage>)]);
    expect(screen.queryByTestId("studio-work-log")).toBeNull();
  });

  it("reports a deploy request with no deployment as partial, not complete", () => {
    renderWith([assistant({
      execution: {
        mode: "ship",
        toolCalls: [{ toolId: "edit_file", success: true, mutating: true }],
      },
    } as Partial<ChatMessage>)]);
    const log = screen.getByTestId("studio-work-log");
    expect(log.textContent).toMatch(/deployment missing/i);
  });
});

describe("StudioTranscript — no floating downloads in the chat view (chat-bar cleanup, 2026-11-20)", () => {
  const downloadable: ChatMessage[] = [
    { role: "user", content: "Hello", createdAt: Date.now() },
    { role: "assistant", content: "Hi there.", createdAt: Date.now() },
  ];

  function renderTranscript() {
    return render(
      <StudioTranscript
        messages={downloadable}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
  }

  beforeEach(() => {
    downloadTextFileMock.mockClear();
  });

  it("renders no floating ⋯ button and no download pills over the chat", () => {
    renderTranscript();
    // Larry's complaint: the circle "…" hovering over the chat is gone,
    // and so are the desktop Download .txt / .md pills — the chat view
    // holds nothing extra. Export lives in the chat header menu and the
    // mobile Tools sheet.
    expect(screen.queryByTestId("transcript-overflow")).toBeNull();
    expect(screen.queryByTestId("download-txt")).toBeNull();
    expect(screen.queryByTestId("download-md")).toBeNull();
    expect(downloadTextFileMock).not.toHaveBeenCalled();
  });
});

/* ── Conversation/execution separation (polish program #6) ────────── */

/**
 * One concise progress block per run; low-level events behind a collapsed
 * "Details" expander; the verdict line derived from execution evidence only;
 * conversation replies in their own prominent lane.
 */
describe("StudioTranscript — conversation/execution separation", () => {
  const runMessage = (over: Partial<ChatMessage> = {}): ChatMessage => ({
    role: "assistant",
    content: "Here's your audit report.",
    status: "completed",
    createdAt: Date.now(),
    ...over,
  });

  const successfulBuild = () =>
    runMessage({
      execution: {
        mode: "build",
        toolCalls: [
          { toolId: "read_file", success: true, mutating: false },
          { toolId: "edit_file", success: true, mutating: true },
        ],
      },
      toolActivity: [
        { toolId: "read_file", success: true, summary: "Reading index.html" },
        { toolId: "edit_file", success: true, summary: "Editing index.html" },
      ],
    });

  function renderTranscript(messages: ChatMessage[], busy = false) {
    return render(
      <StudioTranscript
        messages={messages}
        busy={busy}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
  }

  beforeEach(() => {
    useExecutionStore.getState().reset();
  });

  afterEach(() => {
    useExecutionStore.getState().reset();
  });

  it("collapses a completed run's low-level events behind a Details expander by default", () => {
    renderTranscript([successfulBuild()]);

    const lane = screen.getByTestId("studio-execution-block");
    expect(lane).toBeInTheDocument();

    const toggle = screen.getByTestId("execution-details-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    // Raw records are hidden until the user expands them.
    expect(screen.queryByTestId("execution-details")).toBeNull();
    expect(screen.queryByText("Reading index.html")).toBeNull();
    expect(screen.queryByText("Editing index.html")).toBeNull();

    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("execution-details")).toBeInTheDocument();
    expect(screen.getByText("Reading index.html")).toBeInTheDocument();
    expect(screen.getByText("Editing index.html")).toBeInTheDocument();
  });

  it("shows NO live-run progress or raw events in the transcript while running (C+, Larry 2026-12-19)", () => {
    useExecutionStore.setState({
      phase: "editing",
      isRunning: true,
      events: [
        {
          id: "e1",
          seq: 0,
          ts: Date.now(),
          type: "tool_start",
          summary: "Reading index.html",
          toolId: "read_file",
          lowLevel: true,
        },
        {
          id: "e2",
          seq: 1,
          ts: Date.now(),
          type: "reasoning",
          summary: "Considering layout options",
        },
      ],
    });
    renderTranscript(
      [
        { role: "user", content: "Audit my site", createdAt: Date.now() },
        { role: "assistant", content: "", status: "streaming", createdAt: Date.now() },
      ],
      true,
    );

    // C+ (Larry, 2026-12-19): the live progress block that used to
    // sit at the top of the streaming bubble is DELETED — the chat
    // Thinking card was one of three contradicting status surfaces.
    // The transcript carries no live-run status and no raw event
    // firehose at all now: status lives in the composer's C+ header
    // and technical execution detail lives in Jobs.
    expect(screen.queryByTestId("studio-live-progress")).toBeNull();
    expect(screen.queryByTestId("execution-details-toggle")).toBeNull();
    expect(screen.queryByTestId("execution-details")).toBeNull();
    expect(screen.queryByText("Reading index.html")).toBeNull();
    expect(screen.queryByText("Considering layout options")).toBeNull();
    expect(screen.getByText("Audit my site")).toBeTruthy();
  });

  it("derives the success verdict from execution evidence inside the execution lane", () => {
    renderTranscript([successfulBuild()]);
    const lane = screen.getByTestId("studio-execution-block");
    const verdict = screen.getByTestId("studio-work-log");
    expect(lane).toContainElement(verdict);
    expect(verdict.textContent).toContain("2 of 2 steps complete");
  });

  it("verdict line tells the truth for a failed run — no false success", () => {
    renderTranscript([
      runMessage({
        content: "The build broke.",
        status: "failed",
        execution: {
          mode: "build",
          toolCalls: [{ toolId: "edit_file", success: false, mutating: true }],
          workspaceChange: { status: "unchanged" },
        },
        toolActivity: [{ toolId: "edit_file", success: false, summary: "Editing index.html" }],
      }),
    ]);
    const verdict = screen.getByTestId("studio-work-log");
    expect(verdict.textContent).toMatch(/0 of 1 steps complete — failed/);
    const lane = screen.getByTestId("studio-execution-block");
    expect(lane.textContent).not.toMatch(/done!/i);
    expect(lane.textContent).not.toMatch(/completed successfully/i);
  });

  it("FR-076: a past failed run's work log is dated — framed as that run's record, not a live failure", () => {
    const failedAt = new Date(2026, 11, 5, 14, 41).getTime();
    renderTranscript([
      runMessage({
        content: "The build broke.",
        status: "failed",
        createdAt: failedAt,
        execution: {
          mode: "build",
          toolCalls: [{ toolId: "edit_file", success: false, mutating: true }],
          workspaceChange: { status: "unchanged" },
        },
        toolActivity: [{ toolId: "edit_file", success: false, summary: "Editing index.html" }],
      }),
    ]);
    // The verdict itself is unchanged (FR-072 owns message/verdict text)…
    expect(screen.getByTestId("studio-work-log").textContent).toMatch(/0 of 1 steps complete — failed/);
    // …and the line now carries the run's own date/time beside it.
    const time = screen.getByTestId("studio-work-log-time");
    expect(time.textContent).toContain(formatRunTimestamp(failedAt));
  });

  it("FR-076: a completed run's work log carries no failure dating", () => {
    renderTranscript([successfulBuild()]);
    expect(screen.getByTestId("studio-work-log")).toBeTruthy();
    expect(screen.queryByTestId("studio-work-log-time")).toBeNull();
  });

  it("verdict line reports partial when the deployment never happened", () => {
    renderTranscript([
      runMessage({
        execution: {
          mode: "ship",
          toolCalls: [{ toolId: "edit_file", success: true, mutating: true }],
        },
      }),
    ]);
    const verdict = screen.getByTestId("studio-work-log");
    expect(verdict.textContent).toMatch(/deployment missing/i);
    expect(screen.getByTestId("studio-execution-block")).toContainElement(verdict);
  });

  it("renders the reply in its own conversation lane, separate from the execution lane", () => {
    renderTranscript([successfulBuild()]);
    const lane = screen.getByTestId("studio-execution-block");
    // The reply text lives in the conversation bubble, not the execution lane.
    expect(lane.textContent).not.toContain("audit report");
    expect(screen.getByText(/Here's your audit report/)).toBeInTheDocument();
    // The verdict lives in the execution lane, not the conversation bubble.
    const verdict = screen.getByTestId("studio-work-log");
    expect(lane).toContainElement(verdict);
  });

  it("renders no execution lane for a conversational reply", () => {
    renderTranscript([runMessage()]);
    expect(screen.queryByTestId("studio-execution-block")).toBeNull();
    expect(screen.getByText(/Here's your audit report/)).toBeInTheDocument();
  });
});

describe("StudioTranscript — run cost display (FR-079)", () => {
  const runMessage = (over: Partial<ChatMessage> = {}): ChatMessage => ({
    role: "assistant",
    content: "Here's your audit report.",
    status: "completed",
    createdAt: Date.now(),
    ...over,
  });

  const successfulBuild = (billing?: { creditsCharged: number }) =>
    runMessage({
      execution: {
        mode: "build",
        toolCalls: [
          { toolId: "read_file", success: true, mutating: false },
          { toolId: "edit_file", success: true, mutating: true },
        ],
        ...(billing ? { billing } : {}),
      },
      toolActivity: [
        { toolId: "read_file", success: true, summary: "Reading index.html" },
        { toolId: "edit_file", success: true, summary: "Editing index.html" },
      ],
    });

  function renderTranscript(messages: ChatMessage[]) {
    return render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
  }

  beforeEach(() => {
    useExecutionStore.getState().reset();
  });

  afterEach(() => {
    useExecutionStore.getState().reset();
  });

  it("shows the run's ACTUAL settled charge in the closing summary", () => {
    renderTranscript([successfulBuild({ creditsCharged: 7 })]);
    const cost = screen.getByTestId("studio-run-cost");
    expect(cost.textContent).toBe("This run used 7 LiTTBits");
    // The cost line lives inside the execution lane, under the verdict.
    expect(screen.getByTestId("studio-execution-block")).toContainElement(cost);
  });

  it("formats the figure through the shared wallet formatter (thousands separator)", () => {
    renderTranscript([successfulBuild({ creditsCharged: 1500 })]);
    expect(screen.getByTestId("studio-run-cost").textContent).toBe("This run used 1,500 LiTTBits");
  });

  it("shows 0 charged for a fully released (failed) run — FR-071's guarantee", () => {
    renderTranscript([
      runMessage({
        content: "The build broke.",
        status: "failed",
        execution: {
          mode: "build",
          toolCalls: [{ toolId: "edit_file", success: false, mutating: true }],
          workspaceChange: { status: "unchanged" },
          billing: { creditsCharged: 0 },
        },
        toolActivity: [{ toolId: "edit_file", success: false, summary: "Editing index.html" }],
      }),
    ]);
    expect(screen.getByTestId("studio-run-cost").textContent).toBe(
      "No LiTTBits were charged for this run",
    );
  });

  it("shows NO cost line when the run carries no settled figure", () => {
    renderTranscript([successfulBuild()]);
    expect(screen.getByTestId("studio-work-log")).toBeInTheDocument();
    expect(screen.queryByTestId("studio-run-cost")).toBeNull();
  });

  it("shows NO cost line while a run is still mid-flight", () => {
    renderTranscript([
      runMessage({
        content: "Working on it…",
        status: "streaming",
        execution: {
          mode: "build",
          toolCalls: [{ toolId: "edit_file", success: true, mutating: true }],
          billing: { creditsCharged: 7 },
        },
      }),
    ]);
    expect(screen.queryByTestId("studio-run-cost")).toBeNull();
    expect(screen.queryByTestId("studio-execution-block")).toBeNull();
  });
});

describe("StudioTranscript — quality verdict checklist", () => {
  const verdictContent =
    "The build finished but deploy failed.\n" +
    "\n" +
    "Quality check — cannot declare success: 1 required stage(s) lack evidence: \"deploy\" (failed).\n" +
    "```quality-checklist\n" +
    "✓ plan — passed\n" +
    "✗ deploy — failed\n" +
    "○ verify — pending\n" +
    "```";

  function renderVerdict() {
    const messages: ChatMessage[] = [
      { role: "assistant", content: verdictContent, createdAt: Date.now() },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
  }

  it("renders the verdict checklist collapsed, not as a code block", () => {
    renderVerdict();
    expect(screen.getByTestId("quality-checklist-block")).toBeTruthy();
    // Collapsed: the item list is not in the document yet.
    expect(screen.queryByTestId("quality-checklist")).toBeNull();
    // The toggle summarizes the checks, including the failure count.
    const toggle = screen.getByTestId("quality-checklist-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle.textContent).toContain("3 checks");
    expect(toggle.textContent).toContain("1 failed");
  });

  it("expands to a per-stage ✓/✗/○ checklist on toggle", () => {
    renderVerdict();
    fireEvent.click(screen.getByTestId("quality-checklist-toggle"));
    const list = screen.getByTestId("quality-checklist");
    expect(list).toBeTruthy();
    expect(screen.getByTestId("quality-checklist-toggle")).toHaveAttribute("aria-expanded", "true");
    const items = list.querySelectorAll("li");
    expect(items).toHaveLength(3);
    expect(items[0].textContent).toContain("✓");
    expect(items[0].textContent).toContain("plan");
    expect(items[1].textContent).toContain("✗");
    expect(items[1].textContent).toContain("deploy");
    expect(items[2].textContent).toContain("○");
    expect(items[2].textContent).toContain("verify");
  });

  it("parseQualityChecklist parses checklist lines and skips junk", () => {
    const items = parseQualityChecklist(
      "✓ plan — passed\nnot a check line\n✗ deploy — failed\n\n○ verify — pending",
    );
    expect(items).toEqual([
      { mark: "✓", label: "plan", status: "passed" },
      { mark: "✗", label: "deploy", status: "failed" },
      { mark: "○", label: "verify", status: "pending" },
    ]);
  });
});

describe("StudioTranscript — chronological rendering", () => {
  it("renders messages in createdAt order even when the array is inverted", () => {
    // Regression: persisted-message replacement swaps createdAt in place
    // without repositioning the array entry, so a run's failure card could
    // render BEFORE an earlier progress message from the same run.
    const t0 = Date.parse("2026-11-09T19:20:00.000Z");
    const messages: ChatMessage[] = [
      {
        role: "assistant",
        content: "The run failed: all AI routes unavailable.",
        status: "failed",
        createdAt: t0 + 120_000,
      },
      {
        role: "assistant",
        content: "Exploring the project structure…",
        createdAt: t0,
      },
      { role: "user", content: "Build my site", createdAt: t0 - 60_000 },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
    const rendered = screen
      .getAllByTestId(/^(user|assistant)-message$/)
      .map((el) => el.textContent ?? "");
    const exploringIdx = rendered.findIndex((t) =>
      t.includes("Exploring the project structure"),
    );
    const failedIdx = rendered.findIndex((t) => t.includes("We hit a snag, try again"));
    expect(exploringIdx).toBeGreaterThanOrEqual(0);
    expect(failedIdx).toBeGreaterThan(exploringIdx);
  });

  it("keeps insertion order for messages with equal timestamps", () => {
    const t0 = Date.parse("2026-11-09T19:20:00.000Z");
    const messages: ChatMessage[] = [
      { role: "assistant", content: "First same-time message", createdAt: t0 },
      { role: "assistant", content: "Second same-time message", createdAt: t0 },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
    const rendered = screen
      .getAllByTestId(/^(user|assistant)-message$/)
      .map((el) => el.textContent ?? "");
    expect(rendered[0]).toContain("First same-time message");
    expect(rendered[1]).toContain("Second same-time message");
  });
});

describe("StudioTranscript — Signature chat surfaces (chat beauty, 2026-11-11)", () => {
  // The docked/mobile transcript is a Studio-shell surface and must wear
  // the Signature light tokens like the rest of the shell. It used to
  // paint every bubble with hard-coded dark-purple glass
  // (rgba(20,15,31,*)) and render markdown with prose-invert (light text
  // for dark backgrounds) regardless of the applied theme.
  it("message bubbles use the Signature surface tokens, not dark-purple glass", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Build a landing page", createdAt: Date.now() },
      { role: "assistant", content: "I'm ready to help.", createdAt: Date.now() },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );

    const userBubble = screen.getByText("Build a landing page").closest(".rounded-3xl") as HTMLElement;
    const assistantBubble = screen.getByText("I'm ready to help.").closest(".rounded-3xl") as HTMLElement;
    expect(userBubble.style.backgroundColor).not.toContain("20, 15, 31");
    expect(assistantBubble.style.backgroundColor).not.toContain("20, 15, 31");
    expect(assistantBubble.style.backgroundColor).toBe("var(--studio-card)");

    const prose = screen.getByText("I'm ready to help.").closest(".prose") as HTMLElement;
    expect(prose.className).not.toContain("prose-invert");
  });
});

describe("StudioTranscript — mobile Show more", () => {
  const LONG = "A".repeat(700);

  it("shows a Show more control for assistant messages over 600 chars", () => {
    const messages: ChatMessage[] = [
      { id: "a1", role: "assistant", content: LONG, status: "completed", createdAt: Date.now() },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: /show more/i })).toBeInTheDocument();
  });

  it("does not show Show more for short assistant messages", () => {
    const messages: ChatMessage[] = [
      { id: "a1", role: "assistant", content: "Short reply.", status: "completed", createdAt: Date.now() },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /show more/i })).toBeNull();
  });

  it("toggles to Show less and back", () => {
    const messages: ChatMessage[] = [
      { id: "a1", role: "assistant", content: LONG, status: "completed", createdAt: Date.now() },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /show more/i }));
    expect(screen.getByRole("button", { name: /show less/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /show less/i }));
    expect(screen.getByRole("button", { name: /show more/i })).toBeInTheDocument();
  });

  it("never collapses a streaming assistant message", () => {
    const messages: ChatMessage[] = [
      { id: "a1", role: "assistant", content: LONG, status: "streaming", createdAt: Date.now() },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={true}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /show more/i })).toBeNull();
  });
});

describe("StudioTranscript — failed-run work log truthfulness (ACC-03 item 5)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function renderFailed(execution: ChatMessage["execution"]) {
    const messages: ChatMessage[] = [
      { role: "user", content: "Build a bakery site", createdAt: Date.now() },
      {
        id: "a-failed",
        role: "assistant",
        content: "We hit a snag building that — try again.",
        status: "failed",
        createdAt: Date.now(),
        execution,
      },
    ];
    render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
  }

  it("ACC-05 + ACC-06a item 3: a failed run's work log carries the reason without claiming no work completed", () => {
    // Acceptance Run 1 on 8935b2a9: the first build failed after its
    // approval and the work log said only "Failed — no work
    // completed" — the loop knew why it died and the reason never
    // reached the message. ACC-05 attached the reason; ACC-06a item 3
    // removes the false half of the label: when the paired record
    // carries no tool-call evidence (the resumed-run record persists
    // only the reason), the label must not assert "no work
    // completed" — the reason itself may state that work landed
    // (Acceptance Run 1 on 8cd7728c, where the page WAS written).
    // With no reason at all, the ACC-03 label below still applies.
    renderFailed({
      mode: "build",
      toolCalls: [],
      workspaceChange: null,
      failureReason: "files.write: workspace transport unavailable",
    });
    expect(screen.queryByText(/no work completed/)).toBeNull();
    expect(screen.getByText(/Failed · files\.write: workspace transport unavailable/)).toBeTruthy();
  });

  it("does NOT blame file verification when the failed run attempted no work at all", () => {
    // ACC-03 item 5: a first build that died before any tool call (e.g.
    // the model call itself failed) settled with workspaceChange null,
    // and the work log claimed "could not verify whether files changed"
    // — verification was never the failure. The label must say the run
    // simply completed no work.
    renderFailed({ mode: "build", toolCalls: [], workspaceChange: null });
    expect(screen.queryByText(/could not verify whether files changed/)).toBeNull();
    expect(screen.getByText(/Failed — no work completed/)).toBeTruthy();
  });

  it("does NOT blame file verification when the failed run only read files", () => {
    renderFailed({
      mode: "build",
      toolCalls: [{ toolId: "files.read", success: true, mutating: false }],
      workspaceChange: null,
    });
    expect(screen.queryByText(/could not verify whether files changed/)).toBeNull();
    // The read SUCCEEDED — the step count must credit it. The fallback
    // used to hardcode "0 of N steps complete", erasing successful
    // read-only work from the record of a failed run (Greptile PR #1109).
    expect(screen.getByText(/1 of 1 steps complete — failed/)).toBeTruthy();
    expect(screen.queryByText(/0 of 1 steps complete/)).toBeNull();
  });

  it("keeps the verification label when a mutation was attempted but no evidence came back", () => {
    renderFailed({
      mode: "build",
      toolCalls: [{ toolId: "files.write", success: false, mutating: true }],
      workspaceChange: null,
    });
    expect(screen.getByText(/could not verify whether files changed/)).toBeTruthy();
  });

  it("keeps the verification label when the workspace comparison itself was impossible", () => {
    renderFailed({
      mode: "build",
      toolCalls: [],
      workspaceChange: { status: "unknown" },
    });
    expect(screen.getByText(/could not verify whether files changed/)).toBeTruthy();
  });
});

// ── Voice-provider lane (2026-12-20): a failed CONVERSATIONAL turn is
// not a build failure. Larry's 2026-12-19 recording: a spoken greeting's
// provider failure rendered a snag bubble AND "Work log · Failed — no
// work completed" in the transcript, on top of the composer banner and
// the top banner. These tests pin the transcript's half of the fix.
describe("StudioTranscript — conversational failures are not run failures (2026-12-20)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function renderMessages(messages: ChatMessage[]) {
    render(
      <StudioTranscript
        messages={messages}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
  }

  it("shows NO work log for a failed turn with no execution record", () => {
    renderMessages([
      { role: "user", content: "hello there", createdAt: Date.now() - 1000 },
      {
        id: "a-conv-failed",
        role: "assistant",
        content: "The run failed before it could produce a result: All LLM streaming providers failed.",
        status: "failed",
        createdAt: Date.now(),
      },
    ]);
    // No run ever started, so no work log — the label that called a
    // chat failure "no work completed" is gone. (The snag bubble still
    // renders here: without a live turnKind this row is history, e.g.
    // after a reload.)
    expect(screen.queryByText(/Work log ·/)).toBeNull();
    expect(screen.queryByText(/no work completed/)).toBeNull();
    expect(screen.getByText(/We hit a snag, try again/)).toBeTruthy();
  });

  it("renders NOTHING for a live conversational failure — the composer is the one surface", () => {
    renderMessages([
      { role: "user", content: "hey what's up", createdAt: Date.now() - 1000 },
      {
        id: "a-greeting-failed",
        role: "assistant",
        content: "Free chat lanes could not answer (Groq → Gemini → OpenRouter free, no paid lane used). groq 429: rate limited",
        status: "failed",
        createdAt: Date.now(),
        turnKind: "conversation",
      },
    ]);
    expect(screen.queryByTestId("assistant-message")).toBeNull();
    expect(screen.queryByText(/We hit a snag/)).toBeNull();
    expect(screen.queryByText(/Work log ·/)).toBeNull();
    // The user's own turn is untouched.
    expect(screen.getByTestId("user-message")).toBeTruthy();
  });

  it("renders NOTHING for a failed fast-lane answer turn (turnKind tool_answer)", () => {
    renderMessages([
      { role: "user", content: "what's up", createdAt: Date.now() - 1000 },
      {
        id: "a-fastlane-failed",
        role: "assistant",
        content: "Free chat lanes could not answer (Groq → Gemini → OpenRouter free, no paid lane used).",
        status: "failed",
        createdAt: Date.now(),
        turnKind: "tool_answer",
      },
    ]);
    expect(screen.queryByTestId("assistant-message")).toBeNull();
  });

  it("still renders the work log for a failed BUILD turn (execution record present)", () => {
    renderMessages([
      { role: "user", content: "Build a bakery site", createdAt: Date.now() - 1000 },
      {
        id: "a-build-failed",
        role: "assistant",
        content: "We hit a snag building that — try again.",
        status: "failed",
        createdAt: Date.now(),
        turnKind: "build",
        execution: { mode: "build", toolCalls: [], workspaceChange: null },
      },
    ]);
    expect(screen.getByText(/Failed — no work completed/)).toBeTruthy();
  });
});

// ── Conversational lifecycle repair (2026-11-29): defense in depth ──
// The completion card presents landed work only, and Continue is a
// recovery action for failed/paused/incomplete runs — never a fixture
// of a cleanly completed turn. These tests pin the transcript-side
// guard independently of the composer's own gating.
describe("StudioTranscript — completion card lifecycle guard (2026-11-29)", () => {
  const changeBearingCompletion = {
    changes: { added: 1, modified: 0, deleted: 0, renamed: 0 },
    previewUpdated: false,
    repaired: false,
  };

  it("does NOT render the card for a zero-change completion (plain chat turn)", () => {
    render(
      <StudioTranscript
        messages={[{ role: "assistant", content: "It is 72°F and sunny.", createdAt: Date.now() }]}
        busy={false}
        activeAgentId={"litt" as AgentId}
        completion={{
          changes: { added: 0, modified: 0, deleted: 0, renamed: 0 },
          previewUpdated: false,
          repaired: false,
        }}
        onDismissCompletion={vi.fn()}
        onUndoCompletion={vi.fn()}
        onContinueCompletion={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("studio-completion")).toBeNull();
  });

  it("renders the card for a change-bearing completion but offers NO Continue on a completed run", () => {
    render(
      <StudioTranscript
        messages={[{ role: "assistant", content: "Finished the build.", status: "completed", createdAt: Date.now() }]}
        busy={false}
        activeAgentId={"litt" as AgentId}
        completion={changeBearingCompletion}
        onDismissCompletion={vi.fn()}
        onUndoCompletion={vi.fn()}
        onContinueCompletion={vi.fn()}
      />,
    );
    expect(screen.getByTestId("studio-completion")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Keep" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("offers Continue when the run's terminal state is failed", () => {
    render(
      <StudioTranscript
        messages={[{ role: "assistant", content: "The build failed at the preview step.", status: "failed", createdAt: Date.now() }]}
        busy={false}
        activeAgentId={"litt" as AgentId}
        completion={changeBearingCompletion}
        onDismissCompletion={vi.fn()}
        onUndoCompletion={vi.fn()}
        onContinueCompletion={vi.fn()}
      />,
    );
    expect(screen.getByTestId("studio-completion")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy();
  });

  it("offers Continue when the run is paused at an approval gate", () => {
    render(
      <StudioTranscript
        messages={[{ role: "assistant", content: "Waiting for your approval.", status: "awaiting_approval", createdAt: Date.now() }]}
        busy={false}
        activeAgentId={"litt" as AgentId}
        completion={changeBearingCompletion}
        onDismissCompletion={vi.fn()}
        onUndoCompletion={vi.fn()}
        onContinueCompletion={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy();
  });
});

describe("StudioTranscript — sources channel (Round 2 diagnosis, defect 2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders a compact Sources list with linked titles under a searched answer", () => {
    render(
      <StudioTranscript
        messages={[{
          role: "assistant",
          content: "The capital of France is Paris.",
          sources: [
            { title: "Paris — Capital of France", url: "https://example.org/paris-capital" },
            { title: "France country profile", url: "https://example.org/france-profile" },
          ],
          createdAt: Date.now(),
        }]}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );

    expect(screen.getByText("The capital of France is Paris.")).toBeTruthy();
    expect(screen.getByText("Sources")).toBeTruthy();
    const first = screen.getByRole("link", { name: "Paris — Capital of France" });
    expect(first.getAttribute("href")).toBe("https://example.org/paris-capital");
    const second = screen.getByRole("link", { name: "France country profile" });
    expect(second.getAttribute("href")).toBe("https://example.org/france-profile");
  });

  it("renders no Sources block for an answer without sources", () => {
    render(
      <StudioTranscript
        messages={[{
          role: "assistant",
          content: "I'm ready to help.",
          createdAt: Date.now(),
        }]}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );

    expect(screen.getByText("I'm ready to help.")).toBeTruthy();
    expect(screen.queryByText("Sources")).toBeNull();
  });

  it("renders no Sources block while the answer is still streaming", () => {
    render(
      <StudioTranscript
        messages={[{
          role: "assistant",
          content: "The capital of France is…",
          status: "streaming",
          sources: [
            { title: "Paris — Capital of France", url: "https://example.org/paris-capital" },
          ],
          createdAt: Date.now(),
        }]}
        busy={true}
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );

    expect(screen.queryByText("Sources")).toBeNull();
  });
});

// ── FR-077 — the "Your site is ready" completion moment ────────────
// docs/product/QUICK_BUILD.md Screen 6 existed only in docs: after a
// build settled, the closing card said "Done" and the next interactive
// surface was structurally the publish approval ask. The ready moment
// is earned ONLY by a run that settled completed with a preview
// available; failed and judge-failed (applied-but-unverified) runs
// settle as failed and must never show it. These tests pin the
// transcript-side guard; the composer-side gating (failed sends never
// set `completion`) is pinned by the lifecycle-guard suite above.
describe("StudioTranscript — FR-077 site-ready moment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const readyCompletion = {
    changes: { added: 3, modified: 1, deleted: 0, renamed: 0 },
    previewUpdated: true,
    repaired: false,
    siteName: "QA Test Roofing",
  };

  it("shows the ready moment for a completed build with a preview: name, what was built, preview access and Publish as the next step", () => {
    const onPublish = vi.fn();
    const onOpenPreview = vi.fn();
    render(
      <StudioTranscript
        messages={[{ role: "assistant", content: "Your roofing site is built.", status: "completed", createdAt: Date.now() }]}
        busy={false}
        activeAgentId={"litt" as AgentId}
        completion={readyCompletion}
        onDismissCompletion={vi.fn()}
        onUndoCompletion={vi.fn()}
        onContinueCompletion={vi.fn()}
        onOpenPreview={onOpenPreview}
        onPublishCompletion={onPublish}
      />,
    );

    const card = screen.getByTestId("studio-completion");
    expect(card.getAttribute("data-site-ready")).toBe("true");
    expect(card.textContent).toContain("Your site is ready");
    expect(card.textContent).toContain("QA Test Roofing");
    expect(card.textContent).toContain("3 created");
    expect(card.textContent).toContain("Preview updated");
    // The recovery action never rides along on a clean completion.
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();

    fireEvent.click(screen.getByTestId("studio-completion-open-preview"));
    expect(onOpenPreview).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("studio-completion-publish"));
    expect(onPublish).toHaveBeenCalledTimes(1);
  });

  it("keeps the plain Done card — no ready moment, no Publish — for a completed edit with no preview", () => {
    render(
      <StudioTranscript
        messages={[{ role: "assistant", content: "Finished the edit.", status: "completed", createdAt: Date.now() }]}
        busy={false}
        activeAgentId={"litt" as AgentId}
        completion={{
          changes: { added: 0, modified: 1, deleted: 0, renamed: 0 },
          previewUpdated: false,
          repaired: false,
          siteName: "QA Test Roofing",
        }}
        onDismissCompletion={vi.fn()}
        onUndoCompletion={vi.fn()}
        onContinueCompletion={vi.fn()}
        onOpenPreview={vi.fn()}
        onPublishCompletion={vi.fn()}
      />,
    );

    const card = screen.getByTestId("studio-completion");
    expect(card.getAttribute("data-site-ready")).toBeNull();
    expect(card.textContent).toContain("Done");
    expect(card.textContent).not.toContain("Your site is ready");
    expect(screen.queryByTestId("studio-completion-publish")).toBeNull();
  });

  it("shows NO ready moment for a failed run, even if a stale completion object claims a preview", () => {
    render(
      <StudioTranscript
        messages={[{ role: "assistant", content: "The build failed.", status: "failed", createdAt: Date.now() }]}
        busy={false}
        activeAgentId={"litt" as AgentId}
        completion={readyCompletion}
        onDismissCompletion={vi.fn()}
        onUndoCompletion={vi.fn()}
        onContinueCompletion={vi.fn()}
        onOpenPreview={vi.fn()}
        onPublishCompletion={vi.fn()}
      />,
    );

    expect(screen.queryByText("Your site is ready")).toBeNull();
    expect(screen.queryByTestId("studio-completion-publish")).toBeNull();
    // The failed run's own recovery affordance is what shows instead.
    expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy();
  });

  it("hides stale failures superseded by a later reply, keeps latest failure actionable", () => {
    render(
      <StudioTranscript
        messages={[
          { id: "u1", role: "user", content: "are you working yet", createdAt: Date.now() - 2000 },
          { id: "a1", role: "assistant", content: "We hit a snag, try again.", status: "failed", createdAt: Date.now() - 1000 },
          { id: "u2", role: "user", content: "are you working yet", createdAt: Date.now() },
          { id: "a2", role: "assistant", content: "I'm online and ready.", status: "completed", createdAt: Date.now() },
        ]}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onOpenPreview={vi.fn()}
        onPublishCompletion={vi.fn()}
      />,
    );
    expect(screen.queryByText("We hit a snag, try again.")).toBeNull();
    expect(screen.getByText("I'm online and ready.")).toBeTruthy();
  });

  it("shows NO ready moment for an applied-but-unverified (judge-failed) run: it settles as failed and carries no completion", () => {
    render(
      <StudioTranscript
        messages={[
          { role: "user", content: "Make the page blue", createdAt: Date.now() },
          { role: "assistant", content: "We hit a snag, try again.", status: "failed", createdAt: Date.now() },
        ]}
        busy={false}
        activeAgentId={"litt" as AgentId}
        onOpenPreview={vi.fn()}
        onPublishCompletion={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("studio-completion")).toBeNull();
    expect(screen.queryByText("Your site is ready")).toBeNull();
    expect(screen.queryByTestId("studio-completion-publish")).toBeNull();
  });

  it("at the publish gate the ready moment renders first and offers no second Publish action — the pending approval is the publish step", () => {
    render(
      <StudioTranscript
        messages={[{ role: "assistant", content: "Your roofing site is built.", status: "awaiting_approval", createdAt: Date.now() }]}
        busy={false}
        activeAgentId={"litt" as AgentId}
        completion={{ ...readyCompletion, awaitingPublishApproval: true }}
        onDismissCompletion={vi.fn()}
        onUndoCompletion={vi.fn()}
        onContinueCompletion={vi.fn()}
        onOpenPreview={vi.fn()}
        onPublishCompletion={vi.fn()}
      />,
    );

    const card = screen.getByTestId("studio-completion");
    expect(card.getAttribute("data-site-ready")).toBe("true");
    expect(card.textContent).toContain("Your site is ready");
    expect(card.textContent).toContain("Your publish approval is waiting below.");
    expect(screen.queryByTestId("studio-completion-publish")).toBeNull();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("renders the ready moment without a Publish button when no publish handler is wired (no dead control)", () => {
    render(
      <StudioTranscript
        messages={[{ role: "assistant", content: "Your roofing site is built.", status: "completed", createdAt: Date.now() }]}
        busy={false}
        activeAgentId={"litt" as AgentId}
        completion={readyCompletion}
        onDismissCompletion={vi.fn()}
        onOpenPreview={vi.fn()}
      />,
    );

    expect(screen.getByText("Your site is ready")).toBeTruthy();
    expect(screen.queryByTestId("studio-completion-publish")).toBeNull();
  });
});

describe("StudioTranscript — live progress suffix gating (2026-12-18)", () => {
  beforeEach(() => {
    useExecutionStore.getState().reset();
  });

  afterEach(() => {
    useExecutionStore.getState().reset();
  });

  function renderLiveRun(phase: ExecutionPhase) {
    useExecutionStore.setState({
      phase,
      isRunning: true,
      runStartedAt: Date.now(),
      events: [],
    });
    return render(
      <StudioTranscript
        messages={[
          { role: "user", content: "can you hear me now", createdAt: Date.now() },
          { role: "assistant", content: "", status: "streaming", createdAt: Date.now() },
        ]}
        busy
        activeAgentId={"litt" as AgentId}
        onRouteToolAction={vi.fn()}
      />,
    );
  }

  it("renders no live progress surface for a plain chat turn (C+ — status moved to the composer header)", () => {
    for (const phase of ["planning", "researching", "answering"] as const) {
      const { unmount } = renderLiveRun(phase);
      expect(screen.queryByTestId("studio-live-progress")).toBeNull();
      unmount();
      useExecutionStore.getState().reset();
    }
  });

  it("renders no live progress surface during a build phase either — the header carries Building", () => {
    renderLiveRun("editing");
    expect(screen.queryByTestId("studio-live-progress")).toBeNull();
  });

  describe("progressSuffixFor", () => {
    it("never returns a build-stage label outside build/execution phases", () => {
      const buildLabels = new Set<string>(BUILD_PROGRESS_SUFFIXES);
      for (const phase of [
        "idle",
        "planning",
        "researching",
        "reading",
        "answering",
        "browsing",
        "creating",
        "awaiting_approval",
        "awaiting_input",
        "done",
        "failed",
        "cancelled",
      ] as const) {
        for (let s = 0; s < 60; s += 3) {
          expect(buildLabels.has(progressSuffixFor(phase, s)), `${phase} @ ${s}s`).toBe(false);
        }
      }
    });

    it("rotates only build-stage labels during build/execution phases", () => {
      for (const phase of [
        "inspecting",
        "editing",
        "running",
        "testing",
        "verifying",
        "deploying",
      ] as const) {
        for (let s = 0; s < 60; s += 3) {
          expect(BUILD_PROGRESS_SUFFIXES).toContain(progressSuffixFor(phase, s));
        }
      }
      expect(progressSuffixFor("editing", 0)).toBe("Reading your project");
      expect(progressSuffixFor("editing", 3)).toBe("Planning the build");
    });

    it("rotates neutral labels for non-build phases", () => {
      expect(progressSuffixFor("planning", 0)).toBe("Thinking");
      expect(NEUTRAL_PROGRESS_SUFFIXES).toContain(progressSuffixFor("answering", 7));
      expect(NEUTRAL_PROGRESS_SUFFIXES).toContain(progressSuffixFor("researching", 11));
    });
  });
});

describe("StudioTranscript — conversation position restore (layout order §2, Larry 2026-12-18)", () => {
  const MESSAGES = [
    { role: "user", content: "First question", createdAt: Date.now() },
    { role: "assistant", content: "First answer", status: "completed", createdAt: Date.now() },
  ] as never[];

  function stubScrollGeometry(el: HTMLElement) {
    Object.defineProperty(el, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(el, "clientHeight", { value: 400, configurable: true });
  }

  it("saves the reading position per conversation on scroll", () => {
    render(
      <StudioTranscript
        messages={MESSAGES}
        busy={false}
        activeAgentId={"litt" as AgentId}
        conversationId="conv-restore-1"
      />,
    );
    const el = screen.getByTestId("studio-transcript");
    stubScrollGeometry(el);
    el.scrollTop = 240;
    fireEvent.scroll(el);
    const raw = window.sessionStorage.getItem("litt:transcript-scroll:conv-restore-1");
    expect(raw).toBeTruthy();
    expect(JSON.parse(raw as string).top).toBe(240);
  });

  it("restores the saved position when the conversation reopens", async () => {
    window.sessionStorage.setItem(
      "litt:transcript-scroll:conv-restore-2",
      JSON.stringify({ top: 240, height: 1000 }),
    );
    render(
      <StudioTranscript
        messages={MESSAGES}
        busy={false}
        activeAgentId={"litt" as AgentId}
        conversationId="conv-restore-2"
      />,
    );
    const el = screen.getByTestId("studio-transcript");
    stubScrollGeometry(el);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(el.scrollTop).toBe(240);
  });

  it("without a saved position (or no conversation id) nothing is restored", async () => {
    render(
      <StudioTranscript
        messages={MESSAGES}
        busy={false}
        activeAgentId={"litt" as AgentId}
      />,
    );
    const el = screen.getByTestId("studio-transcript");
    stubScrollGeometry(el);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(el.scrollTop).toBe(0);
  });
});

describe("StudioTranscript — divider-drag pinned tail (PR #1375)", () => {
  const MESSAGES: ChatMessage[] = [
    { role: "user", content: "Hello", createdAt: Date.now() },
    { role: "assistant", content: "Latest reply tail.", createdAt: Date.now() },
  ];

  function mockResizeObserver() {
    const callbacks: ResizeObserverCallback[] = [];
    const observed: Element[] = [];
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        callbacks.push(cb);
      }
      observe(target: Element) {
        observed.push(target);
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    return {
      observed,
      fire: () => callbacks.forEach((cb) => cb([], {} as ResizeObserver)),
    };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("observes container and inner content, re-pins tail on divider-drag reflow", async () => {
    const ro = mockResizeObserver();
    render(
      <StudioTranscript messages={MESSAGES} busy={false} activeAgentId={"litt" as AgentId} />,
    );
    const el = screen.getByTestId("studio-transcript");
    // Both the scroll container and its inner content are observed:
    // a capped container box may not resize while content reflows.
    expect(ro.observed).toContain(el);
    expect(ro.observed).toContain(el.firstElementChild);
    let height = 1000;
    Object.defineProperty(el, "scrollHeight", { get: () => height, configurable: true });
    Object.defineProperty(el, "clientHeight", { value: 400, configurable: true });
    el.scrollTop = 600; // pinned at the tail
    // Divider drag narrows the chat column: content reflows taller,
    // tail drops below the fold with no new message and no scroll.
    height = 1400;
    ro.fire();
    expect(el.scrollTop).toBe(1400);
    // Width transition settles with one more reflow after the last
    // observer callback: the next-frame re-pin catches it.
    height = 1500;
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(el.scrollTop).toBe(1500);
  });

  it("does not yank an unpinned reader on divider-drag reflow", () => {
    const ro = mockResizeObserver();
    render(
      <StudioTranscript messages={MESSAGES} busy={false} activeAgentId={"litt" as AgentId} />,
    );
    const el = screen.getByTestId("studio-transcript");
    Object.defineProperty(el, "scrollHeight", { value: 1400, configurable: true });
    Object.defineProperty(el, "clientHeight", { value: 400, configurable: true });
    el.scrollTop = 100; // reading history, far from the tail
    fireEvent.scroll(el);
    ro.fire();
    expect(el.scrollTop).toBe(100);
  });
});

describe("StudioTranscript — plainFailureLanes (walk2 D2)", () => {
  it("renders the host-execution explanation verbatim when the reason carries it", () => {
    const reason = `Run failed — ${HOST_EXECUTION_UNAVAILABLE_MESSAGE}`;
    expect(plainFailureLanes(reason)).toBe(HOST_EXECUTION_UNAVAILABLE_MESSAGE);
  });

  it("keeps the generic snag copy for ordinary provider failures", () => {
    expect(plainFailureLanes("Groq 429: rate limited")).toContain("Free lanes tried: Groq free");
    expect(plainFailureLanes("socket hang up")).toBe(
      "We hit a snag, try again. Change the model above or tap Retry.",
    );
    expect(plainFailureLanes(null)).toBe(
      "We hit a snag, try again. Change the model above or tap Retry.",
    );
  });
});
