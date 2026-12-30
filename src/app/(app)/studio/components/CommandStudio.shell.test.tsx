import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";

// ── Mocks ────────────────────────────────────────────────────────────
// Regression coverage for the mobile work-surface dock. Chat, Preview,
// Files, Activity, and More must switch the existing shared Studio surfaces
// at a real mobile viewport (674x1536), without creating a second runtime.
// Legacy destination routing remains covered by CommandStudio.routing.test.tsx.
//
// Same mock harness as CommandStudio.preview-singleton.test.tsx: next/dynamic
// resolves via React.lazy + Suspense so the real mounted-component graph
// (including the lazily-loaded tool components the nav routes to) is
// observable.

const stableSearchParams = new URLSearchParams("tool=chat");

vi.mock("next/navigation", () => ({
  useSearchParams: () => stableSearchParams,
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => "/studio",
}));

vi.mock("next/dynamic", async () => {
  const React = await import("react");
  return {
    default: (loader: () => Promise<unknown>) => {
      const Lazy = React.lazy(() =>
        loader().then((resolved) => {
          const mod = resolved as Record<string, unknown>;
          const Comp = (
            typeof resolved === "function" ? resolved : (mod.default ?? Object.values(mod)[0])
          ) as React.ComponentType<Record<string, unknown>>;
          return { default: Comp };
        }),
      );
      return function DynamicPassthrough(props: Record<string, unknown>) {
        return React.createElement(
          React.Suspense,
          { fallback: null },
          React.createElement(Lazy, props),
        );
      };
    },
  };
});

vi.mock("./StudioPreviewPanel", () => ({
  default: () => <div data-testid="studio-preview-panel" />,
}));
vi.mock("./StudioPlanSurface", () => ({
  default: () => <div data-testid="studio-plan-surface" />,
}));
vi.mock("./StudioTerminalDrawer", () => ({
  default: () => <div data-testid="terminal-drawer" />,
}));
vi.mock("./LiveVoiceOverlay", () => ({
  default: () => <div data-testid="live-voice-overlay" />,
}));
vi.mock("./canvas/builder/VisualCanvasBuilder", () => ({
  VisualCanvasBuilder: () => <div data-testid="visual-canvas-builder" />,
}));
vi.mock("./StudioFilePreview", () => ({
  StudioFilePreview: () => <div data-testid="studio-file-preview" />,
}));
vi.mock("@monaco-editor/react", () => ({
  default: () => <div data-testid="monaco-editor" />,
}));
vi.mock("../tools/MusicTool", () => ({ default: () => <div data-testid="music-tool" /> }));
vi.mock("../tools/DesignCanvas", () => ({ default: () => <div data-testid="design-canvas" /> }));

vi.mock("@/context/ThemeContext", () => ({
  useTheme: () => ({
    theme: "dark",
    tokens: {
      background: "#000",
      surface: "#111",
      primary: "#72f238",
      text: "#fff",
      textMuted: "#888",
      border: "#333",
    },
    resolvedColors: {
      accentColor: "#72f238",
      background: "#000",
      surface: "#111",
      primary: "#72f238",
      text: "#fff",
      textMuted: "#888",
      border: "#333",
    },
  }),
}));

vi.mock("@/context/MusicPlayerContext", () => ({
  useMusicPlayer: () => ({
    currentTrack: null,
    isPlaying: false,
    queue: [],
    play: vi.fn(),
    pause: vi.fn(),
    next: vi.fn(),
    prev: vi.fn(),
    togglePlay: vi.fn(),
    seek: vi.fn(),
    setVolume: vi.fn(),
    clearQueue: vi.fn(),
    addToQueue: vi.fn(),
    removeFromQueue: vi.fn(),
  }),
  MusicPlayerProvider: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock("./PersistentMusicPlayer", () => ({
  default: () => <div data-testid="music-player" />,
}));

vi.mock("./context/AssetsPanel", () => ({
  default: () => <div data-testid="assets-panel-mock">Assets panel mock</div>,
}));

vi.mock("@/context/ProfileContext", () => ({
  useProfile: () => ({ profile: { displayName: "Test" } }),
}));

vi.mock("@/context/WalletContext", () => ({
  useWallet: () => ({ balance: 100, isLoading: false }),
}));

vi.mock("@clerk/nextjs", () => ({
  useUser: () => ({ user: { firstName: "Test", fullName: "Test User", username: "test", imageUrl: null } }),
  UserButton: () => <div data-testid="user-button" />,
  useAuth: () => ({ userId: "test-user-id", isLoaded: true, isSignedIn: true }),
}));

vi.mock("@/components/ModelPicker", () => ({
  default: ({ selectedModel }: { selectedModel: string }) => (
    <div data-testid="model-picker-mock">{selectedModel}</div>
  ),
}));

vi.mock("@/hooks/useClerkAuth", () => ({
  useClerkAuth: () => ({ userId: "test-user-id", isLoaded: true, isSignedIn: true }),
  useAppUser: () => ({ user: { id: "test-user-id", firstName: "Test", username: "test" } }),
}));

vi.mock("../context/VoiceSessionContext", () => ({
  useVoiceSession: () => ({
    voiceState: "idle",
    voiceInputState: "idle",
    voiceOutputState: "idle",
    isMuted: false,
    startVoice: vi.fn(),
    stopVoice: vi.fn(),
    interrupt: vi.fn(),
    toggleMute: vi.fn(),
    setOnTurn: vi.fn(),
    speakText: vi.fn(),
    stopSpeaking: vi.fn(),
    ttsEnabled: false,
    toggleTts: vi.fn(),
    autoSendEnabled: false,
    toggleAutoSend: vi.fn(),
    cancelRecording: vi.fn(),
    micLevel: 0,
    transcript: "",
    recordingSeconds: 0,
    errorMessage: null,
    setOnTranscriptComplete: vi.fn(),
    voiceTransportConnected: false,
  }),
  VoiceSessionProvider: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock("@/features/voice/store/useVoiceStore", () => ({
  useVoiceStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      status: "disconnected",
      sessionId: null,
      setActiveAgent: vi.fn(),
    }),
}));

const capState = vi.hoisted(() => ({
  projectId: null as string | null,
  projectName: null as string | null,
}));

// The canonical runtime slot of the useConnectionSummary mock.
// Undefined by default — exactly what every pre-existing suite in
// this file observed (the launchpad then sits at "checking"). The
// phone-entry suite below installs a resolved no-project runtime so
// the launchpad can reach "no_project" and cleanEntry can engage.
const runtimeMock = vi.hoisted(() => ({
  current: undefined as unknown,
}));

// The provider-health map served by the useStudioModelStore mock.
// Empty by default (health unverified — again what every other suite
// observed). The phone-entry suite records an "Auto" verdict so the
// launchpad's health gate opens alongside the resolved runtime.
const modelHealthMock = vi.hoisted(() => ({
  current: {} as Record<string, string>,
}));

vi.mock("../hooks/useConnectionSummary", () => ({
  useConnectionSummary: () => ({
    capabilities: {
      repository: "disconnected",
      repositoryName: null,
      repositoryIndexed: false,
      projectId: capState.projectId,
      projectName: capState.projectName,
      terminalExecution: "unavailable",
      writeAccess: false,
      connectedProviders: ["gemini"],
      availableTools: [],
      connectionSummary: "AI connected",
      terminalStatus: "disconnected",
      terminalSessionId: null,
      terminalError: null,
      voiceTransportConnected: false,
      voiceMicrophoneOn: false,
      voiceHealth: { configured: false, tokenService: "unknown", available: false },
    },
    runtime: runtimeMock.current,
    loading: false,
    refresh: vi.fn(),
  }),
}));

vi.mock("../hooks/useBuilderSessions", () => ({
  useBuilderSessions: () => ({
    sessions: [],
    activeSession: null,
    create: vi.fn(),
    remove: vi.fn(),
    rename: vi.fn(),
  }),
}));

vi.mock("../stores/useStudioAgentStore", () => ({
  useStudioAgentStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) =>
      selector({
      activeAgentId: "litt",
      activeAgentMode: "standard",
      activeAgentInstanceId: null,
      executionMode: "plan",
      setActiveAgent: vi.fn(),
      setActiveAgentMode: vi.fn(),
      setActiveAgentInstance: vi.fn(),
      setExecutionMode: vi.fn(),
        setScope: vi.fn(),
      }),
    { getState: () => ({ setScope: vi.fn(), setActiveAgentInstance: vi.fn() }) },
  ),
  AGENT_META: {
    litt: { displayName: "LiTT", systemPrompt: "", avatar: "", role: "", tag: "", placeholder: "", minimumPlan: "free", description: "", starterActions: [], color: "#4dff62" },
    spark: { displayName: "Spark", systemPrompt: "", avatar: "", role: "", tag: "", placeholder: "", minimumPlan: "free", description: "", starterActions: [], color: "#9b4dff" },
  },
  STUDIO_AGENTS: [
    { displayName: "LiTT", systemPrompt: "", avatar: "" },
    { displayName: "Spark", systemPrompt: "", avatar: "" },
  ],
}));

const sendMock = vi.hoisted(() => vi.fn());
const execState = vi.hoisted(() => {
  const state: Record<string, unknown> = {
    events: [],
    phase: "idle",
    isRunning: false,
    currentStep: 0,
    pendingApproval: null,
    checkpoint: null,
    toolCalls: [],
    changesSummary: null,
    previewPreparing: false,
    startRun: vi.fn(),
    endRun: vi.fn(() => { state.pendingApproval = null; }),
    addEvent: vi.fn(),
    setPhase: vi.fn(),
    setPendingApproval: vi.fn((approval: unknown) => { state.pendingApproval = approval; }),
    resolveApproval: vi.fn(() => { state.pendingApproval = null; }),
    settleResumedRun: vi.fn(),
    setCheckpoint: vi.fn(),
    collapseEvent: vi.fn(),
    collapseLowLevel: vi.fn(),
    clearEvents: vi.fn(),
    setPreviewPreparing: vi.fn(),
    setActiveTaskId: vi.fn(),
    setTaskConversationIndex: vi.fn(),
    taskConversationIndex: {},
    taskPhases: {},
    reset: vi.fn(),
  };
  return { state };
});
const convState = vi.hoisted(() => ({
  selectedConversationId: null as string | null,
  loadMessages: vi.fn(async () => {}),
  reportSendError: vi.fn(),
  // Phase 0 tests flip this to drive conversation.busy edges (run starts)
  // through the mocked conversation hook. Defaults to false, which is what
  // every pre-existing test in this file observed.
  busy: false,
}));

vi.mock("../hooks/useCanonicalConversation", () => ({
  useCanonicalConversation: () => ({
    messages: [],
    busy: convState.busy,
    send: sendMock,
    regenerate: vi.fn(),
    clear: vi.fn(),
    activeAgentId: "litt",
    fallbackNotice: null,
    initialPrompt: "",
    sessions: [],
    activeSessionId: "",
    selectSession: vi.fn(),
    newSession: vi.fn(),
    renameSession: vi.fn(),
    deleteSession: vi.fn(),
    deleteAllSessions: vi.fn(),
    switchAgent: vi.fn(),
    selectedConversationId: convState.selectedConversationId,
    loadMessages: convState.loadMessages,
    reportSendError: convState.reportSendError,
    conversations: [],
    loading: false,
  }),
}));

vi.mock("../lib/approval-polling", () => ({
  submitApprovalAndPoll: vi.fn(),
  watchApprovalResolution: vi.fn(() => vi.fn()),
}));

vi.mock("../stores/useStudioModelStore", () => ({
  useStudioModelStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) =>
      selector({
      selectedModel: { id: "auto", label: "Auto", provider: "auto", category: "auto", model: "", apiProvider: "" },
      fallbackNotice: null,
      setFallbackNotice: vi.fn(),
      providerHealth: modelHealthMock.current,
        setScope: vi.fn(),
      }),
    { getState: () => ({ setScope: vi.fn() }) },
  ),
}));

vi.mock("../stores/useExecutionStore", () => {
  const useExecutionStore = Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) => selector(execState.state),
    { getState: () => execState.state },
  );
  // useWorktabBadges calls this once per worktab — with no server tasks
  // it never runs, which is why the stub could be missing until a test
  // served a real task. "idle" is the real function's answer for a tab
  // with no live execution snapshot.
  return { useExecutionStore, deriveWorktabBadge: () => "idle" as const, approvalForConversation: (approval: { conversationId?: string } | null, conversationId?: string | null) => (approval && approval.conversationId && approval.conversationId !== conversationId ? null : approval) };
});

vi.mock("../stores/useConversationStore", () => ({
  // The real store is a zustand store: getState() is always available and
  // component code (e.g. worktab binding) calls it outside render.
  useConversationStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) =>
      selector({
        conversations: [],
        selectedConversationId: null,
        selectConversation: vi.fn(),
      }),
    {
      getState: () => ({
        conversations: [],
        selectedConversationId: null,
        selectConversation: vi.fn(),
      }),
    },
  ),
}));

vi.mock("../lib/builder-command-router", () => ({
  parseBuilderLocalCommand: () => null,
}));

vi.mock("../lib/studio-intent", () => ({
  detectIntent: () => null,
  buildIntentResponseMessage: () => "",
}));

vi.mock("../lib/supabase", () => ({
  getSupabaseAdmin: () => ({}),
}));

vi.mock("./canvas/CanvasPanel", () => ({
  CanvasPanel: () => <div data-testid="canvas-panel" />,
}));

vi.mock("../tools/ImageTool", () => ({ default: () => <div data-testid="image-tool" /> }));
vi.mock("../tools/VideoTool", () => ({ default: () => <div data-testid="video-tool" /> }));
vi.mock("../tools/AudioTool", () => ({ default: () => <div data-testid="audio-tool" /> }));
vi.mock("../tools/BuilderTool", () => ({ default: () => <div data-testid="builder-tool" /> }));
vi.mock("../tools/CanvasTool", () => ({ default: () => <div data-testid="canvas-tool" /> }));
vi.mock("../tools/AgentTool", () => ({ default: () => <div data-testid="agent-tool" /> }));
vi.mock("../tools/GalleryTool", () => ({ default: () => <div data-testid="gallery-tool" /> }));
vi.mock("../tools/AgentsTerminalTool", () => ({ default: () => <div data-testid="terminal-tool" /> }));
vi.mock("../tools/MissionForge", () => ({ default: () => <div data-testid="mission-forge" /> }));
vi.mock("../tools/CLIBridgeTool", () => ({ default: () => <div data-testid="cli-bridge" /> }));
vi.mock("../tools/SpaceTool", () => ({ default: () => <div data-testid="space-tool" /> }));
vi.mock("../tools/PluginsTool", () => ({ default: () => <div data-testid="plugins-tool" /> }));
vi.mock("../tools/CameraTool", () => ({ default: () => <div data-testid="camera-tool" /> }));
vi.mock("../tools/ScreenTool", () => ({ default: () => <div data-testid="screen-tool" /> }));

vi.mock("@/lib/canvas/types", () => ({ ArtifactAction: {} }));
vi.mock("@/lib/litt-context", () => ({ parseJarvisActions: () => [] }));
vi.mock("./canvas/ActionChips", () => ({ ActionChips: () => null }));
vi.mock("@/components/chat/MessageAvatar", () => ({ UserMessageAvatar: () => <div /> }));

vi.mock("./shell/StudioOperatorBar", () => ({
  default: () => <div data-testid="studio-operator-bar" />,
}));

vi.mock("@/components/media/MediaUtilityDock", () => ({
  MediaUtilityDock: () => <div data-testid="media-utility-dock-mock" />,
}));

// jsdom polyfill
if (!Element.prototype.scrollTo) {
  Element.prototype.scrollTo = vi.fn();
}

// jsdom has no PointerEvent constructor; fireEvent falls back to a
// plain Event without clientY/pointerId, which the pull-up sheet's
// drag handle reads. Same stub BoardPanel.test.tsx uses.
class PointerEventStub extends MouseEvent {
  pointerId: number;
  constructor(type: string, params: PointerEventInit & MouseEventInit = {}) {
    super(type, params);
    this.pointerId = params.pointerId ?? 0;
  }
}
globalThis.PointerEvent = PointerEventStub as typeof PointerEvent;

import CommandStudio from "./CommandStudio";
import { BOARD_NO_PROJECT_ID, boardScopeKey } from "./board/board-types";
import { INITIAL_RUNTIME_STATE } from "@/lib/projects/runtime-state";
import { useBoardLayoutStore } from "../stores/useBoardLayoutStore";
import { useBoardSettingsStore } from "../stores/useBoardSettingsStore";

// ── Test viewport: 1600x900 desktop — the Studio destination renders the
// operating shell (rail + stage + inspector + LiTT command layer), NOT the
// classic panel dashboard and NOT the superseded floating-window canvas.
const DESKTOP_WIDTH = 1600;
const DESKTOP_HEIGHT = 900;

async function renderStudioShell() {
  const user = userEvent.setup();
  const view = render(<CommandStudio />);

  await waitFor(() => {
    if (!screen.queryByTestId("studio-board-shell")) {
      throw new Error("board shell has not mounted");
    }
  });

  return { user, ...view };
}

describe("Hybrid shell — chat column left, board right", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sendMock.mockResolvedValue({ accepted: true });
    capState.projectId = "project-1";
    capState.projectName = "Test Project";
    window.localStorage.removeItem("litt-studio-board-layout-v1");
    window.localStorage.removeItem("litt-studio-layout");
    useBoardLayoutStore.setState({ enabledByUser: {}, scopes: {} });
    // Board is opt-in (Larry, 2026-11-22): these suites exercise the
    // Board, so enable the advanced workspace explicitly.
    useBoardSettingsStore.getState().setLayoutMode("board");

    globalThis.__TEST_VIEWPORT_WIDTH__ = DESKTOP_WIDTH;
    window.innerWidth = DESKTOP_WIDTH;
    window.innerHeight = DESKTOP_HEIGHT;
    Object.defineProperty(window, "visualViewport", {
      value: {
        width: DESKTOP_WIDTH,
        height: DESKTOP_HEIGHT,
        offsetTop: 0,
        offsetLeft: 0,
        scale: 1,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
    });
  });

  afterEach(() => {
    useBoardSettingsStore.getState().resetBoardSettings();
    useBoardLayoutStore.setState({ enabledByUser: {}, scopes: {} });
    window.localStorage.removeItem("litt-studio-board-layout-v1");
  });

  it("opens on the hybrid — no stage rail, no Developer bar, no board toggle; chat column left of the board; the Studio nav rail is present", async () => {
    await renderStudioShell();
    expect(screen.getByTestId("studio-board-shell")).toBeTruthy();
    expect(screen.getByTestId("studio-board")).toBeTruthy();
    // Slice-1 wiring: the collapsible destination rail is back.
    expect(screen.getByRole("navigation", { name: "Studio navigation" })).toBeTruthy();
    // The retired shell chrome is gone from the Studio view.
    expect(screen.queryByTestId("studio-shell")).toBeNull();
    expect(screen.queryByTestId("studio-workspace-rail")).toBeNull();
    expect(screen.queryByTestId("studio-stage")).toBeNull();
    expect(screen.queryByTestId("stage-surface-preview")).toBeNull();
    expect(screen.queryByTestId("studio-dock")).toBeNull();
    expect(screen.queryByTestId("litt-panel")).toBeNull();
    expect(screen.queryByTestId("studio-context-inspector")).toBeNull();
    expect(screen.queryByTestId("dock-board-toggle")).toBeNull();
    expect(screen.queryByTestId("dock-preview-toggle")).toBeNull();
    // Hybrid geometry (Larry, 2026-12-17): the fixed chat column
    // comes first, the board region fills the remaining space.
    const column = screen.getByTestId("studio-hybrid-chat-column");
    const region = screen.getByTestId("studio-hybrid-board-region");
    expect(region.contains(screen.getByTestId("studio-board"))).toBe(true);
    expect(
      column.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // Chat-dominant shell (Larry, 2026-12-25): chat rules by
    // default, Board hidden until a tool is summoned.
    expect(column.className).toContain("flex-1");
    expect(region.className).toContain("hidden");
    expect(screen.getByTestId("studio-chat-board-divider")).toBeTruthy();
    expect(column.className).toContain("flex-1");
  });

  it("approved-redesign piece 6: horizontal tab strip, every tool visible with text, Images not Media", async () => {
    await renderStudioShell();
    const rail = screen.getByTestId("studio-board-rail");
    // Larry's exact 7, in order — "Images" (not "Media", though the
    // underlying panel is still MediaUtilityDock's broader hub) and
    // no separate "Checks" tab (it rides inside Deploy instead).
    for (const label of ["Preview","Images","Files","Code","Browser","Terminal","Deploy","Focus"]) {
      expect(rail.textContent).toContain(label);
    }
    expect(rail.textContent).not.toContain("Media");
    expect(rail.textContent).not.toContain("Checks");
    // In-flow horizontal strip, never overlays the divider drag
    // surface or blocks the Preview beneath it.
    expect(rail.className).toContain("shrink-0");
    expect(rail.className).not.toContain("absolute");
  });

  it("PR #1373: divider drag ends on pointercancel — no resize after release", async () => {
    await renderStudioShell();
    fireEvent.click(screen.getByTestId("studio-summon-preview"));
    const divider = screen.getByTestId("studio-chat-board-divider");
    const column = screen.getByTestId("studio-hybrid-chat-column");
    fireEvent.pointerDown(divider, { clientX: 640, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 720, pointerId: 1 });
    expect(column.style.width).toBe("648px");
    fireEvent.pointerCancel(window, { pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 840, pointerId: 1 });
    expect(column.style.width).toBe("648px");
  });

  it("chat width never exceeds the 75vw cap, ArrowLeft responds at once", async () => {
    globalThis.__TEST_VIEWPORT_WIDTH__ = 1100;
    window.innerWidth = 1100;
    await renderStudioShell();
    fireEvent.click(screen.getByTestId("studio-summon-preview"));
    const divider = screen.getByTestId("studio-chat-board-divider");
    const column = screen.getByTestId("studio-hybrid-chat-column");
    for (let i = 0; i < 20; i++) fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(parseInt(column.style.width)).toBeLessThanOrEqual(825);
    const capped = parseInt(column.style.width);
    fireEvent.keyDown(divider, { key: "ArrowLeft" });
    expect(parseInt(column.style.width)).toBe(capped - 16);
  });

  it("divider exposes its real value and drag/arrows move the column", async () => {
    await renderStudioShell();
    fireEvent.click(screen.getByTestId("studio-summon-preview"));
    const divider = screen.getByTestId("studio-chat-board-divider");
    const column = screen.getByTestId("studio-hybrid-chat-column");
    expect(divider.getAttribute("aria-valuemin")).toBe("320");
    expect(divider.getAttribute("aria-valuemax")).toBe("800");
    // Prototype split: chat ~37% of the 1600px row (568px), Board the rest.
    expect(divider.getAttribute("aria-valuenow")).toBe("568");
    expect(divider.className).toContain("z-30");
    fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(column.style.width).toBe("584px");
    expect(divider.getAttribute("aria-valuenow")).toBe("584");
    fireEvent.keyDown(divider, { key: "ArrowLeft" });
    expect(column.style.width).toBe("568px");
    fireEvent.pointerDown(divider, { clientX: 640, pointerId: 2 });
    fireEvent.pointerMove(window, { clientX: 600, pointerId: 2 });
    expect(column.style.width).toBe("528px");
    fireEvent.pointerUp(window, { pointerId: 2 });
  });

  it("chat-dominant: summon opens Board, hide returns chat full, focus and hide restore", async () => {
    await renderStudioShell();
    const column = screen.getByTestId("studio-hybrid-chat-column");
    const region = screen.getByTestId("studio-hybrid-board-region");
    expect(region.className).toContain("hidden");
    fireEvent.click(screen.getByTestId("studio-summon-files"));
    expect(region.className).not.toContain("hidden");
    expect(column.style.width).toBe("568px");
    fireEvent.click(screen.getByTestId("studio-board-hide"));
    expect(region.className).toContain("hidden");
    expect(column.className).toContain("flex-1");
    fireEvent.click(screen.getByTestId("studio-preview-focus-toggle"));
    expect(column.className).toContain("hidden");
    expect(region.className).not.toContain("hidden");
    fireEvent.click(screen.getByTestId("studio-preview-focus-toggle"));
    expect(column.className).not.toContain("hidden");
    fireEvent.click(screen.getByTestId("studio-board-hide"));
    expect(region.className).toContain("hidden");
  });

  it("staging fail #1 (2026-12-27): sidebar Preview/Images/Files/Code opens the Board, not just studioMode", async () => {
    await renderStudioShell();
    const region = screen.getByTestId("studio-hybrid-board-region");
    expect(region.className).toContain("hidden");
    // The sidebar's Board-tools buttons (CommandStudioNav) summon
    // through the Board store — the Workspace-section stage buttons
    // that duplicated them are gone when Board tools render
    // (duplicate controls, staging 2026-12-29).
    fireEvent.click(screen.getByTestId("studio-nav-workspace"));
    expect(screen.queryByTestId("studio-nav-stage-preview")).toBeNull();
    fireEvent.click(screen.getByTestId("studio-nav-tool-preview"));
    expect(region.className).not.toContain("hidden");
  });

  it("nav Images opens Images, not Preview (phone test 2026-12-30)", async () => {
    await renderStudioShell();
    fireEvent.click(screen.getByTestId("studio-nav-workspace"));
    fireEvent.click(screen.getByTestId("studio-nav-tool-media"));
    await waitFor(() =>
      expect(screen.getByTestId("studio-summon-media").getAttribute("aria-selected")).toBe("true"),
    );
    expect(screen.getByTestId("studio-summon-preview").getAttribute("aria-selected")).toBe("false");
  });

  it("plain entry with no ?tool= stays chat-only, Board hidden (casual chat, 2026-12-30)", async () => {
    // Larry: a simple "what's up" started going to Preview and
    // failed. Plain entry must land chat-first; only an explicit
    // surface link or summon opens the Board.
    stableSearchParams.delete("tool");
    try {
      const { unmount } = await renderStudioShell();
      await waitFor(() =>
        expect(screen.getByTestId("studio-hybrid-board-region").className).toContain("hidden"),
      );
      unmount();
    } finally { stableSearchParams.set("tool", "chat"); }
  });

  it("explicit ?tool=preview opens the Board split beside chat (prototype, 2026-12-29)", async () => {
    stableSearchParams.set("tool", "preview");
    try {
      const { unmount } = await renderStudioShell();
      await waitFor(() =>
        expect(screen.getByTestId("studio-hybrid-board-region").className).not.toContain("hidden"),
      );
      expect(screen.getByTestId("studio-hybrid-chat-column").style.width).toBe("568px");
      expect(screen.getByTestId("studio-summon-preview").getAttribute("aria-selected")).toBe("true");
      unmount();
    } finally { stableSearchParams.set("tool", "chat"); }
  });

  it("reload with persisted ?tool=preview lands plain chat, Board hidden (2026-12-30)", async () => {
    // A reload replaying a persisted tool=preview URL is a returning
    // load, not an explicit request: chat-first, panel readied only.
    // Explicit navigation to the same URL still opens (test above).
    const original = performance.getEntriesByType.bind(performance);
    performance.getEntriesByType = ((type: string) =>
      type === "navigation"
        ? [{ type: "reload" } as PerformanceNavigationTiming]
        : original(type)) as typeof performance.getEntriesByType;
    stableSearchParams.set("tool", "preview");
    try {
      const { unmount } = await renderStudioShell();
      await waitFor(() =>
        expect(screen.getByTestId("studio-hybrid-board-region").className).toContain("hidden"),
      );
      // Board state survives the reload landing: Preview stays the
      // readied front tab, one tap away (phone test 2026-12-30).
      expect(screen.getByTestId("studio-summon-preview").getAttribute("aria-selected")).toBe("true");
      unmount();
    } finally {
      performance.getEntriesByType = original;
      stableSearchParams.set("tool", "chat");
    }
  });

  it("explicit ?tool=preview opens the Board with NO project bound (staging 2026-12-29)", async () => {
    // Evidence: ?tool=preview on a No-project load showed no Board
    // tabs until a manual Workspace > Preview click — the deep-link
    // effect was gated on boardProjectId even though the Board
    // mounts under the no-project scope.
    capState.projectId = null;
    capState.projectName = null;
    stableSearchParams.set("tool", "preview");
    try {
      const { unmount } = await renderStudioShell();
      await waitFor(() =>
        expect(screen.getByTestId("studio-hybrid-board-region").className).not.toContain("hidden"),
      );
      expect(screen.getByTestId("studio-summon-preview").getAttribute("aria-selected")).toBe("true");
      unmount();
    } finally { stableSearchParams.set("tool", "chat"); }
  });

  it("explicit ?tool=checks link reveals the Board", async () => {
    stableSearchParams.set("tool", "checks");
    try {
      await renderStudioShell();
      await waitFor(() =>
        expect(screen.getByTestId("studio-hybrid-board-region").className).not.toContain("hidden"),
      );
    } finally { stableSearchParams.set("tool", "chat"); }
  });

  it("obvious labeled Hide Board, and Escape closes the Board", async () => {
    await renderStudioShell();
    fireEvent.click(screen.getByTestId("studio-summon-preview"));
    const hide = screen.getByTestId("studio-board-hide");
    expect(hide.textContent).toContain("Hide Board");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByTestId("studio-hybrid-board-region").className).toContain("hidden");
    fireEvent.click(screen.getByTestId("studio-summon-preview"));
    expect(screen.getByTestId("studio-hybrid-board-region").className).not.toContain("hidden");
    fireEvent.click(screen.getByTestId("studio-board-hide"));
    expect(screen.getByTestId("studio-hybrid-board-region").className).toContain("hidden");
  });

  it("PR #1375 family: Escape exits focus to split, rail stays visible", async () => {
    await renderStudioShell();
    fireEvent.click(screen.getByTestId("studio-preview-focus-toggle"));
    expect(screen.getByTestId("studio-board-rail").className).not.toContain("absolute");
    expect(screen.getByTestId("studio-preview-focus-toggle").textContent).toContain("Exit focus");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByTestId("studio-hybrid-chat-column").className).not.toContain("hidden");
    expect(screen.getByTestId("studio-hybrid-board-region").className).not.toContain("hidden");
  });

  it("PR #1374 family: 1100px default leaves Board room to tile", async () => {
    globalThis.__TEST_VIEWPORT_WIDTH__ = 1100; window.innerWidth = 1100;
    await renderStudioShell();
    fireEvent.click(screen.getByTestId("studio-summon-preview"));
    expect(parseInt(screen.getByTestId("studio-hybrid-chat-column").style.width)).toBeLessThanOrEqual(420);
  });

  it("PR #1374 family: Focus Preview summons a closed Preview", async () => {
    await renderStudioShell();
    const scope = Object.values(useBoardLayoutStore.getState().scopes)[0];
    if (scope) useBoardLayoutStore.getState().closePanel(Object.keys(useBoardLayoutStore.getState().scopes)[0], "preview");
    fireEvent.click(screen.getByTestId("studio-preview-focus-toggle"));
    const after = Object.values(useBoardLayoutStore.getState().scopes)[0];
    expect(after?.panels.preview.open).toBe(true);
    expect(after?.panels.preview.minimized).toBe(false);
  });

  it("PR #1374 family: hide/show keeps custom chat width", async () => {
    await renderStudioShell();
    fireEvent.click(screen.getByTestId("studio-summon-preview"));
    const divider = screen.getByTestId("studio-chat-board-divider");
    const column = screen.getByTestId("studio-hybrid-chat-column");
    fireEvent.pointerDown(divider, { clientX: 640, pointerId: 3 });
    fireEvent.pointerMove(window, { clientX: 720, pointerId: 3 });
    fireEvent.pointerUp(window, { pointerId: 3 });
    expect(column.style.width).toBe("648px");
    fireEvent.click(screen.getByTestId("studio-board-hide"));
    fireEvent.click(screen.getByTestId("studio-summon-preview"));
    expect(column.style.width).toBe("648px");
  });

  it("PR #1374 family: divider inert while Board hidden or Preview focused", async () => {
    await renderStudioShell();
    const divider = screen.getByTestId("studio-chat-board-divider");
    expect(divider.getAttribute("tabindex")).toBe("-1");
    expect(divider.getAttribute("aria-disabled")).toBe("true");
    fireEvent.keyDown(divider, { key: "ArrowRight" });
    fireEvent.click(screen.getByTestId("studio-summon-preview"));
    expect(screen.getByTestId("studio-hybrid-chat-column").style.width).toBe("568px");
    expect(divider.getAttribute("tabindex")).toBe("0");
    fireEvent.click(screen.getByTestId("studio-preview-focus-toggle"));
    expect(divider.getAttribute("tabindex")).toBe("-1");
    fireEvent.keyDown(divider, { key: "ArrowRight" });
    fireEvent.click(screen.getByTestId("studio-preview-focus-toggle"));
    expect(screen.getByTestId("studio-hybrid-chat-column").style.width).toBe("568px");
  });

  it("PR #1373: composer touch targets stay 48px through the touch layout (compact only at lg)", async () => {
    await renderStudioShell();
    const send = screen.getByTestId("studio-send-button");
    expect(send.className).toContain("h-12");
    expect(send.className).not.toContain("sm:h-10");
    expect(send.className).toContain("lg:h-10");
  });

  it("the default panels bind the real systems; the chat lives in the left column, New Chat in the utility bar, and exactly one composer", async () => {
    await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("board-chat-panel")).toBeTruthy());
    // The chat is the column's content — NOT a board panel: no
    // board panel element, no board binding for chat, ever.
    expect(screen.queryByTestId("board-panel-chat")).toBeNull();
    expect(screen.queryByTestId("board-binding-chat")).toBeNull();
    expect(document.querySelector('[data-panel-id="chat"]')).toBeNull();
    // New Chat moved OUT of the panel's tab bar (Larry, 2026-12-18,
    // Option A): its one home in this layout is the utility bar
    // above the composer. That bar is stubbed in this suite (see the
    // StudioOperatorBar mock above); its New Chat button and menu
    // are covered by StudioOperatorBar.test.tsx.
    expect(screen.queryByTestId("board-chat-new-chat")).toBeNull();
    // Exactly one chat surface in the whole Studio — one transcript
    // host, one composer — and both live in the left column.
    expect(screen.getAllByTestId("board-chat-panel")).toHaveLength(1);
    expect(screen.getAllByTestId("studio-command-composer")).toHaveLength(1);
    const column = screen.getByTestId("studio-hybrid-chat-column");
    expect(column.contains(screen.getByTestId("board-chat-panel"))).toBe(true);
    expect(column.contains(screen.getByTestId("studio-command-composer"))).toBe(true);
    // The mockup default arrangement, bound to the real systems.
    expect(screen.getByTestId("board-binding-preview")).toBeTruthy();
    expect(await screen.findByTestId("studio-preview-panel")).toBeTruthy();
    // Media is summoned, not default-open (two-window default,
    // Larry 2026-12-24): no Media binding mounts on a fresh scope.
    expect(screen.queryByTestId("board-binding-media")).toBeNull();
    expect(screen.queryByTestId("board-media-panel")).toBeNull();
    // Closed-by-default panels stay closed until summoned.
    expect(screen.queryByTestId("board-panel-code")).toBeNull();
    expect(screen.queryByTestId("board-panel-inspector")).toBeNull();
    expect(screen.queryByTestId("board-panel-deploy")).toBeNull();
    // The Terminal is closed until requested (Studio Finish Spec,
    // Larry 2026-11-14): no terminal binding mounts by default, and
    // summoning it binds the real terminal drawer.
    expect(screen.queryByTestId("board-panel-terminal")).toBeNull();
    expect(screen.queryByTestId("board-binding-terminal")).toBeNull();
    fireEvent.click(screen.getByTestId("board-summon-terminal"));
    await waitFor(() => expect(screen.getByTestId("board-binding-terminal")).toBeTruthy());
    expect(await screen.findByTestId("terminal-drawer")).toBeTruthy();
  });

  it("a chat summon opens no panel — the deploy request lands in the always-visible column", async () => {
    await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("studio-board")).toBeTruthy());
    const scope = "test-user-id::project-1";
    // Close the stored chat panel state: in the hybrid it must stay
    // closed — a chat summon focuses the column, it never opens a
    // board panel (the deploy-request path summons "chat" so the
    // pre-filled request is in front of the user; the column is
    // always in front of the user already).
    act(() => {
      useBoardLayoutStore.getState().closePanel(scope, "chat");
    });
    expect(useBoardLayoutStore.getState().scopes[scope].panels.chat.open).toBe(false);
    act(() => {
      window.dispatchEvent(
        new CustomEvent("studio:request-deploy", { detail: { target: "production" } }),
      );
    });
    expect(useBoardLayoutStore.getState().scopes[scope].panels.chat.open).toBe(false);
    expect(screen.queryByTestId("board-panel-chat")).toBeNull();
    // The chat the request landed in is the column's — still mounted.
    expect(screen.getByTestId("board-chat-panel")).toBeTruthy();
  });

  it("Files on the board is the ONLY StudioProjectFiles instance — the single-mount rule holds", async () => {
    const { user } = await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("board-panel-files")).toBeTruthy());
    await waitFor(() => expect(screen.getAllByTestId("studio-project-files")).toHaveLength(1));
    expect(
      screen.getByTestId("board-panel-files").contains(screen.getAllByTestId("studio-project-files")[0]),
    ).toBe(true);
    // Summoning the already-open panel brings it to front — it must not
    // mount a second instance either.
    await user.click(screen.getByTestId("board-summon-files"));
    expect(screen.getAllByTestId("studio-project-files")).toHaveLength(1);
  });

  it("Checks, Deploy and Activity summon as real board bindings; MissionCards ride inside Activity exactly once", async () => {
    const { user } = await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("studio-board")).toBeTruthy());

    // The Inspector board panel is retired (Studio layout build,
    // 2026-11-17): the board offers no Inspector summon at all and no
    // binding ever renders — its keepers (approvals / changes / plans)
    // live in the Board Jobs window and inside the Code box.
    expect(screen.queryByTestId("board-summon-inspector")).toBeNull();
    expect(screen.queryByTestId("board-binding-inspector")).toBeNull();
    expect(screen.queryByTestId("studio-context-inspector")).toBeNull();

    await user.click(screen.getByTestId("board-summon-health"));
    await waitFor(() => expect(screen.getByTestId("board-binding-health")).toBeTruthy());

    await user.click(screen.getByTestId("board-summon-deploy"));
    await waitFor(() => expect(screen.getByTestId("board-binding-deploy")).toBeTruthy());

    // Activity summons from the board toolbar's Layout menu.
    await user.click(screen.getByTestId("board-layout-menu"));
    await user.click(screen.getByTestId("board-summon-activity"));
    await waitFor(() => expect(screen.getByTestId("board-binding-activity")).toBeTruthy());
    expect(screen.getAllByTestId("mission-cards")).toHaveLength(1);
  });

  it("the chat panel carries NO Chat / Jobs tab row — Jobs is its own board window (walk follow-up, Larry 2026-12-18)", async () => {
    const { user } = await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("board-chat-panel")).toBeTruthy());
    // The desktop chat column carried the identical Chat / Jobs tab
    // row as the phone (one shared panel), so the row is gone here
    // too — Chat is the surface itself, and Jobs lives in the Board
    // Jobs window. Files keeps its single board home.
    expect(screen.queryByTestId("board-chat-tab-chat")).toBeNull();
    expect(screen.queryByTestId("board-chat-tab-jobs")).toBeNull();
    expect(screen.queryByTestId("board-chat-tab-files")).toBeNull();
    expect(screen.queryByTestId("board-chat-jobs")).toBeNull();
    expect(screen.getAllByTestId("studio-project-files")).toHaveLength(1);
    // Jobs still opens — as the Board window, from the Layout menu,
    // rendering the shared Jobs view (its body carries the jobs
    // chrome, not the chat panel's old tab body).
    await user.click(screen.getByTestId("board-layout-menu"));
    await user.click(screen.getByTestId("board-summon-jobs"));
    await waitFor(() => expect(screen.getByTestId("board-binding-jobs")).toBeTruthy());
    expect(screen.getByTestId("board-binding-jobs").querySelector('[data-testid="board-chat-jobs"]')).not.toBeNull();
    expect(screen.getAllByTestId("studio-project-files")).toHaveLength(1);
  });
});

describe("Board entry — no project selected (live defect fix, Larry 2026-12-17)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sendMock.mockResolvedValue({ accepted: true });
    capState.projectId = null;
    capState.projectName = null;
    window.localStorage.removeItem("litt-studio-board-layout-v1");
    window.localStorage.removeItem("litt-studio-layout");
    useBoardLayoutStore.setState({ enabledByUser: {}, scopes: {} });
    // Board is opt-in (Larry, 2026-11-22): these suites exercise the
    // Board, so enable the advanced workspace explicitly.
    useBoardSettingsStore.getState().setLayoutMode("board");
    globalThis.__TEST_VIEWPORT_WIDTH__ = DESKTOP_WIDTH;
    window.innerWidth = DESKTOP_WIDTH;
    window.innerHeight = DESKTOP_HEIGHT;
  });

  afterEach(() => {
    useBoardSettingsStore.getState().resetBoardSettings();
    useBoardLayoutStore.setState({ enabledByUser: {}, scopes: {} });
  });

  it("renders the REAL board with real panel chrome — never the skeleton's blank placeholder windows (live defect, Larry 2026-12-17)", async () => {
    await renderStudioShell();
    // "No project selected" is a steady state, not a loading
    // transient: the real StudioBoard mounts under the no-project
    // scope…
    await waitFor(() => expect(screen.getByTestId("studio-board")).toBeTruthy());
    // …the entry skeleton and its three empty placeholder windows
    // (no titles, no controls, not draggable) are gone…
    expect(screen.queryByTestId("studio-board-shell-binding")).toBeNull();
    expect(screen.queryByTestId("studio-entry-panel-preview")).toBeNull();
    expect(screen.queryByTestId("studio-entry-panel-files")).toBeNull();
    expect(screen.queryByTestId("studio-entry-panel-media")).toBeNull();
    // …and ONE panel at a time fills the Board (prototype single-
    // panel), carrying its real title bar and window controls; the
    // other default panel is one pill tab away.
    const front = document.querySelector('[data-panel-id="preview"], [data-panel-id="files"]');
    expect(front).toBeTruthy();
    const frontId = front!.getAttribute("data-panel-id")!;
    expect(screen.getByTestId(`board-panel-title-${frontId}`)).toBeTruthy();
    expect(screen.getByTestId(`board-panel-close-${frontId}`)).toBeTruthy();
    // The one real composer lives in the hybrid's chat column, so
    // it does not move or disappear when a project binds.
    const chatColumn = screen.getByTestId("studio-hybrid-chat-column");
    expect(screen.getAllByTestId("studio-command-composer")).toHaveLength(1);
    expect(
      chatColumn.contains(screen.getByTestId("studio-command-composer")),
    ).toBe(true);
  });

  it("no-project panels show the plain 'Select or start a project' empty state — no bound system renders", async () => {
    await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("studio-board")).toBeTruthy());
    // Exactly one honest placeholder, never a tower of identical boxes.
    const placeholders = document.querySelectorAll('[data-testid^="board-panel-no-project-"]');
    expect(placeholders).toHaveLength(1);
    expect(placeholders[0]).toHaveTextContent("Select or start a project");
    // No project-bound system mounts on an empty project id.
    expect(screen.queryByTestId("board-binding-preview")).toBeNull();
    expect(screen.queryByTestId("board-binding-files")).toBeNull();
    expect(screen.queryByTestId("board-binding-media")).toBeNull();
  });

  it("a no-project panel fills the Board; pill tabs switch it and close works", async () => {
    const { user } = await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("studio-board")).toBeTruthy());
    const scope = boardScopeKey("test-user-id", BOARD_NO_PROJECT_ID);
    // Single-panel: switching tabs swaps the one placeholder.
    await user.click(screen.getByTestId("studio-summon-files"));
    expect(screen.getByTestId("board-panel-no-project-files")).toBeTruthy();
    expect(screen.queryByTestId("board-panel-no-project-preview")).toBeNull();
    // Close is a real control in this state too, not decoration.
    await user.click(screen.getByTestId("board-panel-close-files"));
    expect(screen.queryByTestId("board-panel-files")).toBeNull();
    expect(useBoardLayoutStore.getState().scopes[scope].panels.files.open).toBe(false);
  });
});

// REMOVED (Larry, 2026-12-18): the "MissionCards — classic desktop dock"
// and "Phase 0 — classic layout: the dock never auto-opens" describes
// that stood here asserted Regular-layout-only rendering in the studio
// destination (the classic bottom StudioDock and its Activity tab).
// The 2026-12-18 ruling removed the Regular/Board choice — the hybrid
// Board is the only layout — so that rendering no longer exists to
// assert. Mission cards in the Board layout live in the chat panel's
// Jobs view (ChatJobsView tests), and the Board's Phase 0 rule is
// covered by "Phase 0 — board" above.


describe("Board-only — ?tool=design deep link", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sendMock.mockResolvedValue({ accepted: true });
    capState.projectId = "project-1";
    capState.projectName = "Test Project";
    stableSearchParams.set("tool", "design");
    window.localStorage.removeItem("litt-studio-board-layout-v1");
    useBoardLayoutStore.setState({ enabledByUser: {}, scopes: {} });
    // Board is opt-in (Larry, 2026-11-22): these suites exercise the
    // Board, so enable the advanced workspace explicitly.
    useBoardSettingsStore.getState().setLayoutMode("board");
    globalThis.__TEST_VIEWPORT_WIDTH__ = DESKTOP_WIDTH;
    window.innerWidth = DESKTOP_WIDTH;
    window.innerHeight = DESKTOP_HEIGHT;
  });

  afterEach(() => {
    stableSearchParams.set("tool", "chat");
    useBoardLayoutStore.setState({ enabledByUser: {}, scopes: {} });
  });

  it("summons the Code panel — Canvas & Design lives inside the Code box now, never the retired DesignCanvas", async () => {
    await renderStudioShell();
    // Amendment 4: the standalone Canvas board panel is retired; the
    // ?tool=design deep link summons the Code panel, inside which the
    // Canvas & Design stage is a view.
    await waitFor(() => expect(screen.getByTestId("board-panel-code")).toBeTruthy());
    expect(screen.getByTestId("board-binding-code")).toBeTruthy();
    expect(screen.queryByTestId("board-panel-canvas")).toBeNull();
    expect(screen.queryByTestId("board-binding-canvas")).toBeNull();
    expect(screen.queryByTestId("design-canvas")).toBeNull();
  });
});

// ── Phase 0 (chat-first redesign, Larry 2026-11-14): the bottom dock NEVER
// auto-opens. A chat send / run start (the conversation.busy edge) and agent
// STUDIO_EVENT_OPEN_DOCK intents must leave a closed dock closed in BOTH
// layouts; agent intents only preselect the tab. The dock opens solely by
// the user's hand (collapsed-strip toggle, header toggle, Cmd/Ctrl+J, Esc,
// explicit drawer deep links).
function dispatchAgentOpenDock(tab: string) {
  act(() => {
    window.dispatchEvent(new CustomEvent("studio:open-dock", { detail: { tab } }));
  });
}

describe("Phase 0 — board: agent intents never open panels on their own", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sendMock.mockResolvedValue({ accepted: true });
    capState.projectId = "project-1";
    capState.projectName = "Test Project";
    convState.busy = false;
    window.localStorage.removeItem("litt:studio:layout-mode");
    window.localStorage.removeItem("litt-studio-board-layout-v1");
    useBoardLayoutStore.setState({ enabledByUser: {}, scopes: {} });
    // Board is opt-in (Larry, 2026-11-22): these suites exercise the
    // Board, so enable the advanced workspace explicitly.
    useBoardSettingsStore.getState().setLayoutMode("board");
    globalThis.__TEST_VIEWPORT_WIDTH__ = DESKTOP_WIDTH;
    window.innerWidth = DESKTOP_WIDTH;
    window.innerHeight = DESKTOP_HEIGHT;
  });

  afterEach(() => {
    convState.busy = false;
    useBoardSettingsStore.getState().resetBoardSettings();
    useBoardLayoutStore.setState({ enabledByUser: {}, scopes: {} });
  });

  it("a run start (busy edge) leaves the default panel set untouched — twice", async () => {
    const { rerender } = await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("studio-board")).toBeTruthy());
    expect(screen.queryByTestId("board-panel-deploy")).toBeNull();
    expect(screen.queryByTestId("board-panel-inspector")).toBeNull();

    convState.busy = true;
    rerender(<CommandStudio />);
    expect(screen.queryByTestId("board-panel-deploy")).toBeNull();
    expect(screen.queryByTestId("board-panel-inspector")).toBeNull();

    convState.busy = false;
    rerender(<CommandStudio />);
    convState.busy = true;
    rerender(<CommandStudio />);
    expect(screen.queryByTestId("board-panel-deploy")).toBeNull();
    expect(screen.queryByTestId("board-panel-inspector")).toBeNull();
    // And there is no bottom dock for anything to auto-open anymore.
    expect(screen.queryByTestId("studio-dock")).toBeNull();
  });

  it("an agent open-dock event summons no board panel", async () => {
    await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("studio-board")).toBeTruthy());
    dispatchAgentOpenDock("inspector");
    dispatchAgentOpenDock("media");
    expect(screen.queryByTestId("board-panel-inspector")).toBeNull();
    expect(screen.queryByTestId("board-panel-deploy")).toBeNull();
    expect(screen.queryByTestId("studio-dock")).toBeNull();
  });
});


// ── Phone width (Larry, 2026-12-17): the hybrid must actually show on a
// phone. Before this fix the shell was gated off below 1024px (the mobile
// viewport tier), so phones and small tablets never saw the chat-left /
// Board-right layout at all — they got the Regular mobile body instead.
// At 390px the shell now renders chat-first: the chat column is the base
// layer (the ONE chat surface — the Regular mobile sheet never mounts),
// and the Board is a pull-up sheet over it with a handle, a Back to chat
// control, and the board nav's Chat entry as a second way back. No
// layout choice is made in this suite: landing in the hybrid at phone
// width is the untouched default (Larry, 2026-12-17).
const PHONE_WIDTH = 390;
const PHONE_HEIGHT = 844;

describe("Hybrid shell — phone width (390px)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sendMock.mockResolvedValue({ accepted: true });
    capState.projectId = "project-1";
    capState.projectName = "Test Project";
    window.localStorage.removeItem("litt-studio-board-layout-v1");
    window.localStorage.removeItem("litt-studio-layout");
    window.localStorage.removeItem("litt:studio:layout-mode");
    useBoardLayoutStore.setState({ enabledByUser: {}, scopes: {} });
    // No layout choice anywhere: the hybrid is the default landing
    // layout (Larry, 2026-12-17), on the phone too.
    useBoardSettingsStore.getState().resetBoardSettings();

    globalThis.__TEST_VIEWPORT_WIDTH__ = PHONE_WIDTH;
    window.innerWidth = PHONE_WIDTH;
    window.innerHeight = PHONE_HEIGHT;
    Object.defineProperty(window, "visualViewport", {
      value: {
        width: PHONE_WIDTH,
        height: PHONE_HEIGHT,
        offsetTop: 0,
        offsetLeft: 0,
        scale: 1,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
    });
  });

  afterEach(() => {
    useBoardSettingsStore.getState().resetBoardSettings();
    useBoardLayoutStore.setState({ enabledByUser: {}, scopes: {} });
    window.localStorage.removeItem("litt-studio-board-layout-v1");
  });

  it("lands in the hybrid: chat column is the base layer, exactly one chat surface, no mobile sheet", async () => {
    await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("board-chat-panel")).toBeTruthy());
    // The shell renders at phone width — the Board is NOT turned off.
    expect(screen.getByTestId("studio-board-shell")).toBeTruthy();
    const column = screen.getByTestId("studio-hybrid-chat-column");
    const region = screen.getByTestId("studio-hybrid-board-region");
    // Chat first: the column holds the one chat surface (transcript
    // host + composer), full width as the stack's base layer.
    expect(column.contains(screen.getByTestId("board-chat-panel"))).toBe(true);
    expect(screen.getAllByTestId("board-chat-panel")).toHaveLength(1);
    expect(screen.getAllByTestId("studio-command-composer")).toHaveLength(1);
    expect(column.contains(screen.getByTestId("studio-command-composer"))).toBe(true);
    // The Regular layout's mobile chat sheet never mounts in the
    // shell — there is no second chat surface hiding behind it.
    expect(screen.queryByTestId("litt-mobile-sheet-mount")).toBeNull();
    expect(screen.queryByTestId("litt-mobile-sheet")).toBeNull();
    // The slim phone top bar renders in its chat state as ONE row:
    // compact project picker and the hamburger — nothing else.
    // UPDATED (walk follow-up, Larry 2026-12-18 23:07 + 23:54):
    // the Chat / Jobs toggle row is OUT (from the panel and from
    // this row alike), and the slim row's "+ New Chat" pill is
    // REMOVED ("the new chat top needs to go") — the phone's one
    // New Chat is the utility bar's above the composer. The
    // utility bar is stubbed in this suite (an empty div), so no
    // "New Chat" text renders here at all; the real bar's button
    // is pinned by StudioOperatorBar.test.tsx, and the top bar's
    // own no-pill state by MobileStudioTopBar.test.tsx.
    expect(screen.getByTestId("mobile-studio-topbar")).toBeTruthy();
    expect(screen.queryByTestId("mobile-new-chat")).toBeNull();
    // The desktop sidebar (CommandStudioNav, slice-2 port) is a
    // persistent sibling that stays in the DOM at every width — it's
    // CSS-hidden below 1024px in a real browser (jsdom doesn't apply
    // that), so its own "New Chat" entry is excluded here rather than
    // asserting it out of the whole document.
    expect(
      screen.queryAllByText("New Chat").filter((el) => !el.closest('[aria-label="Studio navigation"]')),
    ).toHaveLength(0);
    expect(screen.queryByTestId("mobile-panel-tab-chat")).toBeNull();
    expect(screen.queryByTestId("mobile-panel-tab-jobs")).toBeNull();
    expect(screen.queryByTestId("board-chat-new-chat")).toBeNull();
    expect(screen.queryByTestId("board-chat-tab-chat")).toBeNull();
    expect(screen.queryByTestId("board-chat-tab-jobs")).toBeNull();
    // The board is mounted and reachable but starts DOWN: the region
    // is hidden, the pull-up tab is the board's standing footprint,
    // and inside the region the board shows its phone stack + nav.
    expect(region.classList.contains("hidden")).toBe(true);
    expect(region.contains(screen.getByTestId("studio-board"))).toBe(true);
    expect(screen.getByTestId("studio-hybrid-board-pullup")).toBeTruthy();
    // Left drawer replaces the bottom menu/nav duplication.
    expect(screen.getByTestId("mobile-studio-drawer-open")).toBeTruthy();
    expect(screen.queryByTestId("board-mobile-nav")).toBeNull();
    expect(screen.queryByTestId("board-panel-chat")).toBeNull();
  });

  it("the left drawer carries projects/search/recent/tools; Jobs stays its own Board window", async () => {
    const { user } = await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("board-chat-panel")).toBeTruthy());
    // Amendment 2 (Larry, 2026-12-18) put Chat / Jobs entries in the
    // hamburger menu; Larry's later 2026-12-18 ruling retired the
    // Jobs entry — "Job is supposed to be it's own window not in
    // hamburger". The menu (Bottom Sheet B since 2026-12-19) keeps
    // the Chat tile and no Jobs tile.
    await user.click(screen.getByTestId("mobile-studio-drawer-open"));
    const drawer = screen.getByTestId("studio-mobile-drawer");
    expect(within(drawer).getByTestId("studio-nav-search-input")).toBeTruthy();
    expect(screen.getByTestId("studio-drawer-scrim")).toBeTruthy();
    // Jobs is its own Board window, summoned from the drawer tools.
    await user.click(within(drawer).getByTestId("studio-nav-tool-jobs"));
    await waitFor(() => expect(screen.queryByTestId("studio-mobile-drawer")).toBeNull());
    expect(screen.getByTestId("board-panel-jobs")).toBeTruthy();
  });

  it("the drawer opens over a scrim; a Board tool pulls the board sheet up", async () => {
    const { user } = await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("board-chat-panel")).toBeTruthy());
    expect(screen.queryByTestId("studio-mobile-drawer")).toBeNull();
    await user.click(screen.getByTestId("mobile-studio-drawer-open"));
    const drawer = screen.getByTestId("studio-mobile-drawer");
    for (const label of ["Projects", "Board tools", "Preview", "Images", "Files", "Code", "Browser", "Terminal", "Deploy"]) {
      expect(within(drawer).getAllByText(label).length).toBeGreaterThan(0);
    }
    const region = screen.getByTestId("studio-hybrid-board-region");
    expect(region.classList.contains("hidden")).toBe(true);
    await user.click(within(drawer).getByTestId("studio-nav-tool-preview"));
    await waitFor(() => expect(screen.queryByTestId("studio-mobile-drawer")).toBeNull());
    expect(region.classList.contains("hidden")).toBe(false);
  });

  it("the pull-up tab opens the board sheet over the chat; Back to chat and the board nav both return", async () => {
    const { user } = await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("board-chat-panel")).toBeTruthy());
    const region = screen.getByTestId("studio-hybrid-board-region");

    await user.click(screen.getByTestId("studio-hybrid-board-pullup"));
    // The sheet is up: a bottom sheet (not a full-screen cover) with
    // its handle and Back to chat control; the chat column stays
    // mounted underneath — still exactly one composer.
    expect(region.classList.contains("hidden")).toBe(false);
    expect(region.className).toContain("absolute");
    expect(region.className).toContain("bottom-0");
    expect(region.className).toContain("top-10");
    expect(region.className).toContain("rounded-t-2xl");
    expect(screen.getByTestId("studio-hybrid-board-sheet-handle")).toBeTruthy();
    expect(screen.getAllByTestId("studio-command-composer")).toHaveLength(1);
    expect(screen.getByTestId("studio-hybrid-chat-column")).toBeTruthy();
    // UPDATED (Duet, 2026-12-17): the top bar used to flip to its own
    // Back to chat state ON TOP of the sheet handle's identical row —
    // the doubled "< Back to chat / Board" header. While the sheet
    // is up the top bar is gone entirely: the sheet handle is the
    // ONE header, with exactly one Back to chat on the screen (the
    // board nav's Chat entry below is the second way back, by
    // design).
    expect(screen.queryByTestId("mobile-studio-topbar")).toBeNull();
    expect(screen.queryByTestId("mobile-back-to-chat")).toBeNull();
    expect(screen.getAllByText("Back to chat")).toHaveLength(1);
    // Mobile home drawer proof (staging 2026-12-29, tool=preview):
    // with the sheet up and the top bar aside, the sheet handle's
    // hamburger still opens the drawer, Home included.
    await user.click(screen.getByTestId("mobile-board-drawer-open"));
    const drawer = screen.getByTestId("studio-mobile-drawer");
    expect(within(drawer).getByTestId("studio-nav-site-home").getAttribute("href")).toBe("/");
    await user.click(screen.getByTestId("studio-drawer-close"));
    await waitFor(() => expect(screen.queryByTestId("studio-mobile-drawer")).toBeNull());

    // Back to chat (the sheet handle's control) puts the sheet down,
    // and the top bar returns with the chat.
    await user.click(screen.getByTestId("studio-hybrid-board-back-to-chat"));
    expect(region.classList.contains("hidden")).toBe(true);
    expect(screen.getByTestId("studio-hybrid-board-pullup")).toBeTruthy();
    expect(screen.getByTestId("mobile-studio-topbar")).toBeTruthy();

    // Pull it up again and return via the sheet handle.
    await user.click(screen.getByTestId("studio-hybrid-board-pullup"));
    expect(region.classList.contains("hidden")).toBe(false);
    await user.click(screen.getByTestId("studio-hybrid-board-back-to-chat"));
    expect(region.classList.contains("hidden")).toBe(true);
    expect(screen.getByTestId("studio-hybrid-board-pullup")).toBeTruthy();
  });

  it("pulling the sheet handle down past the threshold dismisses the sheet", async () => {
    const { user } = await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("board-chat-panel")).toBeTruthy());
    const region = screen.getByTestId("studio-hybrid-board-region");
    await user.click(screen.getByTestId("studio-hybrid-board-pullup"));
    expect(region.classList.contains("hidden")).toBe(false);

    const handle = screen.getByTestId("studio-hybrid-board-sheet-handle");
    // A short pull springs back — the sheet stays up.
    fireEvent.pointerDown(handle, { clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientY: 140, pointerId: 1 });
    fireEvent.pointerUp(handle, { clientY: 140, pointerId: 1 });
    expect(region.classList.contains("hidden")).toBe(false);
    // A real pull down puts the sheet away and returns to chat.
    fireEvent.pointerDown(handle, { clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientY: 280, pointerId: 1 });
    fireEvent.pointerUp(handle, { clientY: 280, pointerId: 1 });
    expect(region.classList.contains("hidden")).toBe(true);
    expect(screen.getByTestId("studio-hybrid-board-pullup")).toBeTruthy();
  });

  it("the sheet handle drags UP to full height, and back down to half (P1/P2, Duet 2026-12-17)", async () => {
    window.localStorage.removeItem("litt:studio:board-sheet-full");
    const { user } = await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("board-chat-panel")).toBeTruthy());
    const region = screen.getByTestId("studio-hybrid-board-region");
    await user.click(screen.getByTestId("studio-hybrid-board-pullup"));
    // Half snap by default: the sheet stops below the top.
    expect(region.className).toContain("top-10");
    expect(region.className).not.toContain("top-0");

    const handle = screen.getByTestId("studio-hybrid-board-sheet-handle");
    // Pull the handle UP — the sheet snaps to the very top and stays.
    fireEvent.pointerDown(handle, { clientY: 300, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientY: 240, pointerId: 1 });
    fireEvent.pointerUp(handle, { clientY: 240, pointerId: 1 });
    expect(region.classList.contains("hidden")).toBe(false);
    expect(region.className).toContain("top-0");
    expect(region.className).not.toContain("top-10");
    // The snap is remembered.
    expect(window.localStorage.getItem("litt:studio:board-sheet-full")).toBe("1");

    // Pull down past the threshold from full: back to half, still open.
    fireEvent.pointerDown(handle, { clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientY: 280, pointerId: 1 });
    fireEvent.pointerUp(handle, { clientY: 280, pointerId: 1 });
    expect(region.classList.contains("hidden")).toBe(false);
    expect(region.className).toContain("top-10");
    expect(window.localStorage.getItem("litt:studio:board-sheet-full")).toBe("0");
    window.localStorage.removeItem("litt:studio:board-sheet-full");
  });

  it("the pull-up tab itself drags up into the open sheet (P1, Duet 2026-12-17)", async () => {
    await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("board-chat-panel")).toBeTruthy());
    const region = screen.getByTestId("studio-hybrid-board-region");
    expect(region.classList.contains("hidden")).toBe(true);

    const tab = screen.getByTestId("studio-hybrid-board-pullup");
    // A short upward tug is not enough — the sheet stays down.
    fireEvent.pointerDown(tab, { clientY: 700, pointerId: 1 });
    fireEvent.pointerMove(tab, { clientY: 680, pointerId: 1 });
    fireEvent.pointerUp(tab, { clientY: 680, pointerId: 1 });
    expect(region.classList.contains("hidden")).toBe(true);
    // A real drag up follows through into the open sheet.
    fireEvent.pointerDown(tab, { clientY: 700, pointerId: 1 });
    fireEvent.pointerMove(tab, { clientY: 620, pointerId: 1 });
    fireEvent.pointerUp(tab, { clientY: 620, pointerId: 1 });
    expect(region.classList.contains("hidden")).toBe(false);
  });

  it("summoning a panel pulls the sheet up with the panel on it", async () => {
    await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("board-chat-panel")).toBeTruthy());
    const region = screen.getByTestId("studio-hybrid-board-region");
    expect(region.classList.contains("hidden")).toBe(true);
    // The deploy-request path summons "chat" (returns to chat), so use
    // the Files open intent — CommandStudio routes it to the board's
    // Files panel, which on the phone stack pulls the sheet up.
    act(() => {
      window.dispatchEvent(
        new CustomEvent("studio:open-dock", { detail: { tab: "files" } }),
      );
    });
    await waitFor(() => expect(region.classList.contains("hidden")).toBe(false));
    await waitFor(() => expect(screen.getByTestId("board-panel-files")).toBeTruthy());
  });
});

// ── Phone entry layout (Larry, 2026-12-18 18:03): the same-day
// entry hug + bottom anchor packed the entry card, composer and
// Board pull-up tab into one group at the bottom of the screen,
// leaving a large dead black stretch above the card under the slim
// top bar. Larry's ruling from that proof: the card sits up under
// the slim top bar and the composer + pull-up tab stay put at the
// bottom — the ordinary full-height column, exactly like desktop.
// This describe pins that geometry at phone width; the desktop
// control below pins the same state on a wide viewport.
describe("Phone entry layout — phone width, no project (390px)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sendMock.mockResolvedValue({ accepted: true });
    capState.projectId = null;
    capState.projectName = null;
    // Reach the REAL clean-entry state: the launchpad only reports
    // "no_project" once the canonical runtime has resolved with no
    // project bound and the selected model's health is known. Every
    // other suite leaves the runtime unresolved ("checking"), which
    // never engages cleanEntry — so this suite installs a resolved
    // no-project runtime and an "Auto" health verdict, and removes
    // both again in afterEach.
    runtimeMock.current = {
      state: {
        ...INITIAL_RUNTIME_STATE,
        phase: "idle",
        projectId: null,
        lastCheckedAt: new Date().toISOString(),
      },
      loading: false,
      error: undefined,
      refresh: vi.fn(),
    };
    modelHealthMock.current = { Auto: "available" };
    window.localStorage.removeItem("litt-studio-board-layout-v1");
    window.localStorage.removeItem("litt-studio-layout");
    window.localStorage.removeItem("litt:studio:layout-mode");
    useBoardLayoutStore.setState({ enabledByUser: {}, scopes: {} });
    useBoardSettingsStore.getState().resetBoardSettings();

    globalThis.__TEST_VIEWPORT_WIDTH__ = PHONE_WIDTH;
    window.innerWidth = PHONE_WIDTH;
    window.innerHeight = PHONE_HEIGHT;
    Object.defineProperty(window, "visualViewport", {
      value: {
        width: PHONE_WIDTH,
        height: PHONE_HEIGHT,
        offsetTop: 0,
        offsetLeft: 0,
        scale: 1,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
    });
  });

  afterEach(() => {
    runtimeMock.current = undefined;
    modelHealthMock.current = {};
    useBoardSettingsStore.getState().resetBoardSettings();
    useBoardLayoutStore.setState({ enabledByUser: {}, scopes: {} });
    window.localStorage.removeItem("litt-studio-board-layout-v1");
  });

  function entryScrollRegion(surface: HTMLElement) {
    return Array.from(surface.children).find((el) =>
      el.classList.contains("overflow-y-auto"),
    ) as HTMLElement | undefined;
  }

  it("the entry card rides at the top of a full-height column — no bottom anchor, no hug", async () => {
    await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("board-chat-panel")).toBeTruthy());
    // This fixture's account has NO conversation history — a
    // brand-new account — so the empty state is the §4 welcome
    // (layout finish, 2026-12-19), not the Dec-16 entry options.
    // The geometry assertions below are about the shell column the
    // empty state rides in, whichever empty state renders.
    expect(screen.getByTestId("studio-welcome")).toBeTruthy();
    expect(screen.queryByTestId("studio-first-entry-options")).toBeNull();

    const surfaces = document.querySelectorAll("[data-studio-surface]");
    expect(surfaces).toHaveLength(1);
    const surface = surfaces[0] as HTMLElement;
    // The work surface root grows to the full column height, so the
    // entry card inside it sits at the top, under the slim top bar.
    expect(surface.classList.contains("flex-1")).toBe(true);
    // The entry scroll region grows with it and keeps scrolling.
    const scrollRegion = entryScrollRegion(surface);
    expect(scrollRegion).toBeTruthy();
    expect(scrollRegion!.classList.contains("flex-1")).toBe(true);
    expect(scrollRegion!.classList.contains("overflow-y-auto")).toBe(true);
    // The board chat panel fills the column (h-full root).
    const panel = screen.getByTestId("board-chat-panel");
    expect(panel.classList.contains("h-full")).toBe(true);
    expect(surface.parentElement?.classList.contains("flex-1")).toBe(true);
    // The shell column's content wrapper grows too, so the composer
    // and the pull-up tab stay docked at the column's end (bottom).
    const column = screen.getByTestId("studio-hybrid-chat-column");
    expect(column.firstElementChild?.classList.contains("flex-1")).toBe(true);
    expect(screen.getByTestId("studio-hybrid-board-pullup")).toBeTruthy();
    expect(screen.getByTestId("studio-command-composer")).toBeTruthy();
    // No bottom anchor (retired by Larry's 2026-12-18 18:03 proof):
    // nothing packs the column's children to the bottom, so no dead
    // stretch can collect above the entry card.
    expect(column.classList.contains("justify-end")).toBe(false);
  });

  it("desktop control: the same entry state keeps the full-height stretch", async () => {
    useBoardSettingsStore.getState().setLayoutMode("board");
    globalThis.__TEST_VIEWPORT_WIDTH__ = DESKTOP_WIDTH;
    window.innerWidth = DESKTOP_WIDTH;
    window.innerHeight = DESKTOP_HEIGHT;
    await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("board-chat-panel")).toBeTruthy());
    // Brand-new fixture (no conversation history): the §4 welcome
    // is the empty state here too, on desktop as on phone.
    expect(screen.getByTestId("studio-welcome")).toBeTruthy();

    const surface = document.querySelector("[data-studio-surface]") as HTMLElement;
    expect(surface).toBeTruthy();
    expect(surface.classList.contains("flex-1")).toBe(true);
    const scrollRegion = entryScrollRegion(surface);
    expect(scrollRegion!.classList.contains("flex-1")).toBe(true);
    const panel = screen.getByTestId("board-chat-panel");
    expect(panel.classList.contains("h-full")).toBe(true);
    expect(surface.parentElement?.classList.contains("flex-1")).toBe(true);
    const column = screen.getByTestId("studio-hybrid-chat-column");
    expect(column.firstElementChild?.classList.contains("flex-1")).toBe(true);
    // No bottom anchor on desktop: the full-height column keeps its
    // natural top-down flow.
    expect(column.classList.contains("justify-end")).toBe(false);
  });
});

