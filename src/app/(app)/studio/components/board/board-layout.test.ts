import { describe, expect, it } from "vitest";
import {
  BOARD_CHAT_TOP_INSET,
  clampPanelsToArea,
  clampRect,
  clampRectInsideArea,
  defaultBoardLayout,
  findOpenPosition,
  fitOnOpenViewport,
  fitUntouchedDesktopPanels,
  overviewViewport,
  panelsBoundingBox,
  readableOpenViewport,
  rectsOverlap,
  seedPanelRect,
  tidyPanels,
  visiblePanels,
} from "./board-layout";
import {
  BOARD_CHAT_UNTOUCHED_DEFAULT_RECT,
  BOARD_MIN_PANEL_HEIGHT,
  BOARD_PANEL_IDS,
  boardDefinition,
  type BoardPanelId,
  type BoardRect,
} from "./board-types";

describe("defaultBoardLayout", () => {
  it("contains the full frozen panel inventory", () => {
    const layout = defaultBoardLayout("website");
    expect(Object.keys(layout.panels).sort()).toEqual([...BOARD_PANEL_IDS].sort());
  });

  it("website default opens two large aligned windows: Preview and Files — Terminal stays closed until requested", () => {
    const layout = defaultBoardLayout("website");
    expect(layout.panels.chat.open).toBe(true);
    expect(layout.panels.preview.open).toBe(true);
    expect(layout.panels.terminal.open).toBe(false);
    expect(layout.panels.files.open).toBe(true);
    expect(layout.panels.media.open).toBe(false);
    expect(layout.panels.code.open).toBe(false);
    expect(layout.panels.health.open).toBe(false);
    expect(layout.panels.deploy.open).toBe(false);
    expect(layout.panels.browser.open).toBe(false);
    expect(layout.panels.world.open).toBe(false);
  });

  it("every default rect fits inside the design space — no panel peeks in from off-canvas (right-edge strip defect)", () => {
    for (const type of ["website", "game"] as const) {
      const layout = defaultBoardLayout(type);
      for (const panel of Object.values(layout.panels)) {
        expect(panel.rect.x).toBeGreaterThanOrEqual(0);
        expect(panel.rect.y).toBeGreaterThanOrEqual(0);
        expect(panel.rect.x + panel.rect.width).toBeLessThanOrEqual(1640);
        expect(panel.rect.y + panel.rect.height).toBeLessThanOrEqual(800);
      }
    }
  });

  it("the Preview default sits lower on the board so its drag handle and close button clear the floating toolbar", () => {
    const layout = defaultBoardLayout("website");
    expect(layout.panels.preview.rect.y).toBeGreaterThanOrEqual(64);
  });

  it("game default opens the World panel and Media (project-type panel sets)", () => {
    const layout = defaultBoardLayout("game");
    expect(layout.panels.world.open).toBe(true);
    expect(layout.panels.media.open).toBe(true);
    expect(layout.panels.preview.open).toBe(true);
  });

  it("starts at the identity viewport with no presets", () => {
    const layout = defaultBoardLayout("website");
    expect(layout.viewport).toEqual({ panX: 0, panY: 0, scale: 1 });
    expect(layout.presets).toEqual({});
    expect(layout.activePresetName).toBeNull();
  });
});

describe("panel inventory (2026-11-16 layout spec)", () => {
  it("retires inspector, plan and canvas; world stays its own panel", () => {
    for (const removed of ["inspector", "plan", "canvas"]) {
      expect(BOARD_PANEL_IDS).not.toContain(removed);
    }
    expect(BOARD_PANEL_IDS).toContain("world");
    const layout = defaultBoardLayout("website");
    expect(layout.panels).not.toHaveProperty("inspector");
    expect(layout.panels).not.toHaveProperty("plan");
    expect(layout.panels).not.toHaveProperty("canvas");
    expect(layout.panels.world).toBeDefined();
  });

  it("code opens in the board's left column, beside the other default windows (Duet 2026-12-17)", () => {
    // UPDATED: this test used to pin the one-box 1120×720 seed at
    // Preview's exact rect — the behavior Duet flagged live (Code
    // opened large and covered Static View and Media). Code now
    // opens at the left column of the design area, tiling beside
    // Preview / Files / Media instead of stacking over them.
    expect(boardDefinition("code").defaultRect).toEqual({
      x: 16,
      y: 72,
      width: 404,
      height: 712,
    });
    expect(defaultBoardLayout("website").panels.code.rect.width).toBe(404);
    expect(defaultBoardLayout("website").panels.code.rect.height).toBe(712);
    // The seed rect overlaps none of the website defaults.
    const code = boardDefinition("code").defaultRect;
    for (const other of ["preview", "files", "media"] as const) {
      const rect = boardDefinition(other).defaultRect;
      const overlaps =
        code.x < rect.x + rect.width &&
        rect.x < code.x + code.width &&
        code.y < rect.y + rect.height &&
        rect.y < code.y + code.height;
      expect(overlaps).toBe(false);
    }
  });

  it("chat's default rect stays the untouched-default signature the v5 migration matches on", () => {
    expect(boardDefinition("chat").defaultRect).toEqual(BOARD_CHAT_UNTOUCHED_DEFAULT_RECT);
    expect(BOARD_CHAT_UNTOUCHED_DEFAULT_RECT).toEqual({ x: 16, y: 16, width: 404, height: 768 });
  });
});

describe("seedPanelRect", () => {
  it("seeds chat centered horizontally at the top of the area, at full default size", () => {
    const rect = seedPanelRect("chat", { width: 1640, height: 800 });
    expect(rect).toEqual({
      x: Math.round((1640 - 404) / 2),
      y: BOARD_CHAT_TOP_INSET,
      width: 404,
      height: 768,
    });
    // Genuinely centered: equal margins on both sides.
    expect(rect.x).toBe(1640 - (rect.x + rect.width));
  });

  it("centers chat within an offset visible region (panned board)", () => {
    const rect = seedPanelRect("chat", { x: 200, y: 50, width: 1200, height: 700 });
    expect(rect.x).toBe(200 + Math.round((1200 - 404) / 2));
    expect(rect.y).toBe(50 + BOARD_CHAT_TOP_INSET);
    expect(rect.width).toBe(404);
    expect(rect.height).toBe(768);
  });

  it("keeps chat at the area's left edge when the area is narrower than the panel", () => {
    const rect = seedPanelRect("chat", { x: 30, y: 0, width: 300, height: 600 });
    expect(rect.x).toBe(30);
    expect(rect.width).toBe(404);
  });

  it("seeds every other panel at its standard default rect verbatim", () => {
    for (const id of BOARD_PANEL_IDS) {
      if (id === "chat") continue;
      expect(seedPanelRect(id, { x: 200, y: 50, width: 1200, height: 700 })).toEqual(
        boardDefinition(id).defaultRect,
      );
    }
  });

  it("does not mutate the inventory defaults", () => {
    seedPanelRect("chat", { width: 1000, height: 800 });
    seedPanelRect("code", { width: 1000, height: 800 });
    expect(boardDefinition("chat").defaultRect).toEqual(BOARD_CHAT_UNTOUCHED_DEFAULT_RECT);
    // 404: Code's left-column seed width (Duet 2026-12-17 — was the
    // one-box 1120 before the cover-everything fix).
    expect(boardDefinition("code").defaultRect.width).toBe(404);
  });
});

describe("clampRect", () => {
  it("enforces minimum panel size and a non-negative y", () => {
    expect(clampRect({ x: 10.4, y: -5, width: 10, height: 10 })).toEqual({
      x: 10,
      y: 0,
      width: 240,
      height: 120,
    });
  });

  it("floorY:false keeps a negative y — the drag commit path (Duet 2026-12-17)", () => {
    // A board panned down has its visible top at a negative board y;
    // the drop clamp bounds dragged rects to that region, so the
    // store's commit clamp must not re-floor them at y=0 (windows
    // stopped ~the pan offset short of the top edge). Minimum sizes
    // still apply.
    expect(clampRect({ x: 10, y: -150, width: 300, height: 200 }, { floorY: false })).toEqual({
      x: 10,
      y: -150,
      width: 300,
      height: 200,
    });
    expect(clampRect({ x: 10, y: -150, width: 10, height: 10 }, { floorY: false })).toEqual({
      x: 10,
      y: -150,
      width: 240,
      height: 120,
    });
  });
});

describe("tidyPanels", () => {
  it("snaps open panels into a clean non-overlapping grid inside the area", () => {
    const layout = defaultBoardLayout("website");
    const tidied = tidyPanels(layout.panels, { width: 1200, height: 800 });
    const visible = visiblePanels({ ...layout, panels: tidied });
    expect(visible.length).toBe(Object.values(layout.panels).filter((p) => p.open).length);
    for (const panel of visible) {
      expect(panel.rect.x).toBeGreaterThanOrEqual(0);
      expect(panel.rect.y).toBeGreaterThanOrEqual(0);
      expect(panel.rect.x + panel.rect.width).toBeLessThanOrEqual(1200);
      expect(panel.rect.y + panel.rect.height).toBeLessThanOrEqual(800);
    }
    // No two tidied panels overlap.
    for (let i = 0; i < visible.length; i++) {
      for (let j = i + 1; j < visible.length; j++) {
        const a = visible[i].rect;
        const b = visible[j].rect;
        const overlap =
          a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
        expect(overlap).toBe(false);
      }
    }
  });

  it("leaves closed and minimized panels untouched and does not mutate input", () => {
    const layout = defaultBoardLayout("website");
    // Code is closed in the website default; Files is open, so mark it
    // minimized to cover the minimized case.
    layout.panels.files = { ...layout.panels.files, minimized: true };
    const codeBefore = layout.panels.code;
    const filesBefore = layout.panels.files;
    const tidied = tidyPanels(layout.panels, { width: 1200, height: 800 });
    expect(tidied.code).toBe(codeBefore);
    expect(tidied.files).toBe(filesBefore);
    expect(layout.panels.preview.rect).toEqual({ x: 436, y: 72, width: 620, height: 712 });
  });

  it("un-maximizes a maximized panel into its grid cell", () => {
    const layout = defaultBoardLayout("website");
    layout.panels.preview = {
      ...layout.panels.preview,
      maximized: true,
      restoreRect: { x: 1, y: 1, width: 300, height: 200 },
      rect: { x: 0, y: 0, width: 1200, height: 800 },
    };
    const tidied = tidyPanels(layout.panels, { width: 1200, height: 800 });
    expect(tidied.preview.maximized).toBe(false);
    expect(tidied.preview.restoreRect).toBeNull();
    expect(tidied.preview.rect.width).toBeLessThan(1200);
  });
});

describe("clampPanelsToArea", () => {
  it("pulls a stranded panel back within reach of a shrunken area", () => {
    const layout = defaultBoardLayout("website");
    layout.panels.files = {
      ...layout.panels.files,
      rect: { x: 1500, y: 700, width: 436, height: 296 },
    };
    const clamped = clampPanelsToArea(layout.panels, { width: 900, height: 600 });
    expect(clamped.files.rect.x).toBeLessThanOrEqual(900 - 160);
    expect(clamped.files.rect.y).toBeLessThanOrEqual(600 - 48);
    expect(clamped.files.rect.x).toBeGreaterThanOrEqual(0);
    expect(clamped.files.rect.y).toBeGreaterThanOrEqual(0);
  });

  it("shrinks a panel larger than the area down to the area", () => {
    const layout = defaultBoardLayout("website");
    const clamped = clampPanelsToArea(layout.panels, { width: 500, height: 400 });
    expect(clamped.preview.rect.width).toBeLessThanOrEqual(500);
    expect(clamped.preview.rect.height).toBeLessThanOrEqual(400);
  });

  it("leaves a reachable panel exactly where it is", () => {
    const layout = defaultBoardLayout("website");
    const clamped = clampPanelsToArea(layout.panels, { width: 1640, height: 800 });
    expect(clamped.preview.rect).toEqual(layout.panels.preview.rect);
    expect(clamped.chat.rect).toEqual(layout.panels.chat.rect);
  });

  it("never piles open panels onto one identical rect when the area shrinks under them (walk fix, 2026-12-18)", () => {
    // Every default panel is larger than this transient area, so the
    // bare full-fit clamp mapped them all to (0,0,320,240) — and the
    // store persisted the pile. After the fix the open panels keep
    // distinct header positions.
    const layout = defaultBoardLayout("website");
    const clamped = clampPanelsToArea(layout.panels, { width: 320, height: 240 });
    const openRects = Object.values(clamped)
      .filter((p) => p.open && !p.minimized)
      .map((p) => p.rect);
    expect(openRects.length).toBeGreaterThan(2);
    const keys = openRects.map((r) => `${r.x},${r.y},${r.width},${r.height}`);
    expect(new Set(keys).size).toBe(keys.length);
    const origins = openRects.map((r) => `${r.x},${r.y}`);
    expect(new Set(origins).size).toBe(origins.length);
  });

  it("de-stacks panels that shared one rect before the clamp", () => {
    const layout = defaultBoardLayout("website");
    const shared = { x: 436, y: 72, width: 700, height: 532 };
    for (const id of ["preview", "browser", "code"] as const) {
      layout.panels[id] = { ...layout.panels[id], open: true, minimized: false, rect: { ...shared } };
    }
    const clamped = clampPanelsToArea(layout.panels, { width: 1640, height: 800 });
    const rects = ["preview", "browser", "code"].map((id) => clamped[id as keyof typeof clamped].rect);
    const keys = rects.map((r) => `${r.x},${r.y},${r.width},${r.height}`);
    expect(new Set(keys).size).toBe(3);
  });
});

describe("clampRectInsideArea (drop clamp)", () => {
  const area = { width: 1200, height: 800 };

  it("pulls a panel dropped off the right edge fully back inside — close button included", () => {
    const clamped = clampRectInsideArea({ x: 1100, y: 100, width: 436, height: 296 }, area);
    expect(clamped.x + clamped.width).toBeLessThanOrEqual(1200);
    expect(clamped.x).toBe(1200 - 436);
    expect(clamped.y).toBe(100);
  });

  it("pulls a panel dropped off the bottom edge fully back inside", () => {
    const clamped = clampRectInsideArea({ x: 100, y: 750, width: 436, height: 296 }, area);
    expect(clamped.y + clamped.height).toBeLessThanOrEqual(800);
    expect(clamped.y).toBe(800 - 296);
  });

  it("pulls a panel dropped off the left or top edge back to the origin", () => {
    const clamped = clampRectInsideArea({ x: -300, y: -40, width: 436, height: 296 }, area);
    expect(clamped.x).toBe(0);
    expect(clamped.y).toBe(0);
  });

  it("shrinks a panel larger than the area to the area and pins it to the origin", () => {
    const clamped = clampRectInsideArea({ x: 50, y: 50, width: 1600, height: 1000 }, area);
    expect(clamped).toEqual({ x: 0, y: 0, width: 1200, height: 800 });
  });

  it("clamps inside an offset visible region (panned board)", () => {
    const region = { x: 200, y: 50, width: 1000, height: 700 };
    const clamped = clampRectInsideArea({ x: 1150, y: 700, width: 436, height: 296 }, region);
    expect(clamped.x).toBeGreaterThanOrEqual(200);
    expect(clamped.y).toBeGreaterThanOrEqual(50);
    expect(clamped.x + clamped.width).toBeLessThanOrEqual(1200);
    expect(clamped.y + clamped.height).toBeLessThanOrEqual(750);
  });

  it("a drag past the top of a panned board lands flush on the visible top edge", () => {
    // The board is panned down (a Fit camera at 48% does this): the
    // visible top sits at board y=-190, which renders at the board
    // container's top edge. A window dragged past it must land
    // EXACTLY there — title bar on the board's top edge, nothing
    // held back at y=0 (the pre-#1303 floor Larry filmed on
    // 2026-12-18, and the reach the drop clamp has to preserve).
    const region = { x: -120, y: -190, width: 1500, height: 900 };
    const clamped = clampRectInsideArea({ x: 100, y: -900, width: 436, height: 296 }, region);
    expect(clamped.y).toBe(-190);
    expect(clamped.x).toBe(100);
  });

  it("leaves a rect already fully inside exactly where it is", () => {
    const rect = { x: 436, y: 72, width: 700, height: 532 };
    expect(clampRectInsideArea(rect, { width: 1640, height: 800 })).toEqual(rect);
  });
});

describe("findOpenPosition (placement search)", () => {
  const area = { width: 1640, height: 800 };

  it("returns the desired rect when nothing occupies it", () => {
    const desired = { x: 436, y: 72, width: 700, height: 532 };
    expect(findOpenPosition(desired, [], area)).toEqual(desired);
  });

  it("does not stack a panel exactly on an occupied one (shared default rect)", () => {
    const preview = { x: 436, y: 72, width: 700, height: 532 };
    const placed = findOpenPosition({ ...preview }, [preview], area);
    expect(placed.x === preview.x && placed.y === preview.y).toBe(false);
    // Wherever it lands, it lands fully inside the area — header and
    // close button reachable.
    expect(placed.x).toBeGreaterThanOrEqual(0);
    expect(placed.y).toBeGreaterThanOrEqual(0);
    expect(placed.x + placed.width).toBeLessThanOrEqual(area.width);
    expect(placed.y + placed.height).toBeLessThanOrEqual(area.height);
  });

  it("finds a fully free spot when the area has room", () => {
    const occupied = [{ x: 0, y: 0, width: 400, height: 800 }];
    const placed = findOpenPosition({ x: 0, y: 0, width: 300, height: 200 }, occupied, area);
    expect(rectsOverlap(placed, occupied[0])).toBe(false);
  });

  it("no free slot: Terminal summoned over the two tall defaults stays at its desired spot, never teleports to (0,0) outside the framed view", () => {
    const layout = defaultBoardLayout("website");
    const occupied = [layout.panels.preview.rect, layout.panels.files.rect];
    const terminal = boardDefinition("terminal").defaultRect;
    expect(findOpenPosition({ ...terminal }, occupied, area)).toEqual(terminal);
  });

  it("the game default no longer opens World stacked exactly on Preview", () => {
    const layout = defaultBoardLayout("game");
    const world = layout.panels.world.rect;
    const preview = layout.panels.preview.rect;
    expect(layout.panels.world.open).toBe(true);
    expect(world.x === preview.x && world.y === preview.y).toBe(false);
    expect(world.x + world.width).toBeLessThanOrEqual(1640);
    expect(world.y + world.height).toBeLessThanOrEqual(800);
  });
});

describe("clampPanelsToArea — full-fit rescue", () => {
  it("a panel half-buried off the right/bottom comes back fully inside, controls included", () => {
    const layout = defaultBoardLayout("website");
    layout.panels.browser = {
      ...layout.panels.browser,
      open: true,
      rect: { x: 1500, y: 700, width: 860, height: 560 },
    };
    const clamped = clampPanelsToArea(layout.panels, { width: 1280, height: 720 });
    expect(clamped.browser.rect.x + clamped.browser.rect.width).toBeLessThanOrEqual(1280);
    expect(clamped.browser.rect.y + clamped.browser.rect.height).toBeLessThanOrEqual(720);
    expect(clamped.browser.rect.x).toBeGreaterThanOrEqual(0);
    expect(clamped.browser.rect.y).toBeGreaterThanOrEqual(0);
  });
});

describe("clampPanelsToArea — visible-region rescue (panned board)", () => {
  // The board is panned: the visible region's top-left is NOT the
  // board origin. A window the user dragged flush to the top edge
  // sits at the region's negative y — the shrink rescue must leave
  // it exactly there, not snap it back to y=0 by the pan offset
  // (the drag-to-top gap, Larry 2026-12-18, surviving #1303 through
  // the rescue path while the drop clamp itself was region-aware).
  const region = { x: -120, y: -190, width: 1500, height: 900 };

  it("leaves a panel dragged flush to the visible top edge exactly where it is", () => {
    const layout = defaultBoardLayout("website");
    layout.panels.preview = {
      ...layout.panels.preview,
      open: true,
      rect: { x: 40, y: -190, width: 700, height: 532 },
    };
    const clamped = clampPanelsToArea(layout.panels, region);
    expect(clamped.preview.rect).toEqual({ x: 40, y: -190, width: 700, height: 532 });
  });

  it("rescues a panel stranded above the visible region to the region's top, not to y=0", () => {
    const layout = defaultBoardLayout("website");
    layout.panels.files = {
      ...layout.panels.files,
      open: true,
      rect: { x: 40, y: -700, width: 436, height: 296 },
    };
    const clamped = clampPanelsToArea(layout.panels, region);
    expect(clamped.files.rect.y).toBe(-190);
  });

  it("rescues a panel stranded left of the visible region to the region's left edge", () => {
    const layout = defaultBoardLayout("website");
    layout.panels.files = {
      ...layout.panels.files,
      open: true,
      rect: { x: -900, y: 100, width: 436, height: 296 },
    };
    const clamped = clampPanelsToArea(layout.panels, region);
    expect(clamped.files.rect.x).toBe(-120);
    expect(clamped.files.rect.y).toBe(100);
  });
});

describe("overviewViewport", () => {
  it("zooms out (never in past 1) to frame every open panel", () => {
    const layout = defaultBoardLayout("website");
    const overview = overviewViewport(layout.panels, { width: 800, height: 600 });
    expect(overview.scale).toBeLessThan(1);
    expect(overview.scale).toBeGreaterThanOrEqual(0.1);
    // The whole bounding box lands inside the container.
    const bbox = panelsBoundingBox(layout.panels)!;
    const left = bbox.x * overview.scale + overview.panX;
    const top = bbox.y * overview.scale + overview.panY;
    const right = (bbox.x + bbox.width) * overview.scale + overview.panX;
    const bottom = (bbox.y + bbox.height) * overview.scale + overview.panY;
    expect(left).toBeGreaterThanOrEqual(0);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(right).toBeLessThanOrEqual(800 + 1);
    expect(bottom).toBeLessThanOrEqual(600 + 1);
  });

  it("returns the identity viewport when no panel is open", () => {
    const layout = defaultBoardLayout("website");
    for (const panel of Object.values(layout.panels)) panel.open = false;
    expect(overviewViewport(layout.panels, { width: 800, height: 600 })).toEqual({
      panX: 0,
      panY: 0,
      scale: 1,
    });
  });
});

describe("fitOnOpenViewport", () => {
  it("returns null when every open panel already fits at the stored camera", () => {
    const layout = defaultBoardLayout("website");
    // A container comfortably larger than the default arrangement.
    const fit = fitOnOpenViewport(
      layout.panels,
      { panX: 0, panY: 0, scale: 1 },
      { width: 3840, height: 2160 },
    );
    expect(fit).toBeNull();
  });

  it("frames everything when the arrangement overflows the container at 100%", () => {
    const layout = defaultBoardLayout("website");
    const container = { width: 800, height: 600 };
    const fit = fitOnOpenViewport(layout.panels, { panX: 0, panY: 0, scale: 1 }, container);
    expect(fit).not.toBeNull();
    // Same framing the zoom control's Fit entry computes.
    expect(fit).toEqual(overviewViewport(layout.panels, container));
    expect(fit!.scale).toBeLessThan(1);
    // The whole bounding box lands inside the container.
    const bbox = panelsBoundingBox(layout.panels)!;
    expect(bbox.x * fit!.scale + fit!.panX).toBeGreaterThanOrEqual(0);
    expect(bbox.y * fit!.scale + fit!.panY).toBeGreaterThanOrEqual(0);
    expect((bbox.x + bbox.width) * fit!.scale + fit!.panX).toBeLessThanOrEqual(container.width + 1);
    expect((bbox.y + bbox.height) * fit!.scale + fit!.panY).toBeLessThanOrEqual(container.height + 1);
  });

  it("rescues a stored camera that was panned away from the panels", () => {
    const layout = defaultBoardLayout("website");
    const container = { width: 1920, height: 999 };
    // Panels would fit at this scale, but the stored pan leaves them
    // off the left edge — overflow, so fit applies.
    const fit = fitOnOpenViewport(layout.panels, { panX: -4000, panY: 0, scale: 1 }, container);
    expect(fit).toEqual(overviewViewport(layout.panels, container));
  });

  it("returns null for an unmeasured container and when no panel is open", () => {
    const layout = defaultBoardLayout("website");
    expect(
      fitOnOpenViewport(layout.panels, { panX: 0, panY: 0, scale: 1 }, { width: 0, height: 0 }),
    ).toBeNull();
    for (const panel of Object.values(layout.panels)) panel.open = false;
    expect(
      fitOnOpenViewport(layout.panels, { panX: 0, panY: 0, scale: 1 }, { width: 800, height: 600 }),
    ).toBeNull();
  });

  it("never rewrites a panel rect — the decision is camera-only", () => {
    const layout = defaultBoardLayout("website");
    const before = JSON.stringify(layout.panels);
    fitOnOpenViewport(layout.panels, { panX: 0, panY: 0, scale: 1 }, { width: 800, height: 600 });
    expect(JSON.stringify(layout.panels)).toBe(before);
  });
});

describe("readableOpenViewport (Duet 2026-12-17: readable zoom, windows in view)", () => {
  // StudioBoard passes the panels with chat marked closed — in the
  // hybrid the chat is the fixed column beside the board, never a
  // board window, so its rect must not drag the opening camera.
  function framablePanels() {
    const layout = defaultBoardLayout("website");
    return { ...layout.panels, chat: { ...layout.panels.chat, open: false } };
  }
  const DESKTOP = { width: 1920, height: 999 };

  it("reopens a saved fit camera (the 62% open) at 100% when 100% shows everything", () => {
    const panels = framablePanels();
    // Everything is technically "in view" at the stored 62% — the
    // old fit rule kept it, and the board opened tiny.
    const next = readableOpenViewport(panels, { panX: 0, panY: 0, scale: 0.62 }, DESKTOP);
    expect(next).toEqual({ panX: -70, panY: 72, scale: 1 });
    const bbox = panelsBoundingBox(panels)!;
    expect(bbox.x * next!.scale + next!.panX).toBeGreaterThanOrEqual(0);
    expect(bbox.y * next!.scale + next!.panY).toBeGreaterThanOrEqual(0);
    expect((bbox.x + bbox.width) * next!.scale + next!.panX).toBeLessThanOrEqual(DESKTOP.width);
    expect((bbox.y + bbox.height) * next!.scale + next!.panY).toBeLessThanOrEqual(DESKTOP.height);
  });

  it("rescues a stored 100% camera panned away from the panels (D6)", () => {
    const panels = framablePanels();
    const next = readableOpenViewport(panels, { panX: -4000, panY: 0, scale: 1 }, DESKTOP);
    expect(next).toEqual({ panX: -70, panY: 72, scale: 1 });
  });

  it("keeps a stored camera that already shows everything at 100%", () => {
    expect(
      readableOpenViewport(framablePanels(), { panX: 0, panY: 0, scale: 1 }, DESKTOP),
    ).toBeNull();
  });

  it("keeps a deliberate zoom-in that frames the panels", () => {
    expect(
      readableOpenViewport(
        framablePanels(),
        { panX: 10, panY: 10, scale: 1.5 },
        { width: 3840, height: 2160 },
      ),
    ).toBeNull();
  });

  it("keeps a saved Fit camera when the arrangement cannot fit at 100%", () => {
    const layout = defaultBoardLayout("website");
    const container = { width: 800, height: 600 };
    const savedFit = overviewViewport(layout.panels, container);
    expect(savedFit.scale).toBeLessThan(1);
    expect(readableOpenViewport(layout.panels, savedFit, container)).toBeNull();
  });

  it("falls back to Fit framing when a too-big arrangement is out of view", () => {
    const layout = defaultBoardLayout("website");
    const container = { width: 800, height: 600 };
    expect(
      readableOpenViewport(layout.panels, { panX: 0, panY: 0, scale: 1 }, container),
    ).toEqual(overviewViewport(layout.panels, container));
  });

  it("returns null for an unmeasured container and when no panel is open", () => {
    const panels = framablePanels();
    expect(readableOpenViewport(panels, { panX: 0, panY: 0, scale: 1 }, { width: 0, height: 0 })).toBeNull();
    for (const panel of Object.values(panels)) panel.open = false;
    expect(readableOpenViewport(panels, { panX: 0, panY: 0, scale: 1 }, DESKTOP)).toBeNull();
  });

  it("never rewrites a panel rect — the decision is camera-only", () => {
    const panels = framablePanels();
    const before = JSON.stringify(panels);
    readableOpenViewport(panels, { panX: 0, panY: 0, scale: 0.28 }, DESKTOP);
    expect(JSON.stringify(panels)).toBe(before);
  });
});

describe("fitUntouchedDesktopPanels (desktop acceptance 2026-12-25)", () => {
  // Board region = screen minus chat column (420 default) minus header (~104).
  const cases = [
    { name: "1366x768 @100%", area: { width: 946, height: 664 } },
    { name: "1366x768 @110%", area: { width: Math.round(946 / 1.1), height: Math.round(664 / 1.1) } },
    { name: "1920x1080 @100%", area: { width: 1500, height: 976 } },
    { name: "1920x1080 @110%", area: { width: Math.round(1500 / 1.1), height: Math.round(976 / 1.1) } },
  ];
  for (const { name, area } of cases) {
    it(`tiles Preview + Files to fill the Board at ${name}`, () => {
      const layout = defaultBoardLayout("website");
      const patches = fitUntouchedDesktopPanels(layout.panels, area);
      const preview = patches.preview!;
      const files = patches.files!;
      expect(preview.x).toBe(8);
      expect(preview.y).toBe(48);
      expect(files.x).toBe(preview.x + preview.width + 8);
      // Right and bottom edges land 8px from the Board edge: no waste.
      expect(files.x + files.width).toBe(area.width - 8);
      expect(preview.y + preview.height).toBe(area.height - 8);
      expect(files.height).toBe(preview.height);
      expect(preview.width).toBeGreaterThan(files.width);
    });
  }

  it("PR #1375: fresh 1100px viewport Board (~498px) tiles instead of opening zoomed out", () => {
    // 1100 screen - 56 nav - 420 chat - 8 divider - ~118 labeled rail.
    const area = { width: 498, height: 664 };
    const layout = defaultBoardLayout("website");
    const patches = fitUntouchedDesktopPanels(layout.panels, area);
    expect(patches.preview).toBeDefined();
    expect(patches.files).toBeDefined();
    for (const rect of [patches.preview!, patches.files!]) {
      expect(rect.x).toBeGreaterThanOrEqual(0);
      expect(rect.y).toBeGreaterThanOrEqual(0);
      expect(rect.x + rect.width).toBeLessThanOrEqual(area.width);
      expect(rect.y + rect.height).toBeLessThanOrEqual(area.height);
    }
    expect(rectsOverlap(patches.preview!, patches.files!)).toBe(false);
    // After tiling, the opening camera stays at 100% — no zoom-out.
    layout.panels.preview.rect = patches.preview!;
    layout.panels.files.rect = patches.files!;
    layout.panels.chat.open = false;
    const opening = readableOpenViewport(layout.panels, { panX: 0, panY: 0, scale: 1 }, area);
    expect(opening === null || opening.scale === 1).toBe(true);
  });

  it("PR #1375: stacked game triple respects the panel height floor at short height", () => {
    // Narrow Board stacks Preview + World + Media. The store clamps
    // every committed rect to BOARD_MIN_PANEL_HEIGHT, so a tile
    // shorter than the floor grows on commit and overlaps its
    // neighbour (short-height claim). Shares must floor at the
    // minimum instead: Preview gives up share first.
    for (const area of [
      { width: 498, height: 500 },
      { width: 498, height: 400 },
    ]) {
      const layout = defaultBoardLayout("game");
      const patches = fitUntouchedDesktopPanels(layout.panels, area);
      const rects = [patches.preview!, patches.world!, patches.media!];
      for (const rect of rects) {
        expect(rect).toBeDefined();
        expect(rect.height).toBeGreaterThanOrEqual(BOARD_MIN_PANEL_HEIGHT);
        // The committed (clamped) rect is the tile itself — no growth.
        expect(clampRect(rect).height).toBe(rect.height);
      }
      expect(rectsOverlap(rects[0], rects[1])).toBe(false);
      expect(rectsOverlap(rects[1], rects[2])).toBe(false);
      expect(rectsOverlap(rects[0], rects[2])).toBe(false);
    }
    // At 500px tall the floored stack still fits inside the Board.
    const layout = defaultBoardLayout("game");
    const patches = fitUntouchedDesktopPanels(layout.panels, { width: 498, height: 500 });
    expect(patches.media!.y + patches.media!.height).toBeLessThanOrEqual(500 - 8);
  });

  it("PR #1375: stacked website pair respects the panel height floor at short height", () => {
    const area = { width: 498, height: 400 };
    const layout = defaultBoardLayout("website");
    const patches = fitUntouchedDesktopPanels(layout.panels, area);
    for (const rect of [patches.preview!, patches.files!]) {
      expect(rect.height).toBeGreaterThanOrEqual(BOARD_MIN_PANEL_HEIGHT);
      expect(clampRect(rect).height).toBe(rect.height);
      expect(rect.y + rect.height).toBeLessThanOrEqual(area.height - 8);
    }
    expect(rectsOverlap(patches.preview!, patches.files!)).toBe(false);
  });

  it("never touches a panel the user moved or resized", () => {
    const layout = defaultBoardLayout("website");
    layout.panels.preview.rect = { x: 100, y: 100, width: 500, height: 500 };
    const patches = fitUntouchedDesktopPanels(layout.panels, { width: 1500, height: 976 });
    // The user-moved Preview is never touched; untouched seeded
    // Files (1072+552 past a 1500 Board) is rescued fully inside
    // so its header controls are reachable (PR #1373 matrix).
    expect(patches.preview).toBeUndefined();
    expect(patches.files!.x + patches.files!.width).toBeLessThanOrEqual(1500);
  });

  it("refits its own fitted rects on resize, then stops once user-edited", () => {
    const layout = defaultBoardLayout("website");
    const first = fitUntouchedDesktopPanels(layout.panels, { width: 1500, height: 976 });
    layout.panels.preview.rect = first.preview!;
    layout.panels.files.rect = first.files!;
    const second = fitUntouchedDesktopPanels(layout.panels, { width: 946, height: 664 }, first);
    expect(second.files!.x + second.files!.width).toBe(946 - 8);
    layout.panels.preview.rect = { ...second.preview!, width: second.preview!.width - 40 };
    expect(
      fitUntouchedDesktopPanels(layout.panels, { width: 1500, height: 976 }, second),
    ).toEqual({});
  });

  it("PR #1373 P1: clamp-shifted Files is never overlapped by Preview on chat widen", () => {
    const layout = defaultBoardLayout("website");
    const first = fitUntouchedDesktopPanels(layout.panels, { width: 946, height: 664 });
    layout.panels.preview.rect = first.preview!;
    layout.panels.files.rect = first.files!;
    // Widening chat 16px shrinks the Board; ResizeObserver clamp runs first.
    const clamped = clampPanelsToArea(layout.panels, { width: 930, height: 664 });
    expect(clamped.files.rect.x).toBe(first.files!.x - 8);
    const patches = fitUntouchedDesktopPanels(clamped, { width: 930, height: 664 }, first);
    const preview = patches.preview ?? clamped.preview.rect;
    expect(rectsOverlap(preview, clamped.files.rect)).toBe(false);
    expect(preview.x + preview.width).toBeLessThanOrEqual(patches.files!.x - 8);
    // Clamp-shifted fitted Files stays fit-owned and retiles to
    // the shrunk Board instead of blocking the column.
    expect(patches.files!.x + patches.files!.width).toBe(930 - 8);
  });

  it("PR #1373 P1: user-moved open Files constrains Preview instead of being covered", () => {
    const layout = defaultBoardLayout("website");
    layout.panels.files.rect = { x: 700, y: 48, width: 400, height: 600 };
    const patches = fitUntouchedDesktopPanels(layout.panels, { width: 1200, height: 800 });
    expect(patches.preview).toBeDefined();
    expect(rectsOverlap(patches.preview!, layout.panels.files.rect)).toBe(false);
  });

  it("PR #1373: fresh game board shares width with World (seeded rect is untouched)", () => {
    const layout = defaultBoardLayout("game");
    // World seeds away from its inventory rect (same spot as Preview).
    expect(layout.panels.world.open).toBe(true);
    const patches = fitUntouchedDesktopPanels(layout.panels, { width: 1500, height: 976 });
    expect(patches.world).toBeDefined();
    expect(patches.preview!.width).toBeLessThan(1500 - 16);
    expect(patches.world!.x).toBe(patches.preview!.x + patches.preview!.width + 8);
    expect(patches.world!.x + patches.world!.width).toBe(1500 - 8);
    // Media (third seeded game window) tiles under World, not buried.
    expect(patches.media).toBeDefined();
    expect(patches.media!.y).toBe(patches.world!.y + patches.world!.height + 8);
    expect(rectsOverlap(patches.world!, patches.media!)).toBe(false);
  });

  it("preview alone fills the width when Files is closed", () => {
    const layout = defaultBoardLayout("website");
    layout.panels.files.open = false;
    const patches = fitUntouchedDesktopPanels(layout.panels, { width: 1500, height: 976 });
    expect(patches.preview!.width).toBe(1500 - 16);
    expect(patches.files).toBeUndefined();
  });

  // Reopened-from-tile sequence (PR #1373 reopened Media claim):
  // openPanel keeps a closed panel's position but restores its
  // inventory size, so a panel closed at its fitted tile reopens at
  // the tile origin with the inventory size — past the Board edges
  // when the tile sits in the secondary column.
  const applyPatches = (
    layout: ReturnType<typeof defaultBoardLayout>,
    patches: Partial<Record<BoardPanelId, BoardRect>>,
  ) => {
    for (const [id, rect] of Object.entries(patches) as Array<[BoardPanelId, BoardRect]>) {
      layout.panels[id].rect = rect;
    }
    return patches;
  };
  const reopenFromClosed = (layout: ReturnType<typeof defaultBoardLayout>, id: BoardPanelId) => {
    const panel = layout.panels[id];
    const def = boardDefinition(id).defaultRect;
    panel.open = true;
    panel.minimized = false;
    panel.rect = { x: panel.rect.x, y: panel.rect.y, width: def.width, height: def.height };
  };
  const expectInside = (rect: BoardRect, area: { width: number; height: number }) => {
    expect(rect.x).toBeGreaterThanOrEqual(0);
    expect(rect.y).toBeGreaterThanOrEqual(0);
    expect(rect.x + rect.width).toBeLessThanOrEqual(area.width);
    expect(rect.y + rect.height).toBeLessThanOrEqual(area.height);
  };

  it("PR #1373: reopening Media on a fresh game board retiles it under World, onscreen", () => {
    const area = { width: 940, height: 664 };
    const layout = defaultBoardLayout("game");
    const fitted = applyPatches(layout, fitUntouchedDesktopPanels(layout.panels, area));
    expect(layout.panels.media.rect).toEqual({ x: 547, y: 428, width: 385, height: 228 });
    // Close Media: World expands to the full secondary height.
    layout.panels.media.open = false;
    Object.assign(
      fitted,
      applyPatches(layout, fitUntouchedDesktopPanels(layout.panels, area, fitted)),
    );
    expect(layout.panels.world.rect.height).toBe(608);
    // Reopen: openPanel keeps (547, 428), restores 436x400 — the
    // claim's offscreen rect (right 983 > 940, bottom 828 > 664).
    reopenFromClosed(layout, "media");
    expect(layout.panels.media.rect).toEqual({ x: 547, y: 428, width: 436, height: 400 });
    const patches = fitUntouchedDesktopPanels(layout.panels, area, fitted);
    expect(patches.media).toEqual({ x: 547, y: 428, width: 385, height: 228 });
    expect(patches.world).toEqual({ x: 547, y: 48, width: 385, height: 372 });
    expectInside(patches.media!, area);
    expect(rectsOverlap(patches.world!, patches.media!)).toBe(false);
  });

  it("PR #1373: reopened Media retiles after a reload (no fitted-rect memory)", () => {
    const area = { width: 940, height: 664 };
    const layout = defaultBoardLayout("game");
    applyPatches(layout, fitUntouchedDesktopPanels(layout.panels, area));
    layout.panels.media.open = false;
    // World expanded while Media was closed, then the board remounted:
    // fittedRectsRef starts empty, rects are the persisted tiles.
    layout.panels.world.rect = { x: 547, y: 48, width: 385, height: 608 };
    reopenFromClosed(layout, "media");
    const patches = fitUntouchedDesktopPanels(layout.panels, area, {});
    expect(patches.media).toEqual({ x: 547, y: 428, width: 385, height: 228 });
    expect(patches.world).toEqual({ x: 547, y: 48, width: 385, height: 372 });
  });

  it("PR #1373: reopened Media stays onscreen when World was closed in between", () => {
    const area = { width: 940, height: 664 };
    const layout = defaultBoardLayout("game");
    const fitted = applyPatches(layout, fitUntouchedDesktopPanels(layout.panels, area));
    layout.panels.media.open = false;
    layout.panels.world.open = false;
    reopenFromClosed(layout, "media");
    const patches = fitUntouchedDesktopPanels(layout.panels, area, fitted);
    expect(patches.media).toBeDefined();
    expectInside(patches.media!, area);
    // Full inventory size is kept; only the position is rescued.
    expect(patches.media!.width).toBe(436);
    expect(patches.media!.height).toBe(400);
  });

  it("PR #1373: reopening Files, World, or Preview from their tiles retiles them", () => {
    const area = { width: 940, height: 664 };
    // Files (website secondary).
    const site = defaultBoardLayout("website");
    const siteFitted = applyPatches(site, fitUntouchedDesktopPanels(site.panels, area));
    site.panels.files.open = false;
    Object.assign(
      siteFitted,
      applyPatches(site, fitUntouchedDesktopPanels(site.panels, area, siteFitted)),
    );
    reopenFromClosed(site, "files");
    const sitePatches = fitUntouchedDesktopPanels(site.panels, area, siteFitted);
    expect(sitePatches.files).toEqual({ x: 547, y: 48, width: 385, height: 608 });
    expectInside(sitePatches.files!, area);
    // World (game secondary, Media still open under it).
    const game = defaultBoardLayout("game");
    const gameFitted = applyPatches(game, fitUntouchedDesktopPanels(game.panels, area));
    game.panels.world.open = false;
    reopenFromClosed(game, "world");
    const gamePatches = fitUntouchedDesktopPanels(game.panels, area, gameFitted);
    expect(gamePatches.world).toEqual({ x: 547, y: 48, width: 385, height: 372 });
    expect(gamePatches.media).toEqual({ x: 547, y: 428, width: 385, height: 228 });
    // Preview (primary).
    const previewGame = defaultBoardLayout("game");
    const previewFitted = applyPatches(
      previewGame,
      fitUntouchedDesktopPanels(previewGame.panels, area),
    );
    previewGame.panels.preview.open = false;
    reopenFromClosed(previewGame, "preview");
    const previewPatches = fitUntouchedDesktopPanels(previewGame.panels, area, previewFitted);
    expect(previewPatches.preview).toEqual({ x: 8, y: 48, width: 531, height: 608 });
    expectInside(previewPatches.preview!, area);
  });

  it("PR #1373: Media closed, Board resized, then reopened retiles to the new area", () => {
    const layout = defaultBoardLayout("game");
    const fitted = applyPatches(
      layout,
      fitUntouchedDesktopPanels(layout.panels, { width: 940, height: 664 }),
    );
    layout.panels.media.open = false;
    const bigger = { width: 1500, height: 976 };
    Object.assign(
      fitted,
      applyPatches(layout, fitUntouchedDesktopPanels(layout.panels, bigger, fitted)),
    );
    reopenFromClosed(layout, "media");
    const patches = fitUntouchedDesktopPanels(layout.panels, bigger, fitted);
    expect(patches.media).toBeDefined();
    expectInside(patches.media!, bigger);
    expect(patches.media!.x + patches.media!.width).toBe(bigger.width - 8);
    expect(patches.media!.y + patches.media!.height).toBe(bigger.height - 8);
    expect(rectsOverlap(patches.world!, patches.media!)).toBe(false);
  });

  it("PR #1373: user-moved Media is never retiled or rescued on reopen", () => {
    const area = { width: 940, height: 664 };
    const layout = defaultBoardLayout("game");
    const fitted = applyPatches(layout, fitUntouchedDesktopPanels(layout.panels, area));
    // The user dragged Media to their own spot (even one that
    // overflows at inventory size), closed it, and reopened it:
    // openPanel keeps the user's position, and the fit must not
    // claim the panel as its own tile.
    layout.panels.media.rect = { x: 600, y: 400, width: 385, height: 228 };
    layout.panels.media.open = false;
    reopenFromClosed(layout, "media");
    const patches = fitUntouchedDesktopPanels(layout.panels, area, fitted);
    expect(patches.media).toBeUndefined();
  });

  it("PR #1373: reopened Media retiles at 110% Board zoom and on repeated cycles", () => {
    // 946x664 container at 110% zoom is an 860x604 board area.
    const area = { width: 860, height: 604 };
    const layout = defaultBoardLayout("game");
    const fitted = applyPatches(layout, fitUntouchedDesktopPanels(layout.panels, area));
    for (let cycle = 0; cycle < 2; cycle++) {
      layout.panels.media.open = false;
      Object.assign(
        fitted,
        applyPatches(layout, fitUntouchedDesktopPanels(layout.panels, area, fitted)),
      );
      reopenFromClosed(layout, "media");
      const patches = fitUntouchedDesktopPanels(layout.panels, area, fitted);
      expect(patches.media).toBeDefined();
      expectInside(patches.media!, area);
      expect(patches.media!.x + patches.media!.width).toBe(area.width - 8);
      expect(patches.media!.y + patches.media!.height).toBe(area.height - 8);
      Object.assign(fitted, applyPatches(layout, patches));
    }
  });

  it("PR #1373: a blocker vetoes retiling but reopened Media is still rescued onscreen", () => {
    const area = { width: 940, height: 664 };
    const layout = defaultBoardLayout("game");
    const fitted = applyPatches(layout, fitUntouchedDesktopPanels(layout.panels, area));
    layout.panels.media.open = false;
    // User window sitting in the tile area vetoes the fit.
    layout.panels.code.open = true;
    layout.panels.code.rect = { x: 100, y: 100, width: 500, height: 500 };
    reopenFromClosed(layout, "media");
    const patches = fitUntouchedDesktopPanels(layout.panels, area, fitted);
    expect(patches.preview).toBeUndefined();
    expect(patches.world).toBeUndefined();
    expect(patches.media).toBeDefined();
    expectInside(patches.media!, area);
  });

  it("PR #1373: reopened Media that already fits onscreen keeps its full-size rect", () => {
    const area = { width: 1500, height: 1400 };
    const layout = defaultBoardLayout("game");
    const fitted = applyPatches(layout, fitUntouchedDesktopPanels(layout.panels, area));
    layout.panels.media.open = false;
    layout.panels.world.open = false;
    reopenFromClosed(layout, "media");
    const before = { ...layout.panels.media.rect };
    expectInside(before, area);
    const patches = fitUntouchedDesktopPanels(layout.panels, area, fitted);
    expect(patches.media).toBeUndefined();
  });

  it("PR #1373: minimized-then-restored Media (size never reset) still retiles", () => {
    const area = { width: 940, height: 664 };
    const layout = defaultBoardLayout("game");
    const fitted = applyPatches(layout, fitUntouchedDesktopPanels(layout.panels, area));
    layout.panels.media.minimized = true;
    Object.assign(
      fitted,
      applyPatches(layout, fitUntouchedDesktopPanels(layout.panels, area, fitted)),
    );
    expect(layout.panels.world.rect.height).toBe(608);
    layout.panels.media.minimized = false;
    const patches = fitUntouchedDesktopPanels(layout.panels, area, fitted);
    expect(patches.media).toEqual({ x: 547, y: 428, width: 385, height: 228 });
    expect(patches.world!.height).toBe(372);
  });
});

describe("PR #1373 Media reopen/fit family — convergence matrix", () => {
  const apply = (
    layout: ReturnType<typeof defaultBoardLayout>,
    patches: Partial<Record<BoardPanelId, BoardRect>>,
  ) => {
    for (const [id, rect] of Object.entries(patches) as Array<[BoardPanelId, BoardRect]>) {
      layout.panels[id].rect = rect;
    }
    return patches;
  };
  const reopen = (layout: ReturnType<typeof defaultBoardLayout>, id: BoardPanelId) => {
    const def = boardDefinition(id).defaultRect;
    layout.panels[id].open = true;
    layout.panels[id].minimized = false;
    layout.panels[id].rect = {
      x: layout.panels[id].rect.x,
      y: layout.panels[id].rect.y,
      width: def.width,
      height: def.height,
    };
  };
  const insideVisible = (rect: BoardRect, v: { x: number; y: number; width: number; height: number }) => {
    expect(rect.x).toBeGreaterThanOrEqual(v.x);
    expect(rect.y).toBeGreaterThanOrEqual(v.y);
    expect(rect.x + rect.width).toBeLessThanOrEqual(v.x + v.width);
    expect(rect.y + rect.height).toBeLessThanOrEqual(v.y + v.height);
  };
  const fittedGame = (area = { width: 940, height: 664 }) => {
    const layout = defaultBoardLayout("game");
    const fitted = apply(layout, fitUntouchedDesktopPanels(layout.panels, area));
    return { layout, fitted, area };
  };

  it("claim: reopening Media after pan (-60,-400) does not move its visible header offscreen", () => {
    const { layout, fitted, area } = fittedGame();
    layout.panels.media.open = false;
    layout.panels.preview.open = false;
    layout.panels.world.open = false;
    reopen(layout, "media");
    const visible = { x: 60, y: 400, width: 940, height: 664 };
    const patches = fitUntouchedDesktopPanels(layout.panels, area, fitted, { visibleArea: visible });
    expect(patches.media).toBeUndefined();
  });

  it("pan the other way: reopened Media rescued into the visible region, header included", () => {
    const { layout, fitted, area } = fittedGame();
    layout.panels.media.open = false;
    layout.panels.preview.open = false;
    layout.panels.world.open = false;
    reopen(layout, "media");
    const visible = { x: -400, y: -60, width: 940, height: 664 };
    const patches = fitUntouchedDesktopPanels(layout.panels, area, fitted, { visibleArea: visible });
    expect(patches.media).toBeDefined();
    insideVisible(patches.media!, visible);
  });

  it("claim: close Media, widen chat (Board 940->880), reopen — retiles, not clipped", () => {
    const { layout, fitted } = fittedGame();
    layout.panels.media.open = false;
    layout.panels = clampPanelsToArea(layout.panels, { width: 880, height: 664 });
    reopen(layout, "media");
    const patches = fitUntouchedDesktopPanels(layout.panels, { width: 880, height: 664 }, fitted);
    expect(patches.media).toBeDefined();
    insideVisible(patches.media!, { x: 0, y: 0, width: 880, height: 664 });
    expect(rectsOverlap(patches.world!, patches.media!)).toBe(false);
  });

  it("already-persisted clamp-shifted Media (495,428) retiles after reload, no fitted memory", () => {
    const layout = defaultBoardLayout("game");
    apply(layout, fitUntouchedDesktopPanels(layout.panels, { width: 880, height: 664 }));
    layout.panels.media.rect = { x: 495, y: 428, width: 436, height: 400 };
    const patches = fitUntouchedDesktopPanels(layout.panels, { width: 880, height: 664 }, {});
    expect(patches.media).toBeDefined();
    insideVisible(patches.media!, { x: 0, y: 0, width: 880, height: 664 });
  });

  it("height shrink while Media closed, then reopen, retiles inside", () => {
    const { layout, fitted } = fittedGame();
    layout.panels.media.open = false;
    layout.panels = clampPanelsToArea(layout.panels, { width: 940, height: 560 });
    reopen(layout, "media");
    const patches = fitUntouchedDesktopPanels(layout.panels, { width: 940, height: 560 }, fitted);
    expect(patches.media).toBeDefined();
    insideVisible(patches.media!, { x: 0, y: 0, width: 940, height: 560 });
  });

  it("shrink rescue never rewrites closed or minimized panels (summon decides placement)", () => {
    const { layout } = fittedGame();
    layout.panels.media.open = false;
    layout.panels.world.minimized = true;
    const clamped = clampPanelsToArea(layout.panels, { width: 700, height: 500 });
    expect(clamped.media.rect).toEqual(layout.panels.media.rect);
    expect(clamped.world.rect).toEqual(layout.panels.world.rect);
  });

  it("minimized Media restored after shrink + reload lands fully inside", () => {
    const layout = defaultBoardLayout("game");
    apply(layout, fitUntouchedDesktopPanels(layout.panels, { width: 880, height: 664 }));
    layout.panels.media.rect = { x: 547, y: 428, width: 385, height: 228 };
    const patches = fitUntouchedDesktopPanels(layout.panels, { width: 880, height: 664 }, {});
    const media = patches.media ?? layout.panels.media.rect;
    insideVisible(media, { x: 0, y: 0, width: 880, height: 664 });
  });

  it("website: summoning untouched Media at its inventory rect rescues header controls inside", () => {
    const layout = defaultBoardLayout("website");
    const fitted = apply(layout, fitUntouchedDesktopPanels(layout.panels, { width: 940, height: 664 }));
    layout.panels.media.open = true;
    layout.panels.media.rect = { ...boardDefinition("media").defaultRect };
    const patches = fitUntouchedDesktopPanels(layout.panels, { width: 940, height: 664 }, fitted);
    expect(patches.media).toBeDefined();
    insideVisible(patches.media!, { x: 0, y: 0, width: 940, height: 664 });
    expect(patches.preview).toBeUndefined();
    expect(patches.files).toBeUndefined();
  });

  it("user-moved clipped Media is still never rescued or retiled", () => {
    const { layout, fitted, area } = fittedGame();
    layout.panels.media.rect = { x: 600, y: 400, width: 385, height: 228 };
    layout.panels.media.open = false;
    reopen(layout, "media");
    const patches = fitUntouchedDesktopPanels(layout.panels, area, fitted);
    expect(patches.media).toBeUndefined();
  });

  // Fit-ownership persistence family (PR #1373): ownership is
  // explicit and persisted (fitOwned), not inferred from rect
  // signatures alone. Signature inference snapped user-resized
  // Files back to its tile on reopen and forgot user-moved Media's
  // position when it sat on its tile row; and fitted tiles lost
  // ownership entirely on reload in a different-size window.
  it("PR #1373: user-resized Files (fitOwned false) never snaps back on reopen or resize", () => {
    const area = { width: 940, height: 664 };
    const layout = defaultBoardLayout("website");
    const fitted = apply(layout, fitUntouchedDesktopPanels(layout.panels, area));
    layout.panels.preview.fitOwned = true;
    // User resizes Files east/south (origin kept), closes, reopens:
    // inventory size at the tile origin — the old signature claim.
    layout.panels.files.rect = { ...fitted.files!, width: 300, height: 400 };
    layout.panels.files.fitOwned = false;
    layout.panels.files.open = false;
    reopen(layout, "files");
    const patches = fitUntouchedDesktopPanels(layout.panels, area, fitted);
    expect(patches.files).toBeUndefined();
    // Container resize after reload (no fitted memory) also keeps it.
    const resized = fitUntouchedDesktopPanels(layout.panels, { width: 1200, height: 800 }, {});
    expect(resized.files).toBeUndefined();
    // Preview still refits, constrained beside user-owned Files.
    if (resized.preview) {
      expect(rectsOverlap(resized.preview, layout.panels.files.rect)).toBe(false);
    }
  });

  it("PR #1373: user-moved Media (fitOwned false) keeps its position on reopen", () => {
    const { layout, fitted, area } = fittedGame();
    // Moved left along its tile row — the clamp-shift signature.
    layout.panels.media.rect = { ...fitted.media!, x: fitted.media!.x - 20 };
    layout.panels.media.fitOwned = false;
    layout.panels.media.open = false;
    reopen(layout, "media");
    const before = { ...layout.panels.media.rect };
    const patches = fitUntouchedDesktopPanels(layout.panels, area, fitted);
    expect(patches.media).toBeUndefined();
    expect(layout.panels.media.rect).toEqual(before);
  });

  it("PR #1373: fit-owned tiles refit after reload in a different-size window", () => {
    const layout = defaultBoardLayout("website");
    const fitted = apply(
      layout,
      fitUntouchedDesktopPanels(layout.panels, { width: 1500, height: 976 }),
    );
    layout.panels.preview.fitOwned = true;
    layout.panels.files.fitOwned = true;
    // Reload smaller: no fitted memory, tiles match no signature.
    const patches = fitUntouchedDesktopPanels(layout.panels, { width: 940, height: 664 }, {});
    expect(patches.files).toBeDefined();
    expect(patches.files!.x + patches.files!.width).toBe(940 - 8);
    expect(patches.preview!.y + patches.preview!.height).toBe(664 - 8);
    expect(fitted.files).toBeDefined();
  });

  it("PR #1373: fit-owned Media closed, Board resized, reopened retiles without signatures", () => {
    const { layout, fitted } = fittedGame();
    layout.panels.preview.fitOwned = true;
    layout.panels.world.fitOwned = true;
    layout.panels.media.fitOwned = true;
    layout.panels.media.open = false;
    reopen(layout, "media");
    const patches = fitUntouchedDesktopPanels(layout.panels, { width: 1200, height: 800 }, {});
    expect(patches.media).toBeDefined();
    expect(patches.media!.x + patches.media!.width).toBe(1200 - 8);
    expect(patches.media!.y + patches.media!.height).toBe(800 - 8);
    expect(fitted.media).toBeDefined();
  });

  it("PR #1373: legacy layouts without fitOwned keep signature behavior", () => {
    const area = { width: 940, height: 664 };
    const layout = defaultBoardLayout("website");
    const fitted = apply(layout, fitUntouchedDesktopPanels(layout.panels, area));
    layout.panels.files.open = false;
    reopen(layout, "files");
    const patches = fitUntouchedDesktopPanels(layout.panels, area, fitted);
    expect(patches.files).toEqual({ x: 547, y: 48, width: 385, height: 608 });
  });

  it("PR #1373: user-owned Preview is a blocker, never expanded across Files", () => {
    const area = { width: 940, height: 664 };
    const layout = defaultBoardLayout("website");
    apply(layout, fitUntouchedDesktopPanels(layout.panels, area));
    layout.panels.preview.fitOwned = false;
    layout.panels.files.fitOwned = true;
    const patches = fitUntouchedDesktopPanels(layout.panels, { width: 1500, height: 976 }, {});
    expect(patches.preview).toBeUndefined();
  });
});
