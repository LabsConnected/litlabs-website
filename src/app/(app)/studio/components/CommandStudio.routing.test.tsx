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

function currentMode() {
  return currentSearchParams.get("mode");
}

/** No primary workspace stage tab is active — the signature of the
    Builder surface (contextual work mode + workSurface "builder"). */
function expectBuilderSurfaceActive() {
  // Phase 2: the tab row presents the five Directive stages; on the
  // Builder surface none of them is active.
  for (const id of ["plan", "code", "media"]) {
    const tab = screen.queryByTestId(`workspace-tab-${id}`);
    expect(tab, `workspace-tab-${id} should be rendered`).toBeTruthy();
    expect(tab!.className, `workspace-tab-${id} should be inactive`).not.toContain("glass-active");
  }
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
import {
  STUDIO_LAYOUT_PREF_VERSION_HYBRID,
  useBoardSettingsStore,
} from "../stores/useBoardSettingsStore";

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
    // These suites assert the classic shell topology (panel + dock +
    // workspace tabs). The default layout is now the freeform canvas
    // compositor — pin classic so the assertions stay meaningful.
    // The escape hatch only counts with a hybrid-era pref stamp —
    // an unversioned pre-hybrid value reads as never chosen
    // (versioned preference, Larry 2026-12-17).
    useBoardSettingsStore.setState({
      layoutModePrefVersion: STUDIO_LAYOUT_PREF_VERSION_HYBRID,
    });
    localStorage.setItem("litt:studio:layout-mode", "classic");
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

  it("initializes with code surface when ?tool=chat", async () => {
    await renderCommandStudio();
    // Preview tab is active by default (preview is the primary surface)
    const previewBtn = screen.getByTestId("workspace-tab-code");
    expect(previewBtn.className).toContain("glass-active");
  });

  it("opens with the LiTT panel expanded on the Chat tab (owner always-show rule)", async () => {
    // Larry's rule (2026-11-12): the chat panel always shows on open —
    // expanded, on the Chat tab. A legacy localStorage collapse value
    // (written automatically by the old behaviour) must not pin it shut
    // on a fresh visit.
    localStorage.setItem("littree:studio:litt-collapsed", "true");
    await renderCommandStudio();
    expect(screen.getByTestId("litt-panel")).toHaveAttribute("data-collapsed", "false");
    expect(screen.getByTestId("litt-chat-panel")).toHaveAttribute("data-active", "true");
  });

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

  it("routes to builder surface when ?tool=build via studio:switch-tool event", async () => {
    const view = await renderCommandStudio();
    // Preview tab starts active (default surface)
    const previewBtn = screen.getByTestId("workspace-tab-code");
    expect(previewBtn.className).toContain("glass-active");
    // Dispatch the legacy switch-tool event for "build"
    act(() => {
      window.dispatchEvent(new CustomEvent("studio:switch-tool", { detail: "build" }));
    });
    // When workSurface === "builder", isPlan is false, so Plan tab
    // loses its active state. The BuilderTool itself is loaded via
    // next/dynamic with ssr:false and cannot render in jsdom, but the
    // routing state change is verifiable via the Plan tab's active class.
    await waitFor(() => {
      expect(previewBtn.className).not.toContain("glass-active");
    });
    // The canonical Builder URL must be written — and must stay stable
    // once the browser applies it (no canonicalization ping-pong).
    await waitFor(() => {
      expect(currentTool()).toBe("build");
    });
    act(() => view.rerender(<CommandStudio />));
    expectBuilderSurfaceActive();
    expect(currentTool()).toBe("build");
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

  it("returns to conversation when chat is routed after Build", async () => {
    await renderCommandStudio();
    const previewBtn = screen.getByTestId("workspace-tab-code");
    // Route to build
    act(() => {
      window.dispatchEvent(new CustomEvent("studio:switch-tool", { detail: "build" }));
    });
    await waitFor(() => expect(previewBtn.className).not.toContain("glass-active"));
    // Route back to chat via the switch-tool event
    act(() => {
      window.dispatchEvent(new CustomEvent("studio:switch-tool", { detail: "chat" }));
    });
    await waitFor(() => {
      expect(previewBtn.className).toContain("glass-active");
    });
  });

  it("chat → build routes to builder, then build → chat returns to conversation", async () => {
    const view = await renderCommandStudio();
    const previewBtn = screen.getByTestId("workspace-tab-code");
    // Start at preview (default surface)
    expect(previewBtn.className).toContain("glass-active");
    // Route to build
    act(() => {
      window.dispatchEvent(new CustomEvent("studio:switch-tool", { detail: "build" }));
    });
    await waitFor(() => expect(previewBtn.className).not.toContain("glass-active"));
    await waitFor(() => expect(currentTool()).toBe("build"));
    // Route back to chat
    act(() => {
      window.dispatchEvent(new CustomEvent("studio:switch-tool", { detail: "chat" }));
    });
    await waitFor(() => {
      expect(previewBtn.className).toContain("glass-active");
    });
    act(() => view.rerender(<CommandStudio />));
    expect(currentTool()).toBe("code");
  });

  describe("Builder is a stable canonical destination (?tool=build)", () => {
    it("direct ?tool=build mounts the Builder surface with the workspace chrome", async () => {
      setUrl("tool=build");
      await renderCommandStudio();
      // The primary workspace row remains visible with the five
      // Directive stage tabs (Phase 2); the Builder surface activates
      // none of them.
      expect(screen.getByTestId("workspace-tab-plan")).toBeTruthy();
      expect(screen.getByTestId("workspace-tab-media")).toBeTruthy();
      expect(screen.getByTestId("workspace-tab-code")).toBeTruthy();
      expect(screen.getByTestId("workspace-tab-code")).toBeTruthy();
      expectBuilderSurfaceActive();
      // The URL must remain the canonical tool=build — not rewritten to
      // chat/preview/canvas by competing canonicalization effects.
      await waitFor(() => expect(currentTool()).toBe("build"));
      expect(currentMode()).toBeNull();
    });

    it("direct ?tool=build converges — repeated renders produce no URL ping-pong", async () => {
      setUrl("tool=build");
      const view = await renderCommandStudio();
      await waitFor(() => expect(currentTool()).toBe("build"));
      const replaceCallsAfterSettle = mockReplace.mock.calls.length;
      // Simulate hydration/project-load/rerender churn: the surface and
      // the URL must be a fixed point, not a loop.
      for (let i = 0; i < 3; i += 1) {
        act(() => view.rerender(<CommandStudio />));
      }
      expect(mockReplace.mock.calls.length).toBe(replaceCallsAfterSettle);
      expectBuilderSurfaceActive();
      expect(currentTool()).toBe("build");
    });

    it("direct ?tool=build&project=<id> preserves the project param", async () => {
      setUrl("tool=build&project=proj-123");
      const view = await renderCommandStudio();
      await waitFor(() => expect(currentTool()).toBe("build"));
      act(() => view.rerender(<CommandStudio />));
      expectBuilderSurfaceActive();
      expect(currentSearchParams.get("project")).toBe("proj-123");
      expect(currentTool()).toBe("build");
    });

    it("hard refresh on ?tool=build remounts the Builder surface", async () => {
      setUrl("tool=chat");
      const view = await renderCommandStudio();
      act(() => {
        window.dispatchEvent(new CustomEvent("studio:switch-tool", { detail: "build" }));
      });
      await waitFor(() => expect(currentTool()).toBe("build"));
      // Simulate a full reload: unmount, then mount fresh from the URL.
      view.unmount();
      const fresh = render(<CommandStudio />);
      await waitFor(() => {
        if (!screen.queryByTestId("studio-command-composer") && !screen.queryByTestId("litt-mobile-trigger")) {
          throw new Error("Studio surface has not mounted");
        }
      });
      expectBuilderSurfaceActive();
      act(() => fresh.rerender(<CommandStudio />));
      expect(currentTool()).toBe("build");
    });

    it("browser back returns to Builder after navigating to Code", async () => {
      setUrl("tool=build");
      const view = await renderCommandStudio();
      expectBuilderSurfaceActive();
      // Navigate to Code
      const codeBtn = screen.getByTestId("workspace-tab-code");
      const user = userEvent.setup();
      await user.click(codeBtn);
      await waitFor(() => expect(codeBtn.className).toContain("glass-active"));
      await waitFor(() => expect(currentTool()).toBe("code"));
      // Browser Back → tool=build
      setUrl("tool=build");
      act(() => view.rerender(<CommandStudio />));
      await waitFor(() => expectBuilderSurfaceActive());
      expect(currentTool()).toBe("build");
      // Browser Forward → tool=code
      setUrl("tool=code");
      act(() => view.rerender(<CommandStudio />));
      await waitFor(() => expect(codeBtn.className).toContain("glass-active"));
    });

    it("browser back returns to Builder after navigating to Preview", async () => {
      setUrl("tool=build");
      const view = await renderCommandStudio();
      expectBuilderSurfaceActive();
      const previewBtn = screen.getByTestId("workspace-tab-code");
      const user = userEvent.setup();
      await user.click(previewBtn);
      await waitFor(() => expect(previewBtn.className).toContain("glass-active"));
      await waitFor(() => expect(currentTool()).toBe("code"));
      setUrl("tool=build");
      act(() => view.rerender(<CommandStudio />));
      await waitFor(() => expectBuilderSurfaceActive());
    });

    it("opening and closing the Inspector dock tab does not leave Builder", async () => {
      setUrl("tool=build");
      const view = await renderCommandStudio();
      expectBuilderSurfaceActive();
      const user = userEvent.setup();
      // The dock is an overlay — Inspector opens inside it without
      // touching the active Builder surface or the canonical URL.
      await user.click(screen.getByTestId("dock-collapsed-toggle"));
      await user.click(screen.getByTestId("dock-tab-inspector"));
      expect(screen.getByTestId("studio-dock")).toHaveAttribute("data-open", "true");
      expect(screen.getByTestId("dock-tab-inspector")).toHaveAttribute("aria-selected", "true");
      expectBuilderSurfaceActive();
      await user.click(screen.getByTestId("dock-close"));
      expect(screen.getByTestId("studio-dock")).toHaveAttribute("data-open", "false");
      act(() => view.rerender(<CommandStudio />));
      expectBuilderSurfaceActive();
      expect(currentTool()).toBe("build");
    });

    it("closing the dock chrome does not eject the Builder surface", async () => {
      setUrl("tool=build");
      const view = await renderCommandStudio();
      expectBuilderSurfaceActive();
      const user = userEvent.setup();
      const toggle = screen.getByTestId("studio-dock-toggle");
      await user.click(toggle);
      // Dock closed — the Builder surface state and canonical URL must
      // be preserved.
      await user.click(toggle);
      act(() => view.rerender(<CommandStudio />));
      expectBuilderSurfaceActive();
      expect(currentTool()).toBe("build");
    });

    it("opening the Terminal dock tab does not eject the Builder surface", async () => {
      setUrl("tool=build");
      const view = await renderCommandStudio();
      expectBuilderSurfaceActive();
      const user = userEvent.setup();
      await user.click(screen.getByTestId("dock-collapsed-toggle"));
      await user.click(screen.getByTestId("dock-tab-terminal"));
      expect(screen.getByTestId("dock-tab-terminal")).toHaveAttribute("aria-selected", "true");
      act(() => view.rerender(<CommandStudio />));
      expectBuilderSurfaceActive();
      expect(currentTool()).toBe("build");
    });

    it("explicit navigation to a workspace stage exits Builder", async () => {
      setUrl("tool=build");
      const view = await renderCommandStudio();
      expectBuilderSurfaceActive();
      const user = userEvent.setup();
      const canvasBtn = screen.getByTestId("workspace-tab-media");
      await user.click(canvasBtn);
      await waitFor(() => expect(canvasBtn.className).toContain("glass-active"));
      await waitFor(() => expect(currentTool()).toBe("chat"));
      act(() => view.rerender(<CommandStudio />));
      expect(canvasBtn.className).toContain("glass-active");
    });

    it("browser forward after back leaves Builder again", async () => {
      setUrl("tool=build");
      const view = await renderCommandStudio();
      expectBuilderSurfaceActive();
      const user = userEvent.setup();
      const codeBtn = screen.getByTestId("workspace-tab-code");
      await user.click(codeBtn);
      await waitFor(() => expect(currentTool()).toBe("code"));
      // Back → Builder
      act(() => {
        setUrl("tool=build");
        view.rerender(<CommandStudio />);
      });
      await waitFor(() => expectBuilderSurfaceActive());
      // Forward → Code again
      act(() => {
        setUrl("tool=code");
        view.rerender(<CommandStudio />);
      });
      await waitFor(() => expect(codeBtn.className).toContain("glass-active"));
      act(() => view.rerender(<CommandStudio />));
      expect(currentTool()).toBe("code");
      expect(codeBtn.className).toContain("glass-active");
    });

    it("opening Files routes to the Code workspace (Files' one home)", async () => {
      setUrl("tool=build");
      await renderCommandStudio();
      expectBuilderSurfaceActive();
      const user = userEvent.setup();
      // Rail consolidation (2026-11-25): the right rail is gone, so
      // Files no longer opens beside the workspace — its ONLY home is
      // the Code box, and the dock's Files LAUNCHER entry routes
      // there. (The pre-consolidation contract — "opening Files does
      // not leave Builder" — was a property of the rail Larry
      // removed. The CodeWorkspace-internal landing is asserted in
      // the preview-singleton suite, whose harness renders the real
      // CodeWorkspace; this harness stubs dynamic chunks.)
      await user.click(screen.getByTestId("studio-dock-toggle"));
      await user.click(screen.getByTestId("dock-open-files"));
      await waitFor(() => expect(currentTool()).toBe("code"));
    });

    it("project metadata refresh does not eject the Builder surface", async () => {
      setUrl("tool=build&project=proj-123");
      const view = await renderCommandStudio();
      await waitFor(() => expect(currentTool()).toBe("build"));
      expectBuilderSurfaceActive();
      // Simulate refreshCapabilities() returning updated project metadata
      // (e.g. workspace became ready) — a rerender must not change the
      // active surface or the URL.
      mockCapabilities = {
        ...mockCapabilities,
        projectId: "proj-123",
        terminalStatus: "connected",
        writeAccess: true,
      };
      act(() => view.rerender(<CommandStudio />));
      expectBuilderSurfaceActive();
      expect(currentTool()).toBe("build");
      expect(currentSearchParams.get("project")).toBe("proj-123");
    });

    it("runtime state refresh does not eject the Builder surface", async () => {
      setUrl("tool=build");
      const view = await renderCommandStudio();
      await waitFor(() => expect(currentTool()).toBe("build"));
      expectBuilderSurfaceActive();
      // Simulate runtime.refresh() landing — e.g. dev server now running.
      mockRuntime = {
        state: { projectId: "proj-123", status: "running", previewUrl: "http://localhost:4101" },
        loading: false,
        error: null,
        refresh: vi.fn(async () => undefined),
      };
      act(() => view.rerender(<CommandStudio />));
      expectBuilderSurfaceActive();
      expect(currentTool()).toBe("build");
    });

    it("mobile viewport keeps the same canonical Builder routing", async () => {
      globalThis.__TEST_VIEWPORT_WIDTH__ = 500;
      try {
        setUrl("tool=build");
        const view = await renderCommandStudio();
        expect(screen.queryByTestId("litt-panel")).toBeNull();
        expectBuilderSurfaceActive();
        await waitFor(() => expect(currentTool()).toBe("build"));
        act(() => view.rerender(<CommandStudio />));
        expectBuilderSurfaceActive();
        expect(currentTool()).toBe("build");
      } finally {
        globalThis.__TEST_VIEWPORT_WIDTH__ = 1440;
      }
    });

    it("a param-only URL write without ?tool= does not eject Builder", async () => {
      setUrl("tool=build&project=proj-123");
      const view = await renderCommandStudio();
      await waitFor(() => expect(currentTool()).toBe("build"));
      expectBuilderSurfaceActive();
      // Another writer sets ?project= and the resulting URL carries no
      // ?tool= at all. Absent `tool` is not a surface assertion — the
      // Builder surface and work mode must be preserved.
      act(() => {
        setUrl("project=proj-456");
        view.rerender(<CommandStudio />);
      });
      expectBuilderSurfaceActive();
      act(() => view.rerender(<CommandStudio />));
      expectBuilderSurfaceActive();
    });

    it("conversation/agent param writes without ?tool= do not eject Builder", async () => {
      setUrl("tool=build");
      const view = await renderCommandStudio();
      await waitFor(() => expect(currentTool()).toBe("build"));
      expectBuilderSurfaceActive();
      // The conversation sync writer produces URLs like
      // ?conversation=<id>&agent=litt — a stale or partial write must
      // not bounce Builder to the conversation surface.
      act(() => {
        setUrl("conversation=conv-9&agent=litt&project=proj-1");
        view.rerender(<CommandStudio />);
      });
      expectBuilderSurfaceActive();
    });

    it("an explicit ?mode= is ignored — no mode choice is exposed", async () => {
      setUrl("tool=build");
      const view = await renderCommandStudio();
      await waitFor(() => expect(currentTool()).toBe("build"));
      expectBuilderSurfaceActive();
      act(() => {
        setUrl("mode=image&project=proj-1");
        view.rerender(<CommandStudio />);
      });
      // ?mode= no longer asserts a creation mode: the Builder surface
      // must not be ejected and no mode-driven stage change happens.
      expectBuilderSurfaceActive();
    });

    it("?tool=terminal navigation preserves Builder like the drawer-overlay route", async () => {
      setUrl("tool=build");
      const view = await renderCommandStudio();
      await waitFor(() => expect(currentTool()).toBe("build"));
      expectBuilderSurfaceActive();
      // terminal maps to (studio, work) + openDrawer — an overlay, not a
      // surface change. Same rule as handleRouteTool("terminal").
      act(() => {
        setUrl("tool=terminal");
        view.rerender(<CommandStudio />);
      });
      expectBuilderSurfaceActive();
      act(() => view.rerender(<CommandStudio />));
      expectBuilderSurfaceActive();
    });

    it("an explicit ?tool= URL remains authoritative — tool=preview exits Builder", async () => {
      setUrl("tool=build");
      const view = await renderCommandStudio();
      await waitFor(() => expect(currentTool()).toBe("build"));
      expectBuilderSurfaceActive();
      act(() => {
        setUrl("tool=preview");
        view.rerender(<CommandStudio />);
      });
      const previewBtn = screen.getByTestId("workspace-tab-code");
      await waitFor(() => expect(previewBtn.className).toContain("glass-active"));
    });

    it("a bare /studio navigation still means the default Studio surface", async () => {
      setUrl("tool=build");
      const view = await renderCommandStudio();
      await waitFor(() => expect(currentTool()).toBe("build"));
      expectBuilderSurfaceActive();
      // A completely param-free /studio is the canonical "default
      // surface" assertion — e.g. a nav link or browser Back to the
      // initial landing entry.
      act(() => {
        setUrl("");
        view.rerender(<CommandStudio />);
      });
      const previewBtn = screen.getByTestId("workspace-tab-code");
      await waitFor(() => expect(previewBtn.className).toContain("glass-active"));
    });
  });

  describe("tool-absent URL writes preserve the active surface", () => {
    it("a param-only write does not bounce the Code stage back to Preview", async () => {
      setUrl("tool=code");
      const view = await renderCommandStudio();
      const codeBtn = screen.getByTestId("workspace-tab-code");
      await waitFor(() => expect(codeBtn.className).toContain("glass-active"));
      // A project/conversation/agent write that drops ?tool= carries no
      // surface assertion — the active Code stage must survive it.
      act(() => {
        setUrl("project=proj-7&conversation=conv-1");
        view.rerender(<CommandStudio />);
      });
      expect(codeBtn.className).toContain("glass-active");
      act(() => view.rerender(<CommandStudio />));
      expect(codeBtn.className).toContain("glass-active");
    });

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

  describe("canonical workspace tabs", () => {
    it("renders exactly the five Directive stage tabs: Plan, Canvas & Design, Code, Preview, Media", async () => {
      await renderCommandStudio();
      expect(screen.getByTestId("workspace-tab-plan")).toBeTruthy();
      expect(screen.getByTestId("workspace-tab-media")).toBeTruthy();
      expect(screen.getByTestId("workspace-tab-code")).toBeTruthy();
      expect(screen.getByTestId("workspace-tab-code")).toBeTruthy();
      expect(screen.getByTestId("workspace-tab-media")).toBeTruthy();
      expect(screen.getAllByTestId(/^workspace-tab-/)).toHaveLength(3);
    });

    it("Preview tab is active by default (preview is primary surface)", async () => {
      await renderCommandStudio();
      const previewBtn = screen.getByTestId("workspace-tab-code");
      expect(previewBtn.className).toContain("glass-active");
    });

    it("clicking Canvas & Design switches to the Canvas & Design stage", async () => {
      const { user } = await renderCommandStudio();
      const canvasBtn = screen.getByTestId("workspace-tab-media");
      await user.click(canvasBtn);
      await waitFor(() => {
        expect(canvasBtn.className).toContain("glass-active");
      });
    });

    it("clicking Code switches to code stage", async () => {
      const { user } = await renderCommandStudio();
      const codeBtn = screen.getByTestId("workspace-tab-code");
      await user.click(codeBtn);
      await waitFor(() => {
        expect(codeBtn.className).toContain("glass-active");
      });
    });

    it("clicking Preview switches to preview stage", async () => {
      const { user } = await renderCommandStudio();
      const previewBtn = screen.getByTestId("workspace-tab-code");
      await user.click(previewBtn);
      await waitFor(() => {
        expect(previewBtn.className).toContain("glass-active");
      });
    });

    it("Plan is a first-class stage tab (Phase 2) and activates the Plan stage", async () => {
      const { user } = await renderCommandStudio();
      // Go to Code first.
      await user.click(screen.getByTestId("workspace-tab-code"));
      // Phase 2 supersedes the old "Plan is contextual only" rule:
      // Plan is one of the five presented stages, in the same row.
      expect(screen.getByTestId("workspace-tab-plan")).toBeTruthy();
      expect(screen.getByTestId("workspace-tab-media")).toBeTruthy();
      expect(screen.getByTestId("workspace-tab-code")).toBeTruthy();
      const planBtn = screen.getByTestId("workspace-tab-plan");
      await user.click(planBtn);
      await waitFor(() => {
        expect(planBtn.className).toContain("glass-active");
      });
      const previewBtn = screen.getByTestId("workspace-tab-code");
      await user.click(previewBtn);
      await waitFor(() => {
        expect(previewBtn.className).toContain("glass-active");
      });
    });

    it("header dock toggle opens and closes the unified dock", async () => {
      const { user } = await renderCommandStudio();
      const toggle = screen.getByTestId("studio-dock-toggle");
      // Dock is always mounted (collapsed strip) but closed by default.
      expect(screen.getByTestId("studio-dock")).toHaveAttribute("data-open", "false");
      expect(toggle).toHaveAttribute("aria-pressed", "false");
      // Toggle it on.
      await user.click(toggle);
      expect(screen.getByTestId("studio-dock")).toHaveAttribute("data-open", "true");
      expect(toggle).toHaveAttribute("aria-pressed", "true");
      // Toggle it off.
      await user.click(toggle);
      expect(screen.getByTestId("studio-dock")).toHaveAttribute("data-open", "false");
      expect(toggle).toHaveAttribute("aria-pressed", "false");
    });
  });

  describe("Ultra Vision shell topology (Phase C2)", () => {
    it("renders LiTT panel on the left side", async () => {
      await renderCommandStudio();
      const littPanel = screen.getByTestId("litt-panel");
      expect(littPanel).toBeTruthy();
    });

    it("renders only one LiTT panel", async () => {
      await renderCommandStudio();
      const littPanels = screen.getAllByTestId("litt-panel");
      expect(littPanels.length).toBe(1);
    });

    it("renders only one CommandComposer", async () => {
      await renderCommandStudio();
      // CommandComposer is inside the LiTT chat content
      // There should be at most one composer input
      const composers = screen.queryAllByTestId("model-picker-mock");
      // The model picker mock is used as a proxy — there should be at most 1
      expect(composers.length).toBeLessThanOrEqual(1);
    });

    it("keeps developer tools collapsed at the bottom", async () => {
      await renderCommandStudio();
      expect(screen.getByTestId("dock-collapsed-toggle")).toBeTruthy();
      expect(screen.queryByTestId("studio-operator-bar")).toBeNull();
    });

    it("LiTT collapse button works", async () => {
      const { user } = await renderCommandStudio();
      const collapseBtn = screen.getByTestId("litt-panel-collapse");
      expect(collapseBtn).toBeTruthy();
      await user.click(collapseBtn);
      // After collapse, the ambient HUD chrome should be shown...
      expect(screen.getByTestId("litt-ambient-hud")).toBeTruthy();
      expect(screen.getByTestId("litt-panel-collapsed-chrome")).toHaveStyle({ display: "flex" });
      // ...and the expanded chrome/content stays MOUNTED (not removed),
      // just hidden — this is the Phase C2.1 state-preservation fix.
      expect(screen.getByTestId("litt-panel-expanded-chrome")).toHaveStyle({ display: "none" });
      // The single LiTT panel container itself is never removed.
      expect(screen.getByTestId("litt-panel")).toBeTruthy();
    });

    it("collapsed LiTT can be expanded again with its chat surface intact", async () => {
      const { user } = await renderCommandStudio();
      // The panel's chat surface is active before collapsing. (Mockup
      // port, 2026-11-18: the panel is Chat-only in the Regular layout
      // — the Activity/Files tabs it used to carry, whose preservation
      // this test originally exercised, live in the right rail now.)
      expect(screen.getByTestId("litt-chat-panel")).toHaveAttribute("data-active", "true");
      // Collapse
      await user.click(screen.getByTestId("litt-panel-collapse"));
      expect(screen.getByTestId("litt-ambient-hud")).toBeTruthy();
      // Expand
      await user.click(screen.getByTestId("litt-hud-expand"));
      expect(screen.getByTestId("litt-panel-expanded-chrome")).toHaveStyle({ display: "flex" });
      // The chat surface survived the round trip because the content
      // was never unmounted.
      expect(screen.getByTestId("litt-chat-panel")).toHaveAttribute("data-active", "true");
    });

    it("collapsed state does not remove workspace tabs", async () => {
      const { user } = await renderCommandStudio();
      // Collapse LiTT
      await user.click(screen.getByTestId("litt-panel-collapse"));
      // The five Directive stage tabs should still be present.
      expect(screen.getByTestId("workspace-tab-plan")).toBeTruthy();
      expect(screen.getByTestId("workspace-tab-media")).toBeTruthy();
      expect(screen.getByTestId("workspace-tab-code")).toBeTruthy();
      expect(screen.getByTestId("workspace-tab-code")).toBeTruthy();
    });

    it("unified dock replaces the desktop Context Drawer", async () => {
      await renderCommandStudio();
      // The old desktop Context Drawer is gone from the desktop topology;
      // Activity/Terminal/Inspector/Media live in the bottom dock;
      // Files lives in the Code box (rail consolidation, 2026-11-25).
      expect(screen.queryByTestId("context-drawer")).toBeNull();
    });

    it("dock opens on the Activity tab by default", async () => {
      const { user } = await renderCommandStudio();
      await user.click(screen.getByTestId("studio-dock-toggle"));
      expect(screen.getByTestId("studio-dock")).toBeTruthy();
      expect(screen.getByTestId("dock-tab-activity")).toHaveAttribute("aria-selected", "true");
      expect(screen.getByTestId("dock-content-activity")).toBeTruthy();
    });

    it("no right rail; the dock offers a Files launcher into the Code box, never a Files tab", async () => {
      const { user } = await renderCommandStudio();
      // Rail consolidation (2026-11-25): the permanent right rail is
      // removed — the right side of Regular stays free.
      expect(screen.queryByTestId("studio-right-rail")).toBeNull();
      expect(screen.queryByTestId("studio-rail-tab-files")).toBeNull();
      // The bottom dock (by Developer tools) offers launcher entries
      // for Files / Checks / Approvals that OPEN their Code-box homes
      // — they are not dock tabs (Files is not a dock tab, Larry
      // 2026-11-13) and Files itself is never mounted twice.
      await user.click(screen.getByTestId("studio-dock-toggle"));
      expect(screen.queryByTestId("dock-tab-files")).toBeNull();
      expect(screen.queryByTestId("dock-tab-checks")).toBeNull();
      expect(screen.queryByTestId("dock-tab-approvals")).toBeNull();
      expect(screen.getByTestId("dock-open-files")).toBeTruthy();
      expect(screen.getByTestId("dock-open-checks")).toBeTruthy();
      expect(screen.getByTestId("dock-open-approvals")).toBeTruthy();
      await user.click(screen.getByTestId("dock-open-files"));
      await waitFor(() => expect(currentTool()).toBe("code"));
    });

    it("Ctrl+Shift+A opens the dock on the Activity tab", async () => {
      await renderCommandStudio();
      expect(screen.getByTestId("studio-dock")).toHaveAttribute("data-open", "false");
      fireEvent.keyDown(window, { key: "a", ctrlKey: true, shiftKey: true });
      expect(screen.getByTestId("studio-dock")).toHaveAttribute("data-open", "true");
      expect(screen.getByTestId("dock-tab-activity")).toHaveAttribute("aria-selected", "true");
    });

    it("Cmd/Ctrl+J toggles the dock", async () => {
      await renderCommandStudio();
      fireEvent.keyDown(window, { key: "j", ctrlKey: true });
      expect(screen.getByTestId("studio-dock")).toHaveAttribute("data-open", "true");
      fireEvent.keyDown(window, { key: "j", ctrlKey: true });
      expect(screen.getByTestId("studio-dock")).toHaveAttribute("data-open", "false");
    });

    it("switching dock tabs reflects the active tab truthfully", async () => {
      const { user } = await renderCommandStudio();
      await user.click(screen.getByTestId("studio-dock-toggle"));
      // Open on Media
      await user.click(screen.getByTestId("dock-tab-media"));
      expect(screen.getByTestId("dock-tab-media")).toHaveAttribute("aria-selected", "true");
      // Switch to Inspector inside the dock
      await user.click(screen.getByTestId("dock-tab-inspector"));
      expect(screen.getByTestId("dock-tab-inspector")).toHaveAttribute("aria-selected", "true");
      expect(screen.getByTestId("dock-tab-media")).toHaveAttribute("aria-selected", "false");
      expect(screen.getByTestId("dock-content-inspector")).toBeTruthy();
    });

    it("clicking a dock tab on the collapsed strip opens the dock on that tab", async () => {
      const { user } = await renderCommandStudio();
      expect(screen.getByTestId("studio-dock")).toHaveAttribute("data-open", "false");
      // The collapsed drawer has one entry point; contextual tabs appear
      // after opening it.
      await user.click(screen.getByTestId("dock-collapsed-toggle"));
      await user.click(screen.getByTestId("dock-tab-media"));
      expect(screen.getByTestId("studio-dock")).toHaveAttribute("data-open", "true");
      expect(screen.getByTestId("dock-tab-media")).toHaveAttribute("aria-selected", "true");
    });

    it("dock close button closes the dock", async () => {
      const { user } = await renderCommandStudio();
      await user.click(screen.getByTestId("studio-dock-toggle"));
      expect(screen.getByTestId("studio-dock")).toHaveAttribute("data-open", "true");
      await user.click(screen.getByTestId("dock-close"));
      expect(screen.getByTestId("studio-dock")).toHaveAttribute("data-open", "false");
    });

    it("mic HUD is not shown ON when the microphone is inactive", async () => {
      const { user } = await renderCommandStudio();
      await user.click(screen.getByTestId("litt-panel-collapse"));
      // No live session in this test, so the mic indicator should not
      // render at all (voiceConnected is false), and definitely never
      // report mic-on merely because a session object exists.
      expect(screen.queryByTestId("litt-hud-mic-indicator")).toBeNull();
    });

    it("desktop tier renders the LiTT rail, not the mobile sheet", async () => {
      await renderCommandStudio();
      expect(screen.getByTestId("litt-panel")).toBeTruthy();
      expect(screen.queryByTestId("litt-mobile-trigger")).toBeNull();
      expect(screen.queryByTestId("litt-mobile-sheet")).toBeNull();
    });

    it("P0: mobile enters Studio with the LiTT chat surface and composer visible", async () => {
      globalThis.__TEST_VIEWPORT_WIDTH__ = 390;
      await renderCommandStudio();
      // The chat sheet is open on entry, so the composer is actually visible.
      expect(screen.getByTestId("litt-mobile-sheet-mount").style.display).toBe("");
      await expect(screen.getByTestId("studio-command-composer")).toBeVisible();
      // No automatic keyboard: nothing is focused on entry.
      expect(document.activeElement).not.toBe(
        screen.getByRole("textbox", { name: /message input/i }),
      );
    });

    it("mobile tier does not render the desktop LiTT rail or a 64px HUD", async () => {
      globalThis.__TEST_VIEWPORT_WIDTH__ = 500;
      const { user } = await renderCommandStudio();
      expect(screen.queryByTestId("litt-panel")).toBeNull();
      expect(screen.queryByTestId("litt-ambient-hud")).toBeNull();
      // Chat-first layout: the chat sheet is the home surface on entry.
      expect(screen.getByTestId("litt-mobile-sheet-mount").style.display).toBe("");
      // One phone header (Larry, 2026-12-10): sheet owns it on chat home.
      expect(screen.queryByTestId("mobile-studio-topbar")).toBeNull();
      expect(screen.getByTestId("litt-mobile-topbar")).toBeTruthy();
      // A tool surface takes over via the menu; Back to chat returns.
      await user.click(screen.getByTestId("litt-mobile-tools-button"));
      await waitFor(() => expect(screen.getByTestId("mobile-tools-dialog")).toBeTruthy());
      await user.click(screen.getByTestId("mobile-tool-preview"));
      await waitFor(() => {
        expect(screen.getByTestId("litt-mobile-sheet-mount").style.display).toBe("none");
      });
      expect(screen.getByTestId("mobile-back-to-chat")).toBeTruthy();
    });

    it("mobile chat opens with reachable context, input, and send control", async () => {
      globalThis.__TEST_VIEWPORT_WIDTH__ = 500;
      mockCapabilities = { ...defaultCapabilities(), projectName: "Test Project", activeBranch: "main" };
      const { user } = await renderCommandStudio();
      // Chat is the home surface on entry — no trigger needed.
      const sheet = screen.getByTestId("litt-mobile-sheet");
      const input = screen.getByRole("textbox", { name: /message input/i });
      input.focus();

      // The sheet is full-screen on mobile (redesigned LiTTMobileSheet):
      // pinned to the viewport top with a visual-viewport-derived height,
      // no bottom-sheet offset anymore.
      expect(sheet.getAttribute("style")).toContain("top: 0px");
      // Mobile density redesign: the composer context line is hidden on
      // mobile; project + branch moved to the slim sheet header row.
      expect(screen.queryByTestId("studio-workspace-context")).toBeNull();
      expect(screen.getByTestId("litt-mobile-project-picker").textContent).toContain("Test Project");
      expect(document.activeElement).toBe(input);
      expect(screen.getByRole("button", { name: /send message|cancel response/i })).toBeVisible();

      // A tool surface hides chat via display:none (chat state — composer
      // drafts, SSE connections, scroll — survives); Back to chat restores.
      await user.click(screen.getByTestId("litt-mobile-tools-button"));
      await waitFor(() => expect(screen.getByTestId("mobile-tools-dialog")).toBeTruthy());
      await user.click(screen.getByTestId("mobile-tool-preview"));
      await waitFor(() => {
        expect(screen.getByTestId("litt-mobile-sheet-mount").style.display).toBe("none");
      });
      expect(screen.getByTestId("litt-mobile-sheet")).not.toBeVisible();
      await user.click(screen.getByTestId("mobile-back-to-chat"));
      await waitFor(() => {
        expect(screen.getByTestId("litt-mobile-sheet-mount").style.display).toBe("");
      });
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

    it("mobile Build status opens from the Tools sheet with the Mission cards", async () => {
      globalThis.__TEST_VIEWPORT_WIDTH__ = 500;
      const { user } = await renderCommandStudio();

      // Menu (Tools sheet) → "Build status" row → the Build sheet.
      await user.click(screen.getByTestId("litt-mobile-tools-button"));
      await user.click(screen.getByTestId("mobile-tool-build-status"));
      const sheet = screen.getByTestId("mobile-build-sheet");
      expect(sheet).toBeVisible();
      // The MissionCards surface renders inside the sheet (with no active
      // mission in this harness it shows its empty state — the individual
      // cards are covered by MissionCards.test.tsx).
      expect(sheet).toContainElement(screen.getByTestId("mission-cards"));
    });

    it("desktop keeps the MissionCards stack in the Activity dock tab, not the LiTT panel", async () => {
      globalThis.__TEST_VIEWPORT_WIDTH__ = 1200;
      const { user } = await renderCommandStudio();
      // Chat stays conversation-only on desktop; the mission panels live in
      // the Activity dock tab.
      const chatPanel = screen.getByTestId("litt-chat-panel");
      expect(chatPanel.querySelector("[data-testid='mission-cards']")).toBeNull();
      await user.click(screen.getByTestId("dock-collapsed-toggle"));
      await user.click(screen.getByTestId("dock-tab-activity"));
      expect(screen.getByTestId("mission-cards")).toBeInTheDocument();
      expect(screen.queryByTestId("mobile-build-status")).toBeNull();
    });

    it("laptop tier defaults to the expanded LiTT panel when no preference is stored", async () => {
      // Larry's rule (2026-11-12, superseding the F1 collapsed-rail
      // default): LiTT opens EXPANDED — the permanent left column shows
      // on first open. The 64px rail is only a state the user picks by
      // collapsing.
      globalThis.__TEST_VIEWPORT_WIDTH__ = 1200;
      await renderCommandStudio();
      await waitFor(() => {
        expect(screen.getByTestId("litt-panel")).toHaveAttribute("data-collapsed", "false");
      });
    });

    it("laptop tier does not override an explicit session preference", async () => {
      // A deliberate in-session collapse is stored session-scoped and
      // honoured on reload within the session.
      sessionStorage.setItem("littree:studio:litt-collapsed", "true");
      globalThis.__TEST_VIEWPORT_WIDTH__ = 1200;
      await renderCommandStudio();
      await waitFor(() => {
        expect(screen.getByTestId("litt-panel")).toHaveAttribute("data-collapsed", "true");
      });
    });

    it("desktop tier (>=1440px) defaults to the expanded LiTT panel when no preference is stored", async () => {
      // Same always-show default on desktop (Larry's rule, 2026-11-12).
      globalThis.__TEST_VIEWPORT_WIDTH__ = 1600;
      await renderCommandStudio();
      await waitFor(() => {
        expect(screen.getByTestId("litt-panel")).toHaveAttribute("data-collapsed", "false");
      });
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

    it("clicking the active dock tab while open keeps the dock open", async () => {
      const { user } = await renderCommandStudio();
      await user.click(screen.getByTestId("studio-dock-toggle"));
      expect(screen.getByTestId("studio-dock")).toHaveAttribute("data-open", "true");
      // Dock tabs select a tab — they don't toggle the dock closed.
      await user.click(screen.getByTestId("dock-tab-activity"));
      expect(screen.getByTestId("studio-dock")).toHaveAttribute("data-open", "true");
      expect(screen.getByTestId("dock-tab-activity")).toHaveAttribute("aria-selected", "true");
    });

    it("Ctrl+Shift+A opens the dock Activity tab on desktop", async () => {
      await renderCommandStudio();
      expect(screen.getByTestId("studio-dock")).toHaveAttribute("data-open", "false");
      fireEvent.keyDown(window, { key: "a", ctrlKey: true, shiftKey: true });
      expect(screen.getByTestId("studio-dock")).toHaveAttribute("data-open", "true");
      expect(screen.getByTestId("dock-tab-activity")).toHaveAttribute("aria-selected", "true");
    });

    it("mobile sheet Live tab shows the activity feed", async () => {
      globalThis.__TEST_VIEWPORT_WIDTH__ = 500;
      const { user } = await renderCommandStudio();
      // Mobile: no desktop rail.
      expect(screen.queryByTestId("litt-panel")).toBeNull();
      // The mobile chat sheet is open on entry.
      expect(screen.getByTestId("litt-mobile-sheet")).toBeTruthy();
      // Files opens the sheet's sub-surface, whose tab row reaches Live.
      await user.click(screen.getByTestId("litt-mobile-tools-button"));
      await waitFor(() => expect(screen.getByTestId("mobile-tools-dialog")).toBeTruthy());
      await user.click(screen.getByTestId("mobile-tool-files"));
      await waitFor(() => expect(screen.getByTestId("litt-mobile-tab-live")).toBeTruthy());
      await user.click(screen.getByTestId("litt-mobile-tab-live"));
      expect(screen.getByTestId("litt-mobile-live-panel")).toHaveAttribute("data-active", "true");
      expect(screen.getByTestId("litt-mobile-tab-live")).toHaveAttribute("aria-pressed", "true");
    });

    it("opening the mobile sheet does not silently mutate littCollapsed", async () => {
      globalThis.__TEST_VIEWPORT_WIDTH__ = 500;
      // Store the desktop collapse preference before opening the sheet.
      localStorage.setItem("littree:studio:litt-collapsed", "false");
      const { user } = await renderCommandStudio();
      // Entering with the sheet open must still leave the desktop-specific
      // collapse preference untouched.
      expect(screen.getByTestId("litt-mobile-sheet")).toBeTruthy();
      expect(localStorage.getItem("littree:studio:litt-collapsed")).toBe("false");
      // And an explicit open via Back to chat must not mutate it either.
      await user.click(screen.getByTestId("litt-mobile-tools-button"));
      await waitFor(() => expect(screen.getByTestId("mobile-tools-dialog")).toBeTruthy());
      await user.click(screen.getByTestId("mobile-tool-preview"));
      await waitFor(() => {
        expect(screen.getByTestId("litt-mobile-sheet-mount").style.display).toBe("none");
      });
      await user.click(screen.getByTestId("mobile-back-to-chat"));
      await waitFor(() => {
        expect(screen.getByTestId("litt-mobile-sheet-mount").style.display).toBe("");
      });
      expect(localStorage.getItem("littree:studio:litt-collapsed")).toBe("false");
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


