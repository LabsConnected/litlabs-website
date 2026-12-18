import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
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

describe("MobileStudioTopBar slim row (phone top-bar slimming, Larry 2026-12-18)", () => {
  const NAV_ITEMS = [
    { label: "Discover", href: "/discover" },
    { label: "Projects", href: "/projects" },
    { label: "Marketplace", href: "/marketplace" },
    { label: "Games", href: "/games" },
    { label: "CLI", href: "/cli" },
    { label: "Deployments", href: "/deployments" },
    { label: "Docs", href: "/docs" },
  ];

  it("renders picker, the one New Chat, and hamburger in the one row — no Chat / Jobs toggle (Amendments 2 + 4)", () => {
    const onNewChat = vi.fn();
    render(
      <MobileStudioTopBar
        projectId="p1"
        projectName="Alpha"
        chatOpen
        onNewChat={onNewChat}
        onOpenMenu={vi.fn()}
        panelTab="chat"
        onPanelTabChange={vi.fn()}
        navItems={NAV_ITEMS}
      />,
    );
    const bar = screen.getByTestId("mobile-studio-topbar");
    expect(within(bar).getByTitle("Switch active project")).toBeTruthy();
    expect(within(bar).getByTestId("mobile-new-chat")).toBeTruthy();
    expect(within(bar).getByTestId("mobile-studio-menu")).toBeTruthy();
    // Amendment 2 (Larry, 2026-12-18): the Chat / Jobs toggle row is
    // gone entirely — switching lives in the hamburger drop-down.
    // Amendment 4: New Chat stays in this row (not in the menu).
    expect(screen.queryByTestId("mobile-panel-tab-chat")).toBeNull();
    expect(screen.queryByTestId("mobile-panel-tab-jobs")).toBeNull();

    fireEvent.click(screen.getByTestId("mobile-new-chat"));
    expect(onNewChat).toHaveBeenCalledTimes(1);
  });

  it("the hamburger drop-down leads with Chat, Jobs — then the site links, Board at the foot; no New Chat, no Clear (Amendments 2 + 4)", () => {
    const onPanelTabChange = vi.fn();
    render(
      <MobileStudioTopBar
        projectId="p1"
        projectName="Alpha"
        chatOpen
        onNewChat={vi.fn()}
        onOpenMenu={vi.fn()}
        panelTab="chat"
        onPanelTabChange={onPanelTabChange}
        navItems={NAV_ITEMS}
      />,
    );
    fireEvent.click(screen.getByTestId("mobile-studio-menu"));
    const menu = screen.getByTestId("mobile-studio-nav-menu");
    // Order: the two tab entries, the seven destinations, Board.
    const order = within(menu)
      .getAllByRole("menuitem")
      .map((el) => el.getAttribute("data-testid"));
    expect(order).toEqual([
      "mobile-studio-nav-tab-chat",
      "mobile-studio-nav-tab-jobs",
      ...NAV_ITEMS.map((i) => `mobile-studio-nav-item-${i.label.toLowerCase()}`),
      "mobile-studio-nav-board",
    ]);
    // Amendment 4 (Larry, 2026-12-18): New Chat stays in the row and
    // Clear is not in this menu — neither renders as a menu entry.
    expect(screen.queryByTestId("mobile-studio-nav-new-chat")).toBeNull();
    expect(screen.queryByTestId("mobile-studio-nav-clear")).toBeNull();
    // The current tab is marked on its entry.
    expect(screen.getByTestId("mobile-studio-nav-tab-chat")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("mobile-studio-nav-tab-jobs")).toHaveAttribute("aria-selected", "false");

    // Jobs entry drives the panel tab and closes the menu.
    fireEvent.click(screen.getByTestId("mobile-studio-nav-tab-jobs"));
    expect(onPanelTabChange).toHaveBeenCalledWith("jobs");
    expect(screen.queryByTestId("mobile-studio-nav-menu")).toBeNull();
  });

  it("the hamburger opens a drop-down panel with the site links; Board stays reachable", () => {
    const onOpenMenu = vi.fn();
    render(
      <MobileStudioTopBar
        projectId="p1"
        projectName="Alpha"
        chatOpen
        onOpenMenu={onOpenMenu}
        navItems={NAV_ITEMS}
      />,
    );
    // No panel — and no direct menu action — until the tap.
    expect(screen.queryByTestId("mobile-studio-nav-menu")).toBeNull();
    fireEvent.click(screen.getByTestId("mobile-studio-menu"));
    expect(onOpenMenu).not.toHaveBeenCalled();
    const menu = screen.getByTestId("mobile-studio-nav-menu");
    for (const item of NAV_ITEMS) {
      const link = within(menu).getByText(item.label);
      expect(link.closest("a")).toHaveAttribute("href", item.href);
    }
    // No chat actions are wired in this render, so none are offered.
    expect(screen.queryByTestId("mobile-studio-nav-new-chat")).toBeNull();
    expect(screen.queryByTestId("mobile-studio-nav-clear")).toBeNull();
    expect(screen.queryByTestId("mobile-studio-nav-tab-chat")).toBeNull();
    // The Board entry keeps the menu's previous job: close + fire.
    fireEvent.click(screen.getByTestId("mobile-studio-nav-board"));
    expect(onOpenMenu).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("mobile-studio-nav-menu")).toBeNull();
  });

  it("without navItems the menu button keeps its direct action (tool-surface bar)", () => {
    const onOpenMenu = vi.fn();
    render(
      <MobileStudioTopBar
        projectId="p1"
        projectName="Alpha"
        chatOpen={false}
        surfaceLabel="Code"
        onBackToChat={vi.fn()}
        onOpenMenu={onOpenMenu}
      />,
    );
    fireEvent.click(screen.getByTestId("mobile-studio-menu"));
    expect(onOpenMenu).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("mobile-studio-nav-menu")).toBeNull();
  });
});
