import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import CommandStudioNav from "./CommandStudioNav";

/**
 * Approved-prototype sidebar port (piece 2). Covers: the collapsed
 * icon set (new chat/search/workspace/settings/wallet — no logo, it
 * lives in the top bar now), the breakpoint fix carried over from the
 * slice-1 rail, and the expanded project list (real GET/DELETE
 * /api/studio-projects, not demo-labeled).
 */
vi.mock("@/context/WalletContext", () => ({
  useWallet: () => ({
    balance: 0,
    balances: { monthly: 0, purchased: 0, beta_promotional: 0, starter: 0 },
    claimed: false,
    isLoading: false,
    isClaiming: false,
    isError: false,
    billingExempt: true,
    displayBalance: "DEV ∞",
    claim: async () => false,
    refresh: async () => {},
  }),
}));

vi.mock("@/hooks/useClerkAuth", () => ({
  useClerkAuth: () => ({ userId: "user_test", getToken: async () => null }),
}));

function mockProjectsFetch(projects: { id: string; name: string }[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).startsWith("/api/studio-projects") && init?.method === "DELETE") {
        return { ok: true, json: async () => ({}) };
      }
      return { ok: true, json: async () => ({ projects }) };
    }),
  );
}

function renderNav(overrides: Partial<React.ComponentProps<typeof CommandStudioNav>> = {}) {
  return render(
    <CommandStudioNav
      active="studio"
      onSelect={vi.fn()}
      onSelectMoreMode={vi.fn()}
      onSelectStage={vi.fn()}
      projectId={null}
      projectName={null}
      onSelectProject={vi.fn()}
      onCreateProject={vi.fn()}
      onDeleteProject={vi.fn()}
      onNewChat={vi.fn()}
      onSummonBoardPanel={vi.fn()}
      {...overrides}
    />,
  );
}

describe("CommandStudioNav — approved-prototype sidebar", () => {
  beforeEach(() => {
    mockProjectsFetch([]);
  });

  it("is hidden below the lg breakpoint (1024px), matching boardNarrow", () => {
    renderNav();
    const nav = screen.getByRole("navigation", { name: "Studio navigation" });
    expect(nav.className).toMatch(/\blg:flex\b/);
    expect(nav.className).not.toMatch(/\bmd:flex\b/);
  });

  it("collapsed state carries no logo — the top bar owns it now", () => {
    renderNav();
    expect(screen.queryByRole("link", { name: "LiTTree LabStudios home" })).toBeNull();
  });

  it("collapsed state shows exactly New Chat, Search, Workspace, Settings, and the wallet link", () => {
    renderNav();
    expect(screen.getByLabelText("New Chat")).toBeTruthy();
    expect(screen.getByLabelText("Search")).toBeTruthy();
    expect(screen.getByLabelText("Workspace")).toBeTruthy();
    expect(screen.getByLabelText("Settings")).toBeTruthy();
    expect(screen.getByLabelText("View wallet")).toBeTruthy();
  });

  it("New Chat fires onNewChat from the collapsed rail", () => {
    const onNewChat = vi.fn();
    renderNav({ onNewChat });
    fireEvent.click(screen.getByLabelText("New Chat"));
    expect(onNewChat).toHaveBeenCalledTimes(1);
  });

  it("clicking Workspace (or Search) expands the sidebar", () => {
    renderNav();
    fireEvent.click(screen.getByLabelText("Workspace"));
    expect(screen.getByTestId("studio-nav-collapse")).toBeTruthy();
    expect(screen.getByText("New Chat")).toBeTruthy();
  });

  it("expanded sidebar lists real projects from the API, not demo-labeled", async () => {
    mockProjectsFetch([{ id: "p1", name: "My Real Project" }]);
    renderNav();
    fireEvent.click(screen.getByLabelText("Workspace"));
    await waitFor(() => expect(screen.getByText("My Real Project")).toBeTruthy());
    expect(screen.queryByText(/demo/i)).toBeNull();
  });

  it("selecting a project calls onSelectProject with its id", async () => {
    mockProjectsFetch([{ id: "p1", name: "My Real Project" }]);
    const onSelectProject = vi.fn();
    renderNav({ onSelectProject });
    fireEvent.click(screen.getByLabelText("Workspace"));
    await waitFor(() => screen.getByTestId("studio-nav-project-p1"));
    fireEvent.click(screen.getByTestId("studio-nav-project-p1"));
    expect(onSelectProject).toHaveBeenCalledWith("p1");
  });

  it("deleting a project confirms, then calls the real DELETE endpoint and onDeleteProject", async () => {
    mockProjectsFetch([{ id: "p1", name: "My Real Project" }]);
    const onDeleteProject = vi.fn();
    renderNav({ onDeleteProject });
    fireEvent.click(screen.getByLabelText("Workspace"));
    await waitFor(() => screen.getByTestId("studio-nav-project-p1"));
    fireEvent.click(screen.getByLabelText("Delete project My Real Project"));
    expect(screen.getByText(/Delete .My Real Project.\?/)).toBeTruthy();
    fireEvent.click(screen.getByText("Delete"));
    await waitFor(() => expect(onDeleteProject).toHaveBeenCalledWith("p1"));
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/studio-projects/p1"),
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("workspace stage buttons (Preview/Images/Files/Code) call onSelectStage", () => {
    const onSelectStage = vi.fn();
    renderNav({ onSelectStage });
    fireEvent.click(screen.getByLabelText("Workspace"));
    fireEvent.click(screen.getByTestId("studio-nav-stage-media"));
    expect(onSelectStage).toHaveBeenCalledWith("media");
  });

  it("More's Browser/Terminal/Deploy call onSummonBoardPanel, not onSelectMoreMode", () => {
    const onSummonBoardPanel = vi.fn();
    const onSelectMoreMode = vi.fn();
    renderNav({ onSummonBoardPanel, onSelectMoreMode });
    fireEvent.click(screen.getByLabelText("Workspace"));
    fireEvent.click(screen.getByTestId("studio-nav-more-terminal"));
    expect(onSummonBoardPanel).toHaveBeenCalledWith("terminal");
    expect(onSelectMoreMode).not.toHaveBeenCalled();
  });

  it("Assets/Agents/Missions in More call onSelect with the real destination", () => {
    const onSelect = vi.fn();
    renderNav({ onSelect });
    fireEvent.click(screen.getByLabelText("Workspace"));
    fireEvent.click(screen.getByTestId("studio-nav-more-agents"));
    expect(onSelect).toHaveBeenCalledWith("agents");
  });

  it("collapsed rail buttons carry each label once (no tooltip copy)", () => {
    renderNav();
    for (const label of ["Search", "Workspace"]) {
      const button = screen.getByLabelText(label);
      expect(button.textContent).toBe(label);
    }
    expect(screen.getByLabelText("New Chat").textContent).toBe("New");
  });

  it("expanded nav with Board tools lists each tool once (no Workspace/More repeats)", () => {
    renderNav({ onSummonTool: vi.fn() });
    fireEvent.click(screen.getByLabelText("Workspace"));
    for (const label of ["Preview", "Images", "Files", "Code", "Browser", "Terminal", "Deploy"]) {
      expect(screen.getAllByText(label)).toHaveLength(1);
    }
    expect(screen.queryByTestId("studio-nav-stage-preview")).toBeNull();
    expect(screen.queryByTestId("studio-nav-more-terminal")).toBeNull();
    // Non-tool destinations stay reachable.
    expect(screen.getByTestId("studio-nav-more-agents")).toBeTruthy();
  });

  it("dedupes a project present in both buckets and disambiguates placeholder duplicates", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          projects: [
            { id: "paws", name: "Paws Up Austin" },
            { id: "np1", name: "New Project", updatedAt: "2026-12-28T12:00:00.000Z" },
            { id: "np2", name: "New Project", updatedAt: "2026-12-29T12:00:00.000Z" },
          ],
          legacyOnly: [{ id: "paws", name: "Paws Up Austin" }],
        }),
      })),
    );
    renderNav();
    fireEvent.click(screen.getByLabelText("Workspace"));
    await waitFor(() => expect(screen.getByTestId("studio-nav-project-paws")).toBeTruthy());
    expect(screen.getAllByTestId("studio-nav-project-paws")).toHaveLength(1);
    expect(screen.getByText(/New Project · Dec 28/)).toBeTruthy();
    expect(screen.getByText(/New Project · Dec 29/)).toBeTruthy();
    expect(screen.getByText(/Projects · 3/)).toBeTruthy();
  });

  it("expanded width uses the shared expanded token, matching the collapse toggle", () => {
    renderNav();
    const nav = screen.getByRole("navigation", { name: "Studio navigation" });
    expect(nav.style.width).toBe("var(--studio-nav-w)");
    fireEvent.click(screen.getByLabelText("Workspace"));
    expect(nav.style.width).toBe("var(--studio-nav-w-expanded)");
  });
});
