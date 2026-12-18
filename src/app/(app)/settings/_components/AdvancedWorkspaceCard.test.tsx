import { describe, it, expect, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import { AdvancedWorkspaceCard } from "./AdvancedWorkspaceCard";
import { ThemeProvider } from "@/context/ThemeContext";
import { useBoardSettingsStore } from "@/app/(app)/studio/stores/useBoardSettingsStore";

// The layout choice's Settings home — RETIRED by Larry's
// 2026-12-18 ruling ("this needs to be gone since we choose our
// default now"). The card's only job was the Regular/Board choice;
// with the hybrid Board as the only Studio layout, Settings renders
// no such card and the retired component renders nothing. These
// tests pin the absence: no previews, no toggle, no persisted
// choice written by visiting it. (Before the ruling this suite
// asserted the toggle's write path; that behavior is what the
// ruling removes, so the assertions now assert its absence.)

function renderCard() {
  return render(
    <ThemeProvider>
      <AdvancedWorkspaceCard />
    </ThemeProvider>,
  );
}

describe("AdvancedWorkspaceCard — retired layout choice (Larry, 2026-12-18)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useBoardSettingsStore.getState().resetBoardSettings();
  });

  it("renders nothing — no card, no layout previews, no Board toggle", () => {
    const { container } = renderCard();
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("advanced-workspace-card")).toBeNull();
    expect(screen.queryByText("Regular — the classic layout")).toBeNull();
    expect(screen.queryByText("Board — the advanced workspace")).toBeNull();
    expect(screen.queryByText("Use the Board layout")).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("writes no layout choice — the persisted preference stays untouched", () => {
    renderCard();
    expect(useBoardSettingsStore.getState().layoutMode).toBeNull();
    expect(window.localStorage.getItem("litt:studio:layout-mode")).toBeNull();
  });
});
