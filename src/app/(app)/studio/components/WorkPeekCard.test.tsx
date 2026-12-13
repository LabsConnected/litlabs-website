import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import WorkPeekCard from "./WorkPeekCard";
import { useExecutionStore } from "../stores/useExecutionStore";
import { usePopupAreaStore } from "../stores/usePopupAreaStore";

// Stage one of the two-stage pop-out system for LiTT's work itself
// (repair 2026-12-05): while a run is active, the peek shows the
// run's REAL phase from the execution store and NEVER expands on
// its own — only the user's click on Open promotes it to the full
// live view. Before this card existed, ordinary work (reads, edits,
// builds) produced no peek at all: #1124 peeked Browser opens only.

describe("WorkPeekCard", () => {
  beforeEach(() => {
    localStorage.clear();
    usePopupAreaStore.setState({ areaVisible: true, autoPopups: true });
    useExecutionStore.setState({ phase: "editing", isRunning: true, pendingApproval: null, approvalPhase: "idle" } as never);
  });

  it("renders the small peek with the run's live phase and an explicit Open action", () => {
    render(<WorkPeekCard onExpand={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByTestId("work-peek-card")).toBeTruthy();
    expect(screen.getByTestId("work-peek-status")).toHaveTextContent("Editing");
    expect(screen.getByTestId("work-peek-open")).toHaveTextContent("Open live view");
  });

  it("the status line follows the execution store's phase — approval waits read as waiting on the user", () => {
    useExecutionStore.setState({ phase: "awaiting_approval", isRunning: true });
    render(<WorkPeekCard onExpand={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByTestId("work-peek-status")).toHaveTextContent("Waiting for your approval");
  });

  it("a pending approval reads Waiting for your approval even when the raw phase says Planning", () => {
    useExecutionStore.setState({
      phase: "planning",
      isRunning: true,
      pendingApproval: { toolId: "files.write", reason: "Approve this build step", pausedRunId: "p1" },
      approvalPhase: "idle",
    } as never);
    render(<WorkPeekCard variant="mobile" onExpand={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByTestId("work-peek-status")).toHaveTextContent("Waiting for your approval");
    expect(screen.getByTestId("work-peek-open")).toHaveTextContent("Review approval");
  });

  it("an approved publish in flight reads Publishing, not waiting", () => {
    useExecutionStore.setState({
      phase: "awaiting_approval",
      isRunning: true,
      pendingApproval: { toolId: "deploy.preview", reason: "Publish", pausedRunId: "p2" },
      approvalPhase: "executing",
    } as never);
    render(<WorkPeekCard variant="mobile" onExpand={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByTestId("work-peek-status")).toHaveTextContent("Publishing…");
  });

  it("Open calls onExpand (stage two) and the close control calls onClose — nothing auto-expands", () => {
    const onExpand = vi.fn();
    const onClose = vi.fn();
    render(<WorkPeekCard onExpand={onExpand} onClose={onClose} />);
    expect(onExpand).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("work-peek-open"));
    expect(onExpand).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("work-peek-close"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("the desktop (area) variant carries no switch — the area chrome above it owns the switch", () => {
    render(<WorkPeekCard onExpand={vi.fn()} onClose={vi.fn()} />);
    expect(screen.queryByTestId("popup-area-auto-switch")).toBeNull();
  });

  it("the mobile variant is a small floating PiP window with its Auto pop-ups switch", () => {
    render(<WorkPeekCard variant="mobile" showAutoPopupsSwitch onExpand={vi.fn()} onClose={vi.fn()} />);
    const card = screen.getByTestId("work-peek-card");
    expect(card).toHaveAttribute("aria-label", "LiTT work window");
    expect(card.className).toContain("rounded-2xl");
    expect(card.className).toContain("w-[176px]");
    expect(card.className).not.toContain("w-[calc(100%-16px)]");
    expect(screen.getByTestId("work-peek-titlebar")).toBeTruthy();
    expect(screen.getByTestId("work-peek-open").className).toContain("min-h-9");
    const toggle = screen.getByTestId("popup-area-auto-switch");
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(toggle);
    expect(usePopupAreaStore.getState().autoPopups).toBe(false);
    expect(toggle).toHaveAttribute("aria-checked", "false");
  });

  it("shows visible step + elapsed progress while running (never silent Thinking)", () => {
    useExecutionStore.setState({
      phase: "planning",
      isRunning: true,
      currentStep: 2,
      runStartedAt: Date.now() - 45000,
      pendingApproval: null,
      approvalPhase: "idle",
    } as never);
    render(<WorkPeekCard onExpand={vi.fn()} onClose={vi.fn()} variant="mobile" />);
    expect(screen.getByTestId("work-peek-progress")).toHaveTextContent(/Step 2 · 4[0-9]s/);
    expect(screen.getByTestId("work-peek-progress")).toHaveTextContent(/still working/);
  });
});
