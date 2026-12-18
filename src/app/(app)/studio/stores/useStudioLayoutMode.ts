"use client";

/**
 * useStudioLayoutMode — the layout choice's brain.
 *
 * History: spec Amendment 8 (Larry 2026-11-17) introduced the
 * crossbreed switch with the board as flagship default. Larry's
 * 2026-11-22 ruling made REGULAR (classic) the default landing
 * layout with the Board as opt-in. Larry's 2026-12-17 ruling
 * supersedes that default again: the HYBRID (chat fixed left, Board
 * right — the board layout) is now the landing layout for everyone,
 * on desktop and phone alike. Regular stays fully available as a
 * choice — the header layout switch, the Settings toggle, the Board
 * Settings menu, and the legacy escape hatch all still land a user
 * in Regular, and an explicit choice always wins over the default.
 *
 * Resolution order for the effective mode:
 *   1. The explicit choice persisted in useBoardSettingsStore
 *      (`layoutMode`), set by the Settings toggle, the header layout
 *      switch, or the Board Settings menu. Once a user makes the
 *      choice, this always wins.
 *   2. The pre-switch escape hatch: localStorage
 *      `litt:studio:layout-mode` === "classic" (PR #988's hidden
 *      pref, read once at mount — the exact read CommandStudio
 *      always did, so an explicit opt-out to Regular survives).
 *   3. "board" — the hybrid, the default (Larry, 2026-12-17).
 *
 * Flipping the choice writes BOTH stores: the settings store (the
 * durable explicit choice) and the legacy key (kept in sync so the
 * two can never disagree for any other reader).
 */

import { useCallback, useState } from "react";
import {
  useBoardSettingsStore,
  type StudioLayoutMode,
} from "./useBoardSettingsStore";

export const STUDIO_LAYOUT_MODE_LEGACY_KEY = "litt:studio:layout-mode";

/** The pre-switch escape-hatch read — true only for an explicit
 *  "classic" value; anything else (missing, "board", garbage) is not
 *  an override. Storage failures read as no override. */
export function readLegacyClassicOverride(): boolean {
  try {
    return window.localStorage.getItem(STUDIO_LAYOUT_MODE_LEGACY_KEY) === "classic";
  } catch {
    return false;
  }
}

/** Pure resolution, exported for tests and hook-free readers. */
export function resolveStudioLayoutMode(
  chosen: StudioLayoutMode | null,
  legacyClassic: boolean,
): StudioLayoutMode {
  if (chosen === "board" || chosen === "classic") return chosen;
  // The legacy escape hatch is an explicit opt-out to Regular —
  // it still wins over the default.
  if (legacyClassic) return "classic";
  // No explicit choice: the hybrid Board layout is the default
  // landing layout for everyone (Larry, 2026-12-17).
  return "board";
}

export interface StudioLayoutModeState {
  /** The effective mode to render. */
  layoutMode: StudioLayoutMode;
  /** The persisted explicit choice (null = the user never made the
   *  choice; the effective mode is the hybrid Board default). */
  layoutModeChosen: StudioLayoutMode | null;
  /** Make the choice: persists it and keeps the legacy key in sync. */
  setLayoutMode: (mode: StudioLayoutMode) => void;
}

export function useStudioLayoutMode(): StudioLayoutModeState {
  const chosen = useBoardSettingsStore((s) => s.layoutMode);
  const setChosen = useBoardSettingsStore((s) => s.setLayoutMode);
  // Read once at mount, exactly like the escape hatch always was —
  // a mid-session external write to the legacy key does not yank the
  // layout out from under the user.
  const [legacyClassic] = useState(readLegacyClassicOverride);

  const setLayoutMode = useCallback(
    (mode: StudioLayoutMode) => {
      setChosen(mode);
      try {
        if (mode === "classic") {
          window.localStorage.setItem(STUDIO_LAYOUT_MODE_LEGACY_KEY, "classic");
        } else {
          window.localStorage.removeItem(STUDIO_LAYOUT_MODE_LEGACY_KEY);
        }
      } catch {
        // Storage unavailable — the settings store still holds the
        // choice for this session and persists when it can.
      }
    },
    [setChosen],
  );

  return {
    layoutMode: resolveStudioLayoutMode(chosen, legacyClassic),
    layoutModeChosen: chosen,
    setLayoutMode,
  };
}
