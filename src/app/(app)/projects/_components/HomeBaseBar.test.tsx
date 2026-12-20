import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";

import HomeBaseBar from "./HomeBaseBar";
import type { ProjectCardData } from "./ProjectCard";
import type { AppShellColors } from "@/components/app-shell/LiTTAppShell";
import { HOST_EXECUTION_UNAVAILABLE_MESSAGE } from "@/lib/projects/runtime-state";

/**
 * V2 home-base bar coverage (Larry's mockup pick, 2026-12-19): the
 * protected home project renders as a slim bar, never as a grid
 * card, and neither the collapsed nor the expanded state carries
 * the unavailable / sandbox wording.
 */
const COLORS: AppShellColors = {
  bgColor: "#FFFFFF",
  textColor: "#0E1510",
  textMuted: "#717573",
  headerColor: "#0C5A26",
  borderColor: "#CFDEC4",
  accentColor: "#177A36",
  boxBg: "#FFFFFF",
};

const HOME_PROJECT: ProjectCardData = {
  id: "proj-home",
  name: "LabsConnected/litlabs-website",
  sourceType: "github",
  githubFullName: "LabsConnected/litlabs-website",
  githubBranch: "main",
  workspaceStatus: "failed",
  runtimeStatus: "idle",
  updatedAt: "2026-12-19T10:00:00.000Z",
  createdAt: "2026-12-01T10:00:00.000Z",
  workspaceError:
    'Workspace prepare failed (503): {"error":"Execution is unavailable on this deployment.","code":"HOST_EXECUTION_DISABLED"}',
};

function renderBar(onOpen = vi.fn()) {
  const utils = render(
    <HomeBaseBar project={HOME_PROJECT} colors={COLORS} onOpen={onOpen} />,
  );
  return { ...utils, onOpen };
}

describe("HomeBaseBar — V2 home-base treatment", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ status: "ok" }),
      })),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("collapsed: slim bar with Home base, litlabs.net, live dot and Open — no sandbox wording", async () => {
    renderBar();
    expect(screen.getByTestId("home-base-bar")).toBeInTheDocument();
    expect(screen.getByText("Home base")).toBeInTheDocument();
    expect(screen.getByText("litlabs.net")).toBeInTheDocument();
    expect(screen.getByTestId("home-base-open")).toBeInTheDocument();
    // Details stay hidden until expanded.
    expect(screen.queryByTestId("home-base-details")).toBeNull();
    expect(screen.queryByText("LabsConnected/litlabs-website")).toBeNull();
    // No unavailable / sandbox text in the collapsed state.
    expect(screen.queryByText("Repo workspace unavailable")).toBeNull();
    expect(
      screen.queryByText(HOST_EXECUTION_UNAVAILABLE_MESSAGE),
    ).toBeNull();
    // The dot reflects the site's real health endpoint.
    await waitFor(() =>
      expect(screen.getByTestId("home-base-health-dot")).toHaveAttribute(
        "data-health",
        "live",
      ),
    );
  });

  it("the dot is not green when the health check fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    renderBar();
    await waitFor(() =>
      expect(screen.getByTestId("home-base-health-dot")).toHaveAttribute(
        "data-health",
        "down",
      ),
    );
  });

  it("expanding reveals the full details and quick actions; collapsing hides them again", () => {
    renderBar();
    fireEvent.click(screen.getByTestId("home-base-toggle"));
    expect(screen.getByTestId("home-base-details")).toBeInTheDocument();
    expect(screen.getByText("LabsConnected/litlabs-website")).toBeInTheDocument();
    expect(screen.getByText(/Branch: main/)).toBeInTheDocument();
    expect(screen.getByText(/Protected/)).toBeInTheDocument();
    expect(screen.getByText(/Updated /)).toBeInTheDocument();
    const openStudio = screen.getByTestId("home-base-open-studio");
    expect(openStudio).toHaveAttribute("href", "/studio?project=proj-home");
    const viewLive = screen.getByTestId("home-base-view-live");
    expect(viewLive).toHaveAttribute("href", "https://www.litlabs.net");
    // Still no unavailable / sandbox wording in the expanded state.
    expect(screen.queryByText("Repo workspace unavailable")).toBeNull();
    expect(
      screen.queryByText(HOST_EXECUTION_UNAVAILABLE_MESSAGE),
    ).toBeNull();

    fireEvent.click(screen.getByTestId("home-base-toggle"));
    expect(screen.queryByTestId("home-base-details")).toBeNull();
  });

  it("Open calls back with the project id", () => {
    const { onOpen } = renderBar();
    fireEvent.click(screen.getByTestId("home-base-open"));
    expect(onOpen).toHaveBeenCalledWith("proj-home");
  });
});
