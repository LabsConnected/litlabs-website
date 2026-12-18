import { beforeEach, describe, expect, it } from "vitest";
import { renderHook } from "@testing-library/react";
import {
  BOARD_SETTINGS_STORAGE_KEY,
  STUDIO_LAYOUT_PREF_VERSION_PRE_HYBRID,
  useBoardSettingsStore,
} from "./useBoardSettingsStore";
import { resolveStudioLayoutMode, useStudioLayoutMode } from "./useStudioLayoutMode";

// The layout contract since Larry's 2026-12-18 ruling ("this needs
// to be gone since we choose our default now"): the Regular/Board
// choice no longer exists. The hybrid Board is the only Studio
// layout, and every stored preference from the choice era — a
// settings-store "classic" of any era, the legacy escape-hatch key
// `litt:studio:layout-mode` — lands on Board. Stored values are
// ignored, never rewritten or deleted: no crash, no migration, no
// stuck state. (Before the ruling this suite asserted the choice
// machinery: explicit choice wins, escape hatch, version gate,
// flip persistence. Those behaviors are exactly what the ruling
// removes, so the assertions now pin their absence.)

const LEGACY_KEY = "litt:studio:layout-mode";
const store = useBoardSettingsStore;

beforeEach(() => {
  localStorage.clear();
  store.getState().resetBoardSettings();
  // resetBoardSettings persists the defaults (layoutMode: null) — the
  // state every test below starts from.
});

describe("resolveStudioLayoutMode (pure resolution under the 2026-12-18 ruling)", () => {
  it("always resolves the hybrid Board, whatever was stored", () => {
    expect(resolveStudioLayoutMode(null, false)).toBe("board");
    expect(resolveStudioLayoutMode("board", false)).toBe("board");
    // A saved Regular choice no longer lands in Regular.
    expect(resolveStudioLayoutMode("classic", false)).toBe("board");
    // The legacy escape hatch no longer lands in Regular either.
    expect(resolveStudioLayoutMode(null, true)).toBe("board");
    expect(resolveStudioLayoutMode("classic", true)).toBe("board");
  });
});

describe("useStudioLayoutMode", () => {
  it("defaults to the hybrid Board layout with nothing stored anywhere", () => {
    const { result } = renderHook(() => useStudioLayoutMode());
    expect(result.current.layoutMode).toBe("board");
    expect(result.current.layoutModeChosen).toBeNull();
  });

  it("a hybrid-era explicit Regular choice lands on Board — and is left stored, untouched", () => {
    // The strongest stored-Regular case the choice era could
    // produce: an explicit choice written through the store's own
    // writer (hybrid-era stamped) plus the legacy escape-hatch key.
    store.getState().setLayoutMode("classic");
    localStorage.setItem(LEGACY_KEY, "classic");
    const { result } = renderHook(() => useStudioLayoutMode());
    expect(result.current.layoutMode).toBe("board");
    expect(result.current.layoutModeChosen).toBeNull();
    // Non-destructive: the stored value is ignored, not rewritten.
    expect(store.getState().layoutMode).toBe("classic");
    expect(localStorage.getItem(LEGACY_KEY)).toBe("classic");
  });

  it("the legacy escape-hatch key alone lands on Board", () => {
    localStorage.setItem(LEGACY_KEY, "classic");
    const { result } = renderHook(() => useStudioLayoutMode());
    expect(result.current.layoutMode).toBe("board");
    expect(result.current.layoutModeChosen).toBeNull();
  });

  it("a pre-hybrid stored Regular payload still parses and lands on Board", async () => {
    // Larry's PC, 2026-12-17: a settings payload with a "classic"
    // choice and no pref-version field. It must keep parsing (the
    // store's payload compatibility is unchanged) — and it must
    // land on the hybrid Board like everyone else.
    localStorage.setItem(
      BOARD_SETTINGS_STORAGE_KEY,
      JSON.stringify({ state: { layoutMode: "classic" }, version: 1 }),
    );
    await store.persist.rehydrate();
    expect(store.getState().layoutMode).toBe("classic");
    expect(store.getState().layoutModePrefVersion).toBe(
      STUDIO_LAYOUT_PREF_VERSION_PRE_HYBRID,
    );
    const { result } = renderHook(() => useStudioLayoutMode());
    expect(result.current.layoutMode).toBe("board");
    expect(result.current.layoutModeChosen).toBeNull();
  });

  it("a garbage stored value lands on Board without crashing", async () => {
    localStorage.setItem(
      BOARD_SETTINGS_STORAGE_KEY,
      JSON.stringify({ state: { layoutMode: "sideways" }, version: 1 }),
    );
    await store.persist.rehydrate();
    const { result } = renderHook(() => useStudioLayoutMode());
    expect(result.current.layoutMode).toBe("board");
    expect(result.current.layoutModeChosen).toBeNull();
  });
});
