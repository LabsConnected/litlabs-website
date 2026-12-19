/**
 * Board — shared types (plan §2, BOARD-MODE-AND-FILEWRITE-BUILD-PLAN
 * 2026-11-14, B1/B2 + Larry's approved additions; board-only rebuild
 * 2026-11-14 per BOARD-BLUEPRINT.md).
 *
 * The board IS the Studio: it fills the whole window and every surface —
 * chat included — lives on it as a floating panel on a dotted
 * infinite-feel canvas. Panels are arranged only by the user's own hand
 * (or by LiTT on the user's explicit in-chat ask — the one approved
 * exception; the system never moves panels on its own initiative).
 */

export type BoardPanelId =
  | "chat"
  | "preview"
  | "code"
  | "terminal"
  | "files"
  | "health"
  | "deploy"
  | "media"
  | "browser"
  | "activity"
  | "jobs"
  | "world";

export type BoardProjectType = "website" | "game";

export interface BoardRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BoardPanelState {
  id: BoardPanelId;
  rect: BoardRect;
  /** Stacking order — higher is closer to the front. */
  z: number;
  open: boolean;
  minimized: boolean;
  maximized: boolean;
  /** Rect to restore to when un-maximizing / restoring from the tray. */
  restoreRect: BoardRect | null;
}

export interface BoardViewport {
  panX: number;
  panY: number;
  /** 1 = 100%. The zoom-out overview drives this below 1. */
  scale: number;
}

/** A named, user-saved arrangement (additions: multiple presets, not one). */
export interface BoardPreset {
  name: string;
  savedAt: number;
  panels: Record<BoardPanelId, BoardPanelState>;
}

export interface BoardLayoutState {
  projectType: BoardProjectType;
  panels: Record<BoardPanelId, BoardPanelState>;
  presets: Record<string, BoardPreset>;
  activePresetName: string | null;
  viewport: BoardViewport;
  /** Viewport captured when the zoom-out overview engaged, for return. */
  overviewReturnViewport: BoardViewport | null;
  /**
   * The Deck (Larry, 2026-12-18, Option A of the Studio Board
   * Mockups): how the panels record above is PRESENTED. Desktop
   * shows two tool windows side by side (the slots); the phone
   * shows exactly one (mobileActive). The panels record itself is
   * never rewritten by the Deck — a saved layout with eight windows
   * open keeps all eight panels, their rects and their state; the
   * Deck only decides which of them are on screen, so nothing a
   * user arranged is ever lost to the presentation.
   *
   * Optional because a layout object can predate the Deck — every
   * reader goes through `boardDeckOf`, which derives the Deck from
   * the panels when it is absent (the store's v7 migration does
   * the same for persisted state).
   */
  deck?: BoardDeckState;
}

/**
 * The seven Board tools, in the frozen order of the Board Tools
 * Contract (Larry, 2026-12-17) and Larry's Deck conditions
 * (2026-12-18): Preview, Images, Files, Code, Browser, Terminal,
 * Deploy. These ids — and only these — appear in the phone tool
 * strip and the desktop Deck toolbar, each exactly once. Jobs,
 * Activity, Checks and World stay Board windows, summoned from the
 * Layout menu / phone More sheet as before; they are not strip
 * tools.
 */
export const BOARD_DECK_TOOL_IDS: BoardPanelId[] = [
  "preview",
  "media",
  "files",
  "code",
  "browser",
  "terminal",
  "deploy",
];

/**
 * Deck presentation state for one scope (see BoardLayoutState.deck).
 *
 * Desktop: `slots` holds the tool shown in each of the two side-by-
 * side windows (null = an honestly empty slot); a tool can sit in
 * at most one slot, so a tool — Preview above all — can never
 * appear twice. `activeSlot` is the slot the toolbar targets.
 * `expandedSlot` is the Deck's maximize: that slot fills the whole
 * board area while the other stays mounted, hidden, state intact.
 *
 * Phone: `mobileActive` is the ONE window the phone shows. Every
 * open panel stays mounted (hidden, never unmounted) so switching
 * tools loses nothing.
 */
export interface BoardDeckState {
  slots: [BoardPanelId | null, BoardPanelId | null];
  activeSlot: 0 | 1;
  /** Slot 1's share of the board width (the divider position). */
  slotRatio: number;
  mobileActive: BoardPanelId;
  expandedSlot: 0 | 1 | null;
}

export interface BoardPanelDefinition {
  id: BoardPanelId;
  title: string;
  defaultRect: BoardRect;
  /** Open in the default layout for this project type. */
  defaultOpenFor: BoardProjectType[];
  /** One-line honest note about what binds here in B3 (no fake systems). */
  bindingNote: string;
}

/**
 * Panel ids retired by the 2026-11-16 layout spec (Amendments 2–4):
 * Inspector folded away (its keepers — approvals, changes, plans — live
 * in the Chat panel's Jobs tab), and Plan / Canvas moved inside the
 * Code box. Persisted layouts and presets may still carry these ids;
 * the store migration drops them gracefully. Game World ("world")
 * stays its own panel — Larry has not decided its fate.
 */
export const REMOVED_BOARD_PANEL_IDS: readonly string[] = ["inspector", "plan", "canvas"];

/**
 * Chat's pre-centering default rect. This exact value is the
 * "untouched default" signature the layout v5 migration matches on: a
 * persisted chat panel still sitting at precisely this rect was never
 * moved by the user, so the migration may recenter it. Do NOT change
 * this constant without updating the migration to match the OLD value.
 */
export const BOARD_CHAT_UNTOUCHED_DEFAULT_RECT: BoardRect = {
  x: 16,
  y: 16,
  width: 404,
  height: 768,
};

/** The board's design-space area (~1640×800). The layout migration has
 *  no live board area to center against, so it seeds chat centered in
 *  this space; the live board rescues it into view like any panel. */
export const BOARD_DESIGN_AREA = { width: 1640, height: 800 } as const;

/**
 * The panel inventory. Order here is the board toolbar order — the
 * mockup's pill toolbar (Chat, Preview, Code, Terminal, Files, Checks,
 * Deploy, Media, Browser) first, then the remaining panels.
 *
 * Default rects live in a ~1640×800 board coordinate space and mirror
 * Larry's Command Center mockup (1672×941): Chat left full-height,
 * Preview center-large sitting LOWER than the old top-aligned default
 * (y=72, clear of the floating toolbar, drag handle and close button
 * plainly visible), Terminal / Logs under Preview, Files right-top,
 * Media right-bottom. Every default rect fits inside the design space —
 * no panel peeks in from off-canvas (the right-edge strip defect).
 */
export const BOARD_PANEL_INVENTORY: BoardPanelDefinition[] = [
  {
    id: "chat",
    title: "Chat",
    // Stays at the pre-centering default on purpose: this value IS the
    // untouched-default signature the v5 migration matches on (see
    // BOARD_CHAT_UNTOUCHED_DEFAULT_RECT). New scopes are recentered by
    // the migration / area-aware seed, not by changing this constant.
    defaultRect: { ...BOARD_CHAT_UNTOUCHED_DEFAULT_RECT },
    defaultOpenFor: ["website", "game"],
    bindingNote:
      "Binds to the LiTT Command Center — the real conversation (transcript + composer) with Chat / Files tabs and New Chat inside the panel.",
  },
  {
    id: "preview",
    // Contract rename (Board Tools Contract, Larry 2026-12-17;
    // Deck condition, 2026-12-18): the window is named "Preview" —
    // "Static View" is retired everywhere the Board names windows.
    title: "Preview",
    defaultRect: { x: 436, y: 72, width: 700, height: 532 },
    defaultOpenFor: ["website", "game"],
    bindingNote: "Binds to StudioPreviewPanel — the real active project, live.",
  },
  {
    id: "code",
    title: "Code",
    // The board's left column (live defect, Duet 2026-12-17): Code
    // used to seed at Preview's exact rect at 1120×720, so summoning
    // it landed the largest window on the board directly on top of
    // Static View and Media — no placement inside the design area
    // could avoid covering them at that size. In the hybrid shell
    // the chat lives in its own column OUTSIDE the board, so the
    // board's left column is the one slot that tiles beside the
    // other default windows (Preview center, Files/Media right):
    // Code opens there, beside them, never stacked over them. The
    // user can still drag it anywhere or maximize it — this is only
    // the size/position it OPENS with.
    defaultRect: { x: 16, y: 72, width: 404, height: 712 },
    defaultOpenFor: [],
    bindingNote: "Binds to the Studio Code surface on the shared project store.",
  },
  {
    id: "terminal",
    // One of the seven Deck tool names (Larry, 2026-12-18):
    // "Terminal", not "Terminal / Logs".
    title: "Terminal",
    defaultRect: { x: 436, y: 620, width: 700, height: 164 },
    // Closed until requested (Studio Finish Spec, Larry 2026-11-14):
    // the terminal never opens on its own in the default layout — the
    // user summons it from the toolbar when they want it.
    defaultOpenFor: [],
    bindingNote: "Binds to sandbox exec + logs (interactive PTY is its own lane, D1).",
  },
  {
    id: "files",
    title: "Files",
    defaultRect: { x: 1152, y: 72, width: 436, height: 296 },
    defaultOpenFor: ["website"],
    bindingNote: "Binds to StudioProjectFiles — the project files' one board home.",
  },
  {
    id: "health",
    title: "Checks",
    defaultRect: { x: 1152, y: 72, width: 436, height: 296 },
    defaultOpenFor: [],
    bindingNote:
      "Binds to StudioHealthPanel in checks mode — the board's ONE home for Checks (the Inspector's duplicate Checks tab is not carried into the board).",
  },
  {
    id: "deploy",
    title: "Deploy",
    defaultRect: { x: 1152, y: 384, width: 436, height: 260 },
    defaultOpenFor: [],
    bindingNote: "Binds to StudioDeploySurface — the real deploy path only.",
  },
  {
    id: "media",
    // Contract rename (Board Tools Contract, Larry 2026-12-17;
    // Deck condition, 2026-12-18): the window is named "Images" —
    // "Media" is retired everywhere the Board names windows.
    title: "Images",
    defaultRect: { x: 1152, y: 384, width: 436, height: 400 },
    defaultOpenFor: ["website", "game"],
    bindingNote:
      "One panel for images, video and music — the real Asset Lake (GET /api/assets), thumbnails plus viewer/player, and the asset composer.",
  },
  {
    id: "browser",
    title: "Browser",
    defaultRect: { x: 436, y: 72, width: 860, height: 560 },
    defaultOpenFor: [],
    bindingNote: "An embedded web view on the board — look things up without leaving Studio.",
  },
  {
    id: "activity",
    title: "Activity",
    defaultRect: { x: 1152, y: 384, width: 436, height: 320 },
    defaultOpenFor: [],
    bindingNote: "Binds to StudioActivityPanel — its own board panel, never a chat tab.",
  },
  {
    id: "jobs",
    title: "Jobs",
    defaultRect: { x: 1152, y: 72, width: 436, height: 400 },
    // Closed until requested, like Terminal and Activity: Jobs is a
    // window the user summons (Layout menu on desktop, the More
    // sheet on the phone), never a default-open panel.
    defaultOpenFor: [],
    bindingNote:
      "Binds to ChatJobsView — the real run state (plan steps, live task steps, checks summary, approvals, changes), the same shared body the chat panel's Jobs tab renders. Jobs is its own Board window (Larry, 2026-12-18: 'Job is supposed to be it's own window not in hamburger').",
  },
  {
    id: "world",
    title: "World",
    defaultRect: { x: 436, y: 72, width: 700, height: 532 },
    defaultOpenFor: ["game"],
    bindingNote:
      "Larry's World panel: the project running live full-bleed with his facecam overlay (camera off by default, his hand only). Streaming/recording are later steps, not v1.",
  },
];

export const BOARD_PANEL_IDS: BoardPanelId[] = BOARD_PANEL_INVENTORY.map((p) => p.id);

/** Violet — the board's accent voice in Larry's Command Center mockup
 *  (active toolbar pill, Generate, active Media tab, modified badges).
 *  Green stays reserved for status signals; pink is not used anywhere. */
export const BOARD_ACCENT_VIOLET = "#7C3AED";

export const BOARD_MIN_PANEL_WIDTH = 240;
/** Smallest usable panel height — a floor for legibility, not a lock:
 *  the bottom edge (and every other edge) resizes freely above it. */
export const BOARD_MIN_PANEL_HEIGHT = 120;

export function boardDefinition(id: BoardPanelId): BoardPanelDefinition {
  const def = BOARD_PANEL_INVENTORY.find((p) => p.id === id);
  if (!def) throw new Error(`Unknown board panel: ${id}`);
  return def;
}

/** Scope key for per-user + per-project layouts in the store. */
export function boardScopeKey(userId: string, projectId: string): string {
  return `${userId}::${projectId}`;
}

/**
 * The board scope's project id when NO project is selected (live
 * defect, Larry 2026-12-17): "No project selected" is a steady state,
 * not a loading transient, so the board still mounts — under this
 * sentinel scope, with real panel chrome and a "Select or start a
 * project" empty state inside each panel instead of the retired
 * entry skeleton's blank placeholder windows. The sentinel can never
 * collide with a real project id, and the layout a user arranges in
 * this scope stays theirs, separate from every project's layout.
 */
export const BOARD_NO_PROJECT_ID = "__no-project__";
