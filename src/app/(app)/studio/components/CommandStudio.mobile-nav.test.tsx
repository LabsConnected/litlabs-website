import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";

// ── Mocks ────────────────────────────────────────────────────────────
// Regression coverage for the mobile work-surface dock. Chat, Preview,
// Files, and More must switch the existing shared Studio surfaces
// at a real mobile viewport (674x1536), without creating a second runtime.
// (Finish Spec, Larry 2026-11-14: the phone dock is Chat · Preview ·
// Files · More; Activity and Settings live inside More.)
// Legacy destination routing remains covered by CommandStudio.routing.test.tsx.
//
// Same mock harness as CommandStudio.preview-singleton.test.tsx: next/dynamic
// resolves via React.lazy + Suspense so the real mounted-component graph
// (including the lazily-loaded tool components the nav routes to) is
// observable.

// Hoisted mutable search params: the default entry is the canonical
// ?tool=chat; the ACC-06b deep-link tests swap in ?tool=preview before
// rendering (beforeEach resets the holder).
const searchParamsHolder = vi.hoisted(() => ({
  value: new URLSearchParams("tool=chat"),
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => searchParamsHolder.value,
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
}));

vi.mock("../hooks/useCanonicalConversation", () => ({
  useCanonicalConversation: () => ({
    messages: [],
    busy: false,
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
    createConversation: vi.fn(async () => {}),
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
      providerHealth: {},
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
  return { useExecutionStore, customerToolLabel: (id: string) => id, approvalForConversation: (approval: { conversationId?: string } | null, conversationId?: string | null) => (approval && approval.conversationId && approval.conversationId !== conversationId ? null : approval) };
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

import CommandStudio from "./CommandStudio";
import { useBoardSettingsStore } from "../stores/useBoardSettingsStore";

// ── Test viewport: 674x1536, the mobile size specified for this bug ──
const MOBILE_WIDTH = 674;
const MOBILE_HEIGHT = 1536;

async function renderMobileCommandStudio() {
  const user = userEvent.setup();
  const view = render(<CommandStudio />);

  await waitFor(() => {
    if (!screen.queryByTestId("mobile-studio-topbar") && !screen.queryByTestId("litt-mobile-sheet")) {
      throw new Error("Mobile Studio surface has not mounted");
    }
  });

  return { user, ...view };
}

// Chat-first mobile layout (2026-11-19 card): the phone shows a slim top
// bar (project name + New Chat + menu), the chat sheet as home, and every
// other surface behind the menu with a Back to chat — no bottom dock,
// no floating switcher/FAB. This suite covers the REGULAR layout's
// phone body, so it pins that choice explicitly: since Larry's
// 2026-12-17 ruling the hybrid Board is the default landing layout
// (covered by CommandStudio.shell.test.tsx at phone width), and
// Regular is what a user lands in only by choosing it.
describe("MobileStudioTopBar — chat-first surfaces", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    searchParamsHolder.value = new URLSearchParams("tool=chat");
    sendMock.mockResolvedValue({ accepted: true });
    capState.projectId = "project-1";
    capState.projectName = "Test Project";
    useBoardSettingsStore.getState().setLayoutMode("classic");

    globalThis.__TEST_VIEWPORT_WIDTH__ = MOBILE_WIDTH;
    window.innerWidth = MOBILE_WIDTH;
    window.innerHeight = MOBILE_HEIGHT;
    Object.defineProperty(window, "visualViewport", {
      value: {
        width: MOBILE_WIDTH,
        height: MOBILE_HEIGHT,
        offsetTop: 0,
        offsetLeft: 0,
        scale: 1,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
    });
  });

  it("renders the slim top bar with project name, New Chat, and one menu — no bottom dock", async () => {
    await renderMobileCommandStudio();
    // One phone header (Larry, 2026-12-10): chat home sheet owns it;
    // the tool-surface bar must NOT also render.
    expect(screen.queryByTestId("mobile-studio-topbar")).toBeNull();
    const bar = screen.getByTestId("litt-mobile-topbar");
    expect(within(bar).getByTestId("litt-mobile-new-chat")).toBeTruthy();
    expect(within(bar).getByTestId("litt-mobile-tools-button")).toBeTruthy();
    // The retired bottom dock and floating affordances must not render.
    expect(screen.queryByRole("navigation", { name: "Studio navigation" })).toBeNull();
    expect(screen.queryByTestId("mobile-surface-switcher")).toBeNull();
    expect(screen.queryByTestId("litt-mobile-trigger")).toBeNull();
  });

  it("opens chat as the home sheet by default", async () => {
    await renderMobileCommandStudio();
    await waitFor(() => {
      expect(screen.getByTestId("litt-mobile-sheet")).toBeTruthy();
    });
    expect(screen.getByTestId("litt-mobile-chat-panel")).toHaveAttribute("data-active", "true");
    // Chat home shows the slim top bar inside the sheet — no tab rows.
    expect(screen.getByTestId("litt-mobile-topbar")).toBeTruthy();
    expect(screen.queryByTestId("litt-mobile-tab-live")).toBeNull();
  });

  it("menu opens the tools sheet with Back to chat and surface entries", async () => {
    const { user } = await renderMobileCommandStudio();
    await user.click(screen.getByTestId("litt-mobile-tools-button"));
    await waitFor(() => {
      expect(screen.getByTestId("mobile-tools-dialog")).toBeTruthy();
    });
    const sheet = screen.getByTestId("mobile-tools-sheet");
    expect(within(sheet).getByTestId("mobile-tool-chat")).toBeTruthy();
    expect(within(sheet).getByTestId("mobile-tool-preview")).toBeTruthy();
    expect(within(sheet).getByTestId("mobile-tool-code")).toBeTruthy();
    expect(within(sheet).getByTestId("mobile-tool-terminal")).toBeTruthy();
  });

  it("a tool surface closes chat and Back to chat returns", async () => {
    const { user } = await renderMobileCommandStudio();
    await waitFor(() => {
      expect(screen.getByTestId("litt-mobile-sheet-mount")).not.toHaveStyle({ display: "none" });
    });
    await user.click(screen.getByTestId("litt-mobile-tools-button"));
    await waitFor(() => expect(screen.getByTestId("mobile-tools-dialog")).toBeTruthy());
    await user.click(within(screen.getByTestId("mobile-tools-sheet")).getByTestId("mobile-tool-preview"));
    await waitFor(() => {
      expect(screen.getByTestId("litt-mobile-sheet-mount")).toHaveStyle({ display: "none" });
    });
    // Tool surface owns the phone: top bar leads with Back to chat.
    const back = await screen.findByTestId("mobile-back-to-chat");
    await user.click(back);
    await waitFor(() => {
      expect(screen.getByTestId("litt-mobile-sheet-mount")).not.toHaveStyle({ display: "none" });
    });
  });

  // ACC-06b (Larry, 2026-11-25): arriving through a ?tool=preview deep
  // link used to land with the chat sheet open over the Preview
  // station — a blank-looking page holding only the conversation's
  // cards — while the top bar hid Back to chat because chatOpen was
  // true. The named surface must be the visible one from first paint,
  // with the labeled way back present.
  it("ACC-06b: a ?tool=preview deep link lands on the Preview surface — sheet closed, Back to chat visible", async () => {
    searchParamsHolder.value = new URLSearchParams("tool=preview");
    const { user } = await renderMobileCommandStudio();
    await waitFor(() => {
      expect(screen.getByTestId("studio-preview-panel")).toBeTruthy();
    });
    expect(screen.getByTestId("litt-mobile-sheet-mount")).toHaveStyle({ display: "none" });
    expect(screen.getByTestId("mobile-surface-label")).toHaveTextContent("Code");
    const back = screen.getByTestId("mobile-back-to-chat");
    expect(back).toHaveAttribute("aria-label", "Back to chat");
    // The labeled return works: Back to chat opens the sheet.
    await user.click(back);
    await waitFor(() => {
      expect(screen.getByTestId("litt-mobile-sheet-mount")).not.toHaveStyle({ display: "none" });
    });
  });

  // ACC-06b: the first-run prompt handoff must not force the sheet
  // over a named tool surface either — the prompt waits in the
  // composer behind Back to chat.
  it("ACC-06b: a ?tool=preview&prompt= deep link keeps the sheet closed", async () => {
    searchParamsHolder.value = new URLSearchParams("tool=preview&prompt=Build%20a%20bakery%20site");
    await renderMobileCommandStudio();
    await waitFor(() => {
      expect(screen.getByTestId("studio-preview-panel")).toBeTruthy();
    });
    expect(screen.getByTestId("litt-mobile-sheet-mount")).toHaveStyle({ display: "none" });
    expect(screen.getByTestId("mobile-back-to-chat")).toBeTruthy();
  });
});

