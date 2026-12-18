"use client";

/**
 * useStudioLayoutMode — the Studio layout's single answer.
 *
 * History: spec Amendment 8 (Larry 2026-11-17) introduced the
 * crossbreed switch; Larry's 2026-11-22 ruling made REGULAR
 * (classic) the default with the Board as opt-in; his 2026-12-17
 * ruling flipped the default again — the HYBRID (chat fixed left,
 * Board right) became the landing layout for everyone, with Regular
 * surviving as an explicit choice (header switch, Settings toggle,
 * Board Settings menu, legacy escape hatch), gated by the versioned
 * preference so pre-hybrid stored choices read as never chosen.
 *
 * Larry's 2026-12-18 ruling supersedes all of that: "this needs to
 * be gone since we choose our default now." The Regular/Board
 * switcher is removed from every surface, and the hybrid Board is
 * THE Studio layout — the only landing, for everyone, on desktop
 * and phone alike. There is no choice left to resolve.
 *
 * Saved preferences are handled gracefully, never destructively.
 * A stored "classic" choice in the settings store (any era,
 * stamped or not) and the legacy escape-hatch key
 * `litt:studio:layout-mode` are simply no longer read: they stay
 * in storage untouched — no crash, no migration, no stuck state —
 * and every landing is the hybrid Board. The persisted fields in
 * useBoardSettingsStore remain so old payloads keep parsing
 * exactly as before; nothing resolves a layout from them anymore.
 */

import type { StudioLayoutMode } from "./useBoardSettingsStore";

/**
 * Pure resolution, exported for tests. Under the 2026-12-18 ruling
 * the answer no longer depends on what was stored: the hybrid
 * Board is the only layout. The parameters are retained (and
 * intentionally unused) so the contract is stated in the same
 * terms the choice era used — any stored choice, any legacy
 * override → "board".
 */
export function resolveStudioLayoutMode(
  _chosen: StudioLayoutMode | null,
  _legacyClassic: boolean,
): StudioLayoutMode {
  return "board";
}

export interface StudioLayoutModeState {
  /** The layout to render — always the hybrid Board (Larry, 2026-12-18). */
  layoutMode: StudioLayoutMode;
  /** The persisted explicit choice that counts — always null now:
   *  there is no choice left to count. */
  layoutModeChosen: StudioLayoutMode | null;
}

export function useStudioLayoutMode(): StudioLayoutModeState {
  return { layoutMode: resolveStudioLayoutMode(null, false), layoutModeChosen: null };
}
