import { describe, it, expect, beforeEach } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import "@testing-library/jest-dom";
import { AdvancedWorkspaceCard } from "./AdvancedWorkspaceCard";
import { ThemeProvider } from "@/context/ThemeContext";
import {
  BOARD_SETTINGS_STORAGE_KEY,
  useBoardSettingsStore,
} from "@/app/(app)/studio/stores/useBoardSettingsStore";
import { STUDIO_LAYOUT_MODE_LEGACY_KEY } from "@/app/(app)/studio/stores/useStudioLayoutMode";

// The layout choice's Settings home. History: the Board demotion
// (Larry, 2026-11-22) made Regular the default with the Board as an
// opt-in here; Larry's 2026-12-17 ruling flipped the default — the
// hybrid Board is the landing layout for everyone, and this card is
// where Regular is chosen instead. The toggle writes the shared
// persisted layout choice, so a choice made here is the same choice
// the Board Settings menu and the Studio header switch see.

function renderCard() {
  return render(
    <ThemeProvider>
      <AdvancedWorkspaceCard />
    </ThemeProvider>,
  );
}

function workspaceSwitch(): HTMLElement {
  const label = screen.getByText("Use the Board layout").closest("label");
  if (!label) throw new Error("No settings row found for the Board layout toggle");
  return within(label as HTMLElement).getByRole("switch");
}

describe("AdvancedWorkspaceCard — Board layout choice", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useBoardSettingsStore.getState().resetBoardSettings();
  });

  it("shows both layout previews and starts on (the Board is the default)", () => {
    renderCard();
    expect(screen.getByTestId("advanced-workspace-card")).toBeTruthy();
    expect(screen.getByText("Regular — the classic layout")).toBeTruthy();
    expect(screen.getByText("Board — the advanced workspace")).toBeTruthy();
    expect(workspaceSwitch()).toHaveAttribute("aria-checked", "true");
    // Landing in the default writes no explicit choice.
    expect(useBoardSettingsStore.getState().layoutMode).toBeNull();
  });

  it("turning it off persists the Regular choice (and syncs the legacy key)", () => {
    renderCard();
    fireEvent.click(workspaceSwitch());
    expect(workspaceSwitch()).toHaveAttribute("aria-checked", "false");
    expect(useBoardSettingsStore.getState().layoutMode).toBe("classic");
    expect(window.localStorage.getItem(STUDIO_LAYOUT_MODE_LEGACY_KEY)).toBe("classic");
    const persisted = JSON.parse(
      window.localStorage.getItem(BOARD_SETTINGS_STORAGE_KEY) as string,
    );
    expect(persisted.state.layoutMode).toBe("classic");
  });

  it("a saved Regular choice renders off, and turning it on returns to the Board", () => {
    useBoardSettingsStore.getState().setLayoutMode("classic");
    renderCard();
    expect(workspaceSwitch()).toHaveAttribute("aria-checked", "false");
    fireEvent.click(workspaceSwitch());
    expect(workspaceSwitch()).toHaveAttribute("aria-checked", "true");
    expect(useBoardSettingsStore.getState().layoutMode).toBe("board");
    expect(window.localStorage.getItem(STUDIO_LAYOUT_MODE_LEGACY_KEY)).toBeNull();
  });
});
