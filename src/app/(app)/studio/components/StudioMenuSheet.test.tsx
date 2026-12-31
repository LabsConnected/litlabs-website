import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom";
import StudioMenuSheet from "./StudioMenuSheet";
import { useExecutionStore } from "../stores/useExecutionStore";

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

const NAV_ITEMS = [
  { label: "Discover", href: "/discover" },
  { label: "Projects", href: "/projects" },
  { label: "Marketplace", href: "/marketplace" },
  { label: "Games", href: "/games" },
  { label: "CLI", href: "/cli" },
  { label: "Deployments", href: "/deployments" },
  { label: "Docs", href: "/docs" },
];

describe("StudioMenuSheet — Bottom Sheet B, pro finish (Larry, 2026-12-18/19)", () => {
  beforeEach(() => {
    useExecutionStore.setState({ isRunning: false });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 403, json: async () => null }),
    );
  });

  it("renders the settled sheet chrome: 28px top corners, drag handle, dimmed backdrop", () => {
    render(<StudioMenuSheet open onClose={vi.fn()} navItems={NAV_ITEMS} />);
    const sheet = screen.getByTestId("studio-menu-sheet");
    expect(sheet.className).toContain("rounded-t-[28px]");
    expect(screen.getByTestId("studio-menu-sheet-handle")).toBeTruthy();
    expect(screen.getByTestId("studio-menu-sheet-backdrop")).toBeTruthy();
  });

  it("account row: name from the signed-in user, settings gear; OWNER badge only when the owner endpoint confirms", async () => {
    render(<StudioMenuSheet open onClose={vi.fn()} navItems={NAV_ITEMS} />);
    expect(screen.getByText("Larry")).toBeTruthy();
    expect(screen.getByTestId("studio-menu-settings")).toHaveAttribute("href", "/settings");
    // Non-owner answer (403): no badge.
    expect(screen.queryByTestId("studio-menu-owner-badge")).toBeNull();

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ isOwner: true }),
      }),
    );
    render(<StudioMenuSheet open onClose={vi.fn()} navItems={NAV_ITEMS} />);
    await waitFor(() =>
      expect(screen.getAllByTestId("studio-menu-owner-badge").length).toBeGreaterThan(0),
    );
  });

  it("nine uniform tiles with a muted Go to label; purple primary only on the current Chat tile and Open Board", () => {
    render(
      <StudioMenuSheet open onClose={vi.fn()} navItems={NAV_ITEMS} onOpenBoard={vi.fn()} />,
    );
    const sheet = screen.getByTestId("studio-menu-sheet");
    expect(within(sheet).getByText("Go to")).toBeTruthy();
    const tileIds = [
      "chat",
      "studio",
      ...NAV_ITEMS.map((i) => i.label.toLowerCase()),
    ];
    for (const id of tileIds) {
      const tile = within(sheet).getByTestId(`studio-menu-tile-${id}`);
      expect(tile.className).toContain("rounded-2xl");
    }
    const chatTile = within(sheet).getByTestId("studio-menu-tile-chat");
    expect(chatTile.style.backgroundColor).toContain("var(--litt-primary");
    const boardButton = within(sheet).getByTestId("studio-menu-open-board");
    expect(boardButton.style.backgroundColor).toContain("var(--litt-primary");
    // A non-current tile is NOT primary.
    const projects = within(sheet).getByTestId("studio-menu-tile-projects");
    expect(projects.style.backgroundColor).not.toContain("var(--litt-primary");
  });

  it("Jobs is never a tile; the running badge appears on Open Board only while a run is live", () => {
    const { rerender } = render(
      <StudioMenuSheet open onClose={vi.fn()} navItems={NAV_ITEMS} onOpenBoard={vi.fn()} />,
    );
    expect(screen.queryByText("Jobs")).toBeNull();
    expect(screen.queryByTestId("studio-menu-jobs-badge")).toBeNull();
    useExecutionStore.setState({ isRunning: true });
    rerender(
      <StudioMenuSheet open onClose={vi.fn()} navItems={NAV_ITEMS} onOpenBoard={vi.fn()} />,
    );
    expect(screen.getByTestId("studio-menu-jobs-badge")).toBeTruthy();
  });

  it("backdrop tap and Escape close the sheet; Open Board fires and closes", () => {
    const onClose = vi.fn();
    const onOpenBoard = vi.fn();
    render(
      <StudioMenuSheet open onClose={onClose} navItems={NAV_ITEMS} onOpenBoard={onOpenBoard} />,
    );
    fireEvent.click(screen.getByTestId("studio-menu-sheet-backdrop"));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByTestId("studio-menu-open-board"));
    expect(onOpenBoard).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("renders nothing while closed", () => {
    render(<StudioMenuSheet open={false} onClose={vi.fn()} navItems={NAV_ITEMS} />);
    expect(screen.queryByTestId("studio-menu-sheet")).toBeNull();
  });
});
