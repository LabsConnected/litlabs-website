"use client";

/**
 * StudioBoard — the board IS Studio (board-only rebuild, 2026-11-14;
 * the Deck, Larry 2026-12-18).
 *
 * Hybrid composition (Larry, 2026-12-17): the chat is NOT a board
 * panel. CommandStudio renders it as the fixed left column beside
 * this board, so the board never renders, summons, minimizes or
 * lists a "chat" panel — a saved layout may still carry chat panel
 * state, kept in the store untouched, but hybrid rendering ignores
 * it.
 *
 * The Deck (Larry, 2026-12-18, Option A of the Studio Board
 * Mockups, approved with conditions) is how the board presents its
 * windows:
 *
 * - Desktop: chat left (the shell's column), two tool windows side
 *   by side on the board, split by a draggable divider. The pill
 *   toolbar carries the seven tools (Preview, Images, Files, Code,
 *   Browser, Terminal, Deploy) and assigns them to the active slot;
 *   a tool lives in at most one slot, so nothing — Preview above
 *   all — can ever appear twice. Every open window stays MOUNTED:
 *   the ones not in a slot are parked hidden, so switching tools
 *   never loses scroll, drafts or preview state. A slot's maximize
 *   expands it across the whole board while the other slot stays
 *   mounted underneath.
 * - Phone: exactly ONE window, full width, switched by the tool
 *   strip at the bottom (Chat returns to the chat column; then the
 *   seven tools, each exactly once, no sideways scrolling). The
 *   remaining windows (Checks, Activity, Jobs, World) live in the
 *   More sheet, as Jobs did when it became a Board window
 *   (2026-12-18). Open windows stay mounted and hidden, never
 *   unmounted, so their state survives switching.
 *
 * A saved layout is data, not a presentation: a layout saved with
 * eight windows open keeps all eight panels, rects and state in
 * the store — the Deck only decides which of them are on screen
 * (the store's v7 migration derives the Deck from the saved front
 * windows). Nothing about a saved arrangement is rewritten by
 * presenting it.
 *
 * Panels render their real systems through `renderPanel`; without
 * it, each panel shows an honest slot stating what binds there. No
 * fake systems are rendered.
 */

import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  Activity,
  Briefcase,
  ClipboardCheck,
  Code2,
  FolderOpen,
  Gamepad2,
  Globe,
  Image as ImageIcon,
  LayoutGrid,
  MessageSquare,
  Monitor,
  MoreHorizontal,
  Rocket,
  Settings as SettingsIcon,
  SquareTerminal,
  type LucideIcon,
} from "lucide-react";
import { useTheme } from "@/context/ThemeContext";
import { useBoardLayoutStore } from "../../stores/useBoardLayoutStore";
import {
  BOARD_PANEL_STATUS_COLORS,
  useBoardPanelStatusStore,
  type BoardPanelStatus,
} from "../../stores/useBoardPanelStatusStore";
import { useExecutionStore } from "../../stores/useExecutionStore";
import {
  TERMINAL_LOG_KIND_COLORS,
  useTerminalLogStore,
} from "../../stores/useTerminalLogStore";
import BoardPanel, { beginNoSelectDrag } from "./BoardPanel";
import BoardSettingsMenu from "./BoardSettingsMenu";
import { boardDeckOf } from "./board-layout";
import {
  BOARD_ACCENT_VIOLET,
  BOARD_DECK_TOOL_IDS,
  BOARD_PANEL_IDS,
  boardDefinition,
  boardScopeKey,
  type BoardPanelId,
  type BoardPanelState,
  type BoardProjectType,
} from "./board-types";

const PANEL_ICONS: Record<BoardPanelId, LucideIcon> = {
  chat: MessageSquare,
  preview: Monitor,
  code: Code2,
  terminal: SquareTerminal,
  files: FolderOpen,
  health: ClipboardCheck,
  deploy: Rocket,
  media: ImageIcon,
  browser: Globe,
  activity: Activity,
  jobs: Briefcase,
  world: Gamepad2,
};

/**
 * Panels that live in the Layout menu (desktop) and the phone More
 * sheet rather than the seven-tool strip. Jobs is its own Board
 * window (Larry, 2026-12-18), summoned from this menu on desktop
 * and from the phone's More sheet — never the strip. Activity and
 * World keep their standing homes here too, and Checks (the health
 * panel) joins them: the strip is exactly the seven Deck tools, so
 * every remaining window needs this one other door. Plan and Canvas
 * & Design stay retired into the Code box (Amendment 4).
 */
const MENU_PANELS: BoardPanelId[] = ["health", "activity", "jobs", "world"];

export const BOARD_MIN_SCALE = 0.25;
export const BOARD_MAX_SCALE = 2;

/** Ctrl+wheel zoom step for the retired free-canvas camera. The Deck
 *  has no pan/zoom world — the helper stays because Board Settings
 *  still stores the zoom preferences and its unit tests pin this
 *  math. */
export function zoomScale(current: number, deltaY: number): number {
  const next = current * Math.exp(-deltaY * 0.0015);
  return Math.min(BOARD_MAX_SCALE, Math.max(BOARD_MIN_SCALE, next));
}

export interface StudioBoardProps {
  userId: string;
  projectId: string;
  projectType?: BoardProjectType;
  /** Binding hook: render the real system for a panel. */
  renderPanel?: (id: BoardPanelId) => ReactNode;
  /**
   * No project is selected (live defect, Larry 2026-12-17): panels
   * keep their real chrome — title bar, minimize, close — but their
   * content is the plain "Select or start a project" empty state,
   * never a bound system running on an empty project id and never
   * a blank shell. The board is summoned under the
   * BOARD_NO_PROJECT_ID scope in this state.
   */
  noProject?: boolean;
  /**
   * Contract actions for the no-project empty state (Board contract:
   * every unavailable surface explains why AND offers the next step —
   * Larry, 2026-12-18: "im fighting the project option again"). When
   * provided, the empty state renders working Pick / Start buttons
   * instead of dead-ending at bare text. Optional so standalone board
   * mounts keep the plain state.
   */
  onPickProject?: () => void;
  onStartProject?: () => void;
  /**
   * Hybrid phone stack: the strip's Chat entry returns to the chat
   * column (the board is a sheet over it) instead of summoning a
   * chat panel — there is no chat panel anymore.
   */
  onReturnToChat?: () => void;
}

export default function StudioBoard({
  userId,
  projectId,
  projectType = "website",
  renderPanel,
  noProject = false,
  onPickProject,
  onStartProject,
  onReturnToChat,
}: StudioBoardProps) {
  const { tokens } = useTheme();
  const scope = boardScopeKey(userId, projectId);
  const ensureScope = useBoardLayoutStore((s) => s.ensureScope);
  const layout = useBoardLayoutStore((s) => s.scopes[scope] ?? null);
  const store = useBoardLayoutStore;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const slotsRowRef = useRef<HTMLDivElement | null>(null);
  const [presetName, setPresetName] = useState("");
  const [layoutMenuOpen, setLayoutMenuOpen] = useState(false);
  // Phone layout (Studio Finish Spec, Larry 2026-11-14; widened to
  // the whole mobile tier, Larry 2026-12-17): below 1024px — phones
  // AND small tablets, the same boundary as the Studio mobile tier —
  // the board presents the Deck's one window instead of the desktop
  // two-slot split.
  const [narrow, setNarrow] = useState(false);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [offline, setOffline] = useState(false);
  // Board background context menu (Kimi wiring item 10): viewport
  // coordinates of the right-click, or null when closed.
  const [boardMenu, setBoardMenu] = useState<{ x: number; y: number } | null>(null);
  // Phone terminal peek strip (Kimi wiring item 12): the terminal's
  // most recent real log line, from the shared terminal log store.
  const lastTerminalLog = useTerminalLogStore((s) =>
    s.entries.length > 0 ? s.entries[s.entries.length - 1] : null,
  );

  useEffect(() => {
    if (!boardMenu) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setBoardMenu(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [boardMenu]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(max-width: 1023px)");
    const apply = () => setNarrow(query.matches);
    apply();
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    setOffline(!window.navigator.onLine);
    const goOffline = () => setOffline(true);
    const goOnline = () => setOffline(false);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
    };
  }, []);

  useEffect(() => {
    ensureScope(userId, projectId, projectType);
  }, [ensureScope, userId, projectId, projectType]);

  // Kimi wiring item 2: panel header statuses. These two store hooks
  // must stay ABOVE the layout early return — hooks cannot appear after
  // a conditional return. The chat status derives from the execution
  // store (the same source the chat panel reads); every other panel
  // publishes its own status into the panel-status store. Nothing is
  // blended into an aggregate.
  const panelStatuses = useBoardPanelStatusStore((s) => s.statuses);
  const chatRunning = useExecutionStore((s) => s.isRunning);

  if (!layout) return null;
  const deck = boardDeckOf(layout);
  // Panel header status dots (Kimi wiring item 2): the store hooks
  // live above the layout early return; here we only derive values.
  const chatStatus: BoardPanelStatus | null = chatRunning
    ? { tone: "working", label: "LiTT is working", pulse: true }
    : null;
  const statusForPanel = (id: BoardPanelId): BoardPanelStatus | null =>
    id === "chat" ? chatStatus : panelStatuses[id] ?? null;
  // Every window on screen or parked behind the strip: open and not
  // minimized, chat excluded (hybrid — it is the shell's column).
  const openPanels = BOARD_PANEL_IDS.map((id) => layout.panels[id]).filter(
    (p) => p.id !== "chat" && p.open && !p.minimized,
  );
  const minimized = BOARD_PANEL_IDS.map((id) => layout.panels[id]).filter(
    (p) => p.id !== "chat" && p.open && p.minimized,
  );
  const isOnScreen = (p: BoardPanelState) => p.open && !p.minimized;
  // Desktop slots, defensively resolved: a slot whose panel was
  // closed or minimized out from under it (the store repairs this
  // on every close/minimize; this is the belt to its braces) reads
  // as an honestly empty slot, never a stale window.
  const slotPanel = (slot: 0 | 1): BoardPanelState | null => {
    const id = deck.slots[slot];
    if (!id) return null;
    const panel = layout.panels[id];
    return panel && isOnScreen(panel) ? panel : null;
  };
  const expandedPanel = deck.expandedSlot !== null ? slotPanel(deck.expandedSlot) : null;
  const visibleSlotPanels: BoardPanelState[] =
    deck.expandedSlot !== null
      ? expandedPanel
        ? [expandedPanel]
        : []
      : ([slotPanel(0), slotPanel(1)].filter(Boolean) as BoardPanelState[]);
  const visibleSlotIds = new Set(visibleSlotPanels.map((p) => p.id));
  // Every other open window is parked: mounted and hidden in the
  // same render list (see the desktop Deck below), state fully
  // preserved, one strip/toolbar tap away from a slot.
  // The phone's one window, defensively resolved the same way.
  const mobilePanel = ((): BoardPanelState | null => {
    const active = layout.panels[deck.mobileActive];
    if (active && active.id !== "chat" && isOnScreen(active)) return active;
    return (
      openPanels.slice().sort((a, b) => b.z - a.z)[0] ?? null
    );
  })();
  const frontPanelId = narrow
    ? (mobilePanel?.id ?? null)
    : (slotPanel(deck.activeSlot)?.id ??
      slotPanel((1 - deck.activeSlot) as 0 | 1)?.id ??
      null);
  const presetNames = Object.keys(layout.presets).sort();
  const menuButton =
    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[11px] font-medium transition-colors hover:bg-black/5";

  /** Return to the chat column (hybrid phone stack): the board
   *  hands the screen back — no panel opens, no layout state moves. */
  const returnToChat = () => {
    setMobileSheetOpen(false);
    onReturnToChat?.();
  };

  /**
   * Summon a window onto the screen. One path for the toolbar, the
   * strip, the menus and the tray: the store's open/restore actions
   * surface the panel in the Deck — the phone's one window, and the
   * active desktop slot (a panel living in the other slot swaps
   * into the active one; it never duplicates).
   */
  const summon = (id: BoardPanelId) => {
    // Chat is the fixed left column in the hybrid — never a panel.
    // A chat summon is the return-to-chat path, nothing more.
    if (id === "chat") {
      returnToChat();
      return;
    }
    const panel = layout.panels[id];
    if (panel.minimized) store.getState().restorePanel(scope, id);
    else store.getState().openPanel(scope, id);
  };

  /** Phone strip / More-sheet switch: summon, then close the sheet.
   *  The panel is never unmounted by a switch, so its internal state
   *  (drafts, scroll, preview) survives. */
  const switchToPanel = (id: BoardPanelId) => {
    summon(id);
    setMobileSheetOpen(false);
  };

  /** The divider drag: slot 1's share of the row follows the
   *  pointer; the store clamps it to the usable band. Pointer
   *  capture for the same reason as BoardPanel's drag sessions —
   *  a drag crossing the Preview iframe must not lose the gesture. */
  const onDividerPointerDown = (event: ReactPointerEvent) => {
    const row = slotsRowRef.current;
    if (!row) return;
    const captureTarget = event.currentTarget as HTMLElement;
    if (typeof captureTarget.setPointerCapture === "function") {
      try {
        captureTarget.setPointerCapture(event.pointerId);
      } catch {
        // Non-active pointer / jsdom — window listeners still apply.
      }
    }
    const releaseNoSelect = beginNoSelectDrag();
    const onMove = (move: PointerEvent) => {
      if (move.pointerId !== event.pointerId) return;
      const rect = row.getBoundingClientRect();
      if (rect.width <= 0) return;
      store.getState().setDeckSlotRatio(scope, (move.clientX - rect.left) / rect.width);
    };
    const onEnd = (up: PointerEvent) => {
      if (up.pointerId !== event.pointerId) return;
      releaseNoSelect();
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  };

  const panelBody = (panel: BoardPanelState): ReactNode => {
    if (noProject) {
      return (
        <div
          data-testid={`board-panel-no-project-${panel.id}`}
          className="flex h-full flex-col items-center justify-center gap-1 p-4 text-center"
        >
          <p className="text-xs font-semibold" style={{ color: tokens.text }}>
            Select or start a project
          </p>
          <p className="max-w-[240px] text-[11px] leading-4" style={{ color: tokens.textMuted }}>
            This panel works on a project. Pick a project, start a
            new one, or describe what you want to build in the chat.
          </p>
          {(onPickProject || onStartProject) && (
            <div className="pointer-events-auto mt-2 flex flex-wrap items-center justify-center gap-1.5">
              {onPickProject && (
                <button
                  type="button"
                  data-testid={`board-panel-pick-project-${panel.id}`}
                  className="rounded-full border px-2.5 py-0.5 text-[11px] font-medium hover:bg-black/5 max-md:min-h-[44px] max-md:px-3.5"
                  style={{ borderColor: tokens.border, color: tokens.text }}
                  onClick={onPickProject}
                >
                  Pick a project
                </button>
              )}
              {onStartProject && (
                <button
                  type="button"
                  data-testid={`board-panel-start-project-${panel.id}`}
                  className="rounded-full border px-2.5 py-0.5 text-[11px] font-medium hover:bg-black/5 max-md:min-h-[44px] max-md:px-3.5"
                  style={{ borderColor: tokens.border, color: tokens.text }}
                  onClick={onStartProject}
                >
                  Start a project
                </button>
              )}
            </div>
          )}
        </div>
      );
    }
    if (renderPanel) return renderPanel(panel.id);
    return (
      <div
        data-testid={`board-panel-slot-${panel.id}`}
        className="flex h-full items-center justify-center p-4 text-center text-xs"
        style={{ color: tokens.textMuted }}
      >
        {boardDefinition(panel.id).bindingNote}
      </div>
    );
  };

  const renderWindow = (
    panel: BoardPanelState,
    opts: {
      maximized: boolean;
      onToggleMaximize: (id: BoardPanelId) => void;
      hideMaximize?: boolean;
    },
  ) => {
    const PanelIcon = PANEL_ICONS[panel.id];
    return (
      <BoardPanel
        key={panel.id}
        id={panel.id}
        title={boardDefinition(panel.id).title}
        rect={panel.rect}
        zIndex={panel.z}
        maximized={opts.maximized}
        deck
        hideMaximize={opts.hideMaximize}
        icon={<PanelIcon size={13} />}
        status={statusForPanel(panel.id)}
        front={panel.id === frontPanelId}
        onRectChange={() => {
          // Deck geometry belongs to the slots, never to the panel:
          // BoardPanel in deck mode reports no rect changes.
        }}
        onBringToFront={(id) => {
          store.getState().bringToFront(scope, id);
          const slotIdx = deck.slots.indexOf(id);
          if (!narrow && slotIdx >= 0) {
            store.getState().setDeckActiveSlot(scope, slotIdx as 0 | 1);
          }
        }}
        onMinimize={(id) => store.getState().minimizePanel(scope, id)}
        onToggleMaximize={opts.onToggleMaximize}
        onClose={(id) => store.getState().closePanel(scope, id)}
      >
        {panelBody(panel)}
      </BoardPanel>
    );
  };

  const renderSummonButton = (id: BoardPanelId) => {
    const def = boardDefinition(id);
    const Icon = PANEL_ICONS[id];
    const inSlot = deck.slots.includes(id) && isOnScreen(layout.panels[id]);
    // Live indicators (Kimi wiring item 11): the panel's OWN published
    // status as a dot on the toolbar button — visible while the panel
    // is closed or behind others — plus its count badge when it
    // publishes one (failed checks, changed files). A panel that has
    // published nothing shows neither: unknown stays unknown.
    const status = statusForPanel(id);
    return (
      <button
        key={id}
        type="button"
        data-testid={`board-summon-${id}`}
        aria-pressed={inSlot}
        className="pointer-events-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors"
        style={
          inSlot
            ? { backgroundColor: BOARD_ACCENT_VIOLET, color: "#FFFFFF" }
            : { color: tokens.text }
        }
        onClick={() => summon(id)}
      >
        <span className="relative flex">
          <Icon size={13} aria-hidden />
          {status && !(status.badge && status.badge > 0) && (
            <span
              data-testid={`board-summon-dot-${id}`}
              title={status.label}
              className={`absolute -right-1 -top-1 h-1.5 w-1.5 rounded-full ${status.pulse ? "animate-pulse" : ""}`}
              style={{ backgroundColor: BOARD_PANEL_STATUS_COLORS[status.tone] }}
            />
          )}
        </span>
        {def.title}
        {status?.badge != null && status.badge > 0 && (
          <span
            data-testid={`board-summon-badge-${id}`}
            title={status.label}
            className="rounded-full px-1.5 py-px text-[9px] font-bold tabular-nums"
            style={
              status.tone === "error"
                ? { backgroundColor: "#EF4444", color: "#FFFFFF" }
                : inSlot
                  ? { backgroundColor: "rgba(255,255,255,0.22)", color: "#FFFFFF" }
                  : { backgroundColor: tokens.surfaceElevated, color: tokens.textMuted }
            }
          >
            {status.badge}
          </span>
        )}
      </button>
    );
  };

  const renderEmptySlot = (slot: 0 | 1) => (
    <div
      data-testid={`board-deck-empty-${slot}`}
      className="flex h-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed p-4 text-center"
      style={{ borderColor: tokens.border }}
    >
      <p className="text-xs font-semibold" style={{ color: tokens.text }}>
        No window in this slot
      </p>
      <p className="max-w-[260px] text-[11px] leading-4" style={{ color: tokens.textMuted }}>
        Open a tool here — it stays open behind the others when you
        switch, exactly as you left it.
      </p>
      <div className="pointer-events-auto mt-1 flex flex-wrap items-center justify-center gap-1.5">
        {BOARD_DECK_TOOL_IDS.map((id) => {
          const Icon = PANEL_ICONS[id];
          return (
            <button
              key={id}
              type="button"
              data-testid={`board-deck-pick-${slot}-${id}`}
              className="flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium hover:bg-black/5"
              style={{ borderColor: tokens.border, color: tokens.text }}
              onClick={() => store.getState().setDeckSlotPanel(scope, slot, id)}
            >
              <Icon size={12} aria-hidden />
              {boardDefinition(id).title}
            </button>
          );
        })}
      </div>
    </div>
  );

  return (
    <div
      ref={containerRef}
      data-testid="studio-board"
      className="relative h-full w-full overflow-hidden"
      style={{
        backgroundColor: tokens.background,
        color: tokens.text,
        backgroundImage: `radial-gradient(circle, ${tokens.border} 1px, transparent 1px)`,
        backgroundSize: "24px 24px",
      }}
      onContextMenu={(event) => {
        // Board background menu (Kimi wiring item 10): only the bare
        // board summons it — right-clicks on panels and chrome keep
        // their native behavior. Desktop only; the phone has no
        // right-click and its More sheet covers the same ground.
        if (narrow) return;
        const target = event.target as HTMLElement;
        if (target.closest("[data-panel-id]") || target.closest("[data-board-chrome]")) return;
        event.preventDefault();
        setBoardMenu({ x: event.clientX, y: event.clientY });
      }}
    >
      {!narrow ? (
        /* Desktop Deck: two slots side by side under the floating
           toolbar (52px of top clearance, so a window's name bar
           never runs under the pill — the #1325 maximize repair,
           kept structurally). The slots row (cells + divider +
           empty-slot states) and every open window render stacked
           in ONE grid cell, each window positioned over its slot
           by margins. A window's tree position never changes —
           slotted, expanded or parked — so moving between them
           never unmounts it: scroll, drafts and preview state
           survive every switch (Larry's Deck condition 4). */
        <div
          data-testid="board-deck-slots"
          className="absolute inset-0 grid px-3 pb-3"
          style={{ paddingTop: 52 }}
        >
          <div ref={slotsRowRef} className="col-start-1 row-start-1 flex items-stretch">
            <div
              data-testid="board-deck-slot-0"
              className="relative min-w-0"
              style={{ width: `${deck.slotRatio * 100}%` }}
              onPointerDown={() => store.getState().setDeckActiveSlot(scope, 0)}
            >
              {!slotPanel(0) && deck.expandedSlot === null ? renderEmptySlot(0) : null}
            </div>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize the two board windows"
              data-testid="board-deck-divider"
              className="group relative w-3 flex-none cursor-ew-resize touch-none"
              onPointerDown={onDividerPointerDown}
              onKeyDown={(event) => {
                if (event.key === "ArrowLeft") {
                  store.getState().setDeckSlotRatio(scope, deck.slotRatio - 0.02);
                } else if (event.key === "ArrowRight") {
                  store.getState().setDeckSlotRatio(scope, deck.slotRatio + 0.02);
                }
              }}
              tabIndex={0}
            >
              <span
                aria-hidden
                className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2"
                style={{ backgroundColor: tokens.border }}
              />
            </div>
            <div
              data-testid="board-deck-slot-1"
              className="relative min-w-0 flex-1"
              onPointerDown={() => store.getState().setDeckActiveSlot(scope, 1)}
            >
              {!slotPanel(1) && deck.expandedSlot === null ? renderEmptySlot(1) : null}
            </div>
          </div>
          {openPanels.map((panel) => {
            const inSlot = visibleSlotIds.has(panel.id);
            const slotIdx = inSlot ? deck.slots.indexOf(panel.id) : -1;
            const isExpanded = deck.expandedSlot !== null && inSlot;
            return (
              <div
                key={panel.id}
                data-testid={isExpanded ? "board-deck-slot-expanded" : undefined}
                aria-hidden={!inSlot}
                className={`col-start-1 row-start-1 min-w-0 ${inSlot ? "" : "hidden"}`}
                style={
                  !inSlot || isExpanded
                    ? undefined
                    : slotIdx === 0
                      ? {
                          width: `calc(${deck.slotRatio * 100}% - 6px)`,
                          marginLeft: 0,
                          justifySelf: "start",
                        }
                      : {
                          width: `calc(${(1 - deck.slotRatio) * 100}% - 6px)`,
                          marginLeft: `calc(${deck.slotRatio * 100}% + 6px)`,
                          justifySelf: "start",
                        }
                }
              >
                {renderWindow(panel, {
                  maximized: isExpanded,
                  onToggleMaximize: () => {
                    if (slotIdx >= 0) {
                      store.getState().toggleDeckSlotExpanded(scope, slotIdx as 0 | 1);
                    }
                  },
                })}
              </div>
            );
          })}
        </div>
      ) : (
        /* Phone Deck: exactly ONE window, full width and height of
           the board's sheet area. Open windows stay mounted — the
           ones behind the strip are hidden, never unmounted — so
           switching loses nothing. With no project selected the
           placeholders carry no state, so only the one window
           renders at all (the walk-fix rule: one honest starting
           point, never a tower of identical empty boxes). */
        <div
          className="absolute inset-0 px-3 pt-3"
          style={{ paddingBottom: "calc(104px + env(safe-area-inset-bottom))" }}
        >
          {(noProject
            ? mobilePanel
              ? [mobilePanel]
              : []
            : openPanels
          ).map((panel) => (
            <div
              key={panel.id}
              className={panel.id === mobilePanel?.id ? "h-full" : "hidden"}
              aria-hidden={panel.id !== mobilePanel?.id}
            >
              {renderWindow(panel, {
                maximized: false,
                hideMaximize: true,
                onToggleMaximize: () => {},
              })}
            </div>
          ))}
        </div>
      )}

      {/* Empty-board state: every panel closed and nothing minimized
          to restore. Pointer-events stay off so the message never
          blocks the board. */}
      {openPanels.length === 0 && minimized.length === 0 && (
        <div
          data-board-chrome
          data-testid="board-empty-state"
          className="pointer-events-none absolute inset-0 flex items-center justify-center p-6"
        >
          <div className="text-center">
            <p className="text-sm font-semibold" style={{ color: tokens.text }}>
              No panels on the board
            </p>
            <p className="mt-1 text-xs" style={{ color: tokens.textMuted }}>
              {narrow
                ? "Open a tool from the strip below."
                : "Use the toolbar above to open a tool in a slot."}
            </p>
          </div>
        </div>
      )}

      {/* ONE compact pill toolbar floating over the board (mockup),
          CENTERED in the board's top bar area — left-1/2 with a -50%
          self-translate, never docked to either edge. It carries the
          seven Deck tools, the Layout menu and Board Settings.
          Hidden on the phone — the tool strip owns that job there.
          Click-through (Larry, 2026-11-18): the pill is
          pointer-events-none and every control inside it opts back
          in with pointer-events-auto, so presses on its padding and
          gaps fall through to the window beneath. */}
      <div
        data-board-chrome
        data-testid="board-toolbar"
        className={`pointer-events-none absolute left-1/2 top-3 z-[9999] max-w-[calc(100%-24px)] -translate-x-1/2 items-center gap-0.5 rounded-full border px-1.5 py-1 shadow-md ${narrow ? "hidden" : "flex"}`}
        style={{ backgroundColor: tokens.surface, borderColor: tokens.border }}
      >
        {/* The seven Deck tools — always all seven, each exactly
            once (Larry's Deck conditions). The row is the toolbar's
            only summon row; the Layout and Settings menus stay
            direct children of the pill, outside any scroll
            container, so no scroll box can clip their popovers
            into the pill (the 2026-11-17 strip defect). */}
        <div
          data-testid="board-toolbar-tools"
          className="flex min-w-0 items-center gap-0.5"
        >
          {BOARD_DECK_TOOL_IDS.map(renderSummonButton)}
        </div>
        <span className="mx-1 h-4 w-px shrink-0" style={{ backgroundColor: tokens.border }} />
        <div className="relative shrink-0">
          <button
            type="button"
            data-testid="board-layout-menu"
            aria-expanded={layoutMenuOpen}
            className="pointer-events-auto flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-medium"
            style={{ color: tokens.text }}
            onClick={() => setLayoutMenuOpen((open) => !open)}
          >
            <LayoutGrid size={13} aria-hidden />
            Layout
          </button>
          {layoutMenuOpen && (
            <div
              data-testid="board-layout-menu-popover"
              className="pointer-events-auto absolute right-0 top-[calc(100%+8px)] w-52 rounded-xl border p-1.5 shadow-lg"
              style={{ backgroundColor: tokens.surface, borderColor: tokens.border }}
            >
              {MENU_PANELS.map((id) => {
                const def = boardDefinition(id);
                const Icon = PANEL_ICONS[id];
                return (
                  <button
                    key={id}
                    type="button"
                    data-testid={`board-summon-${id}`}
                    className={menuButton}
                    style={{ color: tokens.text }}
                    onClick={() => {
                      summon(id);
                      setLayoutMenuOpen(false);
                    }}
                  >
                    <Icon size={13} aria-hidden />
                    {def.title}
                  </button>
                );
              })}
              <div className="my-1 h-px" style={{ backgroundColor: tokens.border }} />
              <button
                type="button"
                data-testid="board-reset"
                className={menuButton}
                style={{ color: tokens.text }}
                onClick={() => store.getState().resetLayout(scope)}
              >
                Reset layout
              </button>
              <div className="my-1 h-px" style={{ backgroundColor: tokens.border }} />
              <div className="flex items-center gap-1 px-1 py-1">
                <input
                  data-testid="board-preset-name"
                  value={presetName}
                  onChange={(e) => setPresetName(e.target.value)}
                  placeholder="Preset name"
                  className="w-full min-w-0 rounded-md border px-1.5 py-1 text-[11px]"
                  style={{ borderColor: tokens.border, backgroundColor: tokens.background, color: tokens.text }}
                />
                <button
                  type="button"
                  data-testid="board-preset-save"
                  className="shrink-0 rounded-md border px-2 py-1 text-[11px] font-medium"
                  style={{ borderColor: tokens.border, color: tokens.text }}
                  onClick={() => {
                    if (presetName.trim()) {
                      store.getState().savePreset(scope, presetName);
                      setPresetName("");
                    }
                  }}
                >
                  Save
                </button>
              </div>
              {presetNames.map((name) => (
                <span key={name} className="flex items-center gap-0.5 px-1">
                  <button
                    type="button"
                    data-testid={`board-preset-apply-${name}`}
                    className={menuButton}
                    style={{ color: tokens.text }}
                    onClick={() => store.getState().applyPreset(scope, name)}
                  >
                    {name}
                  </button>
                  <button
                    type="button"
                    data-testid={`board-preset-delete-${name}`}
                    aria-label={`Delete preset ${name}`}
                    className="rounded-md px-1 text-[11px]"
                    style={{ color: tokens.textMuted }}
                    onClick={() => store.getState().deletePreset(scope, name)}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
        {/* Board Settings (Amendment 5): how the board behaves.
            Its per-tool toolbar toggles predate the Deck; the strip
            is frozen at exactly the seven tools by Larry's Deck
            conditions, so the toggles no longer add or remove strip
            entries — the menu itself stays the board's settings
            home. */}
        <BoardSettingsMenu />
      </div>

      {/* Offline state (Finish Spec): honest, specific, and it does
          not block the board — layouts persist on this device.
          Click-through like the pill (2026-11-18): the banner is
          plain status text at the same top-center coordinates, so
          it must never swallow a press either. */}
      {offline && (
        <div
          data-board-chrome
          data-testid="board-offline-banner"
          role="status"
          className="pointer-events-none absolute left-1/2 top-3 z-[9999] w-max max-w-[calc(100%-24px)] -translate-x-1/2 rounded-full border px-3.5 py-2 text-center text-[11px] font-semibold shadow-md"
          style={{ backgroundColor: tokens.surfaceElevated, borderColor: tokens.border, color: tokens.text }}
        >
          You are offline — the board still works and saves on this device; LiTT needs a connection to build.
        </div>
      )}

      {/* Minimize tray: restore returns the panel to the screen —
          in the Deck that means a slot (desktop) and the phone's
          one window, via the store's surfacing restore. */}
      {minimized.length > 0 && (
        <div
          data-board-chrome
          data-testid="board-tray"
          className={`absolute left-1/2 z-[9999] flex -translate-x-1/2 items-center gap-1.5 rounded-full border px-2 py-1.5 shadow-md ${narrow ? "" : "bottom-3"}`}
          style={{
            backgroundColor: tokens.surface,
            borderColor: tokens.border,
            ...(narrow
              ? { bottom: "calc(140px + env(safe-area-inset-bottom))" }
              : {}),
          }}
        >
          {minimized.map((panel) => (
            <button
              key={panel.id}
              type="button"
              data-testid={`board-tray-restore-${panel.id}`}
              className="rounded-full border px-2.5 py-0.5 text-[11px] font-medium hover:bg-black/5 max-md:min-h-[44px] max-md:px-3.5"
              style={{ borderColor: tokens.border, color: tokens.text }}
              onClick={() => store.getState().restorePanel(scope, panel.id)}
            >
              {boardDefinition(panel.id).title}
            </button>
          ))}
        </div>
      )}

      {/* Board background context menu (Kimi wiring item 10): summon
          any closed/minimized panel, or reset the layout. Rendered at
          the right-click point, clamped inside the viewport; the
          transparent backdrop closes it on any outside press. */}
      {boardMenu && !narrow && (
        <>
          <div
            data-board-chrome
            className="fixed inset-0 z-[9998]"
            onPointerDown={() => setBoardMenu(null)}
            onContextMenu={(event) => {
              event.preventDefault();
              setBoardMenu(null);
            }}
          />
          <div
            data-board-chrome
            data-testid="board-context-menu"
            role="menu"
            aria-label="Board menu"
            className="fixed z-[9999] w-52 overflow-hidden rounded-xl border py-1 shadow-xl"
            style={{
              left: Math.max(4, Math.min(boardMenu.x, (typeof window !== "undefined" ? window.innerWidth : 320) - 216)),
              top: Math.max(4, Math.min(boardMenu.y, (typeof window !== "undefined" ? window.innerHeight : 480) - 360)),
              backgroundColor: tokens.surface,
              borderColor: tokens.border,
            }}
          >
            <div
              className="px-3 py-1.5 text-[10px] font-black uppercase tracking-wider"
              style={{ color: tokens.textMuted }}
            >
              Open panel
            </div>
            {BOARD_PANEL_IDS.filter(
              (id) =>
                id !== "chat" &&
                (!layout.panels[id].open || layout.panels[id].minimized),
            ).map(
              (id) => {
                const def = boardDefinition(id);
                const Icon = PANEL_ICONS[id];
                return (
                  <button
                    key={id}
                    type="button"
                    role="menuitem"
                    data-testid={`board-context-open-${id}`}
                    className={menuButton}
                    style={{ color: tokens.text }}
                    onClick={() => {
                      summon(id);
                      setBoardMenu(null);
                    }}
                  >
                    <Icon size={13} aria-hidden />
                    {def.title}
                  </button>
                );
              },
            )}
            {BOARD_PANEL_IDS.filter((id) => id !== "chat").every(
              (id) => layout.panels[id].open && !layout.panels[id].minimized,
            ) && (
              <p className="px-3 py-1.5 text-[11px]" style={{ color: tokens.textMuted }}>
                All panels are open.
              </p>
            )}
            <div className="my-1 h-px" style={{ backgroundColor: tokens.border }} />
            <button
              type="button"
              role="menuitem"
              data-testid="board-context-reset"
              className={menuButton}
              style={{ color: tokens.text }}
              onClick={() => {
                store.getState().resetLayout(scope);
                setBoardMenu(null);
              }}
            >
              Reset layout
            </button>
          </div>
        </>
      )}

      {/* Phone Deck chrome: the More row, the terminal peek, and the
          tool strip. The strip is the phone's one navigation for
          tools: Chat (return to the chat column) plus the seven
          tools, each exactly once, every cell flex-1 — at 360px
          each cell is ~45px wide, so nothing scrolls sideways. The
          remaining windows (Checks, Activity, Jobs, World) live in
          the More sheet, never duplicated in the strip. */}
      {narrow && (
        <>
          {mobileSheetOpen && (
            <div
              data-board-chrome
              data-testid="board-mobile-more-sheet"
              className="absolute inset-x-3 z-[9999] rounded-2xl border p-2 shadow-xl"
              style={{
                backgroundColor: tokens.surface,
                borderColor: tokens.border,
                bottom: "calc(108px + env(safe-area-inset-bottom))",
              }}
            >
              <div className="grid grid-cols-2 gap-1">
                {MENU_PANELS.map((id) => {
                  const def = boardDefinition(id);
                  const Icon = PANEL_ICONS[id];
                  const active = mobilePanel?.id === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      data-testid={`board-mobile-more-${id}`}
                      aria-pressed={active}
                      className="flex items-center gap-2 rounded-xl px-3 text-left text-xs font-semibold"
                      style={
                        active
                          ? { backgroundColor: BOARD_ACCENT_VIOLET, color: "#FFFFFF", minHeight: 48 }
                          : { color: tokens.text, minHeight: 48 }
                      }
                      onClick={() => switchToPanel(id)}
                    >
                      <Icon size={15} aria-hidden />
                      {def.title}
                    </button>
                  );
                })}
              </div>
              <div className="my-1.5 h-px" style={{ backgroundColor: tokens.border }} />
              <a
                href="/settings"
                data-testid="board-mobile-more-settings"
                className="flex items-center gap-2 rounded-xl px-3 text-xs font-semibold"
                style={{ color: tokens.text, minHeight: 48 }}
              >
                <SettingsIcon size={15} aria-hidden />
                Settings
              </a>
            </div>
          )}
          {/* Terminal peek strip (Kimi wiring item 12): while the
              terminal panel is open on the phone, its latest real
              log line stays visible above the strip — colored by
              kind — and tapping it switches to the terminal. It
              renders only when the terminal has actually emitted
              a line. */}
          {layout.panels.terminal.open && lastTerminalLog && !mobileSheetOpen && (
            <button
              type="button"
              data-board-chrome
              data-testid="board-terminal-peek"
              className="absolute inset-x-0 z-[9998] flex items-center gap-2 border-t px-3 py-1.5 text-left"
              style={{
                bottom: "calc(104px + env(safe-area-inset-bottom))",
                backgroundColor: tokens.surfaceElevated,
                borderColor: tokens.border,
              }}
              onClick={() => switchToPanel("terminal")}
            >
              <SquareTerminal
                size={12}
                className="shrink-0"
                style={{ color: TERMINAL_LOG_KIND_COLORS[lastTerminalLog.kind] }}
                aria-hidden
              />
              <span
                className="min-w-0 flex-1 truncate font-mono text-[10px]"
                style={{ color: TERMINAL_LOG_KIND_COLORS[lastTerminalLog.kind] }}
              >
                {lastTerminalLog.text}
              </span>
              <span className="shrink-0 text-[9px] tabular-nums" style={{ color: tokens.textMuted }}>
                {lastTerminalLog.time}
              </span>
            </button>
          )}
          {/* The More pill row: the one door to the non-strip
              windows and Settings on the phone. */}
          <div
            data-board-chrome
            className="absolute inset-x-0 z-[9998] flex items-center justify-end px-3"
            style={{ bottom: "calc(56px + env(safe-area-inset-bottom))", height: 44 }}
          >
            <button
              type="button"
              data-testid="board-mobile-nav-more"
              aria-expanded={mobileSheetOpen}
              className="flex items-center gap-1.5 rounded-full border px-3 text-[11px] font-bold shadow-md"
              style={{
                borderColor: tokens.border,
                backgroundColor: tokens.surface,
                color: mobileSheetOpen ? BOARD_ACCENT_VIOLET : tokens.text,
                minHeight: 36,
              }}
              onClick={() => setMobileSheetOpen((open) => !open)}
            >
              <MoreHorizontal size={15} aria-hidden />
              More
              {/* More carries an error dot when ANY panel has
                  published an error (item 11) — the panels behind
                  the sheet should not fail silently. */}
              {!mobileSheetOpen &&
                Object.values(panelStatuses).some((s) => s?.tone === "error") && (
                  <span
                    data-testid="board-mobile-nav-more-error-dot"
                    className="h-2 w-2 rounded-full"
                    style={{ backgroundColor: "#EF4444" }}
                  />
                )}
            </button>
          </div>
          <nav
            data-board-chrome
            data-testid="board-mobile-nav"
            aria-label="LiTT Studio panels"
            className="absolute inset-x-0 bottom-0 z-[9999] flex items-stretch border-t"
            style={{
              backgroundColor: tokens.surface,
              borderColor: tokens.border,
              paddingBottom: "env(safe-area-inset-bottom)",
            }}
          >
            <button
              type="button"
              data-testid="board-mobile-nav-chat"
              className="flex flex-1 flex-col items-center justify-center gap-0.5 px-0.5 text-[9px] font-bold"
              style={{ color: tokens.text, minHeight: 56 }}
              onClick={returnToChat}
            >
              <span className="relative flex">
                <MessageSquare size={20} aria-hidden />
                {chatStatus ? (
                  <span
                    data-testid="board-mobile-nav-dot-chat"
                    title={chatStatus.label}
                    className={`absolute -right-1.5 -top-1 h-2 w-2 rounded-full ${chatStatus.pulse ? "animate-pulse" : ""}`}
                    style={{ backgroundColor: BOARD_PANEL_STATUS_COLORS[chatStatus.tone] }}
                  />
                ) : null}
              </span>
              <span className="w-full truncate text-center">Chat</span>
            </button>
            {BOARD_DECK_TOOL_IDS.map((id) => {
              const def = boardDefinition(id);
              const Icon = PANEL_ICONS[id];
              // Phone live indicators (Kimi wiring item 11): the
              // same per-panel published statuses as the desktop
              // toolbar — a dot, or the count badge when the panel
              // publishes one (files changed).
              const status = statusForPanel(id);
              const active = mobilePanel?.id === id;
              return (
                <button
                  key={id}
                  type="button"
                  data-testid={`board-mobile-nav-${id}`}
                  aria-pressed={active}
                  className="flex flex-1 flex-col items-center justify-center gap-0.5 px-0.5 text-[9px] font-bold"
                  style={{
                    color: active ? BOARD_ACCENT_VIOLET : tokens.text,
                    backgroundColor: active ? tokens.surfaceElevated : undefined,
                    minHeight: 56,
                  }}
                  onClick={() => switchToPanel(id)}
                >
                  <span className="relative flex">
                    <Icon size={20} aria-hidden />
                    {status && status.badge != null && status.badge > 0 ? (
                      <span
                        data-testid={`board-mobile-nav-badge-${id}`}
                        title={status.label}
                        className="absolute -right-2.5 -top-1.5 rounded-full px-1 text-[8px] font-bold tabular-nums"
                        style={
                          status.tone === "error"
                            ? { backgroundColor: "#EF4444", color: "#FFFFFF" }
                            : { backgroundColor: tokens.surfaceElevated, color: tokens.textMuted }
                        }
                      >
                        {status.badge}
                      </span>
                    ) : status ? (
                      <span
                        data-testid={`board-mobile-nav-dot-${id}`}
                        title={status.label}
                        className={`absolute -right-1.5 -top-1 h-2 w-2 rounded-full ${status.pulse ? "animate-pulse" : ""}`}
                        style={{ backgroundColor: BOARD_PANEL_STATUS_COLORS[status.tone] }}
                      />
                    ) : null}
                  </span>
                  <span className="w-full truncate text-center">{def.title}</span>
                </button>
              );
            })}
          </nav>
        </>
      )}
    </div>
  );
}
