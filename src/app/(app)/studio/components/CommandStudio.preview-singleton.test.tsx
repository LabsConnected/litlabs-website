import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, act, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";

// ── Mocks ────────────────────────────────────────────────────────────
// Same harness as CommandStudio.routing.test.tsx, EXCEPT next/dynamic:
// here dynamic() actually resolves via React.lazy + Suspense so the
// mounted-component graph is real — this suite counts mounted
// StudioPreviewPanel instances, which requires the lazy boundaries to
// resolve.

const stableSearchParams = new URLSearchParams("tool=chat");

vi.mock("next/navigation", () => ({
  useSearchParams: () => stableSearchParams,
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => "/studio",
}));

// next/dynamic → lazy + Suspense passthrough. Loaders resolve either a
// module namespace (use .default) or a component directly (when the
// loader already does `.then((m) => m.Named)`).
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

// StudioPreviewPanel is the unit under observation — stub it with a
// stable testid so mounted instances can be counted. Canvas-first layout:
// the preview has no split toggle anymore; it always consumes the full
// workspace width as the Preview tab.
vi.mock("./StudioPreviewPanel", () => ({
  default: () => <div data-testid="studio-preview-panel" />,
}));

// Other dynamic children that would be pulled in by the lazy passthrough
// are stubbed so this suite stays focused on the preview mount graph.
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
    // Mirrors the real store: a fresh gate always mounts at phase "idle"
    // (useExecutionStore.setPendingApproval resets approvalPhase) — without
    // this, a prior test's "executing" phase leaks into the next gate.
    setPendingApproval: vi.fn((approval: unknown) => { state.pendingApproval = approval; state.approvalPhase = "idle"; }),
    resolveApproval: vi.fn(() => { state.pendingApproval = null; }),
    settleResumedRun: vi.fn(),
    beginApprovalSubmit: vi.fn(() => { state.approvalPhase = "submitting"; }),
    approvalAccepted: vi.fn(() => { state.approvalPhase = "executing"; }),
    failApproval: vi.fn((error: string, retryable?: boolean, opts?: { expired?: boolean }) => {
      state.approvalPhase = "failed";
      state.approvalError = error;
      state.approvalRetryable = retryable ?? true;
      state.approvalExpired = opts?.expired ?? false;
    }),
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
const approvalWatch = vi.hoisted(() => ({
  onSettled: null as null | ((outcome: unknown) => void),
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
  }),
}));

vi.mock("../lib/approval-polling", () => ({
  submitApprovalAndPoll: vi.fn(),
  watchApprovalResolution: vi.fn((opts: { onSettled?: (outcome: unknown) => void }) => {
    approvalWatch.onSettled = opts.onSettled ?? null;
    return vi.fn();
  }),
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

// The dock's Media tab renders MediaUtilityDock, which requires the
// MediaHubProvider from the app layout (not present in this test mount).
vi.mock("@/components/media/MediaUtilityDock", () => ({
  MediaUtilityDock: () => <div data-testid="media-utility-dock-mock" />,
}));

// jsdom polyfill
if (!Element.prototype.scrollTo) {
  Element.prototype.scrollTo = vi.fn();
}

import CommandStudio from "./CommandStudio";
import { CodeWorkspace } from "./code/CodeWorkspace";

async function renderCommandStudio() {
  const user = userEvent.setup();
  const view = render(<CommandStudio />);

  await waitFor(() => {
    if (!screen.queryByTestId("studio-command-composer") && !screen.queryByTestId("litt-mobile-trigger")) {
      throw new Error("Studio surface has not mounted");
    }
  });

  return { user, ...view };
}

function previewPanels() {
  return screen.queryAllByTestId("studio-preview-panel");
}

// Let lazy (Suspense) boundaries resolve before counting mounts.
async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 50));
  });
}

describe("CommandStudio — chat send-flow guards (formerly canvas-first 2-zone layout)", () => {
  // RENAMED + REDUCED (Larry, 2026-12-18): this describe was
  // "canvas-first 2-zone layout". Six of its tests asserted the
  // Regular layout's topology — the workspace Preview/Code tabs
  // owning the single preview, the LiTT panel collapse behavior,
  // the classic mobile sheet mount, and the panel's Chat-tab state
  // at an approval gate — and were removed with the layout choice
  // itself: the hybrid Board is now the only Studio layout, so
  // that topology no longer renders. The two tests kept below are
  // shell-agnostic send-flow guards (no Done completion card while
  // a run waits at an approval gate or asks a clarifying question);
  // they run unchanged against the Board shell.
  beforeEach(() => {
    vi.clearAllMocks();
    sendMock.mockResolvedValue({ accepted: true });
    window.innerHeight = 844;
    try { localStorage.clear(); } catch { /* jsdom without storage */ }
    // No layout pin: the hybrid Board is the only Studio layout
    // (Larry, 2026-12-18).
    Object.defineProperty(window, "visualViewport", {
      value: {
        width: 390,
        height: 844,
        offsetTop: 0,
        offsetLeft: 0,
        scale: 1,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
    });
  });

  it("does NOT show a Done completion card when the run pauses for approval", async () => {
    globalThis.__TEST_VIEWPORT_WIDTH__ = 1600;
    // A send accepted into an approval gate is not completed work — the
    // production bug showed "Done · No files changed" while the run was
    // still waiting on the user.
    sendMock.mockResolvedValueOnce({
      accepted: true,
      persisted: true,
      reply: "I need approval to write files.",
      pendingApproval: {
        toolId: "files.write",
        reason: "Mutation requires approval in ACT mode",
        pausedRunId: "paused-1",
      },
    });
    const { user } = await renderCommandStudio();
    await settle();

    await user.type(screen.getByTestId("studio-command-input"), "build a page");
    await user.click(screen.getByTestId("studio-send-button"));
    await waitFor(() => expect(sendMock).toHaveBeenCalled());
    await settle();

    expect(screen.queryByTestId("studio-completion")).toBeNull();
  });

  it("does NOT show a Done completion card when the assistant asks a clarifying question", async () => {
    globalThis.__TEST_VIEWPORT_WIDTH__ = 1600;
    sendMock.mockResolvedValueOnce({
      accepted: true,
      persisted: true,
      reply: "Which project should I update?",
      awaitingInput: true,
    });

    const { user } = await renderCommandStudio();
    await user.type(screen.getByTestId("studio-command-input"), "Fix the dropdown");
    await user.click(screen.getByTestId("studio-send-button"));
    await waitFor(() => expect(sendMock).toHaveBeenCalled());
    await settle();

    expect(screen.queryByTestId("studio-completion")).toBeNull();
  });
});

describe("CommandStudio — approval gate convergence", () => {
  // REMOVED (Larry, 2026-12-18) — 6 tests removed from this describe:
  // "converges the gate when an approval settles without a local
  // click", "surfaces the fresh gate IN CHAT when the resumed run
  // pauses on a nested gate", "does NOT report 'could not be
  // resumed' when the gate already settled before the click",
  // "does NOT render or action another conversation's gate in this
  // session (ACC-06a item 4)", "falls back to the selected
  // conversation for gates mounted before binding existed", and
  // "keeps the honest 'could not be resumed' error when the mounted
  // gate has no pausedRunId". Each navigated the Regular layout's
  // Code-box Run/Activity section and asserted the LiTT panel's
  // state while a gate settled — the Regular inspection path, which
  // no longer renders now that the hybrid Board is the only Studio
  // layout. The tests kept below assert the same convergence
  // contract at the store level and pass unchanged under the Board;
  // the watcher mechanism itself is covered by
  // src/app/(app)/studio/lib/approval-polling.test.ts.
  beforeEach(() => {
    vi.clearAllMocks();
    sendMock.mockResolvedValue({ accepted: true });
    convState.selectedConversationId = null;
    convState.loadMessages.mockClear();
    convState.reportSendError.mockClear();
    execState.state.pendingApproval = null;
    // Tests below mount gates by direct assignment, which in the real
    // store only ever happens alongside approvalPhase "idle" (a fresh
    // gate). Reset it so a prior test's submit/executing phase cannot
    // leak into the next gate and disable its buttons.
    execState.state.approvalPhase = "idle";
    execState.state.isRunning = false;
    execState.state.events = [];
    approvalWatch.onSettled = null;
    // No layout pin: the hybrid Board is the only Studio layout
    // (Larry, 2026-12-18). The tests kept in this describe assert
    // the approval convergence contract at the store level.
  });

  it("ends the execution phase when an approved resumed run finishes (PR #1114 Greptile thread 1)", async () => {
    globalThis.__TEST_VIEWPORT_WIDTH__ = 1600;
    convState.selectedConversationId = "conv-1";
    execState.state.pendingApproval = {
      toolId: "project.deploy",
      reason: "Sensitive action — requires explicit approval",
      pausedRunId: "paused-1",
    };
    await renderCommandStudio();
    await settle();

    act(() => {
      approvalWatch.onSettled?.({
        status: "approved",
        runStatus: "completed",
        runResult: { finalText: "Deployed", stepsUsed: 2, toolCalls: [], cancelled: false },
        runError: null,
      });
    });
    await settle();

    // resolveApproval alone leaves the phase at "editing" — the run
    // would show as working forever. The terminal outcome must settle it.
    // ACC-06a item 2: the settle also names the run's conversation so
    // the terminal phase lands on the OWNING worktab, not just the
    // active one.
    expect(execState.state.resolveApproval).toHaveBeenCalledWith("approved");
    expect(execState.state.settleResumedRun).toHaveBeenCalledWith("completed", "conv-1");
  });

  it("does NOT end the run when the approved outcome mounts a follow-up gate", async () => {
    globalThis.__TEST_VIEWPORT_WIDTH__ = 1600;
    convState.selectedConversationId = "conv-1";
    execState.state.pendingApproval = {
      toolId: "project.deploy",
      reason: "Sensitive action",
      pausedRunId: "paused-1",
    };
    await renderCommandStudio();
    await settle();

    act(() => {
      approvalWatch.onSettled?.({
        status: "approved",
        runStatus: "completed",
        runResult: {
          finalText: "",
          stepsUsed: 2,
          toolCalls: [],
          cancelled: false,
          pendingApproval: {
            toolId: "files.delete",
            reason: "Deletion requires approval",
            pausedRunId: "paused-2",
          },
        },
        runError: null,
      });
    });
    await settle();

    expect(execState.state.setPendingApproval).toHaveBeenCalledWith(
      expect.objectContaining({ pausedRunId: "paused-2" }),
    );
    expect(execState.state.settleResumedRun).not.toHaveBeenCalled();
  });

  it("ends the execution phase when the gate outcome is a rejection", async () => {
    globalThis.__TEST_VIEWPORT_WIDTH__ = 1600;
    convState.selectedConversationId = "conv-1";
    execState.state.pendingApproval = {
      toolId: "project.deploy",
      reason: "Sensitive action — requires explicit approval",
      pausedRunId: "paused-1",
    };
    await renderCommandStudio();
    await settle();

    act(() => {
      approvalWatch.onSettled?.({
        status: "rejected",
        runStatus: null,
        runResult: null,
        runError: null,
      });
    });
    await settle();

    expect(execState.state.resolveApproval).toHaveBeenCalledWith("rejected");
    // ACC-06a item 2: rejection settles are conversation-attributed too.
    expect(execState.state.settleResumedRun).toHaveBeenCalledWith("rejected", "conv-1");
  });

  it("watches the gate's OWN conversation even after the selection changes", async () => {
    globalThis.__TEST_VIEWPORT_WIDTH__ = 1600;
    // The server-authoritative watcher polls the paused run's status — it
    // must poll the gate's conversation, or a selection change silently
    // disarms convergence (404-ish GETs against the wrong conversation).
    convState.selectedConversationId = "conv-2";
    execState.state.pendingApproval = {
      toolId: "project.deploy",
      reason: "Sensitive action",
      pausedRunId: "paused-1",
      conversationId: "conv-1",
    };
    await renderCommandStudio();
    await settle();

    const { watchApprovalResolution } = await import("../lib/approval-polling");
    expect(watchApprovalResolution).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "conv-1", pausedRunId: "paused-1" }),
    );
  });

});

// REMOVED (Larry, 2026-12-18) — describe "CommandStudio — rail
// consolidation topology (2026-11-25)" (2 tests): both tests asserted
// the Regular layout's topology (no right rail, Files and the run
// section inside the Code box, the Browser in the header-opened side
// dock — one test was explicitly titled "reachable in Regular").
// The hybrid Board is now the only Studio layout, so that topology
// no longer renders; the Board's own windows are covered by the
// board suites. Removed with the layout choice itself.

describe("CodeWorkspace — app preview", () => {
  it("renders the ONE shared preview element in its preview region — it never mounts its own preview", async () => {
    // Code-box build (mapping §1): the App view mode is gone. The live
    // preview is a permanent region of the one box, and it renders the
    // single shared element CommandStudio builds — CodeWorkspace must
    // not mount a StudioPreviewPanel of its own.
    const { default: StudioPreviewPanel } = await import("./StudioPreviewPanel");
    render(
      <CodeWorkspace
        projectId="project-1"
        repositoryName="owner/repo"
        branch="main"
        workspaceStatus="ready"
        writeAccess={true}
        previewContent={
          <StudioPreviewPanel
            projectId="project-1"
            projectName="Test Project"
            repositoryName="owner/repo"
            branch="main"
            workspaceStatus="ready"
          />
        }
      />,
    );
    await settle();
    expect(screen.queryByTitle("App")).toBeNull();
    expect(previewPanels()).toHaveLength(1);
    expect(
      screen.getByTestId("code-preview-region").contains(previewPanels()[0]),
    ).toBe(true);
  });

  it("mounts no preview at all when the shared element lives in the Preview panel", async () => {
    render(
      <CodeWorkspace
        projectId="project-1"
        repositoryName="owner/repo"
        branch="main"
        workspaceStatus="ready"
        writeAccess={true}
        previewPlaceholder={<div data-testid="preview-pointer-card" />}
      />,
    );
    await settle();
    expect(previewPanels()).toHaveLength(0);
    expect(screen.getByTestId("preview-pointer-card")).toBeTruthy();
  });
});

// REMOVED (Larry, 2026-12-18) — describe "CommandStudio — mission
// panels live in the Activity dock" (2 tests): both tests asserted
// Mission/Checkpoints/Next-actions living in the Regular layout's
// bottom Activity dock and surviving its tab switches. That dock is
// part of the Regular body, which no longer renders now that the
// hybrid Board is the only Studio layout. Removed with the layout
// choice itself.

// ── Conversational lifecycle repair (2026-11-29): the completion card
// keys on EXECUTION STATE, not on the turn's kind label or tool use.
// A turn lands the card only when it actually landed changes, readied
// a preview, or repaired something; the approval branch precedes
// everything.
describe("CommandStudio — completion card lifecycle (2026-11-29)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sendMock.mockResolvedValue({ accepted: true });
    convState.selectedConversationId = null;
    execState.state.changesSummary = null;
    execState.state.events = [];
    execState.state.pendingApproval = null;
  });

  afterEach(() => {
    execState.state.changesSummary = null;
    execState.state.events = [];
  });

  async function sendTurn(text: string) {
    const { user } = await renderCommandStudio();
    await settle();
    await user.type(screen.getByTestId("studio-command-input"), text);
    await user.click(screen.getByTestId("studio-send-button"));
    await waitFor(() => expect(sendMock).toHaveBeenCalled());
    await settle();
  }

  it("lands a fast-path tool answer plain — no completion card despite tool execution", async () => {
    globalThis.__TEST_VIEWPORT_WIDTH__ = 1600;
    // Drawer starts open: a plain landing must NOT take the completion
    // branch (which would close it) — see the change-bearing test.
    localStorage.setItem("littree:studio:context-open", "true");
    execState.state.events = [{ type: "tool_start" }, { type: "tool_result", success: true }];
    sendMock.mockResolvedValueOnce({
      accepted: true,
      persisted: true,
      reply: "It is 72°F and sunny in Grand Haven.",
      turnKind: "tool_answer",
    });
    await sendTurn("what is the weather in Grand Haven");
    expect(screen.queryByTestId("studio-completion")).toBeNull();
    expect(localStorage.getItem("littree:studio:context-open")).toBe("true");
    localStorage.removeItem("littree:studio:context-open");
  });

  it("lands a credit-spending but non-mutating exec turn plain", async () => {
    globalThis.__TEST_VIEWPORT_WIDTH__ = 1600;
    // Tool calls ran (credits spent) but nothing landed: no changes, no
    // preview, no repair — state wins over the kind label.
    execState.state.events = [{ type: "tool_start" }, { type: "tool_result", success: true }];
    sendMock.mockResolvedValueOnce({
      accepted: true,
      persisted: true,
      reply: "The command printed the directory listing.",
      turnKind: "exec",
    });
    await sendTurn("run ls in the workspace");
    expect(screen.queryByTestId("studio-completion")).toBeNull();
  });

  it("takes the completion branch for a build turn that landed changes", async () => {
    globalThis.__TEST_VIEWPORT_WIDTH__ = 1600;
    // Harness note: the mocked conversation returns an empty message
    // list, so the work surface shows its empty state and the transcript
    // (which renders the card) never mounts — the repo's own tests in
    // this file assert the card only negatively for the same reason.
    // The completion branch's discriminating observable here is the
    // context drawer closing (it persists to localStorage): only the
    // change-bearing branch calls setContextDrawerOpen(false). The
    // card's rendering for the exact payload this branch sets is pinned
    // by the StudioTranscript unit tests.
    localStorage.setItem("littree:studio:context-open", "true");
    execState.state.changesSummary = { added: 1, modified: 0, deleted: 0, renamed: 0 };
    sendMock.mockResolvedValueOnce({
      accepted: true,
      persisted: true,
      reply: "Built your landing page.",
      turnKind: "build",
    });
    await sendTurn("build a landing page");
    expect(localStorage.getItem("littree:studio:context-open")).toBe("false");
    localStorage.removeItem("littree:studio:context-open");
  });

  it("shows NO card for a build-kind turn that landed nothing (state beats kind)", async () => {
    globalThis.__TEST_VIEWPORT_WIDTH__ = 1600;
    sendMock.mockResolvedValueOnce({
      accepted: true,
      persisted: true,
      reply: "I looked into it — nothing needed to change.",
      turnKind: "build",
    });
    await sendTurn("build a landing page");
    expect(screen.queryByTestId("studio-completion")).toBeNull();
  });

  it("approval branch precedes everything — a pendingApproval result never reaches the completion branch even with landed changes", async () => {
    globalThis.__TEST_VIEWPORT_WIDTH__ = 1600;
    execState.state.changesSummary = { added: 2, modified: 0, deleted: 0, renamed: 0 };
    sendMock.mockResolvedValueOnce({
      accepted: true,
      persisted: true,
      reply: "I need approval to write files.",
      turnKind: "build",
      pendingApproval: {
        toolId: "files.write",
        reason: "Mutation requires approval in ACT mode",
        pausedRunId: "paused-lifecycle-1",
      },
    });
    await sendTurn("build a landing page");
    expect(screen.queryByTestId("studio-completion")).toBeNull();
  });
});


