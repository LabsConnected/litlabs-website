import { beforeEach, describe, expect, it } from "vitest";
import { boardScopeKey } from "../components/board/board-types";
import {
  migrateBoardLayoutPersistedState,
  useBoardLayoutStore,
} from "./useBoardLayoutStore";

/**
 * The Deck at the store level (Larry, 2026-12-18):
 *
 * - The v6 → v7 migration derives each scope's Deck from the panels
 *   exactly as saved and touches NOTHING else — panels, presets,
 *   viewports and the enabled flags keep their object identity, so
 *   an old saved layout (eight windows open, custom rects, a named
 *   preset) migrates with zero data loss.
 * - The Deck actions surface panels the way the strip and toolbar
 *   promise: one panel in one slot, swaps instead of duplicates,
 *   slots refilling when a window closes.
 */

const USER = "deck-user";
const PROJECT = "deck-project";
const SCOPE = boardScopeKey(USER, PROJECT);
const store = useBoardLayoutStore;

beforeEach(() => {
  store.setState({ scopes: {}, enabledByUser: {} });
  store.getState().ensureScope(USER, PROJECT, "website");
});

const layout = () => store.getState().scopes[SCOPE];
const deck = () => layout().deck!;

describe("v6 → v7 migration: saved layouts migrate without losing data", () => {
  it("derives the Deck and passes panels, presets, viewports and flags through untouched", () => {
    // A v6-shaped scope: EIGHT windows open (the QA walk's pile),
    // custom rects, a named preset, a moved viewport.
    const panels: Record<string, unknown> = {};
    const ids = [
      "preview",
      "code",
      "terminal",
      "files",
      "health",
      "deploy",
      "media",
      "browser",
    ] as const;
    ids.forEach((id, i) => {
      panels[id] = {
        id,
        rect: { x: 40 + i * 17, y: 30 + i * 11, width: 500 + i, height: 320 },
        z: i + 2,
        open: true,
        minimized: false,
        maximized: false,
        restoreRect: null,
      };
    });
    panels.chat = {
      id: "chat",
      rect: { x: 0, y: 0, width: 1, height: 1 },
      z: 1,
      open: true,
      minimized: false,
      maximized: false,
      restoreRect: null,
    };
    const scopeV6 = {
      projectType: "website",
      panels,
      presets: { "My arrangement": { panels: structuredClone(panels) } },
      activePresetName: "My arrangement",
      viewport: { x: 12, y: -8, scale: 0.75 },
      overviewReturnViewport: null,
    };
    const persisted = {
      scopes: { [SCOPE]: scopeV6 },
      enabledByUser: { [USER]: true },
    };

    const migrated = migrateBoardLayoutPersistedState(persisted, 6) as {
      scopes: Record<string, ReturnType<typeof layout>>;
      enabledByUser: Record<string, boolean>;
    };
    const scopeM = migrated.scopes[SCOPE];

    // The Deck is derived from the saved front windows: browser has
    // the highest z (9), then media (8).
    expect(scopeM.deck!.slots).toEqual(["browser", "media"]);
    expect(scopeM.deck!.mobileActive).toBe("browser");
    // NOTHING else moved: same objects, same values.
    expect(scopeM.panels).toBe(scopeV6.panels);
    expect(scopeM.presets).toBe(scopeV6.presets);
    expect(scopeM.viewport).toBe(scopeV6.viewport);
    expect(scopeM.activePresetName).toBe("My arrangement");
    expect(migrated.enabledByUser).toBe(persisted.enabledByUser);
    // Every one of the eight windows is still open with its rect.
    for (const id of ids) {
      expect(scopeM.panels[id].open).toBe(true);
      expect(scopeM.panels[id].rect).toEqual(
        (scopeV6.panels as Record<string, { rect: unknown }>)[id].rect,
      );
    }
  });

  it("a scope that already carries a Deck keeps it verbatim", () => {
    const scopeV7 = {
      ...layout(),
      deck: {
        slots: ["code", null] as [string | null, string | null],
        activeSlot: 1,
        slotRatio: 0.3,
        mobileActive: "code",
        expandedSlot: null,
      },
    };
    const persisted = { scopes: { [SCOPE]: scopeV7 }, enabledByUser: {} };
    const migrated = migrateBoardLayoutPersistedState(persisted, 7) as {
      scopes: Record<string, typeof scopeV7>;
    };
    expect(migrated.scopes[SCOPE]).toBe(scopeV7);
  });
});

describe("Deck actions", () => {
  it("the default layout opens with the front windows in the slots", () => {
    // website defaults: media (z 8) and files (z 5) are the front
    // two of the open panels; preview is parked.
    expect(deck().slots).toEqual(["media", "files"]);
    expect(deck().mobileActive).toBe("media");
  });

  it("summoning a parked panel surfaces it in the active slot and on the phone", () => {
    store.getState().openPanel(SCOPE, "preview");
    expect(deck().slots).toEqual(["preview", "files"]);
    expect(deck().mobileActive).toBe("preview");
    expect(layout().panels.media.open).toBe(true); // parked, not closed
  });

  it("setDeckSlotPanel opens a closed panel straight into the chosen slot", () => {
    store.getState().setDeckSlotPanel(SCOPE, 1, "terminal");
    expect(layout().panels.terminal.open).toBe(true);
    expect(deck().slots).toEqual(["media", "terminal"]);
    expect(deck().activeSlot).toBe(1);
    expect(deck().mobileActive).toBe("terminal");
  });

  it("assigning a panel that sits in the other slot swaps — never duplicates", () => {
    store.getState().setDeckSlotPanel(SCOPE, 0, "files");
    expect(deck().slots).toEqual(["files", "media"]);
  });

  it("closing a slotted panel refills its slot from the parked windows", () => {
    store.getState().closePanel(SCOPE, "media");
    expect(deck().slots).toEqual(["preview", "files"]);
    expect(deck().mobileActive).toBe("preview");
  });

  it("minimizing a slotted panel refills too, and tray restore surfaces it back", () => {
    store.getState().minimizePanel(SCOPE, "files");
    expect(deck().slots).toEqual(["media", "preview"]);
    store.getState().restorePanel(SCOPE, "files");
    expect(deck().slots).toEqual(["files", "preview"]);
    expect(deck().mobileActive).toBe("files");
  });

  it("closing everything empties the slots honestly", () => {
    for (const id of ["preview", "media", "files"] as const) {
      store.getState().closePanel(SCOPE, id);
    }
    expect(deck().slots).toEqual([null, null]);
  });

  it("the divider ratio clamps to the usable band", () => {
    store.getState().setDeckSlotRatio(SCOPE, 0.05);
    expect(deck().slotRatio).toBe(0.25);
    store.getState().setDeckSlotRatio(SCOPE, 0.62);
    expect(deck().slotRatio).toBe(0.62);
    store.getState().setDeckSlotRatio(SCOPE, 2);
    expect(deck().slotRatio).toBe(0.75);
  });

  it("slot expansion toggles and follows the active slot", () => {
    store.getState().toggleDeckSlotExpanded(SCOPE, 1);
    expect(deck().expandedSlot).toBe(1);
    expect(deck().activeSlot).toBe(1);
    store.getState().toggleDeckSlotExpanded(SCOPE, 1);
    expect(deck().expandedSlot).toBeNull();
  });

  it("applying a preset re-derives the Deck from the preset's own front windows", () => {
    store.getState().openPanel(SCOPE, "code");
    store.getState().savePreset(SCOPE, "Coder");
    store.getState().closePanel(SCOPE, "code");
    store.getState().applyPreset(SCOPE, "Coder");
    expect(layout().panels.code.open).toBe(true);
    expect(deck().slots[deck().activeSlot]).toBe("code");
    expect(deck().mobileActive).toBe("code");
  });

  it("chat never enters a slot or the phone's window", () => {
    store.getState().setDeckSlotPanel(SCOPE, 0, "chat");
    expect(deck().slots).toEqual(["media", "files"]);
    store.getState().setDeckMobileActive(SCOPE, "chat");
    expect(deck().mobileActive).toBe("media");
  });
});
