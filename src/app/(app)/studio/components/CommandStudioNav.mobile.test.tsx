import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import CommandStudioNav, { MobileCommandNav } from "./CommandStudioNav";

vi.mock("@/context/WalletContext", () => ({
  useWallet: () => ({ balance: 0 }),
}));
vi.mock("@/hooks/useClerkAuth", () => ({
  useClerkAuth: () => ({ getToken: vi.fn().mockResolvedValue("t"), userId: "u1" }),
}));

describe("MobileCommandNav shared work surfaces", () => {
  it("exposes Chat, Static View, Files, and More as one controlled dock (Studio Finish Spec, Larry 2026-11-14)", () => {
    const onSelectSurface = vi.fn();
    render(
      <MobileCommandNav
        active="studio"
        onSelect={vi.fn()}
        surface="chat"
        onSelectSurface={onSelectSurface}
      />,
    );

    expect(screen.getByRole("button", { name: "Chat" }).getAttribute("aria-current")).toBe("page");
    for (const label of ["Static View", "Files", "More"]) {
      expect(screen.getByRole("button", { name: label })).toBeTruthy();
    }
    expect(screen.queryByRole("button", { name: "Activity" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Static View" }));
    expect(onSelectSurface).toHaveBeenCalledWith("preview");
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    expect(onSelectSurface).toHaveBeenCalledWith("files");
  });
});

describe("CommandStudioNav mobile left drawer (prototype, 2026-12-29)", () => {
  it("closed drawer renders nothing; open shows scrim, search, recent and Board tools", async () => {
    const onClose = vi.fn();
    const onSummonTool = vi.fn();
    const onSelectConversation = vi.fn();
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ projects: [{ id: "p1", name: "Alpha &mdash; Site" }], legacyOnly: [] }),
    }) as never;
    const props = {
      variant: "drawer" as const,
      onCloseDrawer: onClose,
      active: "studio" as const,
      onSelect: vi.fn(),
      onSelectStage: vi.fn(),
      projectId: "p1",
      projectName: "Alpha",
      onSelectProject: vi.fn(),
      recentConversations: [{ id: "c1", title: "Best Buy hours" }],
      selectedConversationId: "c1",
      onSelectConversation,
      onSummonTool,
    };
    const { rerender } = render(<CommandStudioNav {...props} drawerOpen={false} />);
    expect(screen.queryByTestId("studio-mobile-drawer")).toBeNull();
    rerender(<CommandStudioNav {...props} drawerOpen />);
    expect(screen.getByTestId("studio-mobile-drawer")).toBeTruthy();
    expect(screen.getByTestId("studio-nav-search-input")).toBeTruthy();
    // Recent conversation + all seven Board tool pills.
    fireEvent.click(screen.getByTestId("studio-nav-recent-c1"));
    expect(onSelectConversation).toHaveBeenCalledWith("c1");
    for (const id of ["preview", "media", "files", "code", "browser", "terminal", "deploy"]) {
      expect(screen.getByTestId(`studio-nav-tool-${id}`)).toBeTruthy();
    }
    fireEvent.click(screen.getByTestId("studio-nav-tool-preview"));
    expect(onSummonTool).toHaveBeenCalledWith("preview");
    // Home is in the drawer Site list, points at /, and closes it.
    const home = screen.getByTestId("studio-nav-site-home");
    expect(home.getAttribute("href")).toBe("/");
    expect(home.textContent).toContain("Home");
    fireEvent.click(home);
    expect(onClose).toHaveBeenCalled();
    onClose.mockClear();
    // Scrim tap and Escape both close.
    fireEvent.click(screen.getByTestId("studio-drawer-scrim"));
    expect(onClose).toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose.mock.calls.length).toBeGreaterThan(1);
  });
});
