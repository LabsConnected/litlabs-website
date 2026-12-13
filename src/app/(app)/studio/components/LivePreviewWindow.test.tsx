import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import LivePreviewWindow from "./LivePreviewWindow";

// Larry spec (2026-12-12): mobile-first live preview above chat —
// embedded by default, detachable small PiP, fullscreen, collapse —
// with ONE shared preview instance across every mode (no reload
// losing state).

describe("LivePreviewWindow", () => {
  it("renders embedded above chat by default with the real preview child", () => {
    render(
      <LivePreviewWindow onClose={vi.fn()}>
        <div data-testid="preview-child">site</div>
      </LivePreviewWindow>,
    );
    const win = screen.getByTestId("live-preview-window");
    expect(win).toHaveAttribute("data-mode", "embedded");
    expect(screen.getByTestId("preview-child")).toBeTruthy();
  });

  it("detaches into the small PiP (208x152 default) without remounting the preview", () => {
    const { rerender } = render(
      <LivePreviewWindow onClose={vi.fn()}>
        <div data-testid="preview-child">site</div>
      </LivePreviewWindow>,
    );
    const childBefore = screen.getByTestId("preview-child");
    fireEvent.click(screen.getByTestId("live-preview-pip"));
    const win = screen.getByTestId("live-preview-window");
    expect(win).toHaveAttribute("data-mode", "pip");
    expect(win.style.width).toBe("208px");
    expect(win.style.height).toBe("152px");
    expect(screen.getByTestId("live-preview-grip")).toBeTruthy();
    expect(screen.getByTestId("live-preview-resize")).toBeTruthy();
    // Same DOM node — the iframe inside never reloads across modes.
    expect(screen.getByTestId("preview-child")).toBe(childBefore);
    rerender(
      <LivePreviewWindow onClose={vi.fn()}>
        <div data-testid="preview-child">site</div>
      </LivePreviewWindow>,
    );
  });

  it("fullscreen and collapse keep the same preview instance mounted", () => {
    render(
      <LivePreviewWindow onClose={vi.fn()}>
        <div data-testid="preview-child">site</div>
      </LivePreviewWindow>,
    );
    const childBefore = screen.getByTestId("preview-child");
    fireEvent.click(screen.getByTestId("live-preview-fullscreen"));
    expect(screen.getByTestId("live-preview-window")).toHaveAttribute("data-mode", "fullscreen");
    expect(screen.getByTestId("preview-child")).toBe(childBefore);
    fireEvent.click(screen.getByTestId("live-preview-exit-fullscreen"));
    expect(screen.getByTestId("live-preview-window")).toHaveAttribute("data-mode", "embedded");
    fireEvent.click(screen.getByTestId("live-preview-collapse"));
    expect(screen.getByTestId("live-preview-window")).toHaveAttribute("data-mode", "collapsed");
    // Collapsed hides, never unmounts.
    expect(screen.getByTestId("preview-child")).toBe(childBefore);
    fireEvent.click(screen.getByTestId("live-preview-expand"));
    expect(screen.getByTestId("live-preview-window")).toHaveAttribute("data-mode", "embedded");
    expect(screen.getByTestId("preview-child")).toBe(childBefore);
  });

  it("embedded controls live in a header row, never floating over preview banners (Larry 2026-12-13)", () => {
    render(
      <LivePreviewWindow onClose={vi.fn()} compact>
        <div data-testid="preview-child">site</div>
      </LivePreviewWindow>,
    );
    const header = screen.getByTestId("live-preview-header");
    expect(header.contains(screen.getByTestId("live-preview-controls"))).toBe(true);
    expect(screen.getByTestId("live-preview-window").style.height).toContain("196px");
  });

  it("close dismisses through the parent", () => {
    const onClose = vi.fn();
    render(
      <LivePreviewWindow onClose={onClose}>
        <div>site</div>
      </LivePreviewWindow>,
    );
    fireEvent.click(screen.getByTestId("live-preview-close"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
