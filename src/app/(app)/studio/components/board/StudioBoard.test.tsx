import "@testing-library/jest-dom";
import { useState } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/context/ThemeContext";
import StudioBoard from "./StudioBoard";
import { boardScopeKey, type BoardPanelId } from "./board-types";
import { useBoardLayoutStore } from "../../stores/useBoardLayoutStore";

/**
 * The Deck (Larry, 2026-12-18, Option A of the Studio Board
 * Mockups, approved with conditions):
 *
 * - Desktop: two resizable tool windows in slots under one pill
 *   toolbar carrying exactly the seven tools; every other open
 *   window stays mounted, parked hidden — state preserved.
 * - Phone: exactly ONE window, switched by the bottom strip (Chat
 *   + the seven tools, each exactly once, no sideways scroll); the
 *   remaining windows live in the More sheet.
 * - A saved layout with eight windows open collapses into the Deck
 *   with nothing lost and nothing piled up.
 * - Windows are named by the Board contract: Preview, Images,
 *   Files, Code, Browser, Terminal, Deploy (Static View and Media
 *   are gone as names).
 *
 * This suite replaces the free-canvas board tests: pan/zoom, drag
 * geometry, tidy and the overview were the old presentation's
 * contract and are retired with it. Panel chrome, honest states,
 * the tray, presets and the background menu keep their coverage
 * here in Deck form.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/studio",
  useSearchParams: () => new URLSearchParams(),
}));

const USER = "deck-board-user";
const PROJECT = "deck-board-project";
const SCOPE = boardScopeKey(USER, PROJECT);
const store = useBoardLayoutStore;
const deckOf = () => store.getState().scopes[SCOPE].deck!;

function renderBoard(extra: Partial<Parameters<typeof StudioBoard>[0]> = {}) {
  return render(
    <ThemeProvider>
      <StudioBoard userId={USER} projectId={PROJECT} {...extra} />
    </ThemeProvider>,
  );
}

function stubPhone(matches: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
}

/** Every rendered window section for a panel (must be ≤ 1). */
function sectionsOf(id: BoardPanelId) {
  return document.querySelectorAll(`[data-panel-id="${id}"]`);
}

/** Whether the panel's window is parked / switched away (hidden). */
function isHidden(id: BoardPanelId) {
  const section = sectionsOf(id)[0];
  if (!section) return null;
  return section.parentElement?.classList.contains("hidden") ?? false;
}

beforeEach(() => {
  window.localStorage.clear();
  store.setState({ scopes: {}, enabledByUser: {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("StudioBoard — the Deck on desktop", () => {
  it("renders two slots: the front windows visible, the rest parked mounted and hidden", () => {
    renderBoard();
    // website defaults open preview (z 2), files (z 5), media (z 8):
    // the Deck shows media + files, preview parked.
    expect(screen.getByTestId("board-deck-slot-0")).toBeTruthy();
    expect(screen.getByTestId("board-deck-slot-1")).toBeTruthy();
    expect(screen.getByTestId("board-panel-title-media")).toHaveTextContent("Images");
    expect(screen.getByTestId("board-panel-title-files")).toHaveTextContent("Files");
    expect(isHidden("media")).toBe(false);
    expect(isHidden("files")).toBe(false);
    expect(isHidden("preview")).toBe(true);
    // Every open window exists exactly once — Preview is a
    // singleton even while parked.
    expect(sectionsOf("preview")).toHaveLength(1);
    expect(sectionsOf("media")).toHaveLength(1);
    expect(sectionsOf("files")).toHaveLength(1);
  });

  it("the toolbar carries exactly the seven tools, correctly named, each once", () => {
    renderBoard();
    const tools = within(screen.getByTestId("board-toolbar-tools"));
    for (const [id, title] of [
      ["preview", "Preview"],
      ["media", "Images"],
      ["files", "Files"],
      ["code", "Code"],
      ["browser", "Browser"],
      ["terminal", "Terminal"],
      ["deploy", "Deploy"],
    ] as const) {
      expect(tools.getByTestId(`board-summon-${id}`)).toHaveTextContent(title);
    }
    // No eighth summon in the strip row — Checks/Activity/Jobs/
    // World live in the Layout menu only.
    expect(tools.queryByTestId("board-summon-health")).toBeNull();
    expect(tools.queryByTestId("board-summon-jobs")).toBeNull();
    expect(tools.queryByTestId("board-summon-activity")).toBeNull();
  });

  it("summoning a parked tool puts it in the active slot; the evicted window parks, state intact", () => {
    renderBoard();
    fireEvent.click(screen.getByTestId("board-summon-code"));
    expect(deckOf().slots).toEqual(["code", "files"]);
    expect(isHidden("code")).toBe(false);
    expect(isHidden("media")).toBe(true);
    expect(store.getState().scopes[SCOPE].panels.media.open).toBe(true);
  });

  it("clicking a slot makes it the active slot the toolbar assigns to", () => {
    renderBoard();
    fireEvent.pointerDown(screen.getByTestId("board-deck-slot-1"));
    fireEvent.click(screen.getByTestId("board-summon-browser"));
    expect(deckOf().slots).toEqual(["media", "browser"]);
  });

  it("summoning the tool in the other slot swaps the slots instead of duplicating it", () => {
    renderBoard();
    fireEvent.click(screen.getByTestId("board-summon-files"));
    expect(deckOf().slots).toEqual(["files", "media"]);
    expect(sectionsOf("files")).toHaveLength(1);
    expect(sectionsOf("media")).toHaveLength(1);
  });

  it("a tool's state survives being parked and re-summoned — same mounted node, same content state", () => {
    const Stateful = ({ id }: { id: BoardPanelId }) => {
      const [count, setCount] = useState(0);
      return (
        <button
          type="button"
          data-testid={`stateful-${id}`}
          onClick={() => setCount((c) => c + 1)}
        >
          {id}:{count}
        </button>
      );
    };
    renderBoard({ renderPanel: (id) => <Stateful id={id} /> });
    const mediaButton = screen.getByTestId("stateful-media");
    fireEvent.click(mediaButton);
    fireEvent.click(mediaButton);
    expect(mediaButton).toHaveTextContent("media:2");
    // Park Images behind two other summons, then bring it back.
    fireEvent.click(screen.getByTestId("board-summon-code"));
    fireEvent.click(screen.getByTestId("board-summon-preview"));
    expect(isHidden("media")).toBe(true);
    fireEvent.click(screen.getByTestId("board-summon-media"));
    expect(isHidden("media")).toBe(false);
    // Same DOM node, same local state — mounted and hidden, never
    // unmounted and rebuilt.
    expect(screen.getByTestId("stateful-media")).toBe(mediaButton);
    expect(screen.getByTestId("stateful-media")).toHaveTextContent("media:2");
  });

  it("the divider resizes the slots (keyboard) and the store clamps the split", () => {
    renderBoard();
    const divider = screen.getByTestId("board-deck-divider");
    fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(deckOf().slotRatio).toBeCloseTo(0.52);
    for (let i = 0; i < 40; i += 1) fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(deckOf().slotRatio).toBe(0.75);
  });

  it("maximize expands a slot across the board; the other window stays mounted underneath", () => {
    renderBoard();
    fireEvent.click(screen.getByTestId("board-panel-maximize-files"));
    expect(screen.getByTestId("board-deck-slot-expanded")).toBeTruthy();
    expect(isHidden("files")).toBe(false);
    expect(isHidden("media")).toBe(true); // mounted, parked
    expect(sectionsOf("media")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("board-panel-maximize-files"));
    expect(screen.queryByTestId("board-deck-slot-expanded")).toBeNull();
    expect(isHidden("media")).toBe(false);
  });

  it("closing both slotted windows refills the slots; closing everything leaves honest empty slots", () => {
    renderBoard();
    fireEvent.click(screen.getByTestId("board-panel-close-media"));
    // Preview refills from parked.
    expect(deckOf().slots).toEqual(["preview", "files"]);
    fireEvent.click(screen.getByTestId("board-panel-close-preview"));
    fireEvent.click(screen.getByTestId("board-panel-close-files"));
    expect(screen.getByTestId("board-deck-empty-0")).toBeTruthy();
    expect(screen.getByTestId("board-deck-empty-1")).toBeTruthy();
    expect(screen.getByTestId("board-empty-state")).toBeTruthy();
    // The empty slot is a working door, not a dead end.
    fireEvent.click(screen.getByTestId("board-deck-pick-1-terminal"));
    expect(deckOf().slots).toEqual([null, "terminal"]);
    expect(isHidden("terminal")).toBe(false);
  });

  it("minimize parks a window in the tray and restore surfaces it back into a slot", () => {
    renderBoard();
    fireEvent.click(screen.getByTestId("board-panel-minimize-media"));
    expect(screen.getByTestId("board-tray-restore-media")).toBeTruthy();
    expect(deckOf().slots).toEqual(["preview", "files"]);
    fireEvent.click(screen.getByTestId("board-tray-restore-media"));
    expect(deckOf().slots[0]).toBe("media");
    expect(isHidden("media")).toBe(false);
  });

  it("Jobs is a Board window from the Layout menu — standard chrome, contract name", () => {
    renderBoard();
    fireEvent.click(screen.getByTestId("board-layout-menu"));
    fireEvent.click(screen.getByTestId("board-summon-jobs"));
    expect(screen.getByTestId("board-panel-title-jobs")).toHaveTextContent("Jobs");
    expect(isHidden("jobs")).toBe(false);
    expect(screen.getByTestId("board-panel-close-jobs")).toBeTruthy();
  });

  it("a restored layout with eight windows open shows exactly two — the rest parked, nothing lost", () => {
    store.getState().ensureScope(USER, PROJECT, "website");
    const layout = store.getState().scopes[SCOPE];
    const panels = { ...layout.panels };
    (Object.keys(panels) as BoardPanelId[]).forEach((id, i) => {
      if (id === "chat") return;
      panels[id] = { ...panels[id], open: true, minimized: false, z: 10 + i };
    });
    // No deck field: exactly what an old saved layout looks like —
    // the board derives the Deck from the saved front windows.
    store.setState({
      scopes: { [SCOPE]: { ...layout, panels, deck: undefined } },
    });
    renderBoard();
    const visible = (Object.keys(panels) as BoardPanelId[]).filter(
      (id) => id !== "chat" && isHidden(id) === false,
    );
    expect(visible).toHaveLength(2);
    for (const id of Object.keys(panels) as BoardPanelId[]) {
      if (id === "chat") continue;
      expect(sectionsOf(id)).toHaveLength(1);
      // Nothing was closed or moved by presenting the layout.
      expect(store.getState().scopes[SCOPE].panels[id].open).toBe(true);
      expect(store.getState().scopes[SCOPE].panels[id].rect).toEqual(panels[id].rect);
    }
  });

  it("presets still save and apply from the Layout menu, and the Deck follows the preset", () => {
    renderBoard();
    fireEvent.click(screen.getByTestId("board-summon-code"));
    fireEvent.click(screen.getByTestId("board-layout-menu"));
    fireEvent.change(screen.getByTestId("board-preset-name"), {
      target: { value: "Coder" },
    });
    fireEvent.click(screen.getByTestId("board-preset-save"));
    fireEvent.click(screen.getByTestId("board-panel-close-code"));
    expect(store.getState().scopes[SCOPE].panels.code.open).toBe(false);
    fireEvent.click(screen.getByTestId("board-preset-apply-Coder"));
    expect(store.getState().scopes[SCOPE].panels.code.open).toBe(true);
    expect(deckOf().mobileActive).toBe("code");
  });

  it("right-clicking the bare board still summons closed panels and resets", () => {
    renderBoard();
    fireEvent.contextMenu(screen.getByTestId("studio-board"), {
      clientX: 60,
      clientY: 60,
    });
    expect(screen.getByTestId("board-context-menu")).toBeTruthy();
    fireEvent.click(screen.getByTestId("board-context-open-terminal"));
    expect(store.getState().scopes[SCOPE].panels.terminal.open).toBe(true);
    expect(isHidden("terminal")).toBe(false);
  });

  it("hybrid: the board never renders or lists a chat panel", () => {
    renderBoard();
    expect(screen.queryByTestId("board-panel-title-chat")).toBeNull();
    expect(screen.queryByTestId("board-summon-chat")).toBeNull();
    expect(sectionsOf("chat")).toHaveLength(0);
  });

  it("every window keeps its name bar and honest slot state without bindings", () => {
    renderBoard();
    expect(screen.getByTestId("board-panel-slot-media")).toHaveTextContent(
      "One panel for images, video and music",
    );
    expect(screen.getByTestId("board-panel-minimize-media")).toBeTruthy();
    expect(screen.getByTestId("board-panel-close-media")).toBeTruthy();
  });
});

describe("StudioBoard — the Deck on the phone", () => {
  beforeEach(() => stubPhone(true));

  it("the strip is Chat plus exactly the seven tools, each once, contract names, no More inside", () => {
    renderBoard();
    const nav = within(screen.getByTestId("board-mobile-nav"));
    expect(nav.getByTestId("board-mobile-nav-chat")).toHaveTextContent("Chat");
    for (const [id, title] of [
      ["preview", "Preview"],
      ["media", "Images"],
      ["files", "Files"],
      ["code", "Code"],
      ["browser", "Browser"],
      ["terminal", "Terminal"],
      ["deploy", "Deploy"],
    ] as const) {
      expect(nav.getAllByTestId(`board-mobile-nav-${id}`)).toHaveLength(1);
      expect(nav.getByTestId(`board-mobile-nav-${id}`)).toHaveTextContent(title);
    }
    // No duplicates of any tool anywhere in the strip, and the
    // non-strip windows are NOT in it (the QA walk found tools
    // listed twice on the phone — the strip is the one list).
    expect(nav.queryByTestId("board-mobile-nav-more")).toBeNull();
    expect(nav.queryByTestId("board-mobile-nav-jobs")).toBeNull();
    expect(nav.queryByTestId("board-mobile-nav-health")).toBeNull();
    // Eight equal cells at flex-1: at 360px each is ~45px — the
    // strip fits without any sideways scrolling by construction.
    for (const el of nav.getAllByRole("button")) {
      expect(el.className).toContain("flex-1");
    }
  });

  it("shows exactly ONE window — the others mounted and hidden", () => {
    renderBoard();
    expect(isHidden("media")).toBe(false);
    expect(isHidden("files")).toBe(true);
    expect(isHidden("preview")).toBe(true);
    expect(sectionsOf("preview")).toHaveLength(1);
  });

  it("the strip switches the one window and preserves the switched-away window's state", () => {
    const Stateful = ({ id }: { id: BoardPanelId }) => {
      const [count, setCount] = useState(0);
      return (
        <button
          type="button"
          data-testid={`phone-stateful-${id}`}
          onClick={() => setCount((c) => c + 1)}
        >
          {id}:{count}
        </button>
      );
    };
    renderBoard({ renderPanel: (id) => <Stateful id={id} /> });
    const mediaButton = screen.getByTestId("phone-stateful-media");
    fireEvent.click(mediaButton);
    expect(mediaButton).toHaveTextContent("media:1");
    fireEvent.click(screen.getByTestId("board-mobile-nav-files"));
    expect(isHidden("files")).toBe(false);
    expect(isHidden("media")).toBe(true);
    fireEvent.click(screen.getByTestId("board-mobile-nav-media"));
    expect(isHidden("media")).toBe(false);
    expect(screen.getByTestId("phone-stateful-media")).toBe(mediaButton);
    expect(screen.getByTestId("phone-stateful-media")).toHaveTextContent("media:1");
  });

  it("a restored eight-window layout collapses to exactly one visible window", () => {
    store.getState().ensureScope(USER, PROJECT, "website");
    const layout = store.getState().scopes[SCOPE];
    const panels = { ...layout.panels };
    (Object.keys(panels) as BoardPanelId[]).forEach((id, i) => {
      if (id === "chat") return;
      panels[id] = { ...panels[id], open: true, minimized: false, z: 10 + i };
    });
    store.setState({
      scopes: { [SCOPE]: { ...layout, panels, deck: undefined } },
    });
    renderBoard();
    const visible = (Object.keys(panels) as BoardPanelId[]).filter(
      (id) => id !== "chat" && isHidden(id) === false,
    );
    expect(visible).toHaveLength(1);
    // Every window is still there, once, reachable from the strip.
    for (const id of ["preview", "media", "files", "code", "browser", "terminal", "deploy"] as const) {
      expect(sectionsOf(id)).toHaveLength(1);
      expect(store.getState().scopes[SCOPE].panels[id].open).toBe(true);
    }
    fireEvent.click(screen.getByTestId("board-mobile-nav-terminal"));
    expect(isHidden("terminal")).toBe(false);
  });

  it("the More sheet holds the non-strip windows and Settings — and no strip tool twice", () => {
    renderBoard();
    fireEvent.click(screen.getByTestId("board-mobile-nav-more"));
    const sheet = within(screen.getByTestId("board-mobile-more-sheet"));
    for (const id of ["health", "activity", "jobs", "world"] as const) {
      expect(sheet.getByTestId(`board-mobile-more-${id}`)).toBeTruthy();
    }
    expect(sheet.getByTestId("board-mobile-more-settings")).toBeTruthy();
    for (const id of ["preview", "media", "files", "code", "browser", "terminal", "deploy"] as const) {
      expect(sheet.queryByTestId(`board-mobile-more-${id}`)).toBeNull();
    }
    // Jobs from the sheet becomes the one window.
    fireEvent.click(screen.getByTestId("board-mobile-more-jobs"));
    expect(isHidden("jobs")).toBe(false);
    expect(screen.getByTestId("board-panel-title-jobs")).toHaveTextContent("Jobs");
  });

  it("the strip's Chat entry returns to the chat column and opens nothing", () => {
    const onReturnToChat = vi.fn();
    renderBoard({ onReturnToChat });
    fireEvent.click(screen.getByTestId("board-mobile-nav-chat"));
    expect(onReturnToChat).toHaveBeenCalledTimes(1);
    expect(sectionsOf("chat")).toHaveLength(0);
  });

  it("the desktop toolbar is hidden on the phone — one navigation only", () => {
    renderBoard();
    expect(screen.getByTestId("board-toolbar").className).toContain("hidden");
  });

  it("with no project, exactly one honest placeholder shows — never a stack of empty boxes", () => {
    renderBoard({ noProject: true, projectId: "__none__" });
    expect(screen.getAllByText("Select or start a project")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("board-mobile-nav-files"));
    expect(screen.getAllByText("Select or start a project")).toHaveLength(1);
  });
});

describe("StudioBoard — no project on desktop", () => {
  it("windows keep chrome and honest states in their slots; Pick and Start work", () => {
    const onPickProject = vi.fn();
    const onStartProject = vi.fn();
    renderBoard({
      noProject: true,
      projectId: "__none__",
      onPickProject,
      onStartProject,
    });
    expect(screen.getByTestId("board-panel-title-media")).toHaveTextContent("Images");
    expect(screen.getByTestId("board-panel-no-project-media")).toBeTruthy();
    expect(screen.getByTestId("board-panel-no-project-files")).toBeTruthy();
    // The parked placeholder is mounted too — honest everywhere.
    expect(screen.getByTestId("board-panel-no-project-preview")).toBeTruthy();
    fireEvent.click(screen.getByTestId("board-panel-pick-project-media"));
    expect(onPickProject).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("board-panel-start-project-files"));
    expect(onStartProject).toHaveBeenCalledTimes(1);
  });
});
