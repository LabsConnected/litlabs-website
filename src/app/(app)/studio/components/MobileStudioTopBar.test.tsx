import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom";
import MobileStudioTopBar from "./MobileStudioTopBar";

vi.mock("@/hooks/useClerkAuth", () => ({
  useClerkAuth: () => ({ getToken: vi.fn().mockResolvedValue("test-token") }),
}));

vi.mock("@/components/AppShell", () => ({
  StudioHeaderCluster: () => <div data-testid="studio-header-cluster" />,
}));

vi.mock("@clerk/nextjs", () => ({
  useUser: () => ({
    user: {
      firstName: "Larry",
      fullName: "Larry Bol",
      username: null,
      imageUrl: null,
    },
  }),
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
    // gone entirely — switching lives in the hamburger menu (Bottom
    // Sheet B since 2026-12-19).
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

  it("carries the ONE logo in this row — merged single header (prototype, 2026-12-29)", () => {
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
    // The app bar no longer stacks above Studio, so the one logo
    // and the account cluster live in this merged row, exactly once.
    expect(within(bar).getByTestId("studio-header-logo")).toBeTruthy();
    expect(within(bar).getByTestId("studio-header-cluster")).toBeTruthy();
    // The row stays one slim row: picker and hamburger still render.
    expect(within(bar).getByTitle("Switch active project")).toBeTruthy();
    expect(within(bar).getByTestId("mobile-studio-menu")).toBeTruthy();
  });

  it("the hamburger opens Bottom Sheet B — nine tiles led by Chat, Jobs NOT a tile (Larry, 2026-12-18), no New Chat, no Clear; Open Board at the foot", async () => {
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
    const sheet = screen.getByTestId("studio-menu-sheet");
    // Nine uniform tiles: Chat + Studio + the seven destinations.
    const tiles = [
      "studio-menu-tile-chat",
      "studio-menu-tile-studio",
      ...NAV_ITEMS.map((i) => `studio-menu-tile-${i.label.toLowerCase()}`),
    ];
    for (const id of tiles) {
      expect(within(sheet).getByTestId(id)).toBeTruthy();
    }
    // Jobs is its own Board window — never a menu tile.
    expect(within(sheet).queryByText("Jobs")).toBeNull();
    expect(within(sheet).queryByText("New Chat")).toBeNull();
    expect(within(sheet).queryByText("Clear Chat")).toBeNull();
    // The Chat tile drives the panel tab and closes the sheet.
    fireEvent.click(within(sheet).getByTestId("studio-menu-tile-chat"));
    expect(onPanelTabChange).toHaveBeenCalledWith("chat");
    await waitFor(() =>
      expect(screen.queryByTestId("studio-menu-sheet")).toBeNull(),
    );
  });

  it("the sheet's site tiles are real links; Open Board keeps the menu's previous job", async () => {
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
    // No sheet — and no direct menu action — until the tap.
    expect(screen.queryByTestId("studio-menu-sheet")).toBeNull();
    fireEvent.click(screen.getByTestId("mobile-studio-menu"));
    expect(onOpenMenu).not.toHaveBeenCalled();
    const sheet = screen.getByTestId("studio-menu-sheet");
    for (const item of NAV_ITEMS) {
      const tile = within(sheet).getByTestId(
        `studio-menu-tile-${item.label.toLowerCase()}`,
      );
      expect(tile.closest("a") ?? tile).toHaveAttribute("href", item.href);
    }
    // The Open Board button keeps the menu's previous job: close + fire.
    fireEvent.click(within(sheet).getByTestId("studio-menu-open-board"));
    expect(onOpenMenu).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.queryByTestId("studio-menu-sheet")).toBeNull(),
    );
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
    expect(screen.queryByTestId("studio-menu-sheet")).toBeNull();
  });

  it("drawer mode: left hamburger opens the drawer, bottom sheet stands down", () => {
    const onOpenDrawer = vi.fn();
    render(
      <MobileStudioTopBar
        projectId="p1"
        projectName="Alpha"
        chatOpen
        onOpenMenu={vi.fn()}
        navItems={NAV_ITEMS}
        onOpenDrawer={onOpenDrawer}
      />,
    );
    fireEvent.click(screen.getByTestId("mobile-studio-drawer-open"));
    expect(onOpenDrawer).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("mobile-studio-menu")).toBeNull();
    expect(screen.queryByTestId("studio-menu-sheet")).toBeNull();
  });
});
