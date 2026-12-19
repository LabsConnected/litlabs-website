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

  it("renders picker and hamburger in the one row — no New Chat pill, no Chat / Jobs toggle (Amendments 2 + 4; walk follow-up 2026-12-18)", () => {
    render(
      <MobileStudioTopBar
        projectId="p1"
        projectName="Alpha"
        chatOpen
        onOpenMenu={vi.fn()}
        panelTab="chat"
        onPanelTabChange={vi.fn()}
        navItems={NAV_ITEMS}
      />,
    );
    const bar = screen.getByTestId("mobile-studio-topbar");
    expect(within(bar).getByTitle("Switch active project")).toBeTruthy();
    expect(within(bar).getByTestId("mobile-studio-menu")).toBeTruthy();
    // Amendment 2 (Larry, 2026-12-18): the Chat / Jobs toggle row is
    // gone entirely — switching lives in the hamburger drop-down.
    expect(screen.queryByTestId("mobile-panel-tab-chat")).toBeNull();
    expect(screen.queryByTestId("mobile-panel-tab-jobs")).toBeNull();
    // Walk follow-up (Larry, 2026-12-18 23:07: "the new chat top
    // needs to go"): the "+ New Chat" pill that sat in this row is
    // REMOVED — the utility bar above the composer holds the one
    // phone New Chat (the shell test asserts exactly one, and that
    // it is the utility bar's). This supersedes Amendment 4.
    expect(within(bar).queryByTestId("mobile-new-chat")).toBeNull();
    expect(within(bar).queryByText("New Chat")).toBeNull();
  });

  it("carries NO logo in this row — the mark moved one bar up into the AppShell top row (Larry, 2026-12-18 23:06)", () => {
    render(
      <MobileStudioTopBar
        projectId="p1"
        projectName="Alpha"
        chatOpen
        onOpenMenu={vi.fn()}
        panelTab="chat"
        onPanelTabChange={vi.fn()}
        navItems={NAV_ITEMS}
      />,
    );
    const bar = screen.getByTestId("mobile-studio-topbar");
    // The 18:03 fix put the wide Tech-Nature logo in THIS row (the
    // project-picker row); Larry ruled it one bar too low. The bar
    // now renders no brand link and no logo image at all — the mark
    // lives in the AppShell top row beside OWNER + avatar.
    expect(within(bar).queryByRole("link", { name: "LiTTree LabStudios home" })).toBeNull();
    expect(within(bar).queryByAltText("LiTTree LabStudios")).toBeNull();
    // The row stays one slim row: picker and hamburger still render.
    expect(within(bar).getByTitle("Switch active project")).toBeTruthy();
    expect(within(bar).getByTestId("mobile-studio-menu")).toBeTruthy();
  });

  it("the hamburger drop-down leads with Chat alone — Jobs is NOT in the hamburger (Larry, 2026-12-18) — then the site links, Board at the foot; no New Chat, no Clear", () => {
    const onPanelTabChange = vi.fn();
    render(
      <MobileStudioTopBar
        projectId="p1"
        projectName="Alpha"
        chatOpen
        onOpenMenu={vi.fn()}
        panelTab="chat"
        onPanelTabChange={onPanelTabChange}
        navItems={NAV_ITEMS}
      />,
    );
    fireEvent.click(screen.getByTestId("mobile-studio-menu"));
    const menu = screen.getByTestId("mobile-studio-nav-menu");
    // Order: the Chat entry, the seven destinations, Board. The Jobs
    // entry is gone — Jobs is its own Board window now.
    const order = within(menu)
      .getAllByRole("menuitem")
      .map((el) => el.getAttribute("data-testid"));
    expect(order).toEqual([
      "mobile-studio-nav-tab-chat",
      ...NAV_ITEMS.map((i) => `mobile-studio-nav-item-${i.label.toLowerCase()}`),
      "mobile-studio-nav-board",
    ]);
    expect(screen.queryByTestId("mobile-studio-nav-tab-jobs")).toBeNull();
    // New Chat is not in this menu (and, since the walk follow-up,
    // not in the row either — the utility bar holds the one phone
    // New Chat) and Clear is not in this menu — neither renders as
    // a menu entry.
    expect(screen.queryByTestId("mobile-studio-nav-new-chat")).toBeNull();
    expect(screen.queryByTestId("mobile-studio-nav-clear")).toBeNull();
    // The current tab is marked on its entry.
    expect(screen.getByTestId("mobile-studio-nav-tab-chat")).toHaveAttribute("aria-selected", "true");

    // The Chat entry drives the panel tab and closes the menu.
    fireEvent.click(screen.getByTestId("mobile-studio-nav-tab-chat"));
    expect(onPanelTabChange).toHaveBeenCalledWith("chat");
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
