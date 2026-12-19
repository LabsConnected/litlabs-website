import "@testing-library/jest-dom";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ThemeProvider } from "@/context/ThemeContext";
import { useExecutionStore } from "../../stores/useExecutionStore";
import BoardChatPanel from "./BoardChatPanel";

// The Jobs tab mounts these feeds; stub them so this suite pins the
// panel's own tab behavior only (same stubs as BoardPanels.test.tsx).
vi.mock("../StudioHealthPanel", () => ({
  default: () => <div data-testid="jobs-approvals-stub" />,
}));
vi.mock("../RunChangesPanel", () => ({
  default: () => <div data-testid="jobs-changes-stub" />,
}));
vi.mock("../ActionRunStatusPanel", () => ({
  ActionRunStatusPanel: () => <div data-testid="jobs-live-steps-stub" />,
}));

/**
 * ACC-01 F8b: the Deploy surface's "Redeploy with LiTT" click chains
 * through studio:ask-litt, which pre-fills this panel's composer. The
 * composer only renders on the Chat tab — with the user sitting on the
 * Jobs tab, the request was invisible and the click read as a dead
 * button. An ask-litt event must land the panel on the Chat tab.
 */
describe("BoardChatPanel — ask-litt lands on the Chat tab (ACC-01 F8b)", () => {
  const chatProps = {
    projectName: "Test Project",
    transcript: <div data-testid="transcript-stub" />,
    composer: <div data-testid="composer-stub" />,
    onNewChat: vi.fn(),
    onOpenPreview: vi.fn(),
    onOpenFiles: vi.fn(),
  };

  it("switches from Jobs back to Chat when an ask-litt request arrives", () => {
    render(
      <ThemeProvider>
        <BoardChatPanel {...chatProps} />
      </ThemeProvider>,
    );

    // The user is on the Jobs tab: the composer (and its pre-filled
    // deploy request) is not rendered at all.
    fireEvent.click(screen.getByTestId("board-chat-tab-jobs"));
    expect(screen.getByTestId("board-chat-tab-jobs")).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByTestId("composer-stub")).toBeNull();

    // The Deploy surface's click arrives as an ask-litt event.
    fireEvent(
      window,
      new CustomEvent("studio:ask-litt", {
        detail: { prompt: "Deploy this project to production" },
      }),
    );

    // The panel lands on Chat, where the request actually is.
    expect(screen.getByTestId("board-chat-tab-chat")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("composer-stub")).toBeInTheDocument();
  });
});

/**
 * Phone entry state (Larry, 2026-12-18 18:03): the panel keeps the
 * ordinary full-height layout in the entry state too — the same-day
 * hug/bottom-anchor geometry that packed the card and composer into
 * a bottom-anchored group was retired by Larry's phone proof (dead
 * black stretch above the card). entryState is CommandStudio's gate
 * (cleanEntry && boardNarrow); its one remaining behavior is the
 * duplicate first-action line suppression below.
 */
describe("BoardChatPanel — phone entry state", () => {
  const chatProps = {
    projectName: null,
    transcript: <div data-testid="transcript-stub" />,
    composer: <div data-testid="composer-stub" />,
    onNewChat: vi.fn(),
    onOpenPreview: vi.fn(),
    onOpenFiles: vi.fn(),
  };

  it("entryState keeps the full-height root and the growing transcript wrapper", () => {
    render(
      <ThemeProvider>
        <BoardChatPanel {...chatProps} entryState />
      </ThemeProvider>,
    );
    const panel = screen.getByTestId("board-chat-panel");
    expect(panel.classList.contains("h-full")).toBe(true);
    const wrapper = screen.getByTestId("transcript-stub").parentElement;
    expect(wrapper?.classList.contains("flex-1")).toBe(true);
    expect(wrapper?.classList.contains("min-h-0")).toBe(true);
  });

  it("default keeps the full-height stretch", () => {
    render(
      <ThemeProvider>
        <BoardChatPanel {...chatProps} />
      </ThemeProvider>,
    );
    const panel = screen.getByTestId("board-chat-panel");
    expect(panel.classList.contains("h-full")).toBe(true);
    const wrapper = screen.getByTestId("transcript-stub").parentElement;
    expect(wrapper?.classList.contains("flex-1")).toBe(true);
  });

  it("entryState drops the duplicate first-action line — the entry card carries its own", () => {
    // Before any run: the state in which the first-action line
    // would otherwise render.
    useExecutionStore.setState({
      phase: "idle",
      isRunning: false,
      events: [],
      checkpoint: null,
    });
    render(
      <ThemeProvider>
        <BoardChatPanel {...chatProps} entryState />
      </ThemeProvider>,
    );
    // Larry, 2026-12-18 phone walk: on the phone entry surface the
    // panel's grey welcome line and the entry card's first line said
    // the same thing. The grey one goes; the card's line stays (the
    // card itself is CommandStudio's transcript content, stubbed
    // here — this suite pins only the panel's line).
    expect(screen.queryByTestId("board-chat-first-action")).toBeNull();
  });

  it("default keeps the first-action line", () => {
    useExecutionStore.setState({
      phase: "idle",
      isRunning: false,
      events: [],
      checkpoint: null,
    });
    render(
      <ThemeProvider>
        <BoardChatPanel {...chatProps} />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("board-chat-first-action")).toBeTruthy();
  });
});
