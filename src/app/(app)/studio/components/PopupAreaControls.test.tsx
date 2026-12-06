import { beforeEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import { PopupAreaChrome, PopupAreaEdgeTab, PopupAreaRestoreTab } from "./PopupAreaControls";
import { usePopupAreaStore } from "../stores/usePopupAreaStore";

// The pop-up area's on-area controls (Larry, 2026-11-25): the
// "Auto pop-ups" switch and the Hide control live on the area
// itself; while hidden, a slim edge tab is the way back.

describe("PopupAreaControls", () => {
  beforeEach(() => {
    localStorage.clear();
    usePopupAreaStore.setState({ areaVisible: true, autoPopups: true });
  });

  it("the chrome carries the Auto pop-ups switch, reflecting and writing the store", () => {
    render(<PopupAreaChrome />);
    const toggle = screen.getByTestId("popup-area-auto-switch");
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(toggle);
    expect(usePopupAreaStore.getState().autoPopups).toBe(false);
    expect(toggle).toHaveAttribute("aria-checked", "false");
  });

  it("the chrome's Hide control hides the area in the store", () => {
    render(<PopupAreaChrome />);
    fireEvent.click(screen.getByTestId("popup-area-hide"));
    expect(usePopupAreaStore.getState().areaVisible).toBe(false);
  });

  it("the restore tab brings the area back", () => {
    usePopupAreaStore.setState({ areaVisible: false });
    render(<PopupAreaRestoreTab />);
    fireEvent.click(screen.getByTestId("popup-area-restore-tab"));
    expect(usePopupAreaStore.getState().areaVisible).toBe(true);
  });

  // Repair 2026-12-05: while the area is visible but EMPTY, the edge
  // tab is its only footprint — before it existed, an empty area (and
  // its Auto pop-ups switch) existed nowhere in the DOM.
  it("the edge tab is the empty area's footprint: closed, it shows no switch yet", () => {
    render(<PopupAreaEdgeTab />);
    expect(screen.getByTestId("popup-area-edge-tab")).toBeTruthy();
    expect(screen.queryByTestId("popup-area-edge-chrome")).toBeNull();
    expect(screen.queryByTestId("popup-area-auto-switch")).toBeNull();
  });

  it("clicking the edge tab opens the area's own chrome — the same switch and Hide", () => {
    render(<PopupAreaEdgeTab />);
    fireEvent.click(screen.getByTestId("popup-area-edge-tab"));
    expect(screen.getByTestId("popup-area-edge-chrome")).toBeTruthy();
    const toggle = screen.getByTestId("popup-area-auto-switch");
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(toggle);
    expect(usePopupAreaStore.getState().autoPopups).toBe(false);
    fireEvent.click(screen.getByTestId("popup-area-hide"));
    expect(usePopupAreaStore.getState().areaVisible).toBe(false);
  });
});
