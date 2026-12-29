import "@testing-library/jest-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { ThemeProvider } from "@/context/ThemeContext";
import StudioBoard from "./StudioBoard";
import { panelsBoundingBox } from "./board-layout";
import { useBoardLayoutStore } from "../../stores/useBoardLayoutStore";
import { useBoardSettingsStore } from "../../stores/useBoardSettingsStore";
import { useBoardPanelStatusStore } from "../../stores/useBoardPanelStatusStore";
import { BOARD_NO_PROJECT_ID, boardScopeKey } from "./board-types";
import { defaultBoardLayout } from "./board-layout";

// jsdom has no PointerEvent constructor; fireEvent falls back to a
// generic Event that drops clientX/pointerId, which the panel drag
// sessions read. A MouseEvent-based stub carries both (test
// scaffolding only — same stub as BoardPanel.test.tsx).
class PointerEventStub extends MouseEvent {
  pointerId: number;
  constructor(type: string, params: PointerEventInit & MouseEventInit = {}) {
    super(type, params);
    this.pointerId = params.pointerId ?? 0;
  }
}
globalThis.PointerEvent = PointerEventStub as typeof PointerEvent;

const USER = "user_1";
const PROJECT = "project_1";
const SCOPE = boardScopeKey(USER, PROJECT);
const store = useBoardLayoutStore;

function renderBoard() {
  return render(
    <ThemeProvider>
      <StudioBoard userId={USER} projectId={PROJECT} projectType="website" />
    </ThemeProvider>,
  );
}

function openLayoutMenu() {
  fireEvent.click(screen.getByTestId("board-layout-menu"));
}

beforeEach(() => {
  localStorage.clear();
  store.setState({ enabledByUser: {}, scopes: {} });
  useBoardSettingsStore.getState().resetBoardSettings();
});

describe("StudioBoard surface (board-only)", () => {
  it("renders two large aligned default panels: Preview, Files — Terminal closed until requested, and NO chat panel (hybrid)", () => {
    renderBoard();
    expect(screen.getByTestId("studio-board")).toBeInTheDocument();
    // Hybrid (Larry, 2026-12-17): chat is the fixed left column in
    // CommandStudio, never a board panel — even though the default
    // layout still seeds chat open in the store, the board ignores it.
    expect(screen.queryByTestId("board-panel-chat")).toBeNull();
    expect(document.querySelector('[data-panel-id="chat"]')).toBeNull();
    expect(screen.getByTestId("board-panel-preview")).toBeInTheDocument();
    expect(screen.getByTestId("board-panel-files")).toBeInTheDocument();
    expect(screen.queryByTestId("board-panel-media")).toBeNull();
    // Terminal is closed until requested (Studio Finish Spec,
    // Larry 2026-11-14) — one click away in the pill toolbar.
    expect(screen.queryByTestId("board-panel-terminal")).toBeNull();
    // Everything else starts closed, one click away in the pill toolbar.
    expect(screen.queryByTestId("board-panel-code")).toBeNull();
    expect(screen.queryByTestId("board-panel-health")).toBeNull();
    expect(screen.queryByTestId("board-panel-inspector")).toBeNull();
    expect(screen.queryByTestId("board-panel-deploy")).toBeNull();
    expect(screen.queryByTestId("board-panel-browser")).toBeNull();
    expect(screen.queryByTestId("board-panel-world")).toBeNull();
    // Slots state what binds — no fake system is rendered.
    expect(screen.getByTestId("board-panel-slot-preview")).toHaveTextContent("StudioPreviewPanel");
  });

  it("the pill toolbar holds exactly the eight panel toggles plus Layout, Board settings and zoom — no Inspector, no Chat summon (hybrid)", () => {
    renderBoard();
    for (const id of [
      "preview",
      "code",
      "terminal",
      "files",
      "health",
      "deploy",
      "media",
      "browser",
    ]) {
      expect(screen.getByTestId(`board-summon-${id}`)).toBeInTheDocument();
    }
    // Chat has no summon button in the hybrid — it is the fixed
    // left column, always visible beside the board.
    expect(screen.queryByTestId("board-summon-chat")).toBeNull();
    // Inspector is retired as a toolbar entry (Amendments 2–3): its
    // keepers live in the chat panel's Jobs tab.
    expect(screen.queryByTestId("board-summon-inspector")).toBeNull();
    expect(screen.getByTestId("board-layout-menu")).toBeInTheDocument();
    expect(screen.getByTestId("board-settings-button")).toBeInTheDocument();
    expect(screen.getByTestId("board-zoom-control")).toBeInTheDocument();
    // The select is the only zoom readout — the old separate label
    // span printed the same percent a second time ("100% ∨ 100%").
    expect(screen.getByTestId("board-zoom-select")).toHaveValue("100");
    expect(screen.queryByTestId("board-zoom-label")).toBeNull();
  });

  it("the pill toolbar is centered in the board's top bar area, not docked to an edge", () => {
    renderBoard();
    const toolbar = screen.getByTestId("board-toolbar");
    // Horizontally centered: positioned at the container's midpoint
    // and translated back by half its own width.
    expect(toolbar.className).toContain("left-1/2");
    expect(toolbar.className).toContain("-translate-x-1/2");
    expect(toolbar.className).not.toContain("left-3");
    expect(toolbar.className).not.toContain("right-3");
  });

  it("the toolbar menus live outside its scroll region, so no scroll container clips them into the pill (2026-11-17 strip defect)", () => {
    renderBoard();
    const toolbar = screen.getByTestId("board-toolbar");
    const scrollRegion = screen.getByTestId("board-toolbar-scroll");
    // The pill itself is NOT a scroll container. overflow-x:auto on
    // it forces overflow-y to compute to auto too, which clipped the
    // menus into a ~35px strip inside the pill on the live board.
    expect(toolbar.className).not.toContain("overflow-x-auto");
    expect(toolbar.className).not.toContain("overflow-y-auto");
    // Only the summon row scrolls horizontally, and it can shrink.
    expect(scrollRegion.className).toContain("overflow-x-auto");
    expect(scrollRegion.className).toContain("min-w-0");
    expect(scrollRegion).toContainElement(screen.getByTestId("board-summon-preview"));
    // Neither menu trigger is inside the scroll region.
    expect(scrollRegion).not.toContainElement(screen.getByTestId("board-layout-menu"));
    expect(scrollRegion).not.toContainElement(screen.getByTestId("board-settings-button"));
    // Open both popovers: each renders inside the toolbar but NOT
    // inside the scroll region, and no ancestor between a popover
    // and the toolbar is a scroll container — a scroll container on
    // that chain is exactly what clips an absolutely-positioned
    // popover to the pill's box.
    fireEvent.click(screen.getByTestId("board-layout-menu"));
    fireEvent.click(screen.getByTestId("board-settings-button"));
    const popovers = [
      screen.getByTestId("board-layout-menu-popover"),
      screen.getByTestId("board-settings-menu"),
    ];
    for (const popover of popovers) {
      expect(toolbar).toContainElement(popover);
      expect(scrollRegion).not.toContainElement(popover);
      let node = popover.parentElement;
      while (node && node !== toolbar) {
        expect(node.className).not.toContain("overflow-x-auto");
        expect(node.className).not.toContain("overflow-y-auto");
        node = node.parentElement;
      }
    }
  });

  it("the toolbar summons a closed panel — user action only", () => {
    renderBoard();
    fireEvent.click(screen.getByTestId("board-summon-code"));
    expect(screen.getByTestId("board-panel-code")).toBeInTheDocument();
    expect(store.getState().scopes[SCOPE].panels.code.open).toBe(true);
  });

  it("the Layout menu holds Activity, Jobs and World — Plan and Canvas left with the scroll strip (Amendment 4)", () => {
    renderBoard();
    openLayoutMenu();
    // Plan / Canvas & Design moved inside the Code box; they are gone
    // from the menu so nothing a user needs hides in a scrollable strip.
    expect(screen.queryByTestId("board-summon-plan")).toBeNull();
    expect(screen.queryByTestId("board-summon-canvas")).toBeNull();
    fireEvent.click(screen.getByTestId("board-summon-activity"));
    expect(store.getState().scopes[SCOPE].panels.activity.open).toBe(true);
    openLayoutMenu();
    fireEvent.click(screen.getByTestId("board-summon-world"));
    expect(store.getState().scopes[SCOPE].panels.world.open).toBe(true);
  });

  it("Jobs is its own Board window (Larry, 2026-12-18): closed by default, summoned from the Layout menu with full window chrome", () => {
    renderBoard();
    // Closed until requested — no Jobs window on the board yet.
    expect(screen.queryByTestId("board-panel-jobs")).toBeNull();
    expect(store.getState().scopes[SCOPE].panels.jobs.open).toBe(false);
    openLayoutMenu();
    fireEvent.click(screen.getByTestId("board-summon-jobs"));
    expect(store.getState().scopes[SCOPE].panels.jobs.open).toBe(true);
    const panel = screen.getByTestId("board-panel-jobs");
    expect(panel).toBeInTheDocument();
    // The standard name bar: the window is titled Jobs and carries
    // the minimize / fullscreen / close controls like every window.
    expect(within(panel).getByText("Jobs")).toBeInTheDocument();
    expect(within(panel).getByTestId("board-panel-minimize-jobs")).toBeInTheDocument();
    expect(within(panel).getByTestId("board-panel-maximize-jobs")).toBeInTheDocument();
    expect(within(panel).getByTestId("board-panel-close-jobs")).toBeInTheDocument();
  });

  it("maximize receives the visible REGION in board coordinates — origin follows pan and scale, top inset by the toolbar clearance", () => {
    const toggleMaximize = vi.fn();
    store.setState({ toggleMaximize });
    renderBoard();
    // Pan the board and zoom to 200%: the visible top-left in board
    // coordinates is (-panX/scale, -panY/scale) = (100, 40), and the
    // visible size is the container divided by scale (jsdom measures
    // 0×0, floored to 1×1 by the board, so 1/2 rounds to 1).
    // Walk fix (2026-12-18): the maximize region's top is inset by
    // the floating toolbar's clearance — 56 screen px ÷ scale 2 =
    // 28 board px — so a maximized panel's title bar never lands
    // under the pill: y = 40 + 28 = 68, height floored at 1.
    act(() => {
      store.getState().setViewport(SCOPE, { panX: -200, panY: -80, scale: 2 });
    });
    fireEvent.click(screen.getByTestId("board-panel-maximize-preview"));
    expect(toggleMaximize).toHaveBeenCalledWith(SCOPE, "preview", {
      x: 100,
      y: 68,
      width: 1,
      height: 1,
    });
  });

  it("closing a panel removes it; minimizing parks it in the tray and restore returns it", () => {
    renderBoard();
    fireEvent.click(screen.getByTestId("board-panel-close-files"));
    expect(screen.queryByTestId("board-panel-files")).toBeNull();

    fireEvent.click(screen.getByTestId("board-panel-minimize-preview"));
    expect(screen.queryByTestId("board-panel-preview")).toBeNull();
    expect(screen.getByTestId("board-tray")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("board-tray-restore-preview"));
    expect(screen.getByTestId("board-panel-preview")).toBeInTheDocument();
    expect(screen.queryByTestId("board-tray")).toBeNull();
  });

  it("Tidy snaps panels into the visible area", () => {
    renderBoard();
    store.getState().setPanelRect(SCOPE, "preview", { x: 900, y: 700, width: 700, height: 500 });
    openLayoutMenu();
    fireEvent.click(screen.getByTestId("board-tidy"));
    const panels = store.getState().scopes[SCOPE].panels;
    // jsdom containers measure 0×0, so the grid is clamped to minimum
    // panel sizes at the padding origin instead of the scattered rect:
    // the first panel in reading order (Chat) takes the origin cell and
    // the scattered Preview lands inside the grid, not at 900,700.
    expect(panels.chat.rect.x).toBe(16);
    expect(panels.chat.rect.y).toBe(16);
    expect(panels.preview.rect.x).toBeLessThan(900);
    expect(panels.preview.rect.y).toBeLessThan(700);
  });

  it("Overview zooms the world layer out and back", () => {
    renderBoard();
    openLayoutMenu();
    fireEvent.click(screen.getByTestId("board-overview"));
    expect(store.getState().scopes[SCOPE].viewport.scale).toBeLessThan(1);
    expect(screen.getByTestId("board-overview")).toHaveTextContent("Exit overview");
    fireEvent.click(screen.getByTestId("board-overview"));
    expect(store.getState().scopes[SCOPE].viewport).toEqual({ panX: 0, panY: 0, scale: 1 });
  });

  it("saves and applies a named preset from the Layout menu", () => {
    renderBoard();
    openLayoutMenu();
    fireEvent.change(screen.getByTestId("board-preset-name"), { target: { value: "Design" } });
    fireEvent.click(screen.getByTestId("board-preset-save"));
    expect(store.getState().scopes[SCOPE].presets.Design).toBeDefined();

    store.getState().closePanel(SCOPE, "preview");
    fireEvent.click(screen.getByTestId("board-preset-apply-Design"));
    expect(store.getState().scopes[SCOPE].panels.preview.open).toBe(true);
  });

  it("Reset returns the default arrangement", () => {
    renderBoard();
    fireEvent.click(screen.getByTestId("board-panel-close-preview"));
    expect(screen.queryByTestId("board-panel-preview")).toBeNull();
    openLayoutMenu();
    fireEvent.click(screen.getByTestId("board-reset"));
    expect(screen.getByTestId("board-panel-preview")).toBeInTheDocument();
  });

  it("Ctrl + mouse wheel zooms the board; a plain wheel does not", () => {
    renderBoard();
    const board = screen.getByTestId("studio-board");
    fireEvent.wheel(board, { deltaY: -120 });
    expect(store.getState().scopes[SCOPE].viewport.scale).toBe(1);
    fireEvent.wheel(board, { deltaY: -120, ctrlKey: true });
    expect(store.getState().scopes[SCOPE].viewport.scale).toBeGreaterThan(1);
    fireEvent.wheel(board, { deltaY: 240, ctrlKey: true });
    expect(store.getState().scopes[SCOPE].viewport.scale).toBeLessThan(1.2);
  });

  it("the zoom control steps the scale and reports the percentage", () => {
    renderBoard();
    fireEvent.click(screen.getByTestId("board-zoom-in"));
    expect(store.getState().scopes[SCOPE].viewport.scale).toBeCloseTo(1.1);
    expect(screen.getByTestId("board-zoom-select")).toHaveValue("110");
    fireEvent.click(screen.getByTestId("board-zoom-out"));
    fireEvent.click(screen.getByTestId("board-zoom-out"));
    expect(store.getState().scopes[SCOPE].viewport.scale).toBeCloseTo(0.9);
    expect(screen.getByTestId("board-zoom-select")).toHaveValue("90");
  });
});

describe("StudioBoard hybrid — chat is not a board panel (Larry, 2026-12-17)", () => {
  it("a saved layout's chat panel state is kept in the store but never rendered or tray-listed", () => {
    store.getState().ensureScope(USER, PROJECT, "website");
    store.getState().minimizePanel(SCOPE, "chat");
    store.getState().minimizePanel(SCOPE, "preview");
    renderBoard();
    // No chat panel, and the minimize tray offers Preview back but
    // never Chat — the chat column beside the board is the chat.
    expect(screen.queryByTestId("board-panel-chat")).toBeNull();
    expect(screen.getByTestId("board-tray-restore-preview")).toBeInTheDocument();
    expect(screen.queryByTestId("board-tray-restore-chat")).toBeNull();
    // The saved chat state itself is NOT migrated or deleted.
    const chat = store.getState().scopes[SCOPE].panels.chat;
    expect(chat.open).toBe(true);
    expect(chat.minimized).toBe(true);
  });

  it("the background context menu's open list excludes chat", () => {
    store.getState().ensureScope(USER, PROJECT, "website");
    for (const id of [
      "chat",
      "preview",
      "code",
      "terminal",
      "files",
      "health",
      "deploy",
      "media",
      "browser",
      "activity",
      "world",
    ] as const) {
      store.getState().closePanel(SCOPE, id);
    }
    renderBoard();
    fireEvent.contextMenu(screen.getByTestId("studio-board"));
    expect(screen.getByTestId("board-context-menu")).toBeInTheDocument();
    expect(screen.getByTestId("board-context-open-preview")).toBeInTheDocument();
    expect(screen.queryByTestId("board-context-open-chat")).toBeNull();
  });
});

describe("StudioBoard Board Settings wiring (Amendment 5)", () => {
  function openSettingsMenu() {
    fireEvent.click(screen.getByTestId("board-settings-button"));
  }

  it("the Board settings trigger stays in the board toolbar, in the board (Larry, 2026-11-17)", () => {
    renderBoard();
    // Larry reversed an earlier placement: Board settings does NOT go
    // up in the site header by the project name — it stays in the
    // board, in the board's own pill toolbar.
    const button = screen.getByTestId("board-settings-button");
    expect(screen.getByTestId("board-toolbar")).toContainElement(button);
    expect(screen.getByTestId("studio-board")).toContainElement(button);
  });

  it("the settings menu explains that a maximized panel is restored before it can be dragged", () => {
    renderBoard();
    openSettingsMenu();
    expect(screen.getByTestId("board-settings-menu")).toBeInTheDocument();
    expect(screen.getByTestId("board-settings-maximized-note")).toHaveTextContent(
      /maximized panel.*cannot be dragged/i,
    );
  });

  it("toolbar visibility checkboxes in Board Settings show and hide toolbar buttons", () => {
    renderBoard();
    expect(screen.getByTestId("board-summon-media")).toBeInTheDocument();
    openSettingsMenu();
    fireEvent.click(screen.getByTestId("board-settings-toolbar-media"));
    expect(useBoardSettingsStore.getState().toolbarPanels.media).toBe(false);
    expect(screen.queryByTestId("board-summon-media")).toBeNull();
    // Other toolbar buttons are untouched.
    expect(screen.getByTestId("board-summon-preview")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("board-settings-toolbar-media"));
    expect(screen.getByTestId("board-summon-media")).toBeInTheDocument();
  });

  it("the Ctrl+scroll toggle in Board Settings enables and disables wheel zoom", () => {
    renderBoard();
    const board = screen.getByTestId("studio-board");
    openSettingsMenu();
    fireEvent.click(screen.getByTestId("board-settings-ctrl-scroll"));
    expect(useBoardSettingsStore.getState().ctrlScrollZoom).toBe(false);
    fireEvent.wheel(board, { deltaY: -120, ctrlKey: true });
    expect(store.getState().scopes[SCOPE].viewport.scale).toBe(1);
    fireEvent.click(screen.getByTestId("board-settings-ctrl-scroll"));
    expect(useBoardSettingsStore.getState().ctrlScrollZoom).toBe(true);
    fireEvent.wheel(board, { deltaY: -120, ctrlKey: true });
    expect(store.getState().scopes[SCOPE].viewport.scale).toBeGreaterThan(1);
  });

  it("the Board Settings default zoom applies on board mount", () => {
    useBoardSettingsStore.getState().setDefaultZoomPercent(150);
    renderBoard();
    expect(store.getState().scopes[SCOPE].viewport.scale).toBe(1.5);
    expect(screen.getByTestId("board-zoom-select")).toHaveValue("150");
  });

  it("the default zoom never overrides a viewport the user already arranged", () => {
    store.getState().ensureScope(USER, PROJECT, "website");
    store.getState().setViewport(SCOPE, { panX: 24, panY: 12, scale: 1 });
    useBoardSettingsStore.getState().setDefaultZoomPercent(150);
    renderBoard();
    expect(store.getState().scopes[SCOPE].viewport).toEqual({ panX: 24, panY: 12, scale: 1 });
  });
});

describe("StudioBoard fit on open (2026-11-22)", () => {
  const CONTAINER = { width: 1920, height: 999 };

  // jsdom measures every element 0×0; give the board a real measured
  // container (clientWidth/clientHeight live on Element.prototype in
  // jsdom) and hand the original descriptors back afterwards.
  function mockMeasuredContainer() {
    const widthDesc = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth");
    const heightDesc = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight");
    Object.defineProperty(Element.prototype, "clientWidth", {
      configurable: true,
      get: () => CONTAINER.width,
    });
    Object.defineProperty(Element.prototype, "clientHeight", {
      configurable: true,
      get: () => CONTAINER.height,
    });
    return () => {
      if (widthDesc) Object.defineProperty(Element.prototype, "clientWidth", widthDesc);
      if (heightDesc) Object.defineProperty(Element.prototype, "clientHeight", heightDesc);
    };
  }

  it("a project switch to an untouched scope whose seeded default zoom overflows still gets fitted", () => {
    const restoreSize = mockMeasuredContainer();
    try {
      // Board Settings default zoom: an untouched scope's seed
      // viewport (100%) is seeded up to 150% when the board opens it.
      useBoardSettingsStore.getState().setDefaultZoomPercent(150);
      const view = (projectId: string) => (
        <ThemeProvider>
          <StudioBoard userId={USER} projectId={projectId} projectType="website" />
        </ThemeProvider>
      );
      const { rerender } = render(view(PROJECT));
      // A project switch keeps StudioBoard mounted — only the prop
      // changes, and the container size is already measured.
      const PROJECT2 = "project_2";
      const SCOPE2 = boardScopeKey(USER, PROJECT2);
      rerender(view(PROJECT2));

      const layout2 = store.getState().scopes[SCOPE2];
      // The default panels fit the measured container at 100% but
      // overflow at the seeded 150%. The framing must judge the
      // POST-SEED camera (the store's current scope, after the zoom
      // seed ran), not the stale pre-seed render — judging the stale
      // camera used to mark this scope as fitted and leave panels
      // off-screen.
      // UPDATED (Duet, 2026-12-17): readable-open framing.
      // UPDATED (Larry, 2026-12-25 desktop fit; PR #1373): untouched
      // defaults now tile to the Board area at the seeded zoom
      // BEFORE framing, so the seeded 150% is preserved and the
      // tiled panels fit the container at that zoom instead of the
      // camera zooming out to frame the old design-space pair.
      const framable = {
        ...layout2.panels,
        chat: { ...layout2.panels.chat, open: false },
      };
      const bbox = panelsBoundingBox(framable)!;
      const { panX, panY, scale } = layout2.viewport;
      expect(layout2.viewport).toEqual({ panX: 0, panY: 0, scale: 1.5 });
      expect(bbox.x * scale + panX).toBeGreaterThanOrEqual(0);
      expect(bbox.y * scale + panY).toBeGreaterThanOrEqual(0);
      expect((bbox.x + bbox.width) * scale + panX).toBeLessThanOrEqual(CONTAINER.width + 1);
      expect((bbox.y + bbox.height) * scale + panY).toBeLessThanOrEqual(CONTAINER.height + 1);
      // Both scopes' untouched defaults tiled identically.
      const rectsOf = (s: string) =>
        Object.fromEntries(
          Object.entries(store.getState().scopes[s].panels).map(([id, p]) => [id, p.rect]),
        );
      expect(rectsOf(SCOPE2)).toEqual(rectsOf(SCOPE));
    } finally {
      restoreSize();
    }
  });
});

describe("StudioBoard desktop fit review P1s (PR #1373)", () => {
  function mockContainer(width: number, height: number) {
    const widthDesc = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth");
    const heightDesc = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight");
    Object.defineProperty(Element.prototype, "clientWidth", { configurable: true, get: () => width });
    Object.defineProperty(Element.prototype, "clientHeight", { configurable: true, get: () => height });
    return () => {
      if (widthDesc) Object.defineProperty(Element.prototype, "clientWidth", widthDesc);
      if (heightDesc) Object.defineProperty(Element.prototype, "clientHeight", heightDesc);
    };
  }

  it("1366 screen, 420 chat, saved 110% zoom: opens at 110%, not tiny ~74%", () => {
    const restore = mockContainer(946, 664);
    try {
      store.getState().ensureScope(USER, PROJECT, "website");
      store.getState().setViewport(SCOPE, { panX: 0, panY: 0, scale: 1.1 });
      renderBoard();
      const layout = store.getState().scopes[SCOPE];
      expect(layout.viewport.scale).toBe(1.1);
      const preview = layout.panels.preview.rect;
      const files = layout.panels.files.rect;
      expect(preview.x).toBe(8);
      expect(files.x).toBe(preview.x + preview.width + 8);
      expect((files.x + files.width) * 1.1).toBeLessThanOrEqual(946);
      expect((preview.y + preview.height) * 1.1).toBeLessThanOrEqual(664);
    } finally { restore(); }
  });

  it("PR #1375: fresh 1100px viewport (~498px Board) opens at 100%, not zoomed out", () => {
    const restore = mockContainer(498, 664);
    try {
      renderBoard();
      const layout = store.getState().scopes[SCOPE];
      expect(layout.viewport.scale).toBe(1);
      for (const id of ["preview", "files"] as const) {
        const rect = layout.panels[id].rect;
        expect(rect.x).toBeGreaterThanOrEqual(0);
        expect(rect.x + rect.width).toBeLessThanOrEqual(498);
        expect(rect.y + rect.height).toBeLessThanOrEqual(664);
      }
    } finally { restore(); }
  });

  it("PR #1373: Reset Layout retiles Files inside a 1366 Board after panels were moved", () => {
    const restore = mockContainer(946, 664);
    try {
      renderBoard();
      act(() => {
        store.getState().setPanelRect(SCOPE, "preview", { x: 60, y: 90, width: 500, height: 500 });
        store.getState().setPanelRect(SCOPE, "files", { x: 300, y: 120, width: 400, height: 500 });
      });
      openLayoutMenu();
      fireEvent.click(screen.getByTestId("board-reset"));
      const files = store.getState().scopes[SCOPE].panels.files.rect;
      const preview = store.getState().scopes[SCOPE].panels.preview.rect;
      expect(files.x + files.width).toBeLessThanOrEqual(946);
      expect(files.x).toBe(preview.x + preview.width + 8);
    } finally { restore(); }
  });

  it("PR #1373: badge count is part of the summon button accessible name", () => {
    useBoardPanelStatusStore.setState({ statuses: { health: { tone: "error", label: "3 checks failing", badge: 3 } } });
    renderBoard();
    expect(screen.getByTestId("board-summon-health").getAttribute("aria-label")).toContain("3");
    useBoardPanelStatusStore.setState({ statuses: {} });
  });

  it("panning and Overview move only the camera, never fitted panel rects", () => {
    const restore = mockContainer(946, 664);
    try {
      renderBoard();
      const before = JSON.stringify(store.getState().scopes[SCOPE].panels);
      act(() => store.getState().setViewport(SCOPE, { panX: -200, panY: -80, scale: 1 }));
      expect(JSON.stringify(store.getState().scopes[SCOPE].panels)).toBe(before);
      act(() => store.getState().setViewport(SCOPE, { panX: 40, panY: 30, scale: 0.5 }));
      expect(JSON.stringify(store.getState().scopes[SCOPE].panels)).toBe(before);
    } finally { restore(); }
  });
});

describe("StudioBoard phone layout (Finish Spec)", () => {
  function mockPhoneViewport() {
    const listeners = new Set<(e: MediaQueryListEvent) => void>();
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("max-width: 1023px"),
      media: query,
      addEventListener: (_: string, fn: (e: MediaQueryListEvent) => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: (e: MediaQueryListEvent) => void) => listeners.delete(fn),
      addListener: () => {},
      removeListener: () => {},
      onchange: null,
      dispatchEvent: () => false,
    }));
    // jsdom has no scrollIntoView — the nav jump uses it.
    Element.prototype.scrollIntoView = vi.fn();
  }

  it("renders the Chat · Preview · Files · More bottom nav and stacked panels", () => {
    mockPhoneViewport();
    renderBoard();
    expect(screen.getByTestId("board-mobile-nav")).toBeInTheDocument();
    for (const id of ["chat", "preview", "files", "more"]) {
      expect(screen.getByTestId(`board-mobile-nav-${id}`)).toBeInTheDocument();
    }
    // Panels render stacked (relative flow), not absolute board
    // geometry — and there is no chat panel in the stack (hybrid):
    // the nav's Chat entry is the return-to-chat control.
    const preview = screen.getByTestId("board-panel-preview");
    expect(preview.className).toContain("relative");
    expect(screen.queryByTestId("board-panel-chat")).toBeNull();
    // The desktop pill toolbar is not the phone's navigation — it is
    // hidden (display:none via the hidden class) in this layout.
    expect(screen.getByTestId("board-summon-preview").closest("[data-board-chrome]")?.className).toContain("hidden");
    vi.unstubAllGlobals();
  });

  it("phone stack shows exactly ONE focused tool filling the sheet — the other open panels stay mounted but hidden (Board contract, Larry 2026-12-22)", () => {
    mockPhoneViewport();
    renderBoard();
    // Default website board opens preview + files. The front
    // panel (highest z) is the ONE focused tool; the rest must not
    // render as partial-height windows stacked under it.
    const panels = store.getState().scopes[SCOPE].panels;
    const openIds = (["preview", "files"] as const).filter((id) => panels[id].open);
    expect(openIds.length).toBeGreaterThan(1);
    const frontId = openIds.reduce((a, b) => (panels[a].z > panels[b].z ? a : b));
    for (const id of openIds) {
      const el = screen.getByTestId(`board-panel-${id}`);
      // Still mounted — internal state (drafts, preview, scroll)
      // survives focus switches.
      expect(el).toBeInTheDocument();
      if (id === frontId) {
        expect(el.classList.contains("hidden")).toBe(false);
        // Fills the sheet instead of a clamped partial height.
        expect(el.className).toContain("flex-1");
        expect(el.style.height).toBe("");
      } else {
        expect(el.classList.contains("hidden")).toBe(true);
      }
    }
    vi.unstubAllGlobals();
  });

  it("phone: a bottom-nav jump replaces the focused tool — the previous one steps back mounted and hidden", () => {
    mockPhoneViewport();
    renderBoard();
    fireEvent.click(screen.getByTestId("board-mobile-nav-files"));
    const files = screen.getByTestId("board-panel-files");
    expect(files.classList.contains("hidden")).toBe(false);
    expect(files.className).toContain("flex-1");
    // Preview stepped back, still mounted, now hidden.
    expect(screen.getByTestId("board-panel-preview")).toBeInTheDocument();
    expect(screen.getByTestId("board-panel-preview").classList.contains("hidden")).toBe(true);
    vi.unstubAllGlobals();
  });

  it("phone: pressing on a panel (how every scroll starts) never changes z-order or focus", () => {
    mockPhoneViewport();
    renderBoard();
    const zBefore = Object.fromEntries(
      Object.entries(store.getState().scopes[SCOPE].panels).map(([id, p]) => [id, p.z]),
    );
    const frontBefore = screen
      .getByTestId("board-panel-files")
      .classList.contains("hidden");
    // A scroll gesture begins as a press on the panel under the
    // finger — on the old stack that press raised the panel and
    // re-sorted the column mid-scroll (Larry, 2026-12-22).
    fireEvent.pointerDown(screen.getByTestId("board-panel-preview"), { pointerId: 5 });
    fireEvent.pointerDown(screen.getByTestId("board-panel-files"), { pointerId: 6 });
    const zAfter = Object.fromEntries(
      Object.entries(store.getState().scopes[SCOPE].panels).map(([id, p]) => [id, p.z]),
    );
    expect(zAfter).toEqual(zBefore);
    expect(
      screen.getByTestId("board-panel-files").classList.contains("hidden"),
    ).toBe(frontBefore);
    vi.unstubAllGlobals();
  });

  it("no-project phone stack shows ONE placeholder, not a tower of empty boxes (walk fix, 2026-12-18)", () => {
    mockPhoneViewport();
    render(
      <ThemeProvider>
        <StudioBoard
          userId={USER}
          projectId={BOARD_NO_PROJECT_ID}
          projectType="website"
          noProject
          renderPanel={() => <div data-testid="bound-system-must-not-render" />}
        />
      </ThemeProvider>,
    );
    // Two panels are open by default (preview, files) and
    // each would render the "Select or start a project" placeholder —
    // on the phone only the front one renders.
    const placeholders = screen.getAllByText("Select or start a project");
    expect(placeholders).toHaveLength(1);
    vi.unstubAllGlobals();
  });

  it("More opens a sheet with every panel and Settings, and a jump summons a closed panel", () => {
    mockPhoneViewport();
    renderBoard();
    fireEvent.click(screen.getByTestId("board-mobile-nav-more"));
    expect(screen.getByTestId("board-mobile-more-sheet")).toBeInTheDocument();
    expect(screen.getByTestId("board-mobile-more-settings")).toHaveAttribute("href", "/settings");
    fireEvent.click(screen.getByTestId("board-mobile-more-terminal"));
    expect(store.getState().scopes[SCOPE].panels.terminal.open).toBe(true);
    expect(screen.getByTestId("board-panel-terminal")).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it("the offline banner appears only while offline", () => {
    mockPhoneViewport();
    renderBoard();
    expect(screen.queryByTestId("board-offline-banner")).toBeNull();
    fireEvent(window, new Event("offline"));
    expect(screen.getByTestId("board-offline-banner")).toBeInTheDocument();
    fireEvent(window, new Event("online"));
    expect(screen.queryByTestId("board-offline-banner")).toBeNull();
    vi.unstubAllGlobals();
  });

  it("hybrid: the More sheet lists no chat entry — chat is not a panel", () => {
    mockPhoneViewport();
    renderBoard();
    fireEvent.click(screen.getByTestId("board-mobile-nav-more"));
    expect(screen.getByTestId("board-mobile-more-sheet")).toBeInTheDocument();
    expect(screen.queryByTestId("board-mobile-more-chat")).toBeNull();
    expect(screen.getByTestId("board-mobile-more-terminal")).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it("phone: minimizing Files returns to chat — no panel revealed underneath, no floating tray chip (live defect 2026-12-25)", () => {
    mockPhoneViewport();
    const onReturnToChat = vi.fn();
    render(
      <ThemeProvider>
        <StudioBoard
          userId={USER}
          projectId={PROJECT}
          projectType="website"
          onReturnToChat={onReturnToChat}
        />
      </ThemeProvider>,
    );
    // Focus Files, then minimize it: the old behavior revealed
    // Static View underneath with a floating "Files" tray chip.
    fireEvent.click(screen.getByTestId("board-mobile-nav-files"));
    fireEvent.click(screen.getByTestId("board-panel-minimize-files"));
    expect(onReturnToChat).toHaveBeenCalledTimes(1);
    expect(store.getState().scopes[SCOPE].panels.files.minimized).toBe(true);
    expect(screen.queryByTestId("board-tray")).toBeNull();
    expect(screen.queryByTestId("board-tray-restore-files")).toBeNull();
    // Restore path on the phone is the bottom nav, not a tray chip.
    fireEvent.click(screen.getByTestId("board-mobile-nav-files"));
    expect(store.getState().scopes[SCOPE].panels.files.minimized).toBe(false);
    expect(screen.getByTestId("board-panel-files").classList.contains("hidden")).toBe(false);
    vi.unstubAllGlobals();
  });

  it("hybrid: the nav Chat entry returns to the chat column and opens no panel", () => {
    mockPhoneViewport();
    const onReturnToChat = vi.fn();
    store.getState().ensureScope(USER, PROJECT, "website");
    store.getState().closePanel(SCOPE, "chat");
    render(
      <ThemeProvider>
        <StudioBoard
          userId={USER}
          projectId={PROJECT}
          projectType="website"
          onReturnToChat={onReturnToChat}
        />
      </ThemeProvider>,
    );
    fireEvent.click(screen.getByTestId("board-mobile-nav-chat"));
    expect(onReturnToChat).toHaveBeenCalledTimes(1);
    // The summon opened nothing: the stored chat panel stays closed
    // and no chat panel mounts.
    expect(store.getState().scopes[SCOPE].panels.chat.open).toBe(false);
    expect(screen.queryByTestId("board-panel-chat")).toBeNull();
    vi.unstubAllGlobals();
  });
});

describe("StudioBoard — no project selected (live defect, Larry 2026-12-17)", () => {
  const NP_SCOPE = boardScopeKey(USER, BOARD_NO_PROJECT_ID);

  function renderNoProjectBoard() {
    return render(
      <ThemeProvider>
        <StudioBoard
          userId={USER}
          projectId={BOARD_NO_PROJECT_ID}
          projectType="website"
          noProject
          renderPanel={() => <div data-testid="bound-system-must-not-render" />}
        />
      </ThemeProvider>,
    );
  }

  it("panels render real chrome: a title bar with the panel name plus minimize and close controls", () => {
    renderNoProjectBoard();
    for (const [id, title] of [
      ["preview", "Static View"],
      ["files", "Files"],
    ] as const) {
      expect(screen.getByTestId(`board-panel-${id}`)).toBeInTheDocument();
      expect(screen.getByTestId(`board-panel-title-${id}`)).toHaveTextContent(title);
      expect(screen.getByTestId(`board-panel-minimize-${id}`)).toBeInTheDocument();
      expect(screen.getByTestId(`board-panel-close-${id}`)).toBeInTheDocument();
    }
  });

  it("panel content is the plain 'Select or start a project' empty state — no bound system runs on an empty project", () => {
    renderNoProjectBoard();
    for (const id of ["preview", "files"]) {
      expect(screen.getByTestId(`board-panel-no-project-${id}`)).toHaveTextContent(
        "Select or start a project",
      );
    }
    expect(screen.queryByTestId("bound-system-must-not-render")).toBeNull();
    expect(screen.queryByTestId("board-panel-slot-preview")).toBeNull();
  });

  it("no-project panels offer working Pick / Start buttons when the host provides the actions (contract: no dead ends)", () => {
    const onPickProject = vi.fn();
    const onStartProject = vi.fn();
    render(
      <ThemeProvider>
        <StudioBoard
          userId={USER}
          projectId={BOARD_NO_PROJECT_ID}
          projectType="website"
          noProject
          onPickProject={onPickProject}
          onStartProject={onStartProject}
          renderPanel={() => <div data-testid="bound-system-must-not-render" />}
        />
      </ThemeProvider>,
    );
    for (const id of ["preview", "files"]) {
      expect(screen.getByTestId(`board-panel-pick-project-${id}`)).toHaveTextContent("Pick a project");
      expect(screen.getByTestId(`board-panel-start-project-${id}`)).toHaveTextContent("Start a project");
    }
    fireEvent.click(screen.getByTestId("board-panel-pick-project-files"));
    expect(onPickProject).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("board-panel-start-project-preview"));
    expect(onStartProject).toHaveBeenCalledTimes(1);
  });

  it("without host actions the no-project state stays the plain explanation (no fake buttons)", () => {
    renderNoProjectBoard();
    expect(screen.queryByTestId("board-panel-pick-project-preview")).toBeNull();
    expect(screen.queryByTestId("board-panel-start-project-preview")).toBeNull();
  });

  it("a panel drags by its title bar in the no-project state", () => {
    renderNoProjectBoard();
    const before = store.getState().scopes[NP_SCOPE].panels.preview.rect;
    const header = screen.getByTestId("board-panel-header-preview");
    fireEvent.pointerDown(header, { pointerId: 7, clientX: 150, clientY: 90 });
    fireEvent.pointerMove(window, { pointerId: 7, clientX: 190, clientY: 125 });
    fireEvent.pointerUp(window, { pointerId: 7, clientX: 190, clientY: 125 });
    const after = store.getState().scopes[NP_SCOPE].panels.preview.rect;
    expect(after.x).toBe(before.x + 40);
    expect(after.y).toBe(before.y + 35);
  });

  it("close and minimize controls work in the no-project state", () => {
    renderNoProjectBoard();
    fireEvent.click(screen.getByTestId("board-panel-close-files"));
    expect(screen.queryByTestId("board-panel-files")).toBeNull();
    expect(store.getState().scopes[NP_SCOPE].panels.files.open).toBe(false);
    fireEvent.click(screen.getByTestId("board-panel-minimize-preview"));
    expect(screen.queryByTestId("board-panel-preview")).toBeNull();
    expect(screen.getByTestId("board-tray-restore-preview")).toBeInTheDocument();
  });

  it("a saved layout in the no-project scope restores as real titled panels, never blank shells", () => {
    // A layout saved while no project was selected — with panels
    // deliberately stacked on one rect, the worst restore case.
    const layout = defaultBoardLayout("website");
    for (const id of ["preview", "files", "media"] as const) {
      layout.panels[id] = {
        ...layout.panels[id],
        open: true,
        minimized: false,
        rect: { x: 24, y: 72, width: 500, height: 400 },
      };
    }
    store.setState({ scopes: { [NP_SCOPE]: layout } });
    renderNoProjectBoard();
    for (const id of ["preview", "files"]) {
      expect(screen.getByTestId(`board-panel-title-${id}`)).not.toHaveTextContent("");
      expect(screen.getByTestId(`board-panel-close-${id}`)).toBeInTheDocument();
      expect(screen.getByTestId(`board-panel-no-project-${id}`)).toHaveTextContent(
        "Select or start a project",
      );
    }
  });
});

describe("board toggle (legacy compat)", () => {
  it("useBoardEnabled still round-trips for surfaces that reference it", () => {
    expect(store.getState().enabledByUser[USER]).toBeUndefined();
    store.getState().setBoardEnabled(USER, true);
    expect(store.getState().enabledByUser[USER]).toBe(true);
  });
});

describe("StudioBoard single-panel prototype mode (2026-12-29)", () => {
  it("one panel fills 100%, others stay mounted hidden, pill tabs switch", () => {
    render(
      <ThemeProvider>
        <StudioBoard userId={USER} projectId={PROJECT} projectType="website" singlePanel />
      </ThemeProvider>,
    );
    const preview = screen.getByTestId("board-panel-preview");
    const files = screen.getByTestId("board-panel-files");
    // Exactly one visible, filling the region (flex-1 stacked fill).
    const isHidden = (el: HTMLElement) => el.className.split(" ").includes("hidden");
    const visible = [preview, files].filter((el) => !isHidden(el));
    expect(visible).toHaveLength(1);
    expect(visible[0].className).toContain("flex-1");
    expect(visible[0].className).toContain("w-full");
    // Pill tab for the front panel is selected.
    const frontId = visible[0].getAttribute("data-panel-id");
    expect(screen.getByTestId(`board-summon-${frontId}`).getAttribute("aria-selected")).toBe("true");
    // Switching tabs swaps the one visible panel; both stay mounted.
    const otherId = frontId === "preview" ? "files" : "preview";
    fireEvent.click(screen.getByTestId(`board-summon-${otherId}`));
    expect(isHidden(screen.getByTestId(`board-panel-${otherId}`))).toBe(false);
    expect(isHidden(screen.getByTestId(`board-panel-${frontId}`))).toBe(true);
  });

  it("externalTabs stands the floating toolbar down (host pill strip owns tabs)", () => {
    render(
      <ThemeProvider>
        <StudioBoard userId={USER} projectId={PROJECT} projectType="website" singlePanel externalTabs />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("board-toolbar").className).toContain("hidden");
  });
});
