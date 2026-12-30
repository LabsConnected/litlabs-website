import "@testing-library/jest-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// jsdom has no PointerEvent constructor; fireEvent falls back to a
// generic Event that drops clientX/pointerId, which the drag sessions
// read. A MouseEvent-based stub carries both (test scaffolding only).
class PointerEventStub extends MouseEvent {
  pointerId: number;
  constructor(type: string, params: PointerEventInit & MouseEventInit = {}) {
    super(type, params);
    this.pointerId = params.pointerId ?? 0;
  }
}
globalThis.PointerEvent = PointerEventStub as typeof PointerEvent;
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ThemeProvider } from "@/context/ThemeContext";
import BoardChatPanel from "./BoardChatPanel";
import BoardPanel from "./BoardPanel";
import BoardMediaPanel from "./BoardMediaPanel";

// The Board Jobs window's view (ChatJobsView) mounts these three
// real feeds; stubbed here so any accidental mount in this suite
// renders as an inert stub — the feeds' own internals and the
// window wiring are covered by their own suites.
vi.mock("../StudioHealthPanel", () => ({
  default: (props: { mode: string; projectId: string | null; conversationId?: string | null }) => (
    <div
      data-testid="jobs-approvals-stub"
      data-mode={props.mode}
      data-project={props.projectId ?? ""}
      data-conversation={props.conversationId ?? ""}
    />
  ),
}));
vi.mock("../RunChangesPanel", () => ({
  default: (props: { projectId: string | null }) => (
    <div data-testid="jobs-changes-stub" data-project={props.projectId ?? ""} />
  ),
}));
vi.mock("../ActionRunStatusPanel", () => ({
  ActionRunStatusPanel: (props: { conversationId: string }) => (
    <div data-testid="jobs-live-steps-stub" data-conversation={props.conversationId} />
  ),
}));
import BoardBrowserPanel, { normalizeBrowserUrl } from "./BoardBrowserPanel";
import { useExecutionStore, type ExecutionEvent } from "../../stores/useExecutionStore";
import { useStudioBrowserStore } from "../../stores/useStudioBrowserStore";

function wrap(node: React.ReactNode) {
  return render(<ThemeProvider>{node}</ThemeProvider>);
}

function executionEvent(id: string, summary: string): ExecutionEvent {
  return { id, seq: Number(id.replace(/\D/g, "")) || 1, type: "tool_result", summary } as ExecutionEvent;
}

beforeEach(() => {
  useExecutionStore.setState({ phase: "idle", isRunning: false, events: [], checkpoint: null });
  // Browser tab state is store-backed (shared across layouts) — keep
  // this suite hermetic like the execution store above.
  useStudioBrowserStore.getState().reset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("BoardChatPanel (Command Center)", () => {
  const chatProps = {
    projectName: "Test Project",
    transcript: <div data-testid="transcript-stub" />,
    composer: <div data-testid="composer-stub" />,
    onNewChat: vi.fn(),
    onOpenPreview: vi.fn(),
    onOpenFiles: vi.fn(),
  };

  it("renders NO Chat / Jobs tab row at any width — the panel is the conversation only (Larry, 2026-12-18 23:54)", () => {
    // The tab row that headed this panel is removed entirely: Chat
    // is the surface the user is already on, and Jobs is its own
    // Board window (BoardPanelBindings' "jobs" binding renders the
    // shared ChatJobsView with the same feeds — its wiring is
    // pinned by BoardPanelBindings' suite and ChatJobsView's own).
    wrap(<BoardChatPanel {...chatProps} />);
    expect(screen.getByTestId("board-chat-panel")).toBeInTheDocument();
    expect(screen.queryByTestId("board-chat-tab-chat")).toBeNull();
    expect(screen.queryByTestId("board-chat-tab-jobs")).toBeNull();
    expect(screen.queryByTestId("board-chat-tab-files")).toBeNull();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByRole("tab")).toBeNull();
    // No Jobs body is mounted by this panel anymore.
    expect(screen.queryByTestId("board-chat-jobs")).toBeNull();
    // The conversation is simply there: transcript + composer.
    expect(screen.getByTestId("transcript-stub")).toBeInTheDocument();
    expect(screen.getByTestId("composer-stub")).toBeInTheDocument();
    // New Chat is NOT in this panel either (Larry, 2026-12-18,
    // Option A): it lives in the fixed utility bar above the
    // composer.
    expect(screen.queryByTestId("board-chat-new-chat")).toBeNull();
  });

  it("the panel has no top bar that could act as a drag handle (hybrid: the chat is the fixed column)", () => {
    // Larry, 2026-12-17 (Duet walk finding) flagged the chat
    // column's top bar showing a grab cursor; the walk follow-up
    // (2026-12-18) removed the bar outright, so there is no panel
    // chrome left to grab — even mounted inside a BoardPanel, the
    // chat content itself exposes no tablist and no drag surface.
    wrap(
      <BoardPanel
        id="chat"
        title="Chat"
        rect={{ x: 100, y: 80, width: 400, height: 300 }}
        zIndex={3}
        maximized={false}
        onRectChange={vi.fn()}
        onBringToFront={vi.fn()}
        onMinimize={vi.fn()}
        onToggleMaximize={vi.fn()}
        onClose={vi.fn()}
      >
        <BoardChatPanel {...chatProps} />
      </BoardPanel>,
    );
    const panel = screen.getByTestId("board-chat-panel");
    expect(panel.querySelector("[role='tablist']")).toBeNull();
    expect(panel.querySelector("[data-board-drag-handle]")).toBeNull();
    expect(screen.getByTestId("transcript-stub")).toBeInTheDocument();
  });

  it("a live run shows only the progress line in the conversation — the plan / work log / checks live in the Board Jobs window, not here", () => {
    useExecutionStore.setState({
      phase: "editing",
      isRunning: true,
      events: [
        executionEvent("e1", "Design landing page"),
        executionEvent("e2", "Build hero section"),
        {
          id: "e3",
          seq: 3,
          type: "build_result",
          summary: "Typecheck finished",
          check: "typecheck",
          success: false,
          errorCount: 2,
        } as ExecutionEvent,
      ],
      checkpoint: null,
    });
    wrap(<BoardChatPanel {...chatProps} />);
    // The conversation stays mounted and conversation-only: the
    // live progress line names the current step, and none of the
    // Jobs sections (plan list, work log, checks summary, feeds)
    // render in this panel — they are the Board Jobs window's body.
    expect(screen.getByTestId("transcript-stub")).toBeInTheDocument();
    expect(screen.getByTestId("board-chat-progress")).toHaveTextContent("Typecheck finished");
    expect(screen.queryByTestId("board-chat-jobs")).toBeNull();
    expect(screen.queryByTestId("board-chat-jobs-plan")).toBeNull();
    expect(screen.queryByTestId("board-chat-jobs-worklog")).toBeNull();
    expect(screen.queryByTestId("board-chat-jobs-checks")).toBeNull();
    expect(screen.queryByTestId("jobs-approvals-stub")).toBeNull();
    expect(screen.queryByTestId("jobs-changes-stub")).toBeNull();
    expect(screen.queryByTestId("jobs-live-steps-stub")).toBeNull();
  });

  it("shows the Site ready card when a run finishes — Preview only, no View Files button", () => {
    useExecutionStore.setState({
      phase: "done",
      isRunning: false,
      events: [{ ...executionEvent("e1", "Writing index.html"), toolId: "write_file" }],
      checkpoint: { label: "Landing page build", gitSha: "abc123" },
    });
    wrap(<BoardChatPanel {...chatProps} />);
    const card = screen.getByTestId("board-chat-result-card");
    expect(card).toHaveTextContent("Test Project — Site ready!");
    expect(card).toHaveTextContent("Landing page build");
    fireEvent.click(screen.getByTestId("board-chat-result-preview"));
    expect(chatProps.onOpenPreview).toHaveBeenCalled();
    expect(screen.queryByTestId("board-chat-result-files")).toBeNull();
  });

  it("failed build_result checks never show Site ready (PR #1369 review)", () => {
    useExecutionStore.setState({
      phase: "done",
      isRunning: false,
      events: [
        executionEvent("e1", "Build hero section"),
        {
          ...executionEvent("e2", "Completeness: failed"),
          type: "build_result",
          check: "Completeness",
          success: false,
        } as ExecutionEvent,
      ],
      checkpoint: { label: "Landing page build", gitSha: "abc123" },
    });
    wrap(<BoardChatPanel {...chatProps} />);
    const card = screen.getByTestId("board-chat-result-card");
    expect(card).not.toHaveTextContent("Site ready!");
    expect(card).toHaveTextContent("Completeness: failed");
  });

  it("no Site ready card in a DIFFERENT conversation than the one whose run finished (2026-12-19 stray card)", () => {
    // Live defect: the card appeared in a conversation/project where
    // no run was visible — the panel read the store's GLOBAL phase
    // and events. The finished run belongs to conversation-1's task;
    // conversation-2's panel must stay quiet.
    useExecutionStore.setState({
      phase: "done",
      isRunning: false,
      events: [
        { ...executionEvent("e1", "Design landing page"), taskId: "task-1" },
        { ...executionEvent("e2", "Build hero section"), taskId: "task-1" },
      ],
      checkpoint: { label: "Landing page build", gitSha: "abc123" },
      taskConversationIndex: { "conversation-1": "task-1" },
      taskPhases: { "task-1": "done" },
    });
    wrap(<BoardChatPanel {...chatProps} conversationId="conversation-2" />);
    expect(screen.queryByTestId("board-chat-result-card")).toBeNull();
    useExecutionStore.setState({ taskConversationIndex: {}, taskPhases: {} });
  });

  it("the owning conversation still gets its Site ready card (2026-12-19 scoping)", () => {
    useExecutionStore.setState({
      phase: "done",
      isRunning: false,
      events: [
        { ...executionEvent("e1", "Design landing page"), taskId: "task-1" },
        { ...executionEvent("e2", "Writing index.html"), taskId: "task-1", toolId: "write_file" },
      ],
      checkpoint: { label: "Landing page build", gitSha: "abc123" },
      taskConversationIndex: { "conversation-1": "task-1" },
      taskPhases: { "task-1": "done" },
    });
    wrap(<BoardChatPanel {...chatProps} conversationId="conversation-1" />);
    const card = screen.getByTestId("board-chat-result-card");
    expect(card).toHaveTextContent("Test Project — Site ready!");
    useExecutionStore.setState({ taskConversationIndex: {}, taskPhases: {} });
  });

  it("casual chat never surfaces Site ready from a stale global checkpoint (phone test 2026-12-30)", () => {
    useExecutionStore.setState({
      phase: "done",
      isRunning: false,
      events: [{ ...executionEvent("e1", "Just chatting"), taskId: "task-1", toolId: "web_search" }],
      checkpoint: { label: "Earlier build", gitSha: "abc123" },
      taskConversationIndex: { "conversation-1": "task-1" },
      taskPhases: { "task-1": "done" },
    });
    wrap(<BoardChatPanel {...chatProps} conversationId="conversation-1" />);
    expect(screen.queryByTestId("board-chat-result-card")).toBeNull();
    useExecutionStore.setState({ taskConversationIndex: {}, taskPhases: {} });
  });

  it("Try next rows prime the composer through studio:ask-litt — nothing sends itself", () => {
    useExecutionStore.setState({
      phase: "done",
      isRunning: false,
      events: [{ ...executionEvent("e1", "Writing index.html"), toolId: "write_file" }],
      checkpoint: null,
    });
    const seen: string[] = [];
    const listener = (e: Event) => seen.push((e as CustomEvent).detail?.prompt ?? "");
    window.addEventListener("studio:ask-litt", listener);
    wrap(<BoardChatPanel {...chatProps} />);
    fireEvent.click(screen.getByTestId("board-chat-try-next-Add a pricing section"));
    window.removeEventListener("studio:ask-litt", listener);
    expect(seen).toEqual(["Add a pricing section"]);
  });

  it("no result card while a run is still going or before any run", () => {
    wrap(<BoardChatPanel {...chatProps} />);
    expect(screen.queryByTestId("board-chat-result-card")).toBeNull();
    useExecutionStore.setState({ phase: "editing", isRunning: true, events: [executionEvent("e1", "Working")] });
    expect(screen.queryByTestId("board-chat-result-card")).toBeNull();
  });

  it("before any run, the first action is stated plainly (Finish Spec)", () => {
    wrap(<BoardChatPanel {...chatProps} />);
    expect(screen.getByTestId("board-chat-first-action")).toHaveTextContent(
      "Tell LiTT what you want to build. LiTT drafts it, shows you every change, and nothing goes live without your say.",
    );
  });

  it("during a run, progress names the current step and the first-action hint is gone", () => {
    useExecutionStore.setState({
      phase: "editing",
      isRunning: true,
      events: [executionEvent("e1", "Build hero section")],
      checkpoint: null,
    });
    wrap(<BoardChatPanel {...chatProps} />);
    expect(screen.getByTestId("board-chat-progress")).toHaveTextContent("Building — Build hero section");
    expect(screen.queryByTestId("board-chat-first-action")).toBeNull();
  });

  it("the finished card offers Open Preview, Review changes and Undo (Finish Spec)", () => {
    useExecutionStore.setState({
      phase: "done",
      isRunning: false,
      events: [{ ...executionEvent("e1", "Writing index.html"), toolId: "write_file" }],
      checkpoint: { label: "Landing page build", gitSha: "abc123" },
    });
    const onUndo = vi.fn();
    const onReviewChanges = vi.fn();
    wrap(<BoardChatPanel {...chatProps} onUndo={onUndo} onReviewChanges={onReviewChanges} />);
    fireEvent.click(screen.getByTestId("board-chat-result-review"));
    expect(onReviewChanges).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("board-chat-result-undo"));
    expect(onUndo).toHaveBeenCalled();
  });
});

describe("BoardMediaPanel (unified Media)", () => {
  const assets = [
    { id: "a1", kind: "image", source: "generated", name: "hero.png", url: "https://x/hero.png", thumbnailUrl: "https://x/hero-t.png", visibility: "private", createdAt: "2026-11-14T00:00:00Z" },
    { id: "a2", kind: "video", source: "uploaded", name: "tour.mp4", url: "https://x/tour.mp4", visibility: "private", createdAt: "2026-11-14T00:00:00Z" },
    { id: "a3", kind: "music", source: "generated", name: "theme.mp3", url: "https://x/theme.mp3", visibility: "private", createdAt: "2026-11-14T00:00:00Z" },
  ];

  function stubFetch(generateResult?: unknown) {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/assets")) {
        return { ok: true, json: async () => ({ assets, count: assets.length }) };
      }
      if (url.startsWith("/api/media/generate")) {
        return { ok: true, json: async () => generateResult ?? { success: true, assetId: "a1", downloadUrl: "https://x/new.png" } };
      }
      throw new Error(`unexpected fetch ${url} ${init?.method ?? ""}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("splits the Asset Lake into Images / Video / Music tabs with thumbnails", async () => {
    stubFetch();
    wrap(<BoardMediaPanel projectId="project-1" />);
    expect(await screen.findByTestId("board-media-asset-a1")).toBeInTheDocument();
    expect(screen.queryByTestId("board-media-asset-a2")).toBeNull();
    fireEvent.click(screen.getByTestId("board-media-tab-video"));
    expect(await screen.findByTestId("board-media-asset-a2")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("board-media-tab-music"));
    expect(await screen.findByTestId("board-media-asset-a3")).toBeInTheDocument();
  });

  it("selecting an asset opens it in the viewer", async () => {
    stubFetch();
    wrap(<BoardMediaPanel projectId="project-1" />);
    fireEvent.click(await screen.findByTestId("board-media-asset-a1"));
    const viewer = screen.getByTestId("board-media-viewer");
    expect(viewer).toHaveTextContent("hero.png");
  });

  it("the asset composer generates through /api/media/generate and announces the new asset", async () => {
    const fetchMock = stubFetch();
    wrap(<BoardMediaPanel projectId="project-1" />);
    await screen.findByTestId("board-media-asset-a1");
    fireEvent.change(screen.getByTestId("board-media-composer-input"), {
      target: { value: "a sunny rooftop" },
    });
    fireEvent.click(screen.getByTestId("board-media-composer-send"));
    await waitFor(() => {
      const generateCall = fetchMock.mock.calls.find(([url]) => String(url).startsWith("/api/media/generate"));
      expect(generateCall).toBeDefined();
      const body = JSON.parse(String((generateCall?.[1] as RequestInit)?.body));
      expect(body.prompt).toBe("a sunny rooftop");
      expect(body.generationMode).toBe("auto-free");
      expect(body.projectId).toBe("project-1");
    });
  });
});

describe("BoardBrowserPanel", () => {
  it("normalizes typed addresses", () => {
    expect(normalizeBrowserUrl("example.com")).toBe("https://example.com");
    expect(normalizeBrowserUrl("http://a.b/c")).toBe("http://a.b/c");
    expect(normalizeBrowserUrl("  ")).toBeNull();
  });

  it("navigates the embedded frame and tracks local history", () => {
    wrap(<BoardBrowserPanel />);
    expect(screen.queryByTestId("board-browser-frame")).toBeNull();
    fireEvent.change(screen.getByTestId("board-browser-input"), { target: { value: "example.com" } });
    fireEvent.keyDown(screen.getByTestId("board-browser-input"), { key: "Enter" });
    const frame = screen.getByTestId("board-browser-frame");
    expect(frame).toHaveAttribute(
      "src",
      "/api/studio/browser/proxy?url=https%3A%2F%2Fexample.com",
    );
    expect(screen.getByTestId("board-browser-open")).toHaveAttribute("href", "https://example.com");
  });
});
