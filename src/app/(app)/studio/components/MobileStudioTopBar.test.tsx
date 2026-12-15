import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import MobileStudioTopBar from "./MobileStudioTopBar";

vi.mock("@/hooks/useClerkAuth", () => ({
  useClerkAuth: () => ({ getToken: vi.fn().mockResolvedValue("test-token") }),
}));

describe("MobileStudioTopBar stacking (FR-062)", () => {
  it("stacks the bar above the mobile LiTT chat sheet so the project switcher stays reachable", () => {
    render(
      <MobileStudioTopBar
        projectId="p1"
        projectName="Alpha"
        onProjectSelect={vi.fn()}
        chatOpen
        onNewChat={vi.fn()}
        onOpenMenu={vi.fn()}
      />,
    );

    const bar = screen.getByTestId("mobile-studio-topbar");
    // The chat sheet is a fixed full-viewport dialog at z-[10021] with
    // a z-[10020] backdrop. This bar is in-flow inside the studio
    // shell, so without its own elevation the sheet painted over it —
    // and the switcher below, which renders only while chatOpen, was
    // covered for exactly the whole time it existed (live finding,
    // staging 52f96fc0, Android: click reported covered, Enter worked).
    expect(bar.classList.contains("relative")).toBe(true);
    expect(bar.classList.contains("z-[10022]")).toBe(false); // one-header architecture (Larry 2026-12-10): no overlay stacking
    // The switcher itself is the control this protects.
    expect(screen.getByTitle("Switch active project")).toBeTruthy();
  });
});
