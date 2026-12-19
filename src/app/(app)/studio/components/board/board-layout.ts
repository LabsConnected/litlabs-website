/**
 * Board mode — pure layout geometry (plan §2 B1/B2 + additions).
 *
 * Everything here is a pure function over plain data so the store and the
 * components stay thin and the geometry is unit-testable without a DOM.
 */

import {
  BOARD_DESIGN_AREA,
  BOARD_MIN_PANEL_HEIGHT,
  BOARD_MIN_PANEL_WIDTH,
  BOARD_PANEL_IDS,
  BOARD_PANEL_INVENTORY,
  boardDefinition,
  type BoardDeckState,
  type BoardLayoutState,
  type BoardPanelId,
  type BoardPanelState,
  type BoardProjectType,
  type BoardRect,
  type BoardViewport,
} from "./board-types";

export const DEFAULT_BOARD_VIEWPORT: BoardViewport = { panX: 0, panY: 0, scale: 1 };

export function clampRect(rect: BoardRect, opts?: { floorY?: boolean }): BoardRect {
  return {
    x: Math.round(rect.x),
    // The y floor at the board origin is the default: seeds, tidy and
    // migrations all live in the design space, which starts at 0,0.
    // A live drag is different — the visible region's top edge is the
    // real bound (the board may be panned so the visible top sits at a
    // negative board y), and the drop clamp in StudioBoard enforces
    // exactly that region on every commit. Flooring a dragged rect at
    // y=0 on top of it stranded panels ~the pan offset below the top
    // edge (live defect, Duet 2026-12-17: windows stopped ~150px
    // short of the top). Callers committing a user drag pass
    // floorY:false and let the visible-region clamp rule.
    y: opts?.floorY === false ? Math.round(rect.y) : Math.max(0, Math.round(rect.y)),
    width: Math.max(BOARD_MIN_PANEL_WIDTH, Math.round(rect.width)),
    height: Math.max(BOARD_MIN_PANEL_HEIGHT, Math.round(rect.height)),
  };
}

/** Top inset for the centered chat anchor — chat sits at the top of
 *  the board area, directly under the project bar (spec §2; the bar
 *  itself is chrome above the board, so "project-bar level" lands
 *  here — mapping §5 flag 1). Matches chat's historical default y. */
export const BOARD_CHAT_TOP_INSET = 16;

/** A board area a seed is computed against: a visible region in board
 *  coordinates (origin + size), or a bare size (origin assumed 0,0). */
export type BoardSeedArea = {
  x?: number;
  y?: number;
  width: number;
  height: number;
};

/**
 * Area-aware seed rect for a panel (mapping §2/§8).
 *
 * Chat is the one anchored panel: within `area` it seeds centered
 * horizontally at the top — centered, NOT jammed next to the project
 * name (Larry, spec §2). Its size is its full default size. Every
 * other panel seeds at its standard default rect verbatim.
 *
 * Pure; never mutates the inventory defaults.
 */
export function seedPanelRect(panelId: BoardPanelId, area: BoardSeedArea): BoardRect {
  const def = boardDefinition(panelId);
  if (panelId !== "chat") return { ...def.defaultRect };
  const originX = area.x ?? 0;
  const originY = area.y ?? 0;
  const centeredX = originX + Math.max(0, Math.round((area.width - def.defaultRect.width) / 2));
  return clampRect({
    x: centeredX,
    y: originY + BOARD_CHAT_TOP_INSET,
    width: def.defaultRect.width,
    height: def.defaultRect.height,
  });
}

/** True when two rects share any area (touching edges do not count). */
export function rectsOverlap(a: BoardRect, b: BoardRect): boolean {
  return (
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
  );
}

/**
 * Full-fit clamp: shrink the rect to the area when it is larger, then
 * pull it fully inside the area — every edge, the header band and the
 * header's right-hand controls (minimize / maximize / close) included.
 * This is the drop rule for drags and resizes: a panel may be moved
 * anywhere, but it can never LAND half off the right or bottom edge
 * with its controls cut off (live defect, Larry 2026-11-20 — the
 * Browser panel dropped at the far right edge, half off-screen).
 * Pure; the area is a visible region in board coordinates.
 */
export function clampRectInsideArea(rect: BoardRect, area: BoardSeedArea): BoardRect {
  const originX = area.x ?? 0;
  const originY = area.y ?? 0;
  const width = Math.max(
    1,
    Math.min(Math.max(BOARD_MIN_PANEL_WIDTH, Math.round(rect.width)), Math.round(area.width)),
  );
  const height = Math.max(
    1,
    Math.min(Math.max(BOARD_MIN_PANEL_HEIGHT, Math.round(rect.height)), Math.round(area.height)),
  );
  return {
    x: Math.min(
      Math.max(originX, Math.round(rect.x)),
      originX + Math.max(0, Math.round(area.width) - width),
    ),
    y: Math.min(
      Math.max(originY, Math.round(rect.y)),
      originY + Math.max(0, Math.round(area.height) - height),
    ),
    width,
    height,
  };
}

/** Diagonal offset between placement attempts (window-manager cascade). */
export const BOARD_PLACEMENT_STEP = 36;

/**
 * Placement search for a panel about to appear: starting from the
 * desired rect, find a position inside `area` that does not stack the
 * panel on the occupied ones. Several inventory defaults share one
 * rect (preview / code / browser / world all seed at 436,72), so a
 * panel summoned at its untouched default landed EXACTLY on an
 * already-open panel and buried it (live defect, Larry 2026-11-20 —
 * Static View opened covering Chat). Preference order: the desired
 * spot when it is free, a diagonal cascade off it, then a row-major
 * scan of the area. When the area is too crowded for a free spot, the
 * least-overlapping cascade candidate wins — never an exact stack
 * while any offset exists. Pure; deterministic.
 */
export function findOpenPosition(
  desired: BoardRect,
  occupied: BoardRect[],
  area: BoardSeedArea,
): BoardRect {
  const first = clampRectInsideArea(desired, area);
  if (!occupied.some((o) => rectsOverlap(first, o))) return first;

  const overlapArea = (r: BoardRect) =>
    occupied.reduce((sum, o) => {
      const w = Math.min(r.x + r.width, o.x + o.width) - Math.max(r.x, o.x);
      const h = Math.min(r.y + r.height, o.y + o.height) - Math.max(r.y, o.y);
      return sum + (w > 0 && h > 0 ? w * h : 0);
    }, 0);
  // An exact stack (same top-left as an occupied panel) is the defect
  // being fixed — penalize it past any partial overlap.
  const score = (r: BoardRect) =>
    overlapArea(r) + (occupied.some((o) => o.x === r.x && o.y === r.y) ? Number.MAX_SAFE_INTEGER : 0);

  let best = first;
  let bestScore = score(first);
  const consider = (candidate: BoardRect): BoardRect | null => {
    if (!occupied.some((o) => rectsOverlap(candidate, o))) return candidate;
    const s = score(candidate);
    if (s < bestScore) {
      best = candidate;
      bestScore = s;
    }
    return null;
  };

  for (let k = 1; k <= 12; k++) {
    const hit = consider(
      clampRectInsideArea(
        {
          ...desired,
          x: desired.x + k * BOARD_PLACEMENT_STEP,
          y: desired.y + k * BOARD_PLACEMENT_STEP,
        },
        area,
      ),
    );
    if (hit) return hit;
  }

  const originX = area.x ?? 0;
  const originY = area.y ?? 0;
  const scanStep = 48;
  for (let y = originY; y + first.height <= originY + area.height; y += scanStep) {
    for (let x = originX; x + first.width <= originX + area.width; x += scanStep) {
      const hit = consider({ x, y, width: first.width, height: first.height });
      if (hit) return hit;
    }
  }
  return best;
}

/** The prototype-default arrangement for a project type. */
export function defaultBoardLayout(projectType: BoardProjectType): BoardLayoutState {
  const panels = {} as Record<BoardPanelId, BoardPanelState>;
  const placedOpen: BoardRect[] = [];
  let z = 0;
  for (const def of BOARD_PANEL_INVENTORY) {
    z += 1;
    const open = def.defaultOpenFor.includes(projectType);
    let rect = { ...def.defaultRect };
    // Default-open panels must not open stacked on each other (the
    // game default seeds World at exactly Preview's rect). A panel a
    // project type does not open keeps its inventory rect verbatim —
    // its placement is decided when it is summoned.
    if (open) {
      rect = findOpenPosition(rect, placedOpen, BOARD_DESIGN_AREA);
      placedOpen.push(rect);
    }
    panels[def.id] = {
      id: def.id,
      rect,
      z,
      open,
      minimized: false,
      maximized: false,
      restoreRect: null,
    };
  }
  return {
    projectType,
    panels,
    presets: {},
    activePresetName: null,
    viewport: { ...DEFAULT_BOARD_VIEWPORT },
    overviewReturnViewport: null,
    deck: deriveBoardDeck(panels),
  };
}

/**
 * The Deck (Larry, 2026-12-18) — pure presentation derivation.
 *
 * A panels record says what exists and what state it is in; the Deck
 * says what is ON SCREEN. Derivation reads the panels exactly as
 * saved: the front-most open, non-minimized, non-chat panel (highest
 * z) is what the phone shows and what fills desktop slot 1; the
 * next one fills slot 2. Everything else stays open and mounted,
 * parked behind the strip — nothing is closed, moved or resized by
 * deriving, so an old saved layout with eight windows open lands in
 * the Deck with every window's state intact and exactly one (phone)
 * or two (desktop) windows visible. Pure; never mutates its input.
 */
export function deriveBoardDeck(
  panels: Record<BoardPanelId, BoardPanelState>,
): BoardDeckState {
  const frontFirst = Object.values(panels)
    .filter((p) => p.id !== "chat" && p.open && !p.minimized)
    .sort((a, b) => b.z - a.z);
  return {
    slots: [frontFirst[0]?.id ?? null, frontFirst[1]?.id ?? null],
    activeSlot: 0,
    slotRatio: 0.5,
    mobileActive: frontFirst[0]?.id ?? "preview",
    expandedSlot: null,
  };
}

/** The Deck state a layout actually presents with: its stored Deck
 *  when it has one, derived from its panels when it does not (a
 *  layout object built before the Deck existed, or assembled by a
 *  caller that only knows panels). Pure. */
export function boardDeckOf(layout: BoardLayoutState): BoardDeckState {
  return layout.deck ?? deriveBoardDeck(layout.panels);
}

/** Divider bounds: neither slot may be squeezed past a quarter of
 *  the board — below that a window stops being usable. */
export const BOARD_DECK_MIN_SLOT_RATIO = 0.25;
export const BOARD_DECK_MAX_SLOT_RATIO = 0.75;

export function clampDeckSlotRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.5;
  return Math.min(
    BOARD_DECK_MAX_SLOT_RATIO,
    Math.max(BOARD_DECK_MIN_SLOT_RATIO, ratio),
  );
}

/**
 * Assign a panel to a desktop slot. A panel lives in at most one
 * slot: assigning one that already sits in the other slot SWAPS the
 * two slots' panels — a tool can never appear twice (no duplicate
 * previews, Larry's Deck condition). The assigned slot becomes the
 * active slot. Pure; returns the input unchanged when the panel
 * already sits in the target slot (it still becomes active — see
 * the store action, which patches activeSlot itself in that case).
 */
export function deckWithSlotPanel(
  deck: BoardDeckState,
  slot: 0 | 1,
  id: BoardPanelId,
): BoardDeckState {
  const other = (1 - slot) as 0 | 1;
  if (deck.slots[slot] === id) {
    return deck.activeSlot === slot ? deck : { ...deck, activeSlot: slot };
  }
  const slots: BoardDeckState["slots"] = [...deck.slots] as BoardDeckState["slots"];
  if (deck.slots[other] === id) {
    slots[other] = deck.slots[slot];
  }
  slots[slot] = id;
  return { ...deck, slots, activeSlot: slot };
}

/**
 * Repair a Deck after a panel leaves the screen (closed or
 * minimized): a slot that held a panel no longer on screen refills
 * with the front-most open panel not already slotted — parked state
 * is preserved, the slot just shows the next window — or honestly
 * empties when no open panel remains. The phone's one window moves
 * the same way. When every slot still shows a live panel, nothing
 * changes. Pure.
 */
export function deckAfterPanelHidden(
  deck: BoardDeckState,
  panels: Record<BoardPanelId, BoardPanelState>,
  hiddenId: BoardPanelId,
): BoardDeckState {
  const onScreen = (id: BoardPanelId | null) => {
    if (id === null) return true;
    const p = panels[id];
    return Boolean(p && p.open && !p.minimized);
  };
  const panel = panels[hiddenId];
  if (
    panel &&
    panel.open &&
    !panel.minimized &&
    deck.slots.every(onScreen) &&
    onScreen(deck.mobileActive)
  ) {
    return deck;
  }
  const evicted = new Set(
    deck.slots.filter((s) => s !== null && !onScreen(s)),
  );
  const slotted = new Set(
    deck.slots.filter((s) => s !== null && !evicted.has(s)),
  );
  const refill = () =>
    Object.values(panels)
      .filter((p) => p.id !== "chat" && p.open && !p.minimized && !slotted.has(p.id))
      .sort((a, b) => b.z - a.z)[0]?.id ?? null;
  let changed = false;
  const slots = deck.slots.map((s) => {
    if (s === null || !evicted.has(s)) return s;
    changed = true;
    const next = refill();
    if (next) slotted.add(next);
    return next;
  }) as BoardDeckState["slots"];
  let { mobileActive, expandedSlot } = deck;
  if (!onScreen(mobileActive)) {
    changed = true;
    mobileActive =
      slots.find((s) => s !== null) ??
      Object.values(panels)
        .filter((p) => p.id !== "chat" && p.open && !p.minimized)
        .sort((a, b) => b.z - a.z)[0]?.id ??
      "preview";
  }
  if (expandedSlot !== null && slots[expandedSlot] === null) {
    changed = true;
    expandedSlot = null;
  }
  if (!changed) return deck;
  return { ...deck, slots, mobileActive, expandedSlot };
}

/**
 * Clamp every panel FULLY inside a visible area (board-only
 * acceptance rule: on window shrink, panels clamp back inside the
 * viewport instead of stranding off-canvas). The earlier rule only
 * kept a reachable slice on screen — a wide panel could still sit
 * with its header controls (close button) past the right edge, which
 * is the half-buried drop defect (Larry, 2026-11-20). Full-fit via
 * clampRectInsideArea: the whole panel, controls included, lands
 * inside the area; width/height shrink to the area when the area
 * itself is smaller than the panel. Pure.
 *
 * The area is a visible REGION (origin + size, BoardSeedArea), the
 * same region the drop clamp enforces — NOT a bare size. A size-only
 * area silently assumes origin (0,0), but under pan the visible top
 * sits at a negative board y: a panel the user dragged flush to the
 * top edge lives at that negative y, and a (0,0)-origin rescue
 * snapped it back down by exactly the pan offset on the next window
 * shrink — the drag-to-top gap (Larry, 2026-12-18) surviving the
 * #1303 drag fix through the rescue path. Callers that know the
 * camera pass the region; size-only callers keep the old origin
 * behavior.
 */
function sameRect(a: BoardRect, b: BoardRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/**
 * Cascade a clamped rect off an exact stack (walk fix, 2026-12-18):
 * step diagonally from the clamped position, keeping the header
 * band's top-left inside the area, until the rect no longer sits
 * exactly on a placed one. Size is the clamped size — only the
 * position moves. Best effort: when the area is too small for any
 * offset to fit, the furthest cascade still wins over an exact pile.
 */
function cascadeOffExactStack(
  rect: BoardRect,
  placed: BoardRect[],
  area: BoardSeedArea,
): BoardRect {
  const originX = area.x ?? 0;
  const originY = area.y ?? 0;
  const maxX = originX + Math.max(0, Math.round(area.width) - BOARD_PLACEMENT_STEP);
  const maxY = originY + Math.max(0, Math.round(area.height) - BOARD_PLACEMENT_STEP);
  let candidate = rect;
  for (let k = 1; k <= 12; k++) {
    candidate = {
      ...rect,
      x: Math.min(rect.x + k * BOARD_PLACEMENT_STEP, maxX),
      y: Math.min(rect.y + k * BOARD_PLACEMENT_STEP, maxY),
    };
    if (!placed.some((p) => sameRect(p, candidate))) return candidate;
  }
  return candidate;
}

export function clampPanelsToArea(
  panels: Record<BoardPanelId, BoardPanelState>,
  area: BoardSeedArea,
): Record<BoardPanelId, BoardPanelState> {
  const next = {} as Record<BoardPanelId, BoardPanelState>;
  // Walk fix (2026-12-18): the full-fit clamp maps EVERY panel
  // larger than the area to the same rect — the area's origin at the
  // area's size. When the shrink-rescue ran against a small or
  // transient area (a window resize mid-flight, a sheet animating),
  // every open panel landed on one identical rect and the layout
  // store PERSISTED the pile, so opening the project afterwards
  // showed all windows stacked exactly on top of each other. The
  // clamp now de-stacks as it goes: panels are placed in z order
  // (bottom first, so the topmost window keeps the prime spot) and
  // any open panel that would land exactly on an already-placed one
  // cascades off it, the way findOpenPosition refuses an exact stack
  // at summon time. Panels that merely overlap keep their clamped
  // rect untouched, and closed/minimized panels clamp exactly as
  // before (their placement is decided at summon time).
  const placedVisible: BoardRect[] = [];
  const ordered = BOARD_PANEL_IDS.map((id) => panels[id]).sort((a, b) => a.z - b.z);
  const rectById = new Map<BoardPanelId, BoardRect>();
  for (const panel of ordered) {
    let rect = clampRectInsideArea(panel.rect, area);
    if (panel.open && !panel.minimized) {
      if (placedVisible.some((p) => sameRect(p, rect))) {
        rect = cascadeOffExactStack(rect, placedVisible, area);
      }
      placedVisible.push(rect);
    }
    rectById.set(panel.id, rect);
  }
  for (const id of BOARD_PANEL_IDS) {
    next[id] = { ...panels[id], rect: rectById.get(id) as BoardRect };
  }
  return next;
}

export function visiblePanels(layout: BoardLayoutState): BoardPanelState[] {
  return Object.values(layout.panels)
    .filter((p) => p.open && !p.minimized)
    .sort((a, b) => a.z - b.z);
}

export function topZ(layout: BoardLayoutState): number {
  return Object.values(layout.panels).reduce((max, p) => Math.max(max, p.z), 0);
}

/**
 * Tidy (additions — user-invoked only): snap every open, non-minimized
 * panel into a clean grid inside `area`, in z reading order. Maximized
 * panels are restored first (their restoreRect wins over the grid cell).
 * Returns a new panels record; inputs are not mutated.
 */
export function tidyPanels(
  panels: Record<BoardPanelId, BoardPanelState>,
  area: { width: number; height: number },
  gap = 12,
  padding = 16,
): Record<BoardPanelId, BoardPanelState> {
  const targets = Object.values(panels)
    .filter((p) => p.open && !p.minimized)
    .sort((a, b) => a.z - b.z);
  const next: Record<BoardPanelId, BoardPanelState> = { ...panels };
  if (targets.length === 0) return next;

  const usableW = Math.max(0, area.width - padding * 2);
  const usableH = Math.max(0, area.height - padding * 2);
  const cols = Math.max(1, Math.ceil(Math.sqrt(targets.length * (usableW / Math.max(usableH, 1)))));
  const rows = Math.max(1, Math.ceil(targets.length / cols));
  const cellW = (usableW - gap * (cols - 1)) / cols;
  const cellH = (usableH - gap * (rows - 1)) / rows;

  targets.forEach((panel, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    next[panel.id] = {
      ...panel,
      maximized: false,
      restoreRect: null,
      rect: clampRect({
        x: padding + col * (cellW + gap),
        y: padding + row * (cellH + gap),
        width: cellW,
        height: cellH,
      }),
    };
  });
  return next;
}

/** Bounding box of the open, non-minimized panels (null when none). */
export function panelsBoundingBox(
  panels: Record<BoardPanelId, BoardPanelState>,
): BoardRect | null {
  const visible = Object.values(panels).filter((p) => p.open && !p.minimized);
  if (visible.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of visible) {
    minX = Math.min(minX, p.rect.x);
    minY = Math.min(minY, p.rect.y);
    maxX = Math.max(maxX, p.rect.x + p.rect.width);
    maxY = Math.max(maxY, p.rect.y + p.rect.height);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/**
 * Zoom-out overview (additions): the viewport that frames every open
 * panel inside the container, scale clamped to [0.1, 1] — overview only
 * ever zooms OUT (or stays), never in past 100%.
 */
export function overviewViewport(
  panels: Record<BoardPanelId, BoardPanelState>,
  container: { width: number; height: number },
  margin = 32,
): BoardViewport {
  const bbox = panelsBoundingBox(panels);
  if (!bbox) return { ...DEFAULT_BOARD_VIEWPORT };
  const availW = Math.max(1, container.width - margin * 2);
  const availH = Math.max(1, container.height - margin * 2);
  const scale = Math.min(1, Math.max(0.1, Math.min(availW / bbox.width, availH / bbox.height)));
  const panX = margin + (availW - bbox.width * scale) / 2 - bbox.x * scale;
  const panY = margin + (availH - bbox.height * scale) / 2 - bbox.y * scale;
  return { panX: Math.round(panX), panY: Math.round(panY), scale: Math.round(scale * 1000) / 1000 };
}

/**
 * Fit on open (Larry, 2026-11-22): the camera a board should start
 * with when it first mounts. Returns null when every open panel
 * already fits inside the container at the stored viewport — the
 * stored camera is then left exactly as it is. Otherwise returns the
 * same framing the zoom control's "Fit" entry computes
 * (overviewViewport), so the board opens showing everything instead
 * of panels stranded past the window's edges at 100%.
 *
 * CAMERA ONLY: this never rewrites a panel rect — saved positions
 * and sizes move only on user action (standing rule). Pure.
 */
export function fitOnOpenViewport(
  panels: Record<BoardPanelId, BoardPanelState>,
  viewport: BoardViewport,
  container: { width: number; height: number },
): BoardViewport | null {
  if (container.width <= 0 || container.height <= 0) return null;
  const bbox = panelsBoundingBox(panels);
  if (!bbox) return null;
  const scale = viewport.scale || 1;
  const left = bbox.x * scale + viewport.panX;
  const top = bbox.y * scale + viewport.panY;
  const right = (bbox.x + bbox.width) * scale + viewport.panX;
  const bottom = (bbox.y + bbox.height) * scale + viewport.panY;
  // 1px of slack so a bbox that lands exactly on the container edge
  // (rounding) counts as fitting and the stored camera survives.
  const EPSILON = 1;
  if (
    left >= -EPSILON &&
    top >= -EPSILON &&
    right <= container.width + EPSILON &&
    bottom <= container.height + EPSILON
  ) {
    return null;
  }
  return overviewViewport(panels, container);
}

/**
 * Readable open (live defect, Duet 2026-12-17): the fit-on-open rule
 * above only ever zooms OUT, so a board whose saved camera was a
 * fit/overview zoom — or whose arrangement simply overflows at the
 * stored camera — reopened at 62%, then 28%, window text tiny and the
 * top-left of the board sitting empty; and a stored 100% camera with
 * a stale pan opened with every window out of view until the user
 * hit Fit by hand. The board must open READABLE: the open panels in
 * view, at 100% whenever 100% can show them all.
 *
 * The caller passes the panels record with the chat panel marked
 * closed: in the hybrid shell the chat is the fixed column beside the
 * board, never a board window, so its saved rect must not drag the
 * opening camera (framing for the ghost chat column was half of the
 * shrink-to-62% defect).
 *
 * Decision, in order:
 * 1. The stored camera already shows every open panel AND is at or
 *    past 100% — a deliberate zoom-in / pan the user saved. Keep it.
 * 2. The panels fit inside the container at 100% — open at exactly
 *    100%, framed on the panels (same centering Fit computes). This
 *    is the case the old rule missed: a saved 62%/28% fit camera, or
 *    a 100% camera panned away from the panels, both reopen here.
 * 3. The panels genuinely cannot all fit at 100% — keep a stored
 *    camera that already frames them all (a saved fit is a real
 *    arrangement), otherwise fall back to the Fit framing.
 *
 * CAMERA ONLY, like fitOnOpenViewport: panel rects are never
 * rewritten here. Pure.
 */
export function readableOpenViewport(
  panels: Record<BoardPanelId, BoardPanelState>,
  viewport: BoardViewport,
  container: { width: number; height: number },
): BoardViewport | null {
  if (container.width <= 0 || container.height <= 0) return null;
  const bbox = panelsBoundingBox(panels);
  if (!bbox) return null;
  const scale = viewport.scale || 1;
  const left = bbox.x * scale + viewport.panX;
  const top = bbox.y * scale + viewport.panY;
  const right = (bbox.x + bbox.width) * scale + viewport.panX;
  const bottom = (bbox.y + bbox.height) * scale + viewport.panY;
  // 1px of slack, same as fitOnOpenViewport: an exactly-on-the-edge
  // bounding box counts as in view.
  const EPSILON = 1;
  const inView =
    left >= -EPSILON &&
    top >= -EPSILON &&
    right <= container.width + EPSILON &&
    bottom <= container.height + EPSILON;
  if (inView && scale >= 1) return null;
  const margin = 32;
  const fitsAtFullSize =
    bbox.width <= container.width - margin * 2 && bbox.height <= container.height - margin * 2;
  if (fitsAtFullSize) {
    const target: BoardViewport = {
      panX: Math.round(margin + (container.width - margin * 2 - bbox.width) / 2 - bbox.x),
      panY: Math.round(margin + (container.height - margin * 2 - bbox.height) / 2 - bbox.y),
      scale: 1,
    };
    if (
      target.panX === viewport.panX &&
      target.panY === viewport.panY &&
      scale === 1
    ) {
      return null;
    }
    return target;
  }
  if (inView) return null;
  return overviewViewport(panels, container);
}
