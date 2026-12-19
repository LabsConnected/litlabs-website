import { describe, expect, it } from "vitest";
import {
  boardDeckOf,
  clampDeckSlotRatio,
  deckAfterPanelHidden,
  deckWithSlotPanel,
  defaultBoardLayout,
  deriveBoardDeck,
} from "./board-layout";
import {
  BOARD_DECK_TOOL_IDS,
  BOARD_PANEL_INVENTORY,
  boardDefinition,
  type BoardPanelId,
  type BoardPanelState,
} from "./board-types";

/**
 * The Deck (Larry, 2026-12-18): pure presentation rules. The strip
 * is exactly seven tools, correctly named; derivation from a saved
 * layout is lossless; a panel never occupies two slots; a hidden
 * panel's slot refills without touching anything else's state.
 */

function panel(id: BoardPanelId, over: Partial<BoardPanelState> = {}): BoardPanelState {
  return {
    id,
    rect: { x: 0, y: 0, width: 400, height: 300 },
    z: 1,
    open: true,
    minimized: false,
    maximized: false,
    restoreRect: null,
    ...over,
  };
}

function panelsOf(list: BoardPanelState[]): Record<BoardPanelId, BoardPanelState> {
  const base = defaultBoardLayout("website").panels;
  const out = { ...base };
  for (const p of list) out[p.id] = p;
  return out;
}

describe("the Deck tool strip (Larry's frozen seven)", () => {
  it("is exactly the seven tools, in the contract order, each once", () => {
    expect(BOARD_DECK_TOOL_IDS).toEqual([
      "preview",
      "media",
      "files",
      "code",
      "browser",
      "terminal",
      "deploy",
    ]);
    expect(new Set(BOARD_DECK_TOOL_IDS).size).toBe(7);
  });

  it("names them by the Board contract: Preview, Images, Files, Code, Browser, Terminal, Deploy", () => {
    expect(BOARD_DECK_TOOL_IDS.map((id) => boardDefinition(id).title)).toEqual([
      "Preview",
      "Images",
      "Files",
      "Code",
      "Browser",
      "Terminal",
      "Deploy",
    ]);
  });

  it("carries the contract renames in the inventory itself", () => {
    const titleOf = (id: BoardPanelId) =>
      BOARD_PANEL_INVENTORY.find((d) => d.id === id)?.title;
    expect(titleOf("preview")).toBe("Preview");
    expect(titleOf("media")).toBe("Images");
    expect(titleOf("terminal")).toBe("Terminal");
    // No window anywhere keeps an old name.
    for (const def of BOARD_PANEL_INVENTORY) {
      expect(def.title).not.toBe("Static View");
      expect(def.title).not.toBe("Media");
      expect(def.title).not.toBe("Terminal / Logs");
    }
  });
});

describe("deriveBoardDeck — a saved layout becomes a Deck without loss", () => {
  it("puts the front-most open windows in the slots and on the phone", () => {
    const panels = panelsOf([
      panel("preview", { z: 2 }),
      panel("files", { z: 5 }),
      panel("media", { z: 8 }),
      panel("code", { z: 3 }),
    ]);
    const deck = deriveBoardDeck(panels);
    expect(deck.slots).toEqual(["media", "files"]);
    expect(deck.mobileActive).toBe("media");
    expect(deck.activeSlot).toBe(0);
    expect(deck.slotRatio).toBe(0.5);
    expect(deck.expandedSlot).toBeNull();
  });

  it("never derives chat, closed or minimized panels onto the screen", () => {
    const panels = panelsOf([
      panel("chat", { z: 99 }),
      panel("preview", { z: 1 }),
      panel("media", { z: 50, minimized: true }),
      panel("files", { z: 40, open: false }),
      panel("code", { z: 3 }),
    ]);
    const deck = deriveBoardDeck(panels);
    expect(deck.slots).toEqual(["code", "preview"]);
    expect(deck.mobileActive).toBe("code");
  });

  it("does not mutate the panels it reads", () => {
    const panels = panelsOf([panel("media", { z: 8 }), panel("files", { z: 5 })]);
    const before = JSON.stringify(panels);
    deriveBoardDeck(panels);
    expect(JSON.stringify(panels)).toBe(before);
  });

  it("an all-closed layout derives honestly empty slots", () => {
    const panels = panelsOf([
      panel("preview", { open: false }),
      panel("files", { open: false }),
      panel("media", { open: false }),
    ]);
    const deck = deriveBoardDeck(panels);
    expect(deck.slots).toEqual([null, null]);
  });

  it("the default layout's own Deck matches its derivation", () => {
    const layout = defaultBoardLayout("website");
    expect(layout.deck).toEqual(deriveBoardDeck(layout.panels));
    expect(boardDeckOf(layout)).toBe(layout.deck);
  });

  it("boardDeckOf derives for a layout object that predates the Deck", () => {
    const layout = defaultBoardLayout("website");
    const legacy = { ...layout, deck: undefined };
    expect(boardDeckOf(legacy).slots).toEqual(["media", "files"]);
  });
});

describe("deckWithSlotPanel — one panel, one slot, ever", () => {
  const deck = {
    slots: ["media", "files"] as [BoardPanelId | null, BoardPanelId | null],
    activeSlot: 0 as const,
    slotRatio: 0.5,
    mobileActive: "media" as BoardPanelId,
    expandedSlot: null,
  };

  it("assigns a new panel to the target slot and activates it", () => {
    const next = deckWithSlotPanel(deck, 1, "code");
    expect(next.slots).toEqual(["media", "code"]);
    expect(next.activeSlot).toBe(1);
  });

  it("swaps when the panel already lives in the other slot — never duplicates", () => {
    const next = deckWithSlotPanel(deck, 0, "files");
    expect(next.slots).toEqual(["files", "media"]);
    expect(new Set(next.slots).size).toBe(2);
  });

  it("assigning the panel already in the slot only activates the slot", () => {
    const next = deckWithSlotPanel({ ...deck, activeSlot: 1 }, 0, "media");
    expect(next.slots).toEqual(["media", "files"]);
    expect(next.activeSlot).toBe(0);
  });
});

describe("deckAfterPanelHidden — slots refill, nothing else moves", () => {
  it("refills a closed panel's slot with the front-most parked panel", () => {
    const panels = panelsOf([
      panel("media", { z: 8, open: false }),
      panel("files", { z: 5 }),
      panel("preview", { z: 2 }),
      panel("code", { z: 3 }),
    ]);
    const deck = {
      slots: ["media", "files"] as [BoardPanelId | null, BoardPanelId | null],
      activeSlot: 0 as const,
      slotRatio: 0.5,
      mobileActive: "media" as BoardPanelId,
      expandedSlot: null,
    };
    const next = deckAfterPanelHidden(deck, panels, "media");
    expect(next.slots).toEqual(["code", "files"]);
    expect(next.mobileActive).toBe("code");
  });

  it("empties honestly when no open panel remains", () => {
    const panels = panelsOf([
      panel("media", { z: 8, open: false }),
      panel("files", { z: 5, open: false }),
      panel("preview", { z: 2, open: false }),
    ]);
    const deck = {
      slots: ["media", "files"] as [BoardPanelId | null, BoardPanelId | null],
      activeSlot: 0 as const,
      slotRatio: 0.5,
      mobileActive: "media" as BoardPanelId,
      expandedSlot: null,
    };
    const next = deckAfterPanelHidden(deck, panels, "media");
    expect(next.slots).toEqual([null, null]);
  });

  it("changes nothing while the panel is still on screen", () => {
    const panels = panelsOf([panel("media", { z: 8 }), panel("files", { z: 5 })]);
    const deck = {
      slots: ["media", "files"] as [BoardPanelId | null, BoardPanelId | null],
      activeSlot: 0 as const,
      slotRatio: 0.5,
      mobileActive: "media" as BoardPanelId,
      expandedSlot: null,
    };
    expect(deckAfterPanelHidden(deck, panels, "code")).toBe(deck);
  });
});

describe("clampDeckSlotRatio", () => {
  it("keeps the divider inside the usable band", () => {
    expect(clampDeckSlotRatio(0.5)).toBe(0.5);
    expect(clampDeckSlotRatio(0)).toBe(0.25);
    expect(clampDeckSlotRatio(1)).toBe(0.75);
    expect(clampDeckSlotRatio(Number.NaN)).toBe(0.5);
  });
});
