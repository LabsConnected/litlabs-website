import { describe, it, expect, beforeEach, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import StudioOperatorBar from "./StudioOperatorBar";
import { useExecutionStore } from "../../stores/useExecutionStore";
import { useConversationStore } from "../../stores/useConversationStore";
import { formatRunTimestamp } from "../../lib/last-run-outcome";
import type { Conversation } from "@/lib/studio/types";

// StudioOperatorBar is theme-token driven (useTheme) — provide fixed
// tokens so this suite stays a pure behavior suite. Theme compliance
// itself is covered by shell-chrome-theme.test.tsx.
vi.mock("@/context/ThemeContext", () => ({
  useTheme: () => ({
    tokens: {
      background: "#000000",
      surface: "#111111",
      surfaceElevated: "#1a1a1a",
      border: "#333333",
      text: "#ffffff",
      textMuted: "#888888",
      textInverse: "#000000",
      primary: "#72f238",
      secondary: "#9b4dff",
      success: "#25e08a",
      warning: "#f5b544",
      danger: "#f85149",
      focus: "#72f238",
    },
  }),
}));

describe("StudioOperatorBar — settled run outcome", () => {
  beforeEach(() => {
    useExecutionStore.getState().reset();
  });

  it("shows Idle when no run has settled", () => {
    render(<StudioOperatorBar terminalStatus="Terminal ready" modelLabel="LiTT Auto" />);
    expect(screen.getByText("Idle")).toBeTruthy();
  });

  it("shows Last run failed instead of Idle after a failed run (post-reload)", () => {
    render(
      <StudioOperatorBar
        terminalStatus="Terminal error"
        modelLabel="LiTT Auto"
        lastRunFailed={true}
      />,
    );
    expect(screen.getByText("Last run failed")).toBeTruthy();
    expect(screen.queryByText("Idle")).toBeNull();
  });

  it("FR-076: dates the settled failure so it reads as that run's record, not the current status", () => {
    const failedAt = new Date(2026, 11, 5, 14, 41).getTime();
    render(
      <StudioOperatorBar
        terminalStatus="Terminal ready"
        modelLabel="LiTT Auto"
        lastRunFailed={true}
        lastRunFailedAt={failedAt}
      />,
    );
    expect(screen.getByText("Last run failed")).toBeTruthy();
    // The bar carries WHEN the run failed beside the label.
    expect(screen.getByTestId("studio-operator-bar").textContent).toContain(formatRunTimestamp(failedAt));
  });

  it("FR-076: no date is shown for a run whose record carries no timestamp", () => {
    render(
      <StudioOperatorBar
        terminalStatus="Terminal ready"
        modelLabel="LiTT Auto"
        lastRunFailed={true}
        lastRunFailedAt={null}
      />,
    );
    expect(screen.getByText("Last run failed")).toBeTruthy();
    expect(screen.getByTestId("studio-operator-bar").textContent).not.toContain("Dec");
  });
});

describe("StudioOperatorBar — Option A utility controls (Larry, 2026-12-18)", () => {
  const conversation = (id: string, title: string | null, updatedAt: string): Conversation => ({
    id,
    ownerId: "owner-1",
    projectId: "project-1",
    title,
    activeAgentSlug: "litt",
    activeAgentMode: "standard",
    agentInstanceId: null,
    revision: 1,
    createdAt: updatedAt,
    updatedAt,
    archivedAt: null,
  });

  beforeEach(() => {
    useExecutionStore.getState().reset();
    useConversationStore.setState({ conversations: [], selectedConversationId: null });
  });

  it("renders the purple New Chat immediately after Terminal and starts a fresh chat", () => {
    const onNewChat = vi.fn();
    render(
      <StudioOperatorBar
        onOpenTerminal={vi.fn()}
        onNewChat={onNewChat}
        onOpenChatHistory={vi.fn()}
        onClearChat={vi.fn()}
      />,
    );
    const terminal = screen.getByLabelText("Open terminal");
    const newChat = screen.getByTestId("operator-new-chat");
    expect(newChat.textContent).toContain("New Chat");
    expect(
      terminal.compareDocumentPosition(newChat) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    fireEvent.click(newChat);
    expect(onNewChat).toHaveBeenCalledTimes(1);
  });

  it("the three-dot menu carries New Chat, Chat History, and Clear Chat", () => {
    const onNewChat = vi.fn();
    const onClearChat = vi.fn();
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(
      <StudioOperatorBar
        onNewChat={onNewChat}
        onOpenChatHistory={vi.fn()}
        onClearChat={onClearChat}
      />,
    );
    fireEvent.click(screen.getByTestId("operator-chat-menu"));
    expect(screen.getByTestId("operator-menu-new-chat")).toBeTruthy();
    expect(screen.getByTestId("operator-menu-history")).toBeTruthy();
    expect(screen.getByTestId("operator-menu-clear-chat")).toBeTruthy();
    fireEvent.click(screen.getByTestId("operator-menu-clear-chat"));
    expect(window.confirm).toHaveBeenCalledWith(
      expect.stringContaining("Delete this conversation?"),
    );
    expect(onClearChat).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it("Clear Chat does nothing when the confirmation is declined", () => {
    const onClearChat = vi.fn();
    vi.stubGlobal("confirm", vi.fn(() => false));
    render(<StudioOperatorBar onClearChat={onClearChat} />);
    fireEvent.click(screen.getByTestId("operator-chat-menu"));
    fireEvent.click(screen.getByTestId("operator-menu-clear-chat"));
    expect(onClearChat).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("Chat History lists past conversations and opens the picked one", () => {
    const onOpenChatHistory = vi.fn();
    useConversationStore.setState({
      conversations: [
        conversation("c-old", "Roofing site chat", "2026-12-17T10:00:00.000Z"),
        conversation("c-new", null, "2026-12-18T10:00:00.000Z"),
      ],
      selectedConversationId: "c-new",
    });
    render(<StudioOperatorBar onOpenChatHistory={onOpenChatHistory} />);
    fireEvent.click(screen.getByTestId("operator-chat-menu"));
    fireEvent.click(screen.getByTestId("operator-menu-history"));
    const items = screen.getAllByTestId("operator-history-item");
    expect(items).toHaveLength(2);
    // Newest first; an untitled chat reads plainly, never blank.
    expect(items[0].textContent).toContain("Untitled chat");
    expect(items[1].textContent).toContain("Roofing site chat");
    fireEvent.click(items[1]);
    expect(onOpenChatHistory).toHaveBeenCalledWith("c-old");
  });
});
