import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import ComposerStatusHeader from "./ComposerStatusHeader";

describe("ComposerStatusHeader — C+ one status (Larry, 2026-12-19)", () => {
  it("renders nothing when idle — the header is hidden", () => {
    const { container } = render(<ComposerStatusHeader status={{ kind: "idle" }} />);
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("composer-status-header")).toBeNull();
  });

  it("failed: plain headline + the real reason + Retry and dismiss", () => {
    const onRetry = vi.fn();
    const onDismissError = vi.fn();
    render(
      <ComposerStatusHeader
        status={{ kind: "failed", detail: "The AI provider couldn't complete this — try again." }}
        onRetry={onRetry}
        onDismissError={onDismissError}
      />,
    );
    const header = screen.getByTestId("composer-status-header");
    expect(header).toHaveAttribute("data-state", "failed");
    expect(header.textContent).toContain("Couldn’t respond.");
    expect(screen.getByTestId("composer-send-error")).toHaveTextContent(
      "The AI provider couldn't complete this",
    );
    fireEvent.click(screen.getByTestId("composer-status-retry"));
    expect(onRetry).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("composer-status-dismiss"));
    expect(onDismissError).toHaveBeenCalledTimes(1);
  });

  it("listening: settled label, recording timer, Stop wired", () => {
    const onStopListening = vi.fn();
    render(
      <ComposerStatusHeader
        status={{ kind: "listening" }}
        micLevel={0.5}
        recordingSeconds={75}
        onStopListening={onStopListening}
        stopListeningLabel="Stop and send recording"
      />,
    );
    const header = screen.getByTestId("composer-status-header");
    expect(header).toHaveAttribute("data-state", "listening");
    expect(header.textContent).toContain("Listening");
    expect(header.textContent).toContain("01:15");
    fireEvent.click(screen.getByRole("button", { name: /stop and send recording/i }));
    expect(onStopListening).toHaveBeenCalledTimes(1);
  });

  it("thinking: label + elapsed timer + Stop", () => {
    const onStopThinking = vi.fn();
    render(
      <ComposerStatusHeader
        status={{ kind: "thinking", label: "Thinking…" }}
        onStopThinking={onStopThinking}
      />,
    );
    const header = screen.getByTestId("composer-status-header");
    expect(header).toHaveAttribute("data-state", "thinking");
    expect(header.textContent).toContain("Thinking…");
    expect(header.textContent).toContain("0:00");
    fireEvent.click(screen.getByRole("button", { name: /stop response/i }));
    expect(onStopThinking).toHaveBeenCalledTimes(1);
  });

  it("building: settled label + indeterminate progress line (no fake percentage) + Stop", () => {
    const onStopBuilding = vi.fn();
    const { container } = render(
      <ComposerStatusHeader
        status={{ kind: "building", label: "Building your site…" }}
        onStopBuilding={onStopBuilding}
      />,
    );
    const header = screen.getByTestId("composer-status-header");
    expect(header).toHaveAttribute("data-state", "building");
    expect(header.textContent).toContain("Building your site…");
    expect(container.querySelector(".litt-loading-bar")).toBeTruthy();
    expect(header.textContent).not.toMatch(/\d+%/);
    fireEvent.click(screen.getByRole("button", { name: /stop build/i }));
    expect(onStopBuilding).toHaveBeenCalledTimes(1);
  });

  it("speaking: label + voice name + Stop", () => {
    const onStopSpeaking = vi.fn();
    render(
      <ComposerStatusHeader
        status={{ kind: "speaking" }}
        voiceName="Andrew"
        onStopSpeaking={onStopSpeaking}
      />,
    );
    const header = screen.getByTestId("composer-status-header");
    expect(header).toHaveAttribute("data-state", "speaking");
    expect(header.textContent).toContain("Speaking");
    expect(header.textContent).toContain("Andrew");
    fireEvent.click(screen.getByRole("button", { name: /stop speaking/i }));
    expect(onStopSpeaking).toHaveBeenCalledTimes(1);
  });

  it("paused: carries the session's mic status line", () => {
    render(
      <ComposerStatusHeader
        status={{ kind: "paused", detail: "LiTT is still working — your words are in the box." }}
      />,
    );
    expect(screen.getByTestId("composer-status-header")).toHaveAttribute("data-state", "paused");
    expect(screen.getByTestId("mic-status-line")).toHaveTextContent("your words are in the box");
  });

  it("completed: Done shows after an active state settles to idle, then fades", () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(
        <ComposerStatusHeader status={{ kind: "thinking", label: "Thinking…" }} />,
      );
      rerender(<ComposerStatusHeader status={{ kind: "idle" }} />);
      const header = screen.getByTestId("composer-status-header");
      expect(header).toHaveAttribute("data-state", "completed");
      expect(header.textContent).toContain("Done");
      act(() => {
        vi.advanceTimersByTime(3100);
      });
      expect(screen.queryByTestId("composer-status-header")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a failure after activity shows Failed, never Done", () => {
    const { rerender } = render(
      <ComposerStatusHeader status={{ kind: "building", label: "Building your site…" }} />,
    );
    rerender(
      <ComposerStatusHeader status={{ kind: "failed", detail: "Network issue — check your connection and try again." }} />,
    );
    expect(screen.getByTestId("composer-status-header")).toHaveAttribute("data-state", "failed");
    rerender(<ComposerStatusHeader status={{ kind: "idle" }} />);
    expect(screen.queryByTestId("composer-status-header")).toBeNull();
  });
});
