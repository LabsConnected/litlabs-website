import "@testing-library/jest-dom";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ThemeProvider } from "@/context/ThemeContext";
import { useExecutionStore } from "../../stores/useExecutionStore";
import BoardChatPanel from "./BoardChatPanel";

/**
 * ACC-01 F8b, retired by the walk follow-up (Larry, 2026-12-18
 * 23:54): the Deploy surface's "Redeploy with LiTT" click chains
 * through studio:ask-litt, which pre-fills this panel's composer.
 * While the panel carried a Chat / Jobs tab row, a user sitting on
 * Jobs could not see the pre-filled request and the click read as
 * a dead button, so the panel switched tabs on the event. The tab
 * row is gone — the composer is always rendered — so the hazard
 * cannot occur; this suite now pins that the composer is present
 * before and after an ask-litt event and that no tab row exists.
 */
describe("BoardChatPanel — ask-litt always lands on the visible composer", () => {
  const chatProps = {
    projectName: "Test Project",
    transcript: <div data-testid="transcript-stub" />,
    composer: <div data-testid="composer-stub" />,
    onNewChat: vi.fn(),
    onOpenPreview: vi.fn(),
    onOpenFiles: vi.fn(),
  };

  it("keeps the composer rendered across an ask-litt event, with no tab row to switch", () => {
    render(
      <ThemeProvider>
        <BoardChatPanel {...chatProps} />
      </ThemeProvider>,
    );

    // No tab row, and the composer is already on screen.
    expect(screen.queryByTestId("board-chat-tab-chat")).toBeNull();
    expect(screen.queryByTestId("board-chat-tab-jobs")).toBeNull();
    expect(screen.getByTestId("composer-stub")).toBeInTheDocument();

    // The Deploy surface's click arrives as an ask-litt event.
    fireEvent(
      window,
      new CustomEvent("studio:ask-litt", {
        detail: { prompt: "Deploy this project to production" },
      }),
    );

    // Nothing structural changes: the pre-filled request sits in
    // the composer the user can already see.
    expect(screen.getByTestId("composer-stub")).toBeInTheDocument();
    expect(screen.getByTestId("transcript-stub")).toBeInTheDocument();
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
