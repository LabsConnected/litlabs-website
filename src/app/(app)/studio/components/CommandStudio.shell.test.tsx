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
// entry-hug suite below installs a resolved no-project runtime so
// the launchpad can reach "no_project" and cleanEntry can engage.
const runtimeMock = vi.hoisted(() => ({
  current: undefined as unknown,
}));

// The provider-health map served by the useStudioModelStore mock.
// Empty by default (health unverified — again what every other suite
// observed). The entry-hug suite records an "Auto" verdict so the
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
import {
  STUDIO_LAYOUT_PREF_VERSION_HYBRID,
  useBoardSettingsStore,
} from "../stores/useBoardSettingsStore";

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

  it("opens on the hybrid — no stage rail, no second nav rail, no Developer bar, no board toggle; chat column left of the board", async () => {
    await renderStudioShell();
    expect(screen.getByTestId("studio-board-shell")).toBeTruthy();
    expect(screen.getByTestId("studio-board")).toBeTruthy();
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
    expect(column.className).toContain("w-[404px]");
    expect(column.className).toContain("shrink-0");
    expect(region.className).toContain("flex-1");
  });

  it("the default panels bind the real systems; the chat lives in the left column with New Chat inside it and exactly one composer", async () => {
    await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("board-chat-panel")).toBeTruthy());
    // The chat is the column's content — NOT a board panel: no
    // board panel element, no board binding for chat, ever.
    expect(screen.queryByTestId("board-panel-chat")).toBeNull();
    expect(screen.queryByTestId("board-binding-chat")).toBeNull();
    expect(document.querySelector('[data-panel-id="chat"]')).toBeNull();
    expect(screen.getByTestId("board-chat-new-chat")).toBeTruthy();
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
    expect(screen.getByTestId("board-binding-media")).toBeTruthy();
    expect(screen.getByTestId("board-media-panel")).toBeTruthy();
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
    // live in the chat panel's Jobs tab and inside the Code box.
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

  it("the chat panel's second tab is Jobs, not Files — Files keeps its single board home", async () => {
    const { user } = await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("board-chat-panel")).toBeTruthy());
    // Spec Amendments 1/3 (2026-11-16): the Files tab was removed from
    // the chat panel and replaced by the Jobs tab (plan, live steps,
    // checks summary, approvals, changes). Files lives in the board
    // Files panel and inside the Code box — still exactly one
    // StudioProjectFiles instance on the board.
    expect(screen.queryByTestId("board-chat-tab-files")).toBeNull();
    expect(screen.getAllByTestId("studio-project-files")).toHaveLength(1);
    await user.click(screen.getByTestId("board-chat-tab-jobs"));
    expect(screen.getByTestId("board-chat-jobs")).toBeTruthy();
    expect(screen.queryByTestId("board-chat-jobs-plan")).toBeNull();
    expect(screen.queryByTestId("board-chat-jobs-checks")).toBeNull();
    // The Open Checks action renders only when CommandStudio wires
    // onOpenChecks (Jobs props wiring) — it summons the ONE board
    // Checks (health) panel, never a second checks instance.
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
    // …and the default panels carry their real title bars, with
    // names and working window controls.
    for (const [id, title] of [
      ["preview", "Static View"],
      ["files", "Files"],
      ["media", "Media"],
    ] as const) {
      expect(screen.getByTestId(`board-panel-title-${id}`)).toHaveTextContent(title);
      expect(screen.getByTestId(`board-panel-minimize-${id}`)).toBeTruthy();
      expect(screen.getByTestId(`board-panel-close-${id}`)).toBeTruthy();
    }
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
    for (const id of ["preview", "files", "media"]) {
      expect(screen.getByTestId(`board-panel-no-project-${id}`)).toHaveTextContent(
        "Select or start a project",
      );
    }
    // No project-bound system mounts on an empty project id.
    expect(screen.queryByTestId("board-binding-preview")).toBeNull();
    expect(screen.queryByTestId("board-binding-files")).toBeNull();
    expect(screen.queryByTestId("board-binding-media")).toBeNull();
  });

  it("a no-project panel drags by its title bar and its close control works", async () => {
    const { user } = await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("studio-board")).toBeTruthy());
    const scope = boardScopeKey("test-user-id", BOARD_NO_PROJECT_ID);
    const before = useBoardLayoutStore.getState().scopes[scope].panels.preview.rect;
    const header = screen.getByTestId("board-panel-header-preview");
    fireEvent.pointerDown(header, { pointerId: 7, clientX: 150, clientY: 90 });
    fireEvent.pointerMove(window, { pointerId: 7, clientX: 190, clientY: 125 });
    fireEvent.pointerUp(window, { pointerId: 7, clientX: 190, clientY: 125 });
    const after = useBoardLayoutStore.getState().scopes[scope].panels.preview.rect;
    expect(after.x).toBe(before.x + 40);
    expect(after.y).toBe(before.y + 35);
    // Close is a real control in this state too, not decoration.
    await user.click(screen.getByTestId("board-panel-close-files"));
    expect(screen.queryByTestId("board-panel-files")).toBeNull();
    expect(useBoardLayoutStore.getState().scopes[scope].panels.files.open).toBe(false);
  });
});

describe("MissionCards — classic desktop dock", () => {
  beforeEach(() => {
    // Force the classic desktop layout (the only layout that renders the
    // bottom StudioDock); the shell layout is covered above. The
    // escape hatch needs a hybrid-era pref stamp — an unversioned
    // pre-hybrid value reads as never chosen (Larry, 2026-12-17).
    useBoardSettingsStore.getState().resetBoardSettings();
    useBoardSettingsStore.setState({
      layoutModePrefVersion: STUDIO_LAYOUT_PREF_VERSION_HYBRID,
    });
    window.localStorage.setItem("litt:studio:layout-mode", "classic");
  });
  afterEach(() => {
    window.localStorage.removeItem("litt:studio:layout-mode");
  });

  async function renderClassicStudio() {
    const user = userEvent.setup();
    render(<CommandStudio />);
    await waitFor(() => {
      if (!screen.queryByTestId("studio-dock")) {
        throw new Error("StudioDock has not mounted");
      }
    });
    return { user };
  }

  it("dock Activity tab renders the mission cards (classic desktop topology)", async () => {
    const { user } = await renderClassicStudio();
    await user.click(screen.getByTestId("dock-collapsed-toggle"));
    await user.click(screen.getByTestId("dock-tab-activity"));
    const activityContent = await screen.findByTestId("dock-content-activity");
    // The dock Activity tab is the mission home in the classic desktop
    // topology: it renders both the activity feed and the mission cards.
    expect(
      activityContent.querySelector('[data-testid="mission-cards"]'),
    ).toBeTruthy();
    expect(activityContent.querySelector('[data-testid="studio-activity-panel"]')).toBeTruthy();
  });
});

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

describe("Phase 0 — classic layout: the dock never auto-opens", () => {
  beforeEach(() => {
    // Force the classic layout (the mobile base body and the desktop
    // escape hatch); the shell layout is covered above. The escape
    // hatch needs a hybrid-era pref stamp (see MissionCards above).
    useBoardSettingsStore.getState().resetBoardSettings();
    useBoardSettingsStore.setState({
      layoutModePrefVersion: STUDIO_LAYOUT_PREF_VERSION_HYBRID,
    });
    window.localStorage.setItem("litt:studio:layout-mode", "classic");
    // Classic dockOpen restores sessionStorage "studio-dock-open" — start
    // from the user-closed state so only this test's actions can open it.
    window.sessionStorage.removeItem("studio-dock-open");
    convState.busy = false;
  });
  afterEach(() => {
    window.localStorage.removeItem("litt:studio:layout-mode");
    window.sessionStorage.removeItem("studio-dock-open");
    convState.busy = false;
  });

  async function renderClassicStudio() {
    const user = userEvent.setup();
    const view = render(<CommandStudio />);
    await waitFor(() => {
      if (!screen.queryByTestId("studio-dock")) {
        throw new Error("StudioDock has not mounted");
      }
    });
    return { user, ...view };
  }

  it("a run start (busy edge) leaves a closed dock closed", async () => {
    const { rerender } = await renderClassicStudio();
    expect(screen.queryByTestId("dock-content-activity")).toBeNull();

    convState.busy = true;
    rerender(<CommandStudio />);
    expect(screen.queryByTestId("dock-content-activity")).toBeNull();
    expect(screen.getByTestId("dock-collapsed-toggle")).toBeTruthy();
  });

  it("an agent open-dock event preselects the tab without opening; the user's strip toggle then reveals that tab", async () => {
    const { user } = await renderClassicStudio();
    dispatchAgentOpenDock("media");
    expect(screen.queryByTestId("dock-content-media")).toBeNull();
    expect(screen.queryByTestId("dock-content-activity")).toBeNull();

    await user.click(screen.getByTestId("dock-collapsed-toggle"));
    const media = await screen.findByTestId("dock-content-media");
    expect(media.style.display).not.toBe("none");
    expect(screen.getByTestId("dock-tab-media")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("dock-content-activity").style.display).toBe("none");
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
    // compact project picker, the one New Chat, and the hamburger.
    // UPDATED (Amendments 2 + 4, Larry 2026-12-18): the Chat / Jobs
    // toggle row is OUT — from the panel and from this row alike;
    // switching lives in the hamburger drop-down (see the hamburger
    // test below). New Chat stays in this row (Amendment 4; its
    // utility-bar move is a separate queued package). The invariant
    // the 2026-12-17 fix protected is unchanged: exactly ONE New
    // Chat on the screen.
    expect(screen.getByTestId("mobile-studio-topbar")).toBeTruthy();
    expect(screen.getByTestId("mobile-new-chat")).toBeTruthy();
    expect(screen.getAllByText("New Chat")).toHaveLength(1);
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
    expect(screen.getByTestId("board-mobile-nav")).toBeTruthy();
    expect(screen.queryByTestId("board-panel-chat")).toBeNull();
  });

  it("the hamburger menu's Chat / Jobs entries switch the panel — Jobs stays reachable", async () => {
    const { user } = await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("board-chat-panel")).toBeTruthy());
    // Amendment 2 (Larry, 2026-12-18): Chat / Jobs switching moved
    // into the hamburger drop-down. The Jobs entry swaps the panel
    // body to the Jobs view (the panel's own tab row is not
    // rendered at this width), and the Chat entry swaps it back.
    await user.click(screen.getByTestId("mobile-studio-menu"));
    expect(screen.getByTestId("mobile-studio-nav-tab-chat")).toHaveAttribute("aria-selected", "true");
    await user.click(screen.getByTestId("mobile-studio-nav-tab-jobs"));
    expect(screen.getByTestId("board-chat-jobs")).toBeTruthy();
    await user.click(screen.getByTestId("mobile-studio-menu"));
    expect(screen.getByTestId("mobile-studio-nav-tab-jobs")).toHaveAttribute("aria-selected", "true");
    await user.click(screen.getByTestId("mobile-studio-nav-tab-chat"));
    expect(screen.queryByTestId("board-chat-jobs")).toBeNull();
  });

  it("the hamburger opens a drop-down with the site destinations; its Board entry pulls the sheet up", async () => {
    const { user } = await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("board-chat-panel")).toBeTruthy());
    // Closed until tapped — the panel is a real drop-down, not a
    // navigation row stacked over the Studio.
    expect(screen.queryByTestId("mobile-studio-nav-menu")).toBeNull();
    await user.click(screen.getByTestId("mobile-studio-menu"));
    const menu = screen.getByTestId("mobile-studio-nav-menu");
    // Amendments 2 + 4 (Larry, 2026-12-18): the menu leads with
    // the Chat / Jobs entries above the site destinations. New
    // Chat is NOT in the menu (it stays in the slim row — the one
    // "New Chat" on screen is that row button) and Clear is not
    // in the menu either.
    expect(within(menu).queryByTestId("mobile-studio-nav-new-chat")).toBeNull();
    expect(within(menu).queryByTestId("mobile-studio-nav-clear")).toBeNull();
    expect(within(menu).getByTestId("mobile-studio-nav-tab-chat")).toBeTruthy();
    expect(within(menu).getByTestId("mobile-studio-nav-tab-jobs")).toBeTruthy();
    expect(screen.getAllByText("New Chat")).toHaveLength(1);
    for (const label of ["Discover", "Projects", "Marketplace", "Games", "CLI", "Deployments", "Docs"]) {
      expect(within(menu).getByText(label)).toBeTruthy();
    }
    // Studio itself stays out — it is the current workspace.
    expect(within(menu).queryByText("Studio")).toBeNull();
    // The menu's Board entry keeps the hamburger's previous job:
    // it closes the panel and pulls the board sheet up.
    const region = screen.getByTestId("studio-hybrid-board-region");
    expect(region.classList.contains("hidden")).toBe(true);
    await user.click(screen.getByTestId("mobile-studio-nav-board"));
    expect(screen.queryByTestId("mobile-studio-nav-menu")).toBeNull();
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

    // Back to chat (the sheet handle's control) puts the sheet down,
    // and the top bar returns with the chat.
    await user.click(screen.getByTestId("studio-hybrid-board-back-to-chat"));
    expect(region.classList.contains("hidden")).toBe(true);
    expect(screen.getByTestId("studio-hybrid-board-pullup")).toBeTruthy();
    expect(screen.getByTestId("mobile-studio-topbar")).toBeTruthy();

    // Pull it up again and return via the board nav's Chat entry.
    await user.click(screen.getByTestId("studio-hybrid-board-pullup"));
    expect(region.classList.contains("hidden")).toBe(false);
    await user.click(screen.getByTestId("board-mobile-nav-chat"));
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

// ── Entry hug (Larry, 2026-12-18): on the phone the clean-entry chat
// column stretched to the full screen height — entry card at the top,
// composer docked at the bottom, and a huge empty black region in the
// stretched scroll area under the options. In the entry state on the
// narrow stack the whole flex chain from the shell column down to the
// entry scroll region stops growing, so the column hugs the card.
// Desktop keeps the full-height column (pinned by the control test).
// The same describe also pins the bottom anchor from Larry's phone
// walk later that day: the hugged group packs to the bottom of the
// screen (justify-end on the column), never on desktop.
describe("Entry hug — phone width, no project (390px)", () => {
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

  it("the entry column hugs the card: no flex-1 stretch anywhere in the chat chain", async () => {
    await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("board-chat-panel")).toBeTruthy());
    // The clean-entry card itself is what renders in this state.
    expect(screen.getByTestId("studio-first-entry-options")).toBeTruthy();

    const surfaces = document.querySelectorAll("[data-studio-surface]");
    expect(surfaces).toHaveLength(1);
    const surface = surfaces[0] as HTMLElement;
    // (b) The work surface root does not grow.
    expect(surface.classList.contains("flex-1")).toBe(false);
    // (a) The entry scroll region does not grow, but keeps scrolling.
    const scrollRegion = entryScrollRegion(surface);
    expect(scrollRegion).toBeTruthy();
    expect(scrollRegion!.classList.contains("flex-1")).toBe(false);
    expect(scrollRegion!.classList.contains("overflow-y-auto")).toBe(true);
    // (c) The board chat panel sizes to content: no h-full root, and
    // its transcript wrapper does not grow.
    const panel = screen.getByTestId("board-chat-panel");
    expect(panel.classList.contains("h-full")).toBe(false);
    expect(surface.parentElement?.classList.contains("flex-1")).toBe(false);
    // The shell column's content wrapper does not grow either, so the
    // pull-up tab rises directly under the composer.
    const column = screen.getByTestId("studio-hybrid-chat-column");
    expect(column.firstElementChild?.classList.contains("flex-1")).toBe(false);
    expect(screen.getByTestId("studio-hybrid-board-pullup")).toBeTruthy();
    expect(screen.getByTestId("studio-command-composer")).toBeTruthy();
    // Bottom anchor (Larry, 2026-12-18 phone walk): the hug alone
    // left the void BELOW the Board pull-up tab. The column packs
    // the hugged group to the bottom of the screen, so the card,
    // composer and Board tab sit at the bottom and any empty space
    // collects above the card instead.
    expect(column.classList.contains("justify-end")).toBe(true);
  });

  it("desktop control: the same entry state keeps the full-height stretch", async () => {
    useBoardSettingsStore.getState().setLayoutMode("board");
    globalThis.__TEST_VIEWPORT_WIDTH__ = DESKTOP_WIDTH;
    window.innerWidth = DESKTOP_WIDTH;
    window.innerHeight = DESKTOP_HEIGHT;
    await renderStudioShell();
    await waitFor(() => expect(screen.getByTestId("board-chat-panel")).toBeTruthy());
    expect(screen.getByTestId("studio-first-entry-options")).toBeTruthy();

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

