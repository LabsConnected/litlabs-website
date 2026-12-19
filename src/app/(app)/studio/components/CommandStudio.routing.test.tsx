import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, act, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";

// ── Mocks ────────────────────────────────────────────────────────────
// We mock the heavy dependencies so CommandStudio can mount in jsdom.

// Mutable URLSearchParams — router.replace/push apply the URL like a
// real browser navigation so the URL→state effect can re-fire on the
// next render. Tests drive back/forward/refresh by assigning
// currentSearchParams and re-rendering.
let currentSearchParams = new URLSearchParams("tool=chat");
const applyUrl = (url: string) => {
  const query = url.includes("?") ? url.slice(url.indexOf("?") + 1) : "";
  currentSearchParams = new URLSearchParams(query);
};
const mockReplace = vi.fn(applyUrl);
const mockPush = vi.fn(applyUrl);
// Next's useRouter returns a stable object — mirror that so effect
// dependencies behave like production.
const stableRouter = { replace: mockReplace, push: mockPush };

vi.mock("next/navigation", () => ({
  useSearchParams: () => currentSearchParams,
  useRouter: () => stableRouter,
  usePathname: () => "/studio",
}));

function setUrl(query: string) {
  currentSearchParams = new URLSearchParams(query);
}

function currentTool() {
  return currentSearchParams.get("tool");
}

function currentCreator() {
  return currentSearchParams.get("creator");
}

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

// The dock's Media tab renders MediaUtilityDock, which requires the
// MediaHubProvider from the app layout (not present in this test mount).
vi.mock("@/components/media/MediaUtilityDock", () => ({
  MediaUtilityDock: () => <div data-testid="media-utility-dock-mock" />,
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

// Mock ModelPicker — it uses useTheme.resolvedColors which the test mock doesn't provide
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

// Mutable so tests can simulate project-metadata/runtime refreshes:
// change the object, rerender, and the hook returns the new value —
// the same mechanism a real refreshCapabilities() produces.
const defaultCapabilities = () => ({
  repository: "disconnected",
  repositoryName: null,
  repositoryIndexed: false,
  terminalExecution: "unavailable",
  writeAccess: false,
  connectedProviders: ["gemini"],
  availableTools: [] as string[],
  connectionSummary: "AI connected",
  terminalStatus: "disconnected",
  terminalSessionId: null,
  terminalError: null,
  voiceTransportConnected: false,
  voiceMicrophoneOn: false,
  voiceHealth: { configured: false, tokenService: "unknown", available: false },
  projectId: null as string | null,
  projectName: null as string | null,
  activeBranch: null as string | null,
});
let mockCapabilities = defaultCapabilities();
let mockRuntime: { state: Record<string, unknown>; loading: boolean; error: null; refresh: () => Promise<void> } | undefined;

vi.mock("../hooks/useConnectionSummary", () => ({
  useConnectionSummary: () => ({
    capabilities: mockCapabilities,
    refresh: vi.fn(async () => undefined),
    loading: false,
    runtime: mockRuntime,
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

// Captures the options object CommandStudio passes to
// useCanonicalConversation on each render — used to assert serverProjectId
// resolution prefers the URL's explicit ?project= over the async
// capabilities.projectId (the fresh-conversation "stale revision" 409 race),
// and to drive onRouteToolAction the same way the real intent dispatch does.
let capturedConversationOptions: {
  serverProjectId?: string | null;
  onRouteToolAction?: (tool: "image" | "video" | "audio" | "music", command?: string) => void;
} | null = null;

// ACC-05 item 4: every value the mocked conversation controller's send
// is called with — used to prove the Static View Publish auto-send
// chain actually starts a run instead of only drafting.
const capturedSendValues: string[] = [];

// Greptile round on PR #1114 (thread 3): whether the mocked send
// accepts — flipped to false to simulate a busy conversation rejecting
// the auto-send while another run is in flight.
let mockSendAccepted = true;

vi.mock("../hooks/useCanonicalConversation", () => ({
  useCanonicalConversation: (options: { serverProjectId?: string | null }) => {
    capturedConversationOptions = options;
    return {
    messages: [],
    busy: false,
    send: vi.fn().mockImplementation(async (value: string) => {
      capturedSendValues.push(value);
      return { accepted: mockSendAccepted };
    }),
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
    selectedConversationId: null,
    conversations: [],
    loading: false,
    };
  },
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
    setPreviewPreparing: vi.fn(),
    startRun: vi.fn(),
    endRun: vi.fn(),
    addEvent: vi.fn(),
    setPhase: vi.fn(),
    setPendingApproval: vi.fn(),
    resolveApproval: vi.fn(),
    settleResumedRun: vi.fn(),
    setCheckpoint: vi.fn(),
    collapseEvent: vi.fn(),
    collapseLowLevel: vi.fn(),
    clearEvents: vi.fn(),
    setActiveTaskId: vi.fn(),
    setTaskConversationIndex: vi.fn(),
    taskConversationIndex: {},
    taskPhases: {},
    reset: vi.fn(),
  };
  const useExecutionStore = Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) => selector(state),
    { getState: () => state },
  );
  return { useExecutionStore, customerToolLabel: (id: string) => id, approvalForConversation: (approval: { conversationId?: string } | null, conversationId?: string | null) => (approval && approval.conversationId && approval.conversationId !== conversationId ? null : approval) };
});

vi.mock("../stores/useConversationStore", () => ({
  useConversationStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      conversations: [],
      selectedConversationId: null,
      selectConversation: vi.fn(),
    }),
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
// useState for the mount-only draft consumption modeled in the tool mocks.
import { useState } from "react";

// Mount counters + draft consumption model for the creator mocks below.
// The real creators read their sessionStorage draft in a mount-only effect,
// so these mocks read the draft during mount render and remove it — the
// same contract — and count mounts so remount behavior is assertable.
const toolMounts = vi.hoisted(() => ({ image: 0, video: 0 }));

function readCreatorDraft(key: string): string {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return "";
    const draft = JSON.parse(raw) as { prompt?: string };
    sessionStorage.removeItem(key);
    return draft.prompt ?? "";
  } catch {
    return "";
  }
}

function MockImageTool() {
  // Mount-only consumption, like the real creators: the draft is read
  // once into state at mount; rerenders keep the mounted prompt.
  const [prompt] = useState(() => {
    toolMounts.image += 1;
    return readCreatorDraft("litlabs:image:draft");
  });
  return <div data-testid="image-tool" data-prompt={prompt} />;
}

function MockVideoTool() {
  const [prompt] = useState(() => {
    toolMounts.video += 1;
    return readCreatorDraft("litlabs:video:draft");
  });
  return <div data-testid="video-tool" data-prompt={prompt} />;
}

vi.mock("../tools/ImageTool", () => ({ default: MockImageTool }));
vi.mock("../tools/VideoTool", () => ({ default: MockVideoTool }));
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

// Mock next/dynamic — resolve the loader (like the real ssr:false wrapper
// does once the chunk loads) and render the resolved component. Tool
// modules are vi.mock'd to lightweight divs, so this stays cheap while
// making mount/unmount/remount behavior observable in jsdom.
vi.mock("next/dynamic", async () => {
  const { useState, useEffect } = await import("react");
  return {
    default: (loader: () => Promise<{ default: React.ComponentType }>) => {
      const modPromise = loader();
      return function DynamicTool(props: Record<string, unknown>) {
        const [Mod, setMod] = useState<React.ComponentType | null>(null);
        useEffect(() => {
          let alive = true;
          modPromise.then((mod) => {
            if (alive) setMod(() => mod.default);
          });
          return () => {
            alive = false;
          };
        }, []);
        const Resolved = Mod;
        return Resolved ? <Resolved {...props} /> : null;
      };
    },
  };
});

// Shell components (Phase C2.1): LiTTAmbientHUD and ContextDrawer are
// intentionally NOT mocked here. The bugs this phase fixes were state
// ownership bugs inside those exact components (uncontrolled tab state,
// unmount-on-collapse, mic truthfulness) — mocking them away would hide
// regressions instead of catching them.
vi.mock("./shell/StudioOperatorBar", () => ({
  default: () => <div data-testid="studio-operator-bar" />,
}));

// jsdom polyfill
if (!Element.prototype.scrollTo) {
  Element.prototype.scrollTo = vi.fn();
}

import CommandStudio from "./CommandStudio";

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

describe("CommandStudio — mounted Work-surface routing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentSearchParams = new URLSearchParams("tool=chat");
    mockCapabilities = defaultCapabilities();
    mockRuntime = undefined;
    capturedConversationOptions = null;
    capturedSendValues.length = 0;
    mockSendAccepted = true;
    toolMounts.image = 0;
    toolMounts.video = 0;
    // The dock persists open/tab/height in sessionStorage (intentional
    // product behavior); clear it so each test starts from a closed dock.
    sessionStorage.clear();
    // No layout pin: the hybrid Board is the only Studio layout
    // (Larry, 2026-12-18). The suites kept in this file assert
    // shell-agnostic routing (server project resolution, creator
    // handoff, deploy auto-send, store-level guards) or destinations
    // outside the studio shell, and run against the Board shell
    // as-is. The classic-topology suites that used to pin the
    // Regular layout here were removed with the layout choice
    // itself — see the REMOVED notes below.
    window.innerHeight = 844;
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

  // REMOVED (Larry, 2026-12-18) — 5 top-level tests removed:
  // "initializes with code surface when ?tool=chat", "opens with
  // the LiTT panel expanded on the Chat tab (owner always-show
  // rule)", "routes to builder surface when ?tool=build via
  // studio:switch-tool event", "returns to conversation when chat
  // is routed after Build", and "chat → build routes to builder,
  // then build → chat returns to conversation". Each asserted the
  // Regular layout's workspace tabs / LiTT panel / Builder
  // work-surface in the studio destination — the Regular body,
  // which no longer renders now that the hybrid Board is the only
  // Studio layout. Removed with the layout choice itself.

  describe("serverProjectId resolution (fresh-conversation 409 race)", () => {
    // Regression coverage for the fresh-account "stale revision" 409 on
    // message #1: capabilities.projectId resolves via an async fetch that
    // can still be in flight — or can have resolved to the WRONG project
    // (resolveCurrentProject's most-recently-updated fallback) — when the
    // first message is sent. Attaching the new conversation to that wrong
    // project desyncs the flat (non-per-conversation) revision counter and
    // surfaces as a 409. The URL's explicit ?project= is synchronously
    // authoritative and must win whenever it is present.
    it("prefers the URL's explicit ?project= over capabilities.projectId", async () => {
      currentSearchParams = new URLSearchParams("tool=chat&project=url-project-123");
      mockCapabilities = { ...defaultCapabilities(), projectId: "capabilities-project-999" };
      await renderCommandStudio();
      expect(capturedConversationOptions?.serverProjectId).toBe("url-project-123");
    });

    it("prefers ?project= even while capabilities.projectId is still null (in-flight fetch)", async () => {
      currentSearchParams = new URLSearchParams("tool=chat&project=url-project-123");
      mockCapabilities = { ...defaultCapabilities(), projectId: null };
      await renderCommandStudio();
      expect(capturedConversationOptions?.serverProjectId).toBe("url-project-123");
    });

    it("falls back to capabilities.projectId when no ?project= is named in the URL", async () => {
      currentSearchParams = new URLSearchParams("tool=chat");
      mockCapabilities = { ...defaultCapabilities(), projectId: "capabilities-project-999" };
      await renderCommandStudio();
      expect(capturedConversationOptions?.serverProjectId).toBe("capabilities-project-999");
    });
  });

  describe("creator draft handoff (media intent → creator prompt)", () => {
    it("first video intent opens VideoTool with the intent prompt", async () => {
      await renderCommandStudio();
      act(() => {
        capturedConversationOptions?.onRouteToolAction?.("video", "short video of ocean waves");
      });
      await waitFor(() => {
        expect(screen.getByTestId("video-tool")).toBeTruthy();
      });
      expect(screen.getByTestId("video-tool")).toHaveAttribute("data-prompt", "short video of ocean waves");
      // The draft is consumed on mount, not left to ambush a later mount.
      expect(sessionStorage.getItem("litlabs:video:draft")).toBeNull();
      // Create write-back uses the canonical ?creator= deep-link (newer
      // HEAD contract); the echo guard prevents re-applying it as navigation.
      await waitFor(() => {
        expect(currentTool()).toBeNull();
        expect(currentCreator()).toBe("video");
      });
    });

    it("second video intent while VideoTool is already active updates to the new prompt", async () => {
      await renderCommandStudio();
      act(() => {
        capturedConversationOptions?.onRouteToolAction?.("video", "ocean waves at dawn");
      });
      await waitFor(() => {
        expect(screen.getByTestId("video-tool")).toHaveAttribute("data-prompt", "ocean waves at dawn");
      });
      expect(toolMounts.video).toBe(1);
      // Regression: the draft reader is mount-only, so the second intent
      // must remount the creator via the draft-epoch key — not silently
      // drop the new prompt while the tool stays open.
      act(() => {
        capturedConversationOptions?.onRouteToolAction?.("video", "a dragon flying over a city");
      });
      await waitFor(() => {
        expect(screen.getByTestId("video-tool")).toHaveAttribute("data-prompt", "a dragon flying over a city");
      });
      expect(toolMounts.video).toBe(2);
      expect(sessionStorage.getItem("litlabs:video:draft")).toBeNull();
    });

    it("image intent opens ImageTool with the prompt and a repeat updates it", async () => {
      await renderCommandStudio();
      act(() => {
        capturedConversationOptions?.onRouteToolAction?.("image", "a sunset");
      });
      await waitFor(() => {
        expect(screen.getByTestId("image-tool")).toHaveAttribute("data-prompt", "a sunset");
      });
      expect(toolMounts.image).toBe(1);
      act(() => {
        capturedConversationOptions?.onRouteToolAction?.("image", "a neon city skyline");
      });
      await waitFor(() => {
        expect(screen.getByTestId("image-tool")).toHaveAttribute("data-prompt", "a neon city skyline");
      });
      expect(toolMounts.image).toBe(2);
      expect(sessionStorage.getItem("litlabs:image:draft")).toBeNull();
    });

    it("promptless navigation does not remount or reset the active creator", async () => {
      await renderCommandStudio();
      act(() => {
        capturedConversationOptions?.onRouteToolAction?.("video", "ocean waves at dawn");
      });
      await waitFor(() => {
        expect(screen.getByTestId("video-tool")).toBeTruthy();
      });
      expect(toolMounts.video).toBe(1);
      // Promptless re-routes to the same creator (nav-style) — including a
      // whitespace-only command — must not bump the draft epoch: no draft
      // exists, so there is nothing new for the creator to consume.
      act(() => {
        capturedConversationOptions?.onRouteToolAction?.("video");
      });
      act(() => {
        capturedConversationOptions?.onRouteToolAction?.("video", "   ");
      });
      await waitFor(() => {
        expect(currentTool()).toBeNull();
        expect(currentCreator()).toBe("video");
      });
      expect(screen.getByTestId("video-tool")).toBeTruthy();
      expect(screen.getByTestId("video-tool")).toHaveAttribute("data-prompt", "ocean waves at dawn");
      expect(toolMounts.video).toBe(1);
    });
  });

  // REMOVED (Larry, 2026-12-18) — describe "Builder is a stable
  // canonical destination (?tool=build)" (21 tests): every test
  // asserted the Builder work-surface as hosted by the Regular
  // layout's workspace chrome (the Directive stage tabs, the
  // workSurface state in the classic body). The hybrid Board is now
  // the only Studio layout, so that hosting body no longer renders
  // in the studio destination. Removed with the layout choice itself.

  describe("tool-absent URL writes preserve the active surface", () => {
    // REMOVED (Larry, 2026-12-18) — "a param-only write does not
    // bounce the Code stage back to Preview": asserted the Regular
    // layout's Code stage tab staying active across a param-only URL
    // write in the studio destination. The stage tabs are part of
    // the Regular body, which no longer renders there. The test
    // below (a non-Studio destination) is unaffected and stays.

    it("a param-only write does not leave a non-Studio destination", async () => {
      setUrl("tool=agents");
      const view = await renderCommandStudio();
      const previewBtn = screen.getByTestId("workspace-tab-code");
      // Agents destination: no workspace stage is active.
      await waitFor(() => expect(previewBtn.className).not.toContain("glass-active"));
      act(() => {
        setUrl("agent=spark");
        view.rerender(<CommandStudio />);
      });
      // Before the fix this fell through the default mapping to
      // (studio, preview) — leaving the Agents destination entirely.
      expect(previewBtn.className).not.toContain("glass-active");
    });
  });

  // REMOVED (Larry, 2026-12-18) — describe "canonical workspace tabs"
  // (7 tests): asserted the Regular layout's workspace tab row (Plan /
  // Canvas & Design / Code / Preview / Media) and its URL convergence.
  // That tab row is part of the Regular body, which no longer renders
  // now that the hybrid Board is the only Studio layout. Removed with
  // the layout choice itself.

  describe("Ultra Vision shell topology (Phase C2)", () => {
    // REDUCED (Larry, 2026-12-18): 27 of this describe's 32 tests
    // asserted the Regular layout's shell topology — the LiTT rail /
    // panel and its collapse states, the unified bottom dock and its
    // tabs, the mobile sheet's Live tab, MissionCards in the Activity
    // dock — and were removed with the layout choice itself: the
    // hybrid Board is now the only Studio layout, so that topology
    // no longer renders. The 5 tests kept below are shell-agnostic
    // (single composer mount, no obsolete side-panel storage keys,
    // absence assertions) and pass unchanged under the Board.
    it("renders only one CommandComposer", async () => {
      await renderCommandStudio();
      // CommandComposer is inside the LiTT chat content
      // There should be at most one composer input
      const composers = screen.queryAllByTestId("model-picker-mock");
      // The model picker mock is used as a proxy — there should be at most 1
      expect(composers.length).toBeLessThanOrEqual(1);
    });

    it("unified dock replaces the desktop Context Drawer", async () => {
      await renderCommandStudio();
      // The old desktop Context Drawer is gone from the desktop topology;
      // Activity/Terminal/Inspector/Media live in the bottom dock;
      // Files lives in the Code box (rail consolidation, 2026-11-25).
      expect(screen.queryByTestId("context-drawer")).toBeNull();
    });

    it("mobile chat shows NO build status strip in the sheet chrome (chat-bar cleanup, 2026-11-20)", async () => {
      globalThis.__TEST_VIEWPORT_WIDTH__ = 500;
      await renderCommandStudio();
      // The chat sheet is open on entry, already on the Chat tab.

      // Larry's rule: the chat screen holds nothing extra — no "Idle
      // LiTT · ACT" strip under the project name, no card stack. Run
      // status lives in the Build status sheet (Jobs-side surface).
      expect(screen.queryByTestId("mobile-build-status")).toBeNull();
      expect(screen.queryByTestId("litt-mobile-build-status-slot")).toBeNull();
      expect(screen.queryByTestId("mission-card-mission")).toBeNull();
      expect(screen.queryByTestId("mission-card-actions")).toBeNull();
    });

    // ─── Phase C2.2: Activity → LiTT Live semantics ───────────────────────
    //
    // Activity is now an OPEN action that targets LiTT → Live.
    // It must NOT collapse/expand the whole LiTT assistant, and its
    // visible (pressed) state must truthfully reflect whether Live is
    // actually on screen — not merely whether the LiTT rail is expanded.

    it("Activity lives in the unified dock — no separate activity-toggle", async () => {
      await renderCommandStudio();
      // The old standalone Activity button is gone; Activity is a dock tab.
      expect(screen.queryByTestId("activity-toggle")).toBeNull();
    });

    // "exactly one LiTTLiveActivity instance is rendered" moved to
    // CommandStudio.preview-singleton.test.tsx (rail consolidation,
    // 2026-11-25): the feed's home is now the Code box's Run section,
    // and this harness's dynamic-chunk stub never renders the real
    // CodeWorkspace — the singleton suite's harness does.

    it("no obsolete side-panel localStorage keys are written on mount", async () => {
      localStorage.removeItem("littree:studio:side-panel");
      localStorage.removeItem("littree:studio:activity-rail-open");
      await renderCommandStudio();
      expect(localStorage.getItem("littree:studio:side-panel")).toBeNull();
      expect(localStorage.getItem("littree:studio:activity-rail-open")).toBeNull();
    });
  });

  describe("Static View Publish auto-send (ACC-05 item 4)", () => {
    it("a deploy request carrying autoSend SENDS the deploy prompt — a run starts, not a draft", async () => {
      await renderCommandStudio();
      // Exactly what StudioPreviewPanel's Publish button dispatches.
      window.dispatchEvent(
        new CustomEvent("studio:request-deploy", { detail: { target: "litt", autoSend: true } }),
      );
      await waitFor(() => {
        expect(capturedSendValues).toContain("Deploy this project to production");
      });
    });

    it("a busy-rejected autoSend falls back to drafting the deploy prompt in the composer", async () => {
      // Another run is busy: conversation.send refuses the auto-send
      // with { accepted: false }. The Publish click must not vanish —
      // the deploy request stays drafted in the composer (the same
      // fallback used when no sender is mounted) so the user can send
      // it when the current run finishes.
      mockSendAccepted = false;
      await renderCommandStudio();
      window.dispatchEvent(
        new CustomEvent("studio:request-deploy", { detail: { target: "litt", autoSend: true } }),
      );
      await waitFor(() => {
        expect(capturedSendValues).toContain("Deploy this project to production");
      });
      await waitFor(() => {
        const input = screen.getByTestId("studio-command-input") as HTMLTextAreaElement;
        expect(input.value).toBe("Deploy this project to production");
      });
    });

    it("a deploy request WITHOUT autoSend still only drafts (ActionPanel semantics unchanged)", async () => {
      await renderCommandStudio();
      window.dispatchEvent(
        new CustomEvent("studio:request-deploy", { detail: { target: "litt" } }),
      );
      // Give the event chain a beat to (not) send.
      await new Promise((r) => setTimeout(r, 50));
      expect(capturedSendValues).not.toContain("Deploy this project to production");
    });
  });
});


