import { beforeEach, describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import {
  BOARD_SETTINGS_STORAGE_KEY,
  STUDIO_LAYOUT_PREF_VERSION_HYBRID,
  STUDIO_LAYOUT_PREF_VERSION_PRE_HYBRID,
  useBoardSettingsStore,
} from "./useBoardSettingsStore";
import {
  STUDIO_LAYOUT_MODE_LEGACY_KEY,
  isHybridEraLayoutPref,
  readLegacyClassicOverride,
  resolveStudioLayoutMode,
  useStudioLayoutMode,
} from "./useStudioLayoutMode";

const store = useBoardSettingsStore;

beforeEach(() => {
  localStorage.clear();
  store.getState().resetBoardSettings();
  // resetBoardSettings persists the defaults (layoutMode: null) — the
  // state every test below starts from.
});

describe("resolveStudioLayoutMode (pure resolution, post-gate inputs)", () => {
  it("an explicit choice always wins over the legacy key", () => {
    expect(resolveStudioLayoutMode("board", true)).toBe("board");
    expect(resolveStudioLayoutMode("classic", false)).toBe("classic");
  });

  it("never chosen + legacy classic → classic (the escape hatch survives)", () => {
    expect(resolveStudioLayoutMode(null, true)).toBe("classic");
  });

  it("never chosen + no legacy override → board, the hybrid is the default (Larry, 2026-12-17)", () => {
    expect(resolveStudioLayoutMode(null, false)).toBe("board");
  });

  it("an explicit Board choice survives as the saved opt-in", () => {
    expect(resolveStudioLayoutMode("board", false)).toBe("board");
  });
});

describe("isHybridEraLayoutPref (the version gate)", () => {
  it("only hybrid-era stamps count; pre-hybrid and unversioned values do not", () => {
    expect(isHybridEraLayoutPref(STUDIO_LAYOUT_PREF_VERSION_HYBRID)).toBe(true);
    expect(isHybridEraLayoutPref(STUDIO_LAYOUT_PREF_VERSION_HYBRID + 1)).toBe(true);
    expect(isHybridEraLayoutPref(STUDIO_LAYOUT_PREF_VERSION_PRE_HYBRID)).toBe(false);
    expect(isHybridEraLayoutPref(0)).toBe(false);
  });
});

describe("readLegacyClassicOverride", () => {
  it("is true only for the exact 'classic' value", () => {
    expect(readLegacyClassicOverride()).toBe(false);
    localStorage.setItem(STUDIO_LAYOUT_MODE_LEGACY_KEY, "classic");
    expect(readLegacyClassicOverride()).toBe(true);
    localStorage.setItem(STUDIO_LAYOUT_MODE_LEGACY_KEY, "board");
    expect(readLegacyClassicOverride()).toBe(false);
  });
});

describe("useStudioLayoutMode", () => {
  it("defaults to the hybrid Board layout with nothing stored anywhere (Larry, 2026-12-17)", () => {
    const { result } = renderHook(() => useStudioLayoutMode());
    expect(result.current.layoutMode).toBe("board");
    expect(result.current.layoutModeChosen).toBeNull();
  });

  it("honors the legacy escape hatch when it was saved in the hybrid era", () => {
    // A hybrid-era stored pref (stamped current) with no explicit
    // settings-store choice: the escape hatch still lands Regular.
    store.setState({ layoutModePrefVersion: STUDIO_LAYOUT_PREF_VERSION_HYBRID });
    localStorage.setItem(STUDIO_LAYOUT_MODE_LEGACY_KEY, "classic");
    const { result } = renderHook(() => useStudioLayoutMode());
    expect(result.current.layoutMode).toBe("classic");
    expect(result.current.layoutModeChosen).toBeNull();
  });

  it("pre-hybrid stored Regular (settings payload + legacy key, no version stamp) lands on Board", async () => {
    // Larry's PC, 2026-12-17: the browser holds a "classic" choice
    // saved when Regular was the default — a settings payload with
    // no pref-version field and the legacy escape-hatch key. Both
    // are pre-hybrid leftovers and must read as never chosen.
    localStorage.setItem(
      BOARD_SETTINGS_STORAGE_KEY,
      JSON.stringify({ state: { layoutMode: "classic" }, version: 1 }),
    );
    await store.persist.rehydrate();
    expect(store.getState().layoutMode).toBe("classic");
    expect(store.getState().layoutModePrefVersion).toBe(
      STUDIO_LAYOUT_PREF_VERSION_PRE_HYBRID,
    );
    localStorage.setItem(STUDIO_LAYOUT_MODE_LEGACY_KEY, "classic");
    const { result } = renderHook(() => useStudioLayoutMode());
    expect(result.current.layoutMode).toBe("board");
    expect(result.current.layoutModeChosen).toBeNull();
    // The gate is non-destructive: the stored value is ignored, not
    // rewritten — only a fresh explicit choice replaces it.
    expect(store.getState().layoutMode).toBe("classic");
  });

  it("a hybrid-era explicit Regular choice stays Regular after a reload", () => {
    const first = renderHook(() => useStudioLayoutMode());
    act(() => first.result.current.setLayoutMode("classic"));
    expect(first.result.current.layoutMode).toBe("classic");
    // The choice is persisted stamped with the hybrid-era version.
    const persisted = JSON.parse(
      localStorage.getItem(BOARD_SETTINGS_STORAGE_KEY) as string,
    );
    expect(persisted.state.layoutMode).toBe("classic");
    expect(persisted.state.layoutModePrefVersion).toBe(
      STUDIO_LAYOUT_PREF_VERSION_HYBRID,
    );
    first.unmount();
    // Reload: a fresh mount reads the same stored choice — and
    // because it is hybrid-era, it still wins.
    const second = renderHook(() => useStudioLayoutMode());
    expect(second.result.current.layoutMode).toBe("classic");
    expect(second.result.current.layoutModeChosen).toBe("classic");
  });

  it("flipping to Regular persists the choice AND syncs the legacy key", () => {
    const { result } = renderHook(() => useStudioLayoutMode());
    act(() => result.current.setLayoutMode("classic"));
    expect(result.current.layoutMode).toBe("classic");
    expect(result.current.layoutModeChosen).toBe("classic");
    expect(store.getState().layoutMode).toBe("classic");
    expect(localStorage.getItem(STUDIO_LAYOUT_MODE_LEGACY_KEY)).toBe("classic");
    const persisted = JSON.parse(
      localStorage.getItem(BOARD_SETTINGS_STORAGE_KEY) as string,
    );
    expect(persisted.state.layoutMode).toBe("classic");
  });

  it("flipping back to Board clears the legacy key and wins over it", () => {
    // Hybrid-era escape hatch (stamped current), so it lands
    // Regular before the flip.
    store.setState({ layoutModePrefVersion: STUDIO_LAYOUT_PREF_VERSION_HYBRID });
    localStorage.setItem(STUDIO_LAYOUT_MODE_LEGACY_KEY, "classic");
    const { result } = renderHook(() => useStudioLayoutMode());
    expect(result.current.layoutMode).toBe("classic");
    act(() => result.current.setLayoutMode("board"));
    expect(result.current.layoutMode).toBe("board");
    expect(localStorage.getItem(STUDIO_LAYOUT_MODE_LEGACY_KEY)).toBeNull();
  });

  it("a choice persisted in a previous session is honored on the next mount", () => {
    store.getState().setLayoutMode("classic");
    const { result } = renderHook(() => useStudioLayoutMode());
    expect(result.current.layoutMode).toBe("classic");
    expect(result.current.layoutModeChosen).toBe("classic");
  });
});
