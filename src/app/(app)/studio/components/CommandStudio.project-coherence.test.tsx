// ── Project coherence (Larry, 2026-12-19 — projects mixing defect) ──
// Live failure: opening the home project showed its CHAT beside the
// dog grooming project's Board and preview (and the reverse) — the
// Board's content elements bound to capabilities.projectId while the
// chat, the composer, and the send path bound to the URL project.
// These tests pin the fix at the shell level: with the URL naming
// project A and capabilities (still) resolved to project B, every
// mounted Board surface shows A; after a switch (URL names B,
// capabilities lag on A), every surface shows B. Harness copied from
// CommandStudio.preview-singleton.test.tsx with a mutable URL and
// project-id-exposing Preview/Files stubs.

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

const urlState = vi.hoisted(() => ({ params: new URLSearchParams("tool=chat&project=project-a") }));
const stableSearchParams = urlState.params;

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
  default: (props: { projectId?: string | null }) => (
    <div data-testid="studio-preview-panel" data-project-id={props.projectId ?? ""} />
  ),
}));

// Other dynamic children that would be pulled in by the lazy passthrough
// are stubbed so this suite stays focused on the preview mount graph.
vi.mock("./StudioProjectFiles", () => ({
  default: (props: { projectId?: string | null }) => (
    <div data-testid="studio-project-files" data-project-id={props.projectId ?? ""} />
  ),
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
  // Walk2 D1: every serverProjectId the shell hands the chat hook,
  // in call order — the chat binding asserted alongside the Board's.
  hookServerProjectIds: [] as Array<string | null>,
}));
const approvalWatch = vi.hoisted(() => ({
  onSettled: null as null | ((outcome: unknown) => void),
}));

vi.mock("../hooks/useCanonicalConversation", () => ({
  useCanonicalConversation: (opts?: { serverProjectId?: string | null }) => {
    convState.hookServerProjectIds.push(opts?.serverProjectId ?? null);
    return {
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
    };
  },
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

describe("CommandStudio — Board follows the chat's project (2026-12-19)", () => {
  beforeEach(() => {
    urlState.params.set("project", "project-a");
    capState.projectId = "project-b";
    capState.projectName = "Project B";
    convState.hookServerProjectIds.length = 0;
  });

  afterEach(() => {
    urlState.params.set("project", "project-a");
    capState.projectId = null;
    capState.projectName = null;
  });

  it("open A with capabilities resolved to B: every mounted preview shows A", async () => {
    await renderCommandStudio();
    await settle();
    const panels = previewPanels();
    expect(panels.length).toBeGreaterThan(0);
    for (const panel of panels) {
      expect(panel).toHaveAttribute("data-project-id", "project-a");
    }
  });

  it("open A with capabilities resolved to B: the Files surface shows A when mounted", async () => {
    await renderCommandStudio();
    await settle();
    const files = screen.queryAllByTestId("studio-project-files");
    for (const el of files) {
      expect(el).toHaveAttribute("data-project-id", "project-a");
    }
    // The board's Files panel exists in the default layout; when the
    // surface is mounted it must be A's — never B's.
    if (screen.queryByTestId("board-panel-files")) {
      expect(files.length).toBeGreaterThan(0);
    }
  });

  it("switch to B while capabilities still lag on A: every mounted preview follows to B", async () => {
    const view = await renderCommandStudio();
    await settle();
    for (const panel of previewPanels()) {
      expect(panel).toHaveAttribute("data-project-id", "project-a");
    }

    urlState.params.set("project", "project-b");
    capState.projectId = "project-a";
    capState.projectName = "Project A";
    view.rerender(<CommandStudio />);
    await settle();

    const panels = previewPanels();
    expect(panels.length).toBeGreaterThan(0);
    for (const panel of panels) {
      expect(panel).toHaveAttribute("data-project-id", "project-b");
    }
    for (const el of screen.queryAllByTestId("studio-project-files")) {
      expect(el).toHaveAttribute("data-project-id", "project-b");
    }
  });

  it("aligned steady state: URL and capabilities agree, surfaces show that project", async () => {
    capState.projectId = "project-a";
    capState.projectName = "Project A";
    await renderCommandStudio();
    await settle();
    const panels = previewPanels();
    expect(panels.length).toBeGreaterThan(0);
    for (const panel of panels) {
      expect(panel).toHaveAttribute("data-project-id", "project-a");
    }
  });

  // Walk2 D1 (2026-12-19): the CHAT is asserted alongside the Board.
  // Larry's walk failure was the reverse split — Board followed the
  // pick while the chat stayed on the other project. The shell must
  // hand the chat hook the same project binding the Board surfaces
  // render, in the lagging-capabilities case and across a switch.
  it("walk2 D1: the chat hook is bound to the same project as the Board surfaces", async () => {
    await renderCommandStudio();
    await settle();
    expect(convState.hookServerProjectIds.length).toBeGreaterThan(0);
    for (const id of convState.hookServerProjectIds) {
      expect(id).toBe("project-a");
    }
    for (const panel of previewPanels()) {
      expect(panel).toHaveAttribute("data-project-id", "project-a");
    }
  });

  it("walk2 D1: on switch, the chat hook rebinds to the newly picked project", async () => {
    const view = await renderCommandStudio();
    await settle();
    urlState.params.set("project", "project-b");
    capState.projectId = "project-a";
    capState.projectName = "Project A";
    convState.hookServerProjectIds.length = 0;
    view.rerender(<CommandStudio />);
    await settle();
    expect(convState.hookServerProjectIds.length).toBeGreaterThan(0);
    for (const id of convState.hookServerProjectIds) {
      expect(id).toBe("project-b");
    }
    for (const panel of previewPanels()) {
      expect(panel).toHaveAttribute("data-project-id", "project-b");
    }
  });
});
