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
 * scan of the area for a fully free spot. When no free spot exists,
 * the desired spot stands (overlap beats teleporting outside the
 * framed view) — never an exact stack while any offset exists.
 * Pure; deterministic.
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
      const candidate = { x, y, width: first.width, height: first.height };
      // The scan only wins with a FULLY free spot. A least-overlap
      // scan candidate must never teleport the panel across the
      // board: with the two tall default windows open there is no
      // free slot for Terminal, and the old least-overlap fallback
      // dropped it at (0,0) — outside the framed view, left edge
      // clipped (review, 2026-12-24).
      if (!occupied.some((o) => rectsOverlap(candidate, o))) return candidate;
    }
  }
  // No free spot anywhere: stay at the desired spot (a front window
  // overlapping its neighbours is normal, draggable window
  // behaviour) unless that spot is an exact stack, where the best
  // cascade offset wins instead.
  const exactStack = occupied.some((o) => o.x === first.x && o.y === first.y);
  return exactStack ? best : first;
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
      // fitOwned stays absent until the desktop fit actually
      // places the panel (seeded rects are signature-eligible);
      // a user touch before that records false (PR #1373).
    };
  }
  return {
    projectType,
    panels,
    presets: {},
    activePresetName: null,
    viewport: { ...DEFAULT_BOARD_VIEWPORT },
    overviewReturnViewport: null,
  };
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
  // rect untouched. Closed/minimized panels are NOT clamped at
  // all: their placement is decided at summon/restore time, and
  // rewriting a closed fitted tile here destroyed the reopen
  // signature — close Media, widen chat, reopen, and the
  // clamp-shifted origin matched neither the fitted rect nor the
  // current tile, so Media reopened clipped (PR #1373).
  const placedVisible: BoardRect[] = [];
  const ordered = BOARD_PANEL_IDS.map((id) => panels[id]).sort((a, b) => a.z - b.z);
  const rectById = new Map<BoardPanelId, BoardRect>();
  for (const panel of ordered) {
    let rect =
      panel.open && !panel.minimized ? clampRectInsideArea(panel.rect, area) : panel.rect;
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
      // Tidy is a user-invoked arrangement: the fit no longer owns it.
      fitOwned: false,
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

/**
 * Desktop area fit (Larry, 2026-12-25 acceptance FAILED): the fixed
 * design-space defaults (Preview 620 + Files 552 at y=72) waste a
 * 1920 screen and overflow a 1366 one once the chat column takes its
 * share, so the opening camera zoomed everything tiny. Panels still
 * sitting at their untouched inventory defaults were never placed by
 * the user, so they may be tiled to the REAL visible area: Preview
 * takes the larger share, the secondary window the rest, both full
 * height under the slim toolbar, 8px margins — no canvas padding
 * waste. A panel the user moved or resized is never touched: only
 * exact-default rects, rects this fit itself produced (passed via
 * `fittedRects` so a window resize can refit, or recognized as this
 * area's exact tiles after a reload), and panels reopened from a
 * fitted tile (tile origin, inventory size — see reopenedFromTile)
 * are eligible.
 * `area` is the Board region in board coordinates at the opening
 * zoom (container / scale, origin at the board origin — never the
 * panned visible region, or panning would drag the fitted panels
 * along with the camera, PR #1373 P1).
 * Returns rect patches by panel id, empty when nothing is eligible.
 * Pure.
 */
/**
 * True when `rect` is exactly where a fresh default layout seeds this
 * panel (either project type). Seeding itself moves some panels off
 * their inventory rect — World starts at Preview's exact spot, so
 * defaultBoardLayout("game") relocates it — and that seeded spot is
 * still untouched by the user (PR #1373 World claim). Reset Layout
 * also restores these rects, which the fit key watches (below).
 */
let seededRectsCache: Record<BoardPanelId, BoardRect[]> | null = null;
export function isSeededDefaultRect(id: BoardPanelId, rect: BoardRect): boolean {
  if (!seededRectsCache) {
    seededRectsCache = {} as Record<BoardPanelId, BoardRect[]>;
    for (const type of ["website", "game"] as BoardProjectType[]) {
      const layout = defaultBoardLayout(type);
      for (const pid of BOARD_PANEL_IDS) {
        (seededRectsCache[pid] ??= []).push(layout.panels[pid].rect);
      }
    }
  }
  return seededRectsCache[id].some((seeded) => sameRect(rect, seeded));
}

export const DESKTOP_FIT_MARGIN = 8;
export const DESKTOP_FIT_TOP = 48;
export const DESKTOP_FIT_GAP = 8;

export function fitUntouchedDesktopPanels(
  panels: Record<BoardPanelId, BoardPanelState>,
  area: BoardSeedArea,
  fittedRects?: Partial<Record<BoardPanelId, BoardRect>>,
  opts?: { visibleArea?: BoardSeedArea },
): Partial<Record<BoardPanelId, BoardRect>> {
  // Tiling is judged against the board-origin `area` (pan must
  // never drag fitted panels), but RESCUE is judged against what
  // the user can actually see: under pan (-60,-400) a reopened
  // Media at (547,428) is fully visible on screen, and the old
  // origin-based rescue moved it to (496,256) — header at screen
  // y=-144 (PR #1373). Defaults to `area` (unpanned).
  const visible = opts?.visibleArea ?? area;
  const visibleX = visible.x ?? 0;
  const visibleY = visible.y ?? 0;
  if (area.width < BOARD_MIN_PANEL_WIDTH + DESKTOP_FIT_MARGIN * 2 || area.height < 400) return {};
  const originX = area.x ?? 0;
  const originY = area.y ?? 0;
  const usableW = Math.round(area.width) - DESKTOP_FIT_MARGIN * 2;
  const height = Math.max(
    BOARD_MIN_PANEL_HEIGHT,
    Math.round(area.height) - DESKTOP_FIT_TOP - DESKTOP_FIT_MARGIN,
  );
  const y = originY + DESKTOP_FIT_TOP;
  // Fresh 1100px viewport (PR #1375): nav 56 + chat 420 + divider 8
  // + labeled rail ~118 leaves a ~498px Board. The old 640px floor
  // bailed out entirely, untouched defaults stayed design-space
  // sized, and the opening camera zoomed out to ~40% to frame them.
  // Narrow Boards stack the untouched pair vertically at 100%
  // instead; side-by-side splits never squeeze the secondary below
  // the panel minimum width.
  const stacked = usableW < BOARD_MIN_PANEL_WIDTH * 2 + DESKTOP_FIT_GAP;
  // Height floor (PR #1375 short-height claim): the store clamps
  // every committed rect to BOARD_MIN_PANEL_HEIGHT, so a stacked
  // tile shorter than the floor GROWS on commit and overlaps its
  // neighbour — the game triple at a 498x500 Board tiled World and
  // Media at 107px, clamped to 120px over each other. Every share
  // below floors at the panel minimum; Preview (the largest share)
  // gives up height first, and when the Board is too short for the
  // floored stack at all the stack extends past the bottom edge
  // for the opening camera to frame instead of overlapping.
  const previewStackH = Math.min(
    Math.max(BOARD_MIN_PANEL_HEIGHT, Math.round((height - DESKTOP_FIT_GAP) * 0.58)),
    Math.max(BOARD_MIN_PANEL_HEIGHT, height - DESKTOP_FIT_GAP - BOARD_MIN_PANEL_HEIGHT),
  );
  const secondaryStackH = Math.max(
    BOARD_MIN_PANEL_HEIGHT,
    height - DESKTOP_FIT_GAP - previewStackH,
  );
  const previewTripleShare = Math.round((height - DESKTOP_FIT_GAP * 2) * 0.5);
  const secondaryTripleH = Math.max(
    BOARD_MIN_PANEL_HEIGHT,
    Math.round((height - DESKTOP_FIT_GAP * 2 - previewTripleShare) / 2),
  );
  const previewTripleH = Math.max(
    BOARD_MIN_PANEL_HEIGHT,
    height - DESKTOP_FIT_GAP * 2 - secondaryTripleH * 2,
  );
  const previewW = Math.min(
    Math.round((usableW - DESKTOP_FIT_GAP) * 0.58),
    usableW - DESKTOP_FIT_GAP - BOARD_MIN_PANEL_WIDTH,
  );
  const secondaryW = usableW - DESKTOP_FIT_GAP - previewW;
  const secondaryX = originX + DESKTOP_FIT_MARGIN + previewW + DESKTOP_FIT_GAP;
  const secondarySplitH = Math.min(
    Math.max(BOARD_MIN_PANEL_HEIGHT, Math.round((height - DESKTOP_FIT_GAP) * 0.62)),
    Math.max(BOARD_MIN_PANEL_HEIGHT, height - DESKTOP_FIT_GAP - BOARD_MIN_PANEL_HEIGHT),
  );
  const mediaSplitH = Math.max(
    BOARD_MIN_PANEL_HEIGHT,
    height - DESKTOP_FIT_GAP - secondarySplitH,
  );
  // The exact tiles this fit produces for the current area, per
  // role. Recognizing them (not only the caller's fittedRects
  // memory) keeps a persisted tile eligible after a reload, when
  // that memory starts empty.
  const tileRects = (id: BoardPanelId): BoardRect[] => {
    if (id === "preview") {
      return [
        { x: originX + DESKTOP_FIT_MARGIN, y, width: previewW, height },
        { x: originX + DESKTOP_FIT_MARGIN, y, width: usableW, height },
        // Stacked narrow-Board tiles (pair and game triple).
        { x: originX + DESKTOP_FIT_MARGIN, y, width: usableW, height: previewStackH },
        { x: originX + DESKTOP_FIT_MARGIN, y, width: usableW, height: previewTripleH },
      ];
    }
    if (id === "files" || id === "world") {
      return [
        { x: secondaryX, y, width: secondaryW, height },
        { x: secondaryX, y, width: secondaryW, height: secondarySplitH },
        {
          x: originX + DESKTOP_FIT_MARGIN,
          y: y + previewStackH + DESKTOP_FIT_GAP,
          width: usableW,
          height: secondaryStackH,
        },
        {
          x: originX + DESKTOP_FIT_MARGIN,
          y: y + previewTripleH + DESKTOP_FIT_GAP,
          width: usableW,
          height: secondaryTripleH,
        },
      ];
    }
    if (id === "media") {
      return [
        {
          x: secondaryX,
          y: y + secondarySplitH + DESKTOP_FIT_GAP,
          width: secondaryW,
          height: mediaSplitH,
        },
        {
          x: originX + DESKTOP_FIT_MARGIN,
          y: y + previewTripleH + DESKTOP_FIT_GAP * 2 + secondaryTripleH,
          width: usableW,
          height: secondaryTripleH,
        },
      ];
    }
    return [];
  };
  // Reopened-from-tile signature (PR #1373 reopened Media claim):
  // openPanel keeps a closed panel's position but restores its
  // inventory size, so a panel closed at its fitted tile reopens at
  // the tile origin with the inventory size — Media at (547, 428)
  // sized 436x400 on a 940x664 Board, past the right and bottom
  // edges. That rect matches neither the tile nor the fitted rect,
  // so the fit read it as a user-moved blocker and left it
  // offscreen. The signature is exact: tile/fitted origin plus
  // inventory size. A panel the user dragged elsewhere never
  // matches, so user placements stay untouched.
  const reopenedFromTile = (id: BoardPanelId): boolean => {
    const panel = panels[id];
    if (!panel.open || panel.minimized || panel.maximized) return false;
    // Explicit ownership (PR #1373): a panel the user touched is
    // never claimed by signature — user-resized Files reopened at
    // its tile origin and user-moved Media on its tile row both
    // matched the signatures below and snapped back / forgot the
    // user's position. A fit-owned panel needs no signature: its
    // reopen rect is the fit's own tile with the inventory size
    // restored by openPanel, wherever the Board size now stands.
    if (panel.fitOwned === false) return false;
    if (panel.fitOwned === true) return true;
    const def = boardDefinition(id).defaultRect;
    if (panel.rect.width !== def.width || panel.rect.height !== def.height) return false;
    const fitted = fittedRects?.[id];
    const candidates = [...(fitted ? [fitted] : []), ...tileRects(id)];
    return candidates.some((tile) => {
      if (panel.rect.x === tile.x && panel.rect.y === tile.y) return true;
      // Already-persisted clamp shift (layouts saved before the
      // clamp stopped rewriting closed panels): the shrink rescue
      // shifted the closed tile left/up, then reopen restored the
      // inventory size at the shifted origin — Media (495,428)
      // 436x400 on an 880 Board. Signature: still on the tile row
      // (or column), shifted only toward the origin, and now
      // overflowing the edge the clamp was protecting. A panel
      // the user dragged to a different row never matches.
      const overflowsRight =
        panel.rect.x + panel.rect.width > visibleX + Math.round(visible.width);
      const overflowsBottom =
        panel.rect.y + panel.rect.height > visibleY + Math.round(visible.height);
      return (
        (panel.rect.y === tile.y && panel.rect.x < tile.x && overflowsRight) ||
        (panel.rect.x === tile.x && panel.rect.y < tile.y && overflowsBottom) ||
        (panel.rect.x < tile.x && panel.rect.y < tile.y && overflowsRight && overflowsBottom)
      );
    });
  };
  const eligible = (id: BoardPanelId): boolean => {
    const panel = panels[id];
    if (!panel.open || panel.minimized || panel.maximized) return false;
    // Explicit ownership first (PR #1373): user-touched panels are
    // never eligible whatever their rect matches; fit-owned panels
    // stay eligible across reloads and Board sizes where no rect
    // signature or in-memory fitted rect survives. Signatures below
    // are only the legacy fallback for layouts saved before
    // ownership was persisted.
    if (panel.fitOwned === false) return false;
    if (panel.fitOwned === true) return true;
    const def = boardDefinition(id).defaultRect;
    const fitted = fittedRects?.[id];
    // Clamp-shifted fitted panel: the shrink rescue shifted an
    // OPEN fitted tile left/up (size unchanged, edge flush with
    // the visible region). It is still fit-owned — treating it
    // as user-moved blocked retiling of the whole column when
    // Media reopened after a chat widen (PR #1373 matrix).
    const clampShiftedFitted =
      fitted !== undefined &&
      panel.rect.width === fitted.width &&
      panel.rect.height === fitted.height &&
      panel.rect.x <= fitted.x &&
      panel.rect.y <= fitted.y &&
      (panel.rect.x + panel.rect.width >=
        visibleX + Math.round(visible.width) - DESKTOP_FIT_MARGIN ||
        panel.rect.y + panel.rect.height >=
          visibleY + Math.round(visible.height) - DESKTOP_FIT_MARGIN);
    return (
      sameRect(panel.rect, def) ||
      isSeededDefaultRect(id, panel.rect) ||
      (fitted ? sameRect(panel.rect, fitted) : false) ||
      clampShiftedFitted ||
      tileRects(id).some((tile) => sameRect(panel.rect, tile)) ||
      reopenedFromTile(id)
    );
  };
  // A reopened-from-tile panel the tiling itself does not place
  // (its tile partner is closed, Preview was user-moved, or a
  // blocker vetoes the fit) still must not sit past the Board
  // edges: pull it fully inside, keeping its full inventory size.
  // Onscreen reopened panels keep their exact rect.
  const rescuedRect = (id: BoardPanelId): BoardRect | null => {
    const panel = panels[id];
    if (!panel.open || panel.minimized || panel.maximized) return null;
    const rect = panel.rect;
    const overflows =
      rect.x < visibleX + DESKTOP_FIT_MARGIN ||
      rect.y < visibleY + DESKTOP_FIT_MARGIN ||
      rect.x + rect.width > visibleX + Math.round(visible.width) - DESKTOP_FIT_MARGIN ||
      rect.y + rect.height > visibleY + Math.round(visible.height) - DESKTOP_FIT_MARGIN;
    if (!overflows) return null;
    // Fit-owned signatures only — a user-moved panel keeps its
    // rect even when clipped. Three families: reopened from a
    // tile (above), untouched inventory/seeded rect summoned
    // onto a smaller Board (website Media at 1152,384 on a 940
    // Board — header controls past the edge), and a stale tile
    // from a wider Board restored after shrink+reload (bottom
    // edge still flush at the fit margin, origin in the
    // secondary half, right edge now past the Board).
    const def = boardDefinition(id).defaultRect;
    const untouched = sameRect(rect, def) || isSeededDefaultRect(id, rect);
    const staleTile =
      rect.y + rect.height === originY + Math.round(area.height) - DESKTOP_FIT_MARGIN &&
      rect.x >= originX + Math.round(area.width) / 2 &&
      rect.x + rect.width > visibleX + Math.round(visible.width) - DESKTOP_FIT_MARGIN;
    // User-owned panels are never rescued, even clipped at a
    // signature rect; fit-owned panels always are (reopenedFromTile
    // already encodes both). Legacy layouts use the signatures.
    if (panel.fitOwned === false) return null;
    if (panel.fitOwned !== true && !reopenedFromTile(id) && !untouched && !staleTile) return null;
    return clampRectInsideArea(rect, {
      x: visibleX + DESKTOP_FIT_MARGIN,
      y: visibleY + DESKTOP_FIT_MARGIN,
      width: Math.round(visible.width) - DESKTOP_FIT_MARGIN * 2,
      height: Math.round(visible.height) - DESKTOP_FIT_MARGIN * 2,
    });
  };
  const finish = (
    patches: Partial<Record<BoardPanelId, BoardRect>>,
  ): Partial<Record<BoardPanelId, BoardRect>> => {
    const next = { ...patches };
    for (const id of ["preview", "files", "world", "media"] as BoardPanelId[]) {
      if (next[id]) continue;
      const rescued = rescuedRect(id);
      if (rescued) next[id] = rescued;
    }
    return next;
  };
  // Website: Preview + Files. Game: Preview + World (Media summoned).
  const secondary: BoardPanelId | null = eligible("files")
    ? "files"
    : eligible("world")
      ? "world"
      : null;
  if (!eligible("preview")) return finish({});
  // Open windows this fit does not move are blockers, never victims
  // (PR #1373 P1): a Files window the shrink-rescue clamp shifted a
  // few px no longer matches its fitted rect, so it reads as
  // user-moved — expanding Preview across it buried Files. Chat is
  // excluded: in the hybrid it is the fixed column, not a board
  // window, and its ghost rect must not constrain the fit.
  // Game seeds THREE untouched windows (Preview, Media, World):
  // Media tiles under World in the secondary column instead of
  // blocking the fit or being buried by it (PR #1373 World claim).
  const tertiary: BoardPanelId | null =
    secondary === "world" && eligible("media") ? "media" : null;
  // A reopened-from-tile blocker is judged at its rescued rect —
  // where finish() will actually land it — not its offscreen rect.
  const blockers = BOARD_PANEL_IDS.filter(
    (id) =>
      id !== "preview" &&
      id !== "chat" &&
      id !== secondary &&
      id !== tertiary &&
      panels[id].open &&
      !panels[id].minimized,
  ).map((id) => rescuedRect(id) ?? panels[id].rect);
  if (!secondary) {
    let rect: BoardRect = { x: originX + DESKTOP_FIT_MARGIN, y, width: usableW, height };
    for (const blocker of blockers) {
      if (!rectsOverlap(rect, blocker)) continue;
      if (blocker.x - DESKTOP_FIT_GAP - rect.x >= BOARD_MIN_PANEL_WIDTH) {
        rect = { ...rect, width: blocker.x - DESKTOP_FIT_GAP - rect.x };
      } else if (blocker.y - DESKTOP_FIT_GAP - rect.y >= BOARD_MIN_PANEL_HEIGHT) {
        rect = { ...rect, height: blocker.y - DESKTOP_FIT_GAP - rect.y };
      } else {
        return finish({});
      }
    }
    return finish({ preview: rect });
  }
  const secondaryH = tertiary ? secondarySplitH : height;
  const patches: Partial<Record<BoardPanelId, BoardRect>> = stacked
    ? {
        preview: {
          x: originX + DESKTOP_FIT_MARGIN,
          y,
          width: usableW,
          height: tertiary ? previewTripleH : previewStackH,
        },
        [secondary]: {
          x: originX + DESKTOP_FIT_MARGIN,
          y: y + (tertiary ? previewTripleH : previewStackH) + DESKTOP_FIT_GAP,
          width: usableW,
          height: tertiary ? secondaryTripleH : secondaryStackH,
        },
      }
    : {
        preview: { x: originX + DESKTOP_FIT_MARGIN, y, width: previewW, height },
        [secondary]: {
          x: secondaryX,
          y,
          width: secondaryW,
          height: secondaryH,
        },
      };
  if (tertiary) {
    patches[tertiary] = stacked
      ? {
          x: originX + DESKTOP_FIT_MARGIN,
          y: y + previewTripleH + DESKTOP_FIT_GAP * 2 + secondaryTripleH,
          width: usableW,
          height: secondaryTripleH,
        }
      : {
          x: secondaryX,
          y: y + secondaryH + DESKTOP_FIT_GAP,
          width: secondaryW,
          height: mediaSplitH,
        };
  }
  // A third open window already sitting in the tile area keeps its
  // place: skip the fit rather than bury it under a tiled panel.
  for (const blocker of blockers) {
    if (Object.values(patches).some((rect) => rect && rectsOverlap(rect, blocker))) {
      return finish({});
    }
  }
  return finish(patches);
}
