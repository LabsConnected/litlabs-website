"use client";

import { terminalHealthOf } from "@/lib/studio/terminal-health";
import { getVisibleMainNav } from "@/lib/navigation";
import { useCallback, useEffect, useMemo, useRef, useReducer, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import dynamic from "next/dynamic";
import { ChevronLeft, Menu, ChevronUp, Code2, Expand, Eye, FolderOpen, Globe, PanelRightClose, PanelRightOpen, Rocket, Terminal, Image as ImageIcon, LoaderCircle, MessageSquare, Minimize2, Music, RefreshCw, Trash2, Video, X } from "lucide-react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { useTheme } from "@/context/ThemeContext";
import { useProfile } from "@/context/ProfileContext";
import { useClerkAuth, useAppUser } from "@/hooks/useClerkAuth";
import { VoiceSessionProvider } from "../context/VoiceSessionContext";
import { LiTTRuntimeProvider } from "../context/LiTTRuntimeContext";
import { useStudioAgentStore, AGENT_META } from "../stores/useStudioAgentStore";
import { useStudioModelStore } from "../stores/useStudioModelStore";
import { useVoiceStore } from "@/features/voice/store/useVoiceStore";
import { useConnectionSummary } from "../hooks/useConnectionSummary";
import { notifyAssetsChanged, useAssetsRefreshTrigger } from "../hooks/useAssetsRefresh";
import type { StudioAsset } from "@/lib/assets/types";
import { mediaThumbnailSrc } from "@/lib/assets/thumbnail";
import { resolveSelectedModelHealth } from "../lib/model-health";
import { isSafeRefusalCode } from "../lib/safe-refusals";
import { useCanonicalConversation } from "../hooks/useCanonicalConversation";
import { downloadProjectExport } from "../lib/export-project";
import { isOptimisticConversationId } from "../lib/optimistic-conversation";
import { useMediaAttachToChat } from "../hooks/useMediaAttachToChat";
import { latestRunOutcome, latestRunActivity, latestRunSettledAt, projectLastRun, projectLastRunSettledAt, failureSupersededBySave } from "../lib/last-run-outcome";
import { approvalAwaitingDecision } from "../lib/approval-awaiting";
import { useConversationStore } from "../stores/useConversationStore";
import {
  mapStudioTaskToWorktab,
  dedupeVisibleTasks,
  displayWorktabTitle,
  isPlaceholderTaskTitle,
  resolveProjectDisplayName,
  resolveAdoptedTaskTitle,
  useWorktabSelections,
  type Worktab,
} from "../hooks/useServerWorktabs";
import { useWorktabBadges } from "../hooks/useWorktabBadges";
import { useLiTTRealtimeSession } from "../hooks/useLiTTRealtimeSession";
import type { LiTTLiveSessionContext } from "@/lib/litt/live/types";
import type { ArtifactAction } from "@/lib/canvas/types";
import { STUDIO_EVENT_OPEN_DOCK, STUDIO_EVENT_OPEN_FILE, STUDIO_EVENT_REQUEST_DEPLOY } from "@/lib/canvas/panel-actions";
import { INITIAL_RUNTIME_STATE, deriveExecutionHint, HOST_EXECUTION_UNAVAILABLE_MESSAGE } from "@/lib/projects/runtime-state";
import { HOST_EXECUTION_DISABLED_CODE } from "@/lib/host-execution-guard";
import { isHostExecDisabledResponse, isHostExecSettled, markHostExecSettled } from "@/lib/studio/host-exec-session";
import { noteHostExecAttempt } from "@/lib/studio/host-exec-notice";
import { createManagedStudioProject, takeSubmissionKey, type CreateSubmission } from "@/lib/projects/create-project-request";
import { useLiTTRuntime } from "@/hooks/useLiTTRuntime";
import {
  isOnboardingComplete,
  markFirstRunPromptConsumed,
  resolveActiveProjectIdForUrl,
  resolveStudioProjectId,
  shouldClearPendingProjectNavigation,
  takeFirstRunPrompt,
} from "../lib/first-run-handoff";
import { conversationBuildProjectId } from "../lib/conversation-project-attach";
import { recordLastOpenedProject } from "@/lib/projects/project-state";

import CommandStudioHeader from "./CommandStudioHeader";
import CommandStudioNav from "./CommandStudioNav";
import StudioDock, { type StudioDockTab } from "./StudioDock";
import StudioHealthPanel from "./StudioHealthPanel";
import StudioBrowserSideDock, {
  clampBrowserDockWidth,
  BROWSER_DOCK_DEFAULT_WIDTH,
  type BrowserDockSide,
} from "./StudioBrowserSideDock";
import { ApprovalCard } from "./ApprovalCard";
import MissionCards from "./MissionCards";
import PersistentMusicPlayer from "./PersistentMusicPlayer";
import MobileStudioTopBar from "./MobileStudioTopBar";
import StudioProjectPicker from "./StudioProjectPicker";
import CommandComposer, { type ComposerContextLine } from "./CommandComposer";
import UnifiedSelectorPopover, { type SelectorAnchorRect } from "./UnifiedSelector";
import LiTEmptyState from "./LiTEmptyState";
import StudioTranscript from "./StudioTranscript";
import StudioWelcome from "./StudioWelcome";
import RunChangesPanel from "./RunChangesPanel";
import StudioBrowserStatusChip from "./StudioBrowserStatusChip";
import { ChatBrowserLiveView } from "./ChatBrowserLiveView";
import LiTTLiveActivity from "./LiTTLiveActivity";
import LiTTPanel from "./LiTTPanel";
import type { LiTTTab } from "./LiTTPanel";
import ProjectDecisionPrompt from "./ProjectDecisionPrompt";
import WorktabBar from "./WorktabBar";
import LiTTMobileSheet from "./litt/LiTTMobileSheet";
import MobileToolsSheet from "./litt/MobileToolsSheet";
import MobileBottomSheet from "./sheets/MobileBottomSheet";
import MobileDiagOverlay from "./MobileDiagOverlay";
import { mobileDiag, isMobileDiagEnabled } from "../lib/mobileDiagnostics";
import ContextDrawer, { type ContextDrawerTab } from "./context/ContextDrawer";
import AssetsPanel from "./context/AssetsPanel";
import { StudioContextProvider, isStudioSelectionPayload, type StudioSelectionPayload, type StudioSelectionValue } from "../context/StudioContext";
import { ElementEditsContext } from "../context/ElementEditsContext";
import { useElementEdits } from "../hooks/useElementEdits";
import { deriveCreator, deriveWorkspaceStage } from "../context/derive-studio-context";
import { StudioCreatorHost } from "./creators/StudioCreatorHost";
import { useViewportTier } from "../hooks/useViewportTier";
import { useStudioTasks } from "../hooks/useStudioTasks";
import { useProjectIsolation } from "../hooks/useProjectIsolation";
import type { StudioTask } from "@/lib/studio/task-types";
import { useResizableWidth } from "../hooks/useResizableWidth";
import { approvalForConversation, useExecutionStore, type MutationSummary } from "../stores/useExecutionStore";
import { submitApprovalAndPoll, watchApprovalResolution, type ApprovalRunResult } from "../lib/approval-polling";
import { createApprovalOutcomeGuard } from "../lib/approval-outcome-guard";
import { StudioActivityPanel, StudioInspector, type StudioInspectorData } from "./StudioWorkspaceFrame";
import StudioEntrySkeleton, { StudioEntryClassicSkeleton } from "./StudioEntrySkeleton";
import StudioBoard from "./board/StudioBoard";
import BoardBrowserPanel from "./board/BoardBrowserPanel";
import BoardPanelBindings from "./board/BoardPanelBindings";
import BoardChatPanel from "./board/BoardChatPanel";
import ChatJobsView from "./ChatJobsView";
import { useBoardProjectType } from "./board/useBoardProjectType";
import { BOARD_NO_PROJECT_ID, boardScopeKey, type BoardPanelId } from "./board/board-types";
import { useBoardLayoutStore } from "../stores/useBoardLayoutStore";
import { useStudioLayoutMode } from "../stores/useStudioLayoutMode";
import { popupsAllowed, usePopupAreaStore } from "../stores/usePopupAreaStore";
import { PopupAreaChrome, PopupAreaEdgeTab, PopupAreaRestoreTab } from "./PopupAreaControls";
import BrowserPeekCard from "./BrowserPeekCard";
import WorkPeekCard from "./WorkPeekCard";
import { setWebBrowsingEnabled } from "../lib/web-browsing-preference";
import LivePreviewWindow from "./LivePreviewWindow";
import ContextInspector from "./shell/ContextInspector";
import ResizeHandle from "./shell/ResizeHandle";
import StudioDeploySurface from "./shell/StudioDeploySurface";
import StudioOperatorBar from "./shell/StudioOperatorBar";
import ElementInspectorPanel from "./shell/ElementInspectorPanel";
import ImageStudio from "./shell/ImageStudio";
import { canonicalSurfaceToPersist, directiveStageToSurface, modeToStageSurface, resolveStageSurface, surfaceToDirectiveStage, type StudioStageSurface } from "./shell/stage-surfaces";
import { initialWorkspaceMode, workspaceReducer } from "./workspace-controller";
import { boardPanelToStation, boardPanelToToolParam, centerStation, resolveInitialStation, stationToToolParam, toolParamToCanvasDesignMode, toolParamToStation } from "./shell/station-url";
import { useCanvasBuilderStore } from "./canvas/builder/store";
import type { PreviewSelection } from "./StudioPreviewPanel";
import StudioProjectFiles from "./StudioProjectFiles";
import ProjectNameDialog from "./ProjectNameDialog";
import { MediaUtilityDock } from "@/components/media/MediaUtilityDock";
import {
  DIRECTIVE_STAGES,
  DIRECTIVE_STAGE_LABELS,
  directiveStageToMode,
  mapLegacyToolToDestination,
  mapMediaIntentToDestination,
  destinationToLegacyTool,
  modeToDirectiveStage,
  resolveCreatorDestination,
  workspaceStageToMode,
  type CanvasDesignMode,
  type DirectiveStage,
  type StudioDestination,
  type StudioMode,
  type CreateMode,
  type MoreMode,
  type MissionMode,
  type InspectorTab,
  type WorkspaceStage,
  type StudioTool,
} from "../lib/studio-destinations";
import {
  FIRST_INSPECTION_PROMPT,
  deriveFirstMissionLaunchpadState,
  type FirstMissionActionId,
  type FirstMissionLaunchpadState,
} from "../lib/first-mission-launchpad";
import { describeSourceRows } from "../lib/source-rows";

/* ── Legacy tool components (loaded through adapters) ──────────── */
// ChatTool is NOT mounted here — the conversation controller
// (useStudioConversation) + StudioTranscript + CommandComposer replace it.
const CanvasPanel = dynamic(() => import("./canvas/CanvasPanel").then((m) => m.CanvasPanel), { ssr: false });
const VisualCanvasBuilder = dynamic(() => import("./canvas/builder/VisualCanvasBuilder").then((m) => m.VisualCanvasBuilder), { ssr: false });
const CodeWorkspace = dynamic(() => import("./code/CodeWorkspace").then((m) => m.CodeWorkspace), { ssr: false });
const StudioPlanSurface = dynamic(() => import("./StudioPlanSurface"), { ssr: false });
const ImageTool = dynamic(() => import("../tools/ImageTool"), { ssr: false });
const VideoTool = dynamic(() => import("../tools/VideoTool"), { ssr: false });
const AudioTool = dynamic(() => import("../tools/AudioTool"), { ssr: false });
const MusicTool = dynamic(() => import("../tools/MusicTool"), { ssr: false });
const GameCreatorEmptyState = dynamic(() => import("../tools/GameCreatorEmptyState"), { ssr: false });
const BuilderTool = dynamic(() => import("../tools/BuilderTool"), { ssr: false });
const StudioPreviewPanel = dynamic(() => import("./StudioPreviewPanel"), { ssr: false });
const CanvasTool = dynamic(() => import("../tools/CanvasTool"), { ssr: false });
// DesignCanvas is intentionally NOT imported anymore (Phase 2): the
// legacy floating Design tool surface is retired INTO the unified
// Canvas & Design stage — ?tool=design lands there with Design mode
// preselected (see toolParamToCanvasDesignMode). The component file
// stays in the tree for Phase 3's formal retirement; no surface
// routes to it.
const AgentTool = dynamic(() => import("../tools/AgentTool"), { ssr: false });
const GalleryTool = dynamic(() => import("../tools/GalleryTool"), { ssr: false });
const StudioTerminalDrawer = dynamic(() => import("./StudioTerminalDrawer"), { ssr: false });
const StudioBrowserJobsPanel = dynamic(() => import("./StudioBrowserJobsPanel"), { ssr: false });
const BuilderPropertiesPanel = dynamic(() => import("./canvas/builder/PropertiesPanel").then((m) => m.PropertiesPanel), { ssr: false });
const MissionForge = dynamic(() => import("../tools/MissionForge"), { ssr: false });
const CLIBridgeTool = dynamic(() => import("../tools/CLIBridgeTool"), { ssr: false });
const SpaceTool = dynamic(() => import("../tools/SpaceTool"), { ssr: false });
const PluginsTool = dynamic(() => import("../tools/PluginsTool"), { ssr: false });
const LeadsTool = dynamic(() => import("../tools/LeadsTool"), { ssr: false });
const CameraTool = dynamic(() => import("../tools/CameraTool"), { ssr: false });
const ScreenTool = dynamic(() => import("../tools/ScreenTool"), { ssr: false });
const LiveVoiceOverlay = dynamic(() => import("./LiveVoiceOverlay"), { ssr: false });

type DockPosition = "bottom-right" | "bottom-left" | "top-right" | "top-left" | "full";

/** Desktop shell: dock-tab actions map onto stage surfaces (or the
    inspector). In mobile/classic they still drive the real bottom dock.
    The "files" key is a legacy drawer intent (deep links), NOT a dock
    tab — the dock's Files tab is retired; it maps to the files stage
    surface here and to the LiTT panel's Files tab for open actions. */
const DOCK_TAB_TO_SURFACE: Partial<Record<StudioDockTab | "files", StudioStageSurface>> = {
  activity: "activity",
  files: "files",
  terminal: "terminal",
  media: "images",
};

// Which surface renders inside Studio/Work. Canonical identity lives in
// studio-destinations.ts: (studio, work, builder) ⟷ ?tool=build.
type WorkSurface = import("../lib/studio-destinations").WorkSurface;

// Map legacy tool ids to their components. "chat" is NOT here — the
// conversation is handled by useStudioConversation + StudioTranscript.
const TOOL_COMPONENTS: Partial<Record<StudioTool, React.ComponentType<Record<string, unknown>>>> = {
  canvas: CanvasTool,
  // "design" has no tool component anymore — it renders the unified
  // Canvas & Design stage (Phase 2), never the retired DesignCanvas.
  image: ImageTool,
  video: VideoTool,
  audio: AudioTool,
  music: MusicTool,
  // "game" has no creator implementation — it renders the honest empty
  // state (never another creator) until a real game tool exists.
  game: GameCreatorEmptyState,
  build: BuilderTool,
  agents: AgentTool,
  // GalleryTool declares its real (all-optional) props — the project
  // context seam — which are not assignable to this map's loose
  // Record<string, unknown> component type under strictFunctionTypes;
  // the map only ever passes it the documented props.
  assets: GalleryTool as React.ComponentType<Record<string, unknown>>,
  plugins: PluginsTool,
  leads: LeadsTool,
  camera: CameraTool,
  screen: ScreenTool,
  workflows: MissionForge,
  space: SpaceTool,
  clibridge: CLIBridgeTool,
};

function AgentVoiceSync() {
  const activeAgentId = useStudioAgentStore((s) => s.activeAgentId);
  const setVoiceAgent = useVoiceStore((s) => s.setActiveAgent);
  useEffect(() => {
    // Legacy agent names (nova/forge/echo) map to LiTT for voice purposes.
    const voiceAgent = ["litt", "spark", "researcher", "writer", "marketer", "coder", "analyst"].includes(activeAgentId)
      ? (activeAgentId as import("@/features/voice/types").VoiceAgentId)
      : "litt";
    setVoiceAgent(voiceAgent);
  }, [activeAgentId, setVoiceAgent]);
  return null;
}

/**
 * CommandStudio — Phase 1.1 functional stabilization.
 *
 * One compact header, five navigation destinations, one dominant LiTT
 * workspace, one persistent composer, one optional inspector, one
 * optional Activity/Terminal drawer. The conversation controller
 * (useStudioConversation) is the single source of truth — no invisible
 * ChatTool, no duplicate composer, no custom-event bridge.
 */
// CommandStudioNav's collapsed rail width (slice-1 wiring, 2026-12-27).
// Kept in sync with --studio-nav-w in globals.css; used only to keep
// the window.innerWidth-based chat/board width caps correct against
// the rail's now-permanent footprint.
const RAIL_W = 64;

// The Board's 7 real tools (approved-redesign piece 6, 2026-12-27) —
// exactly Preview, Images, Files, Code, Browser, Terminal, Deploy.
// Checks has no 8th slot here; it rides inside the Deploy tab's own
// panel content instead (BoardPanelBindings.tsx).
const BOARD_TOOLS = [
  ["preview", Eye, "Preview"],
  ["media", ImageIcon, "Images"],
  ["files", FolderOpen, "Files"],
  ["code", Code2, "Code"],
  ["browser", Globe, "Browser"],
  ["terminal", Terminal, "Terminal"],
  ["deploy", Rocket, "Deploy"],
] as const;

export default function CommandStudio() {
  return (
    <LiTTRuntimeProvider>
      <VoiceSessionProvider>
        <CommandStudioContent />
      </VoiceSessionProvider>
    </LiTTRuntimeProvider>
  );
}

function CommandStudioContent() {
  const { theme } = useTheme();
  const { userId, getToken } = useClerkAuth();
  const { user: appUser } = useAppUser();
  const { profile } = useProfile();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const activeProjectId = resolveStudioProjectId(searchParams.get("project"));
  const {
    capabilities,
    refresh: refreshCapabilities,
    loading: capabilitiesLoading,
    runtime,
  } = useConnectionSummary();
  const runtimeState = runtime?.state ?? INITIAL_RUNTIME_STATE;
  // The server's execution-gate verdict for one project (walk2 D5b,
  // 2026-12-19): the project-runtime route reports the
  // HOST_EXECUTION_DISABLED error for a repo-backed project on the
  // hosted service even when its stored workspace status reads
  // "ready" — the same verdict the header chip renders. Panels that
  // describe the workspace (Files) consume it through this helper so
  // every surface agrees; a project the runtime state does not
  // describe gets no gate.
  const executionGateFor = (projectId: string | null): "host-execution-unavailable" | null =>
    projectId !== null &&
    runtimeState.projectId === projectId &&
    runtimeState.error?.code === HOST_EXECUTION_DISABLED_CODE
      ? "host-execution-unavailable"
      : null;
  // Socket status-feed freshness for the pre-send hint. useLiTTRuntime is a
  // refCounted singleton socket (LiTTLiveActivity already holds one), so this
  // opens no new connection.
  const { freshness: runtimeFeedFreshness } = useLiTTRuntime();
  const executionHint = useMemo(
    () => deriveExecutionHint(runtimeFeedFreshness, runtimeState),
    [runtimeFeedFreshness, runtimeState],
  );
  // Post-build attach (rerun #4 defect #1): once the selected
  // conversation carries build evidence, its bound project becomes
  // the URL-pin fallback below — the run's own project, surfaced by
  // the state→URL effect exactly like a resolved project. Null until
  // a build lands, so plain chat never attaches the minted project.
  const conversationAttachProjectId = useConversationStore((s) =>
    conversationBuildProjectId(s, {
      urlProjectId: activeProjectId,
      resolvedProjectId: capabilities.projectId,
    }),
  );
  const selectedModel = useStudioModelStore((s) => s.selectedModel);
  const setModelScope = useStudioModelStore((s) => s.setScope);
  const setAgentScope = useStudioAgentStore((s) => s.setScope);
  const selectModel = useStudioModelStore((s) => s.selectModel);
  const providerHealth = useStudioModelStore((s) => s.providerHealth);
  const executionMode = useStudioAgentStore((s) => s.executionMode);
  const setExecutionMode = useStudioAgentStore((s) => s.setExecutionMode);
  const activeAgentId = useStudioAgentStore((s) => s.activeAgentId);
  const setActiveAgent = useStudioAgentStore((s) => s.setActiveAgent);
  // Truthful health for the selected model — LiTT-routed models resolve to
  // the whole-chain "Auto" roll-up (incl. the local Ollama tail), explicit
  // provider picks to that provider's own health.
  const modelHealth = resolveSelectedModelHealth(selectedModel, providerHealth);
  const modelLabel = selectedModel.label;
  useEffect(() => { const scopeProjectId = activeProjectId ?? capabilities.projectId; setModelScope?.(userId, scopeProjectId); setAgentScope?.(userId, scopeProjectId); }, [userId, activeProjectId, capabilities.projectId, setModelScope, setAgentScope]);
  // Resolve initial destination from legacy ?tool= query.
  // There is no user-facing mode choice: the router always behaves as
  // auto, so ?mode= (if present) is ignored.
  // An explicit ?creator= deep-link (e.g. /studio?creator=image from the
  // Create hub) is authoritative and wins over ?tool=.
  const initial = useMemo(() => {
    const creatorDest = resolveCreatorDestination(searchParams.get("creator"));
    if (creatorDest) return creatorDest;
    const fromUrl = searchParams.get("tool");
    if (fromUrl === "pipeline") {
      return mapLegacyToolToDestination("workflows");
    }
    return mapLegacyToolToDestination(fromUrl, searchParams.get("mission") ?? undefined);
  }, [searchParams]);

  const [destination, setDestination] = useState<StudioDestination>(initial.destination);
  // `initial.mode` is only meaningful for the destination it was resolved
  // for — e.g. a default `tool=chat` mount resolves to (studio, "preview").
  // Casting that same "preview" value into CreateMode/MoreMode/MissionMode
  // for destinations the URL never asked for produces bogus modes (e.g.
  // moreMode = "preview", which isn't a real MoreMode and has no
  // TOOL_COMPONENTS entry). That silently broke the mobile bottom nav's
  // "More" button on any mount that didn't already land on ?tool=plugins:
  // tapping it selected destination "more" but activeLegacyTool resolved
  // to the stale, invalid mode, so the workspace fell back to
  // StudioUnavailableSurface instead of PluginsTool. Only adopt
  // `initial.mode` when the initial destination actually matches.
  const [studioMode, setStudioMode] = useState<StudioMode>(
    initial.destination === "studio" ? (initial.mode as StudioMode) ?? "preview" : "preview",
  );
  // ── Welcome-state routing (Larry's standing rule) ──────────────────
  // The center "Welcome to LiTT" onboarding shows ONLY for a brand-new
  // untouched project. The first successful build/edit permanently
  // transitions the center into the active workspace: when the project was
  // touched (starter-scaffolding manifest consumed by the first write, or a
  // second git commit landed) but the entry file still carries the
  // welcome-screen marker (e.g. a trivial additive edit to the starter,
  // not a real build), default the center to the Code surface — the active
  // workspace showing the user's actual files — instead of the Preview
  // surface rendering the starter welcome page as if it were onboarding.
  // Runs once per project on initial load; never overrides a manual surface
  // choice (a switch back to Preview after the reroute is respected), and
  // fails soft (keeps preview) if the check errors.
  const projectIdForWelcomeRouting = capabilities.projectId;
  const studioModeForWelcomeRouting = studioMode;
  const welcomeRoutingDoneRef = useRef<string | null>(null);
  useEffect(() => {
    if (destination !== "studio") return;
    if (!projectIdForWelcomeRouting) return;
    // Never override an explicit surface choice — only reroute from the
    // default preview surface, and only once per project.
    if (studioModeForWelcomeRouting !== "preview") return;
    if (welcomeRoutingDoneRef.current === projectIdForWelcomeRouting) return;
    welcomeRoutingDoneRef.current = projectIdForWelcomeRouting;
    let cancelled = false;
    (async () => {
      try {
        const token = await getToken?.();
        const res = await fetch(
          `/api/studio-projects/${encodeURIComponent(projectIdForWelcomeRouting)}/workspace-state`,
          {
            cache: "no-store",
            credentials: "include",
            headers: token ? { Authorization: `Bearer ${token}` } : {},
            signal: AbortSignal.timeout(8000),
          },
        );
        if (!res.ok || cancelled) return;
        const state = (await res.json().catch(() => null)) as {
          scaffolded?: boolean;
          touched?: boolean;
          starterContent?: boolean;
        } | null;
        // Touched by either signal: the robust git/file check, or the
        // scaffold-manifest check. Both mean "first build/edit landed".
        const wasTouched = state?.touched === true || state?.scaffolded === false;
        if (state && wasTouched && state.starterContent === true && !cancelled) {
          setStudioMode("code");
        }
      } catch {
        // Fail-soft: keep the default preview surface.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [destination, projectIdForWelcomeRouting, studioModeForWelcomeRouting, getToken]);
  const [createMode, setCreateMode] = useState<CreateMode>(
    initial.destination === "create" ? (initial.mode as CreateMode) ?? "image" : "image",
  );
  // Bumped only when a prompt-carrying image/video draft is written for an
  // intent. Creators consume drafts in a mount-only effect (VideoTool /
  // ImageTool), so a repeat intent while the creator is already mounted
  // needs a remount (via the WorkspaceComponent key) to read the new draft.
  // Promptless navigation never touches it — no gratuitous remounts.
  const [creatorDraftEpoch, setCreatorDraftEpoch] = useState(0);
  const [moreMode, setMoreMode] = useState<MoreMode>(
    initial.destination === "more" ? (initial.mode as MoreMode) ?? "plugins" : "plugins",
  );
  const [, setMissionMode] = useState<MissionMode>(
    initial.destination === "missions" ? (initial.mode as MissionMode) ?? "overview" : "overview",
  );
  const [, setPendingCommand] = useState<string>(initial.command ?? "");
  const [composerValue, setComposerValue] = useState("");
  /**
   * P1-1: prompt prefilled into the Image Studio when the chat image
   * intent fires ("generate an image of X" → the real ImageTool opens
   * with this prompt). Cleared whenever we leave the create destination
   * so a stale prompt never prefills a later visit.
   */
  const [imageStudioPrompt, setImageStudioPrompt] = useState<string | null>(null);
  const [videoStudioPrompt, setVideoStudioPrompt] = useState<string | null>(null);
  const [musicStudioPrompt, setMusicStudioPrompt] = useState<string | null>(null);
  // Canvas-first 2-zone layout: the live preview is the Preview workspace
  // tab's StudioPreviewPanel, consuming the full workspace width. Studio
  // never reserves canvas width for a second preview column.
  // F1: holds the full StudioSelectionPayload when present, so the structured
  // selection reaches the real LLM send context — not just composer chrome.
  const [previewSelection, setPreviewSelection] = useState<PreviewSelection | StudioSelectionPayload | null>(null);
  // The shared preview element's refresh key (Code-box build, mapping
  // §1): CommandStudio owns it because CommandStudio builds the ONE
  // previewContent element; CodeWorkspace's save path bumps it through
  // the onPreviewRefreshRequest callback instead of local state.
  const [previewRefreshKey, setPreviewRefreshKey] = useState(0);
  const handlePreviewRefreshRequest = useCallback(() => {
    setPreviewRefreshKey((k) => k + 1);
  }, []);
  // Browser-jobs surface state (plain local state, NOT InspectorTab):
  // the StudioBrowserJobsPanel surface is driven by this boolean, so
  // CommandStudio no longer depends on the "browser" member of the
  // InspectorTab union (removed by the inspector-retirement lane).
  const [browserJobsSurfaceActive, setBrowserJobsSurfaceActive] = useState(false);
  // F1: session-scoped ask-litt selection pinned per server task id.
  // Ephemeral by design (never persisted) — declared up here because the
  // studio:ask-litt listener below stamps into it.
  const { selections: worktabSelections, setSelection: setWorktabSelection } =
    useWorktabSelections();
  const studioSelection: StudioSelectionValue | null = previewSelection
    ? isStudioSelectionPayload(previewSelection)
      ? previewSelection
      : { elementId: previewSelection.selector, componentName: previewSelection.tagName, content: previewSelection.label }
    : null;
  // ONE element-edit write path for the whole Studio tree: the inspector
  // panel and the Design canvas gestures share file cache + undo history
  // through ElementEditsContext (provided below).
  const elementEdits = useElementEdits(activeProjectId ?? capabilities.projectId ?? null);
  const [completion, setCompletion] = useState<{ changes: MutationSummary; previewUpdated: boolean; repaired: boolean; siteName?: string | null; awaitingPublishApproval?: boolean } | null>(null);

  // Safety: clear any stuck body styles from resize handles that didn't
  // clean up properly. This is the #1 cause of "can't type in text fields"
  // bugs — a drag handler sets userSelect="none" on body and never clears it.
  useEffect(() => {
    if (typeof document === "undefined") return;
    if (document.body.style.userSelect === "none") {
      document.body.style.userSelect = "";
    }
    if (document.body.style.cursor && document.body.style.cursor !== "") {
      document.body.style.cursor = "";
    }
  }, []);
  // Dynamic Work surface — not derived from initial.legacyTool after init.
  const [workSurface, setWorkSurface] = useState<WorkSurface>(
    initial.legacyTool === "build" ? "builder" : "conversation",
  );

  // ── Phase D.1: independent workspace stage ───────────────────────
  // The canonical workspaceMode (Plan/Canvas/Code/Preview) is INDEPENDENT
  // from creator. When a creator is activated (destination → "create"),
  // we preserve the last workspace stage so the context can represent
  // e.g. { workspaceMode: "code", creator: "image" }.
  const [lastWorkspaceStage, setLastWorkspaceStage] = useState<WorkspaceStage>(
    deriveWorkspaceStage(initial.destination, (initial.mode as StudioMode) ?? "preview") ?? "preview",
  );

  // A legacy "browser" openInspector value (the InspectorTab union's
  // browser member is being removed by another lane) must never land
  // in inspector-tab state — it routes to the browser-jobs surface
  // instead (see handleOpenInspectorTab below).
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>(
    initial.openInspector && (initial.openInspector as string) !== "browser"
      ? initial.openInspector
      : "plan",
  );

  // ── Studio dock state (P2/P3) ────────────────────────────────────
  // The single bottom dock replaces the old left ContextDrawer (desktop),
  // the bottom StudioDrawer, and the inspector hosting. Open state, active
  // tab, and height persist in sessionStorage; the dock itself mirrors the
  // same keys so a tab-click on the collapsed strip survives async parent
  // updates. Initial URL openDrawer maps onto the dock.
  const [dockOpen, setDockOpen] = useState<boolean>(() => {
    if (typeof window === "undefined") return !!initial.openDrawer;
    try {
      const stored = sessionStorage.getItem("studio-dock-open");
      if (stored !== null) return stored === "true";
    } catch { /* noop */ }
    return !!initial.openDrawer;
  });
  const [dockTab, setDockTab] = useState<StudioDockTab>(() => {
    const t = initial.openDrawer;
    return t === "activity" || t === "terminal" || t === "media" ? t : "activity";
  });
  const [dockHeight, setDockHeight] = useState<number>(() => {
    if (typeof window === "undefined") return 320;
    try {
      const stored = Number(sessionStorage.getItem("studio-dock-height"));
      if (Number.isFinite(stored) && stored > 0) return stored;
    } catch { /* noop */ }
    return 320;
  });
  const pendingApproval = useExecutionStore((s) => s.pendingApproval);
  // Live-run flag for the classic layout's right-side live region
  // (Amendment 8) — the same store field the board chat's Jobs tab
  // reads for its live-steps feed.
  const executionRunning = useExecutionStore((s) => s.isRunning);
  const approvalPhase = useExecutionStore((s) => s.approvalPhase);
  const approvalError = useExecutionStore((s) => s.approvalError);
  const approvalRetryable = useExecutionStore((s) => s.approvalRetryable);
  const approvalExpired = useExecutionStore((s) => s.approvalExpired);

  // ── StudioShell — the desktop Studio destination IS the operating
  // shell: workspace rail + central stage + contextual inspector + the
  // LiTT chat panel on the left. Mobile keeps its sheet/nav model;
  // non-studio destinations keep the classic body below.
  const viewportTier = useViewportTier();
  const isMobileLitt = viewportTier === "mobile";

  // The layout (Amendment 8, Larry 2026-11-17; defaults superseded
  // by his 2026-11-22 and 2026-12-17 rulings): as of Larry's
  // 2026-12-18 ruling the Regular/Board choice is GONE — "this
  // needs to be gone since we choose our default now." The hybrid
  // Board (chat fixed left, Board right) is the only Studio layout:
  // useStudioLayoutMode always resolves "board", whatever layout
  // preference an older build stored. classicOverride therefore
  // never engages in the studio destination anymore; the classic
  // body branch below remains only because non-studio destinations
  // still render through it.
  const { layoutMode } = useStudioLayoutMode();
  const classicOverride = layoutMode === "classic";

  // The shell runs at EVERY width (Larry, 2026-12-17): the mobile
  // tier (<1024px) no longer turns the Board off — inside the shell
  // the phone presentation takes over instead (chat-first stack,
  // the board as a pull-up sheet; see boardNarrow below). The
  // classic body keeps the mobile sheet system for Regular.
  const studioShellActive =
    destination === "studio" && viewportTier !== null && !classicOverride;
  // Initial station honors an explicit ?tool= deep link (URL, state and
  // the visible station must agree from the first paint).
  const [stageSurface, setStageSurface] = useState<StudioStageSurface>(() =>
    resolveInitialStation(searchParams.get("tool"), null),
  );
  // First-run Studio should present one clear action. Keep the inspector
  // available, but do not make it compete with Chat and Preview before the
  // project has useful state to inspect.
  const [inspectorOpen, setInspectorOpen] = useState(false);
  // A real preview/builder selection is useful inspector state. Open it on
  // demand while keeping the clean first-run shell calm.
  useEffect(() => {
    if (previewSelection) setInspectorOpen(true);
  }, [previewSelection]);
  // Surfaces stay mounted once visited — hidden, not unmounted — so
  // preview iframes, PTY sessions, and canvas state survive switching.
  const [mountedSurfaces, setMountedSurfaces] = useState<Set<StudioStageSurface>>(() => new Set(["preview"]));

  // Terminal P0: attach the workspace PTY as soon as a project is open,
  // not only after the user visits the Terminal station. The surface is
  // mounted hidden (stay-alive), so the shell is live — and LiTT's
  // terminal health is green — without the user opening anything.
  // Respects the explicit opt-out ("litt:terminalAutoStart" = "0").
  useEffect(() => {
    if (!studioShellActive || !capabilities.projectId) return;
    try {
      if (window.localStorage.getItem("litt:terminalAutoStart") === "0") return;
    } catch {
      // Storage unavailable — default to auto-attach.
    }
    setMountedSurfaces((prev) => (prev.has("terminal") ? prev : new Set(prev).add("terminal")));
  }, [studioShellActive, capabilities.projectId]);

  const openStageSurface = useCallback((requested: StudioStageSurface) => {
    const surface = centerStation(requested);
    setDestination("studio");
    setStageSurface(surface);
    setMountedSurfaces((prev) => (prev.has(surface) ? prev : new Set(prev).add(surface)));
  }, []);

  // ── Phase 2 (Master Build Directive §2) — presented-stage state ──
  // The Canvas & Design stage's Build/Design mode. A deep link
  // preselects it (?tool=design → design, ?tool=canvas → build); the
  // legacy `design` StudioMode also forces Design mode at render time
  // (see effectiveCanvasDesignMode below), so the creator route and
  // the stage toggle can never disagree.
  const [canvasDesignMode, setCanvasDesignMode] = useState<CanvasDesignMode>(
    () => toolParamToCanvasDesignMode(searchParams.get("tool")) ?? "build",
  );
  // Remediation Batch A (2026-12-05): the dockable live Preview
  // panel's state and toggle handler that used to live here were
  // dead code — the board-only Studio retired the dock, nothing
  // calls the handler, and its second StudioPreviewPanel instance
  // (previewDockPanel, removed below) was never rendered. The ONE
  // shared preview element (previewContent) is the only preview
  // instance; see CommandStudio.preview-singleton.test.tsx.
  // Board Studio (rebuild 2026-11-14, BOARD-BLUEPRINT.md; hybrid
  // composition 2026-12-17): the board is not a mode anymore — it is
  // what Studio opens on, every time. The per-user board toggle and
  // the stage layout are retired: whenever a user and a project are
  // in scope, the shell branch renders the hybrid — the chat in its
  // fixed left column, the board canvas beside it, and every other
  // surface lives on the board as a panel.
  const boardProjectId = activeProjectId ?? capabilities.projectId;
  // Project coherence (Larry, 2026-12-19 — projects mixing defect):
  // EVERY Board surface — Preview, Files, Jobs, the chat column's live
  // preview, the pickers — binds to boardProjectId, the same project
  // the chat sends against (URL project first, capabilities as the
  // fallback). The Board's content elements used to bind to
  // capabilities.projectId alone, so opening project A could show
  // project B's preview and files beside A's chat while a build went
  // to A. Capability-derived labels (repo name, branch, source kind)
  // describe the RESOLVED project, so they are only passed through
  // when capabilities actually describe the board's project.
  const boardCapabilitiesAligned = capabilities.projectId === boardProjectId;
  // The board's scope id: the real project when one is bound, the
  // no-project sentinel when none is selected. "No project selected"
  // is a steady state (Larry's live defect, 2026-12-17): the board
  // mounts either way — real panel chrome, draggable, with the
  // "Select or start a project" empty state inside — instead of the
  // entry skeleton's blank placeholder windows sitting there forever.
  const boardScopeProjectId = boardProjectId ?? BOARD_NO_PROJECT_ID;
  const boardActive = Boolean(userId) && Boolean(boardProjectId);
  // The board's default panel set follows the project's REAL type
  // (game2d/game3d → the game set with World + Media), read from the
  // project's stored workspaceType — not a hardcoded "website".
  const boardProjectType = useBoardProjectType(boardProjectId);
  // Hybrid phone stack (Larry, 2026-12-17): below the mobile-tier
  // boundary (1024px — phones and small tablets) the shell is a
  // stack, not a row: chat first, like a chat app — the chat column
  // is the base layer and the board is a pull-up sheet over it,
  // opened by the pull-up tab, a panel summon, or the top bar's
  // menu, and dismissed by its handle (tap or pull down), its Back
  // to chat control, or the board nav's Chat entry. The open state
  // is a plain boolean: layout commits instantly; the only transform
  // ever written is the sheet's own drag-follow offset while a
  // finger is on its handle — cosmetic, never layout state.
  const [boardNarrow, setBoardNarrow] = useState(false);
  // Desktop chat column width (Larry, 2026-12-25): resizable divider,
  // default 420 so the Board keeps the larger share at 1366px too.
  // Default leaves the Board >=640px to tile Preview/Files at any
  // desktop width (PR #1374: flat 640 starved a 1100px viewport).
  // RAIL_W: the CommandStudioNav rail's collapsed width (slice-1
  // wiring, 2026-12-27) — subtracted from every window.innerWidth-based
  // cap below so the chat/board split stays correct-by-construction
  // against the rail's now-permanent footprint, not by incidental
  // headroom. Kept in sync with --studio-nav-w in globals.css.
  // Prototype split (2026-12-29): chat takes ~37% of the row, the
  // Board the rest; chat never exceeds the 800px reading cap
  // (--studio-composer-max-w) and never starves the Board below a
  // usable panel at laptop widths. The divider still overrides.
  const [chatColumnWidth, setChatColumnWidth] = useState(() =>
    typeof window === "undefined"
      ? 520
      : Math.max(360, Math.min(800, Math.round((window.innerWidth - RAIL_W) * 0.37))),
  );
  const preExpandChatWidthRef = useRef<number | null>(null);
  // Advanced workspace touches (Larry, 2026-12-25): the Board must
  // never feel in the way — one click hides it (chat takes the full
  // width), one click focuses Preview (chat steps aside, Board takes
  // the full width), and chat expands to its max share on demand.
  // All three are view state only: panel layout, camera and the
  // saved chat width are untouched, and each toggle restores exactly.
  const [studioLayoutMode, dispatchWorkspace] = useReducer(workspaceReducer, initialWorkspaceMode);
  const boardCollapsed = studioLayoutMode === "CHAT_ONLY";
  // Front Board panel drives the pill tab strip's active tab.
  const boardFrontPanelId = useBoardLayoutStore((s) => {
    if (!userId) return null;
    const scope = boardScopeKey(userId, boardScopeProjectId);
    const panels = s.scopes[scope]?.panels;
    if (!panels) return null;
    const open = Object.values(panels).filter((p) => p.id !== "chat" && p.open && !p.minimized);
    if (open.length === 0) return null;
    return open.reduce((front, p) => (p.z > front.z ? p : front), open[0]).id;
  });
  const previewFocus = studioLayoutMode === "TOOL_FOCUS";
  const [boardNarrowOpen, setBoardNarrowOpen] = useState(false);
  // Mobile left drawer (prototype, 2026-12-29): projects / search /
  // recent / Board tools over a scrim. Starts closed on every entry.
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  // Escape always gets Larry back to chat (2026-12-25: "I cant even
  // close or nothing"). Menus own Escape first; typing fields keep it.
  useEffect(() => {
    if (boardCollapsed && !previewFocus && !boardNarrowOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (document.querySelector('[role="menu"], [role="dialog"], [aria-label="Conversation menu"]')) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) t.blur();
      setBoardNarrowOpen(false);
      dispatchWorkspace({ type: previewFocus ? "EXIT_FOCUS" : "ESCAPE" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [boardCollapsed, previewFocus, boardNarrowOpen]);
  // Phone top-bar slimming (Larry, 2026-12-18): this state began as
  // the lifted owner of the chat panel's Chat / Jobs tab so the slim
  // top row's hamburger could carry the switching. The panel's tab
  // row is now gone entirely (Larry, 2026-12-18 23:54 — duplicate
  // navigation: Chat is the surface, Jobs is a Board window), so
  // the state survives only as the hamburger drop-down's Chat entry
  // state; nothing can move it to "jobs" anymore.
  const [phonePanelTab, setPhonePanelTab] = useState<"chat" | "jobs">("chat");
  // The sheet's snap (Board Tools Contract drag/fit addendum): half
  // leaves a strip of chat visible at the top; full takes the sheet
  // to the top of the screen and stays there. The handle drag moves
  // between them, and the choice is remembered across sessions.
  const [boardSheetFull, setBoardSheetFull] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return window.localStorage.getItem("litt:studio:board-sheet-full") === "1";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem(
        "litt:studio:board-sheet-full",
        boardSheetFull ? "1" : "0",
      );
    } catch {
      // Storage unavailable — the snap simply does not persist.
    }
  }, [boardSheetFull]);
  // Drag-follow offset (px) for the pull-up sheet's handle; null
  // while no drag is in flight.
  const [boardSheetDragY, setBoardSheetDragY] = useState<number | null>(null);
  const boardSheetDragStartRef = useRef<{
    pointerId: number;
    startY: number;
    startFull: boolean;
  } | null>(null);
  // Drag-follow offset (px) for the pull-up TAB itself (P1, Duet
  // 2026-12-17): the tab follows the finger up and lets go into the
  // open sheet; null while no drag is in flight.
  const [boardPullupDragY, setBoardPullupDragY] = useState<number | null>(null);
  const boardPullupDragStartRef = useRef<{ pointerId: number; startY: number } | null>(null);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(max-width: 1023px)");
    const apply = () => setBoardNarrow(query.matches);
    apply();
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
  }, []);
  // Summon = open / restore / focus a board panel. The board-only
  // replacement for stage jumps and dock opens: Plan, MissionCards, the
  // operator bar and the chat result card all land here. Movement rule
  // holds — this only runs from a user gesture (or LiTT's approved
  // in-chat panel control).
  const summonBoardPanel = useCallback(
    (id: BoardPanelId, opts?: { revealOnNarrow?: boolean; revealBoard?: boolean }) => {
      // Hybrid (2026-12-17): chat is the fixed left column, never a
      // board panel — a chat summon opens nothing. It only focuses
      // the column, which on the narrow stack means putting the
      // pull-up board sheet back down and returning to the chat.
      if (id === "chat") {
        setBoardNarrowOpen(false);
        return;
      }
      if (!userId) return;
      // The summoned panel IS the visible surface (phone test
      // 2026-12-30): stage state must follow it, or canonicalization
      // writes the stale stage (preview) into ?tool= and the
      // deep-link effect re-summons Preview over Images/Code.
      const summonedStation = boardPanelToStation(id);
      if (summonedStation) {
        setStageSurface(summonedStation);
        setMountedSurfaces((prev) => (prev.has(summonedStation) ? prev : new Set(prev).add(summonedStation)));
      }
      // Chat-dominant shell (Larry, 2026-12-25): chat rules the
      // screen and tools open on demand — any summon (manual rail,
      // LiTT panel control, deep link) brings the Board in focused;
      // hiding it returns chat to full width. View state only.
      if (opts?.revealBoard !== false) dispatchWorkspace({ type: "OPEN_TOOL" });
      const scope = boardScopeKey(userId, boardScopeProjectId);
      const state = useBoardLayoutStore.getState();
      state.ensureScope(userId, boardScopeProjectId, boardProjectType);
      const panel = useBoardLayoutStore.getState().scopes[scope]?.panels[id];
      if (!panel || !panel.open) state.openPanel(scope, id);
      else if (panel.minimized) state.restorePanel(scope, id);
      else state.bringToFront(scope, id);
      // On the narrow stack, summoning a panel shows the board that
      // holds it — the board sheet pulls up over the chat. The one
      // exception is a chat-equivalent entry (see the ?tool= deep
      // link): the user asked for the chat, so the panel is readied
      // on the board but the sheet stays down.
      if (boardNarrow && opts?.revealOnNarrow !== false) setBoardNarrowOpen(true);
    },
    [userId, boardScopeProjectId, boardProjectType, boardNarrow],
  );
  // Rail consolidation (Larry, 2026-11-25): the Regular layout's
  // permanent right rail is retired. Its surfaces moved — Files into
  // the Code box, Checks/Approvals/Changes/Activity/Deploy into the
  // Code box's run section, and Checks/Approvals plus a Files jump
  // into the bottom dock by Developer tools. What remains here is the
  // Browser side dock's state: on-demand (never a permanent rail),
  // right side by default, side + width persisted across sessions.
  const [browserDockOpen, setBrowserDockOpen] = useState(false);
  // The right-side pop-up area's visibility (Larry, 2026-11-25): the
  // Browser dock lives in that area when docked right or free. The
  // area's own switches (hide + Auto pop-ups) live in
  // usePopupAreaStore; intent-driven opens consult popupsAllowed().
  const popupAreaVisible = usePopupAreaStore((s) => s.areaVisible);
  const popupAutoPopups = usePopupAreaStore((s) => s.autoPopups);
  // Two-stage pop-outs (Larry, 2026-11-25): a LiTT-driven Browser
  // open lands in PEEK — a small card in the pop-up area that never
  // auto-expands. Only the user's click (the card's Open button, or
  // a direct launcher) promotes it to the full dock. User-initiated
  // opens skip the peek: asking for the browser IS asking for it.
  const [browserDockPeek, setBrowserDockPeek] = useState(false);
  const [browserDockSide, setBrowserDockSide] = useState<BrowserDockSide>(() => {
    if (typeof window === "undefined") return "right";
    try {
      return window.localStorage.getItem("studio-browser-dock-side") === "left"
        ? "left"
        : "right";
    } catch {
      return "right";
    }
  });
  const [browserDockWidth, setBrowserDockWidth] = useState<number>(() => {
    if (typeof window === "undefined") return BROWSER_DOCK_DEFAULT_WIDTH;
    try {
      const stored = Number(window.localStorage.getItem("studio-browser-dock-width"));
      if (Number.isFinite(stored) && stored > 0) return clampBrowserDockWidth(stored);
    } catch { /* noop */ }
    return BROWSER_DOCK_DEFAULT_WIDTH;
  });
  const [browserDockFree, setBrowserDockFree] = useState(false);
  useEffect(() => {
    try {
      window.localStorage.setItem("studio-browser-dock-side", browserDockSide);
    } catch { /* noop */ }
  }, [browserDockSide]);
  useEffect(() => {
    try {
      window.localStorage.setItem("studio-browser-dock-width", String(browserDockWidth));
    } catch { /* noop */ }
  }, [browserDockWidth]);

  // Inspector-tab opens, with the retired "browser" tab re-driven:
  // a "browser" inspector intent no longer lands in inspector-tab
  // state (that InspectorTab member is being removed). It activates
  // the plain browser-jobs surface state instead — the board Browser
  // panel when the board is active, the stage browser surface
  // otherwise. StudioBrowserJobsPanel itself is unchanged and keeps
  // rendering from the stage surface (see renderStageSurface).
  const handleOpenInspectorTab = useCallback(
    (tab: InspectorTab) => {
      if ((tab as string) === "browser") {
        setBrowserJobsSurfaceActive(true);
        if (studioShellActive) summonBoardPanel("browser");
        // Rail consolidation: in desktop Regular the browser intent
        // opens the Browser side dock (the stage browser surface is
        // not rendered by the classic body, so the intent used to
        // land nowhere visible). Mobile keeps its existing routing.
        // Pop-up area rule (Larry, 2026-11-25): this is a LiTT-driven
        // open — with Auto pop-ups off or the area hidden, nothing
        // appears uninvited; the user opens the Browser manually.
        // When it does open, it opens as the small peek (stage one),
        // never the full dock.
        else if (!isMobileLitt) {
          if (popupsAllowed()) {
            setBrowserDockPeek(true);
            setBrowserDockOpen(true);
          }
        }
        else openStageSurface("browser");
        return;
      }
      setInspectorTab(tab);
    },
    [studioShellActive, summonBoardPanel, openStageSurface, isMobileLitt],
  );
  // The browser-jobs surface flag follows the stage surface: leaving
  // the browser surface deactivates it, so the plain local state never
  // claims the surface is up when another surface is showing.
  useEffect(() => {
    if (stageSurface !== "browser" && browserJobsSurfaceActive) {
      setBrowserJobsSurfaceActive(false);
    }
  }, [stageSurface, browserJobsSurfaceActive]);
  // Deep links (?tool=…) summon the matching board panel — the
  // board-only successor to landing on a stage surface. Runs once per
  // project + tool pair; following the link is the user's gesture.
  const handledToolLinkRef = useRef<string | null>(null);
  // Leave-and-return (Larry, 2026-12-19): the URL keeps ?tool=<surface>
  // from his last Board visit, so a returning load replayed it as a
  // deep link and pulled the Board sheet up over the chat — "leaving
  // the page and coming back opens the Board instead of Studio chat".
  // The FIRST ?tool= application after mount is a returning load: it
  // readies the named panel (state restored, one tap away) but on the
  // phone stack the sheet stays DOWN — chat is the landing surface.
  // Later in-session ?tool= navigations are Larry's own action and
  // reveal as before. Desktop never consults this (no sheet there).
  const initialToolLinkRef = useRef<string | null>(null);
  const initialToolConsumedRef = useRef(false);
  // Reload vs explicit navigation (Larry, 2026-12-30): a RELOAD whose
  // URL still carries a persisted ?tool=preview is a returning load,
  // not a request — it lands plain chat (mobile home on the phone
  // stack) with the panel readied, and canonicalization rewrites the
  // URL to tool=chat. An explicit navigation to ?tool=preview (link,
  // typed URL, in-session change) still opens the Board. Captured
  // once at mount; absent timing data counts as explicit so deep
  // links never lose their surface.
  const [entryNavigationType] = useState<string>(() => {
    if (typeof window === "undefined" || typeof performance === "undefined") return "navigate";
    try {
      const nav = performance.getEntriesByType("navigation")[0] as
        | PerformanceNavigationTiming
        | undefined;
      return nav?.type ?? "navigate";
    } catch {
      return "navigate";
    }
  });
  // ACC-05 item 4: the ask-litt listener (registered before
  // handleComposerSend exists in this component) sends through this
  // ref when an event carries autoSend.
  const composerSendRef = useRef<((value: string) => Promise<unknown>) | null>(null);
  useEffect(() => {
    // No boardProjectId gate (staging 2026-12-29): ?tool=preview on
    // a no-project load never summoned anything — Board tabs absent
    // until a manual Workspace > Preview click — even though the
    // Board mounts under the no-project scope with its "Select or
    // start a project" empty state. summonBoardPanel already scopes
    // to boardScopeProjectId, so the deep link works either way.
    if (!studioShellActive || !userId) return;
    const tool = searchParams.get("tool");
    if (!tool) { handledToolLinkRef.current = null; return; }
    // ?tool=checks (Kimi wiring item 13): the Projects page's
    // failed-project deep link. Checks is a board panel, not a stage
    // surface, so it summons directly instead of using the station map.
    if (tool === "checks") {
      const key = `${boardScopeProjectId}::${tool}`;
      if (handledToolLinkRef.current === key) return;
      handledToolLinkRef.current = key;
      if (initialToolLinkRef.current === null) initialToolLinkRef.current = tool;
      else if (initialToolLinkRef.current !== tool) initialToolConsumedRef.current = true;
      const isInitialToolLink = !initialToolConsumedRef.current && initialToolLinkRef.current === tool;
      // Chat rules (Larry, 2026-12-25 screenshot): a returning load
      // lands chat-only whatever ?tool= says — panel readied, Board
      // opens only on Larry's explicit summon. A later in-session
      // change to a different tool still reveals.
      const returningReload = isInitialToolLink && entryNavigationType === "reload";
      summonBoardPanel("health", { revealOnNarrow: !returningReload, revealBoard: !returningReload });
      return;
    }
    const surface = toolParamToStation(tool);
    if (!surface) return;
    const key = `${boardScopeProjectId}::${tool}`;
    if (handledToolLinkRef.current === key) return;
    handledToolLinkRef.current = key;
    if (initialToolLinkRef.current === null) initialToolLinkRef.current = tool;
    else if (initialToolLinkRef.current !== tool) initialToolConsumedRef.current = true;
    const isInitialToolLink = !initialToolConsumedRef.current && initialToolLinkRef.current === tool;
    // NOTE on "browser": this entry maps the stage *surface* to the
    // standalone Browser BOARD panel — it is not, and never was, the
    // retired Inspector "browser" tab (InspectorTab). The browser-jobs
    // surface is driven separately by browserJobsSurfaceActive.
    // Plan and Canvas/Design summon the Code panel now — those
    // surfaces live inside the Code box (spec Amendment 4) and their
    // standalone board panels are retired.
    const panelBySurface: Record<StudioStageSurface, BoardPanelId> = {
      plan: "code",
      design: "code",
      preview: "preview",
      browser: "browser",
      code: "code",
      files: "files",
      images: "media",
      assets: "media",
      deploy: "deploy",
      activity: "activity",
      terminal: "terminal",
    };
    // A chat-equivalent entry (?tool=chat / ?tool=home — both resolve
    // to the preview station for legacy reasons) asked for the CHAT:
    // ready the panel on the board, but on the phone stack do not
    // pull the board sheet up over the chat the link named. A link
    // that names a real surface (?tool=preview, ?tool=code, …) pulls
    // the sheet up with that surface on it.
    // Prototype discrepancy fix (2026-12-29): an explicit ?tool=
    // link (tool=preview above all) OPENS that Board panel — the
    // link named a surface, so the surface is what renders, split
    // beside chat on desktop and as the full sheet on the phone.
    // Only chat-equivalent entries (?tool=chat / ?tool=home) land
    // chat-only. A plain returning load carries no tool surface
    // after canonicalization to chat, so chat-first entry holds.
    // Reload exception (2026-12-30): the FIRST ?tool= application on
    // a reload is the persisted URL replaying itself — plain chat /
    // mobile home, panel readied only. Explicit navigation and any
    // later in-session tool change reveal as before.
    const returningReload = isInitialToolLink && entryNavigationType === "reload";
    const reveal = !returningReload && tool !== "chat" && tool !== "home";
    summonBoardPanel(panelBySurface[surface], {
      revealOnNarrow: reveal,
      revealBoard: reveal,
    });
  }, [studioShellActive, userId, boardScopeProjectId, searchParams, summonBoardPanel, entryNavigationType]);

  // The shell's bottom panel (StudioDock) open state. Classic mode has
  // its own dockOpen state; the two layouts never render at once.
  const [shellDockOpen, setShellDockOpen] = useState(false);

  /** Rail stage selection — a Directive stage drives its primary surface. */
  const openDirectiveStage = useCallback(
    (stage: DirectiveStage) => {
      if (stage === "plan") {
        // The shell's deliberate station contract (station-url.ts):
        // Plan is not a center station — Mission / Checkpoints / Next
        // actions live in the inspector's Plan tab, and any stored or
        // linked "plan" surface resolves to the Preview home. The
        // Plan stage therefore homes the center and opens the
        // inspector on its Plan tab. (Classic/mobile render the full
        // StudioPlanSurface as the center Plan stage, unchanged.)
        openStageSurface("preview");
        setInspectorTab("plan");
        setInspectorOpen(true);
        return;
      }
      openStageSurface(directiveStageToSurface(stage));
    },
    [openStageSurface],
  );

  // Design-surface node selection → the inspector shows the real
  // property editor (builder store is module-scoped; reads stay cheap).
  const builderSelectedNodeId = useCanvasBuilderStore((s) => s.selectedNodeId);

  const handleToggleDock = useCallback(() => {
    if (studioShellActive) {
      // Phase 2: the shell has a real bottom panel now — the toggle
      // opens/closes the StudioDock instead of hijacking the stage.
      setShellDockOpen((v) => !v);
      return;
    }
    setDockOpen((v) => !v);
  }, [studioShellActive]);
  const handleOpenDockTab = useCallback((tab: StudioDockTab, opts?: { userInitiated?: boolean }) => {
    if (studioShellActive) {
      // Board-only: dock tabs are board panels now — summon the panel.
      const panelByTab: Record<StudioDockTab, BoardPanelId> = {
        activity: "activity",
        terminal: "terminal",
        // Inspector is retired as a board panel (Amendments 2-3): its
        // approvals/changes/plans live in the chat panel's Jobs tab.
        inspector: "chat",
        media: "media",
        browser: "browser",
      };
      summonBoardPanel(panelByTab[tab]);
      return;
    }
    // Rail consolidation: in Regular the Browser is the side dock,
    // not a bottom-dock pane — open it directly. Drawer intents reach
    // here from chat routing too, so the pop-up area rule applies:
    // LiTT-driven opens are held while Auto pop-ups are off or the
    // area is hidden. A direct user click (the header menu passes
    // userInitiated) always opens — asking is asking — and brings
    // the pop-up area back if it was hidden.
    if (tab === "browser" && !isMobileLitt) {
      if (opts?.userInitiated) {
        usePopupAreaStore.getState().setAreaVisible(true);
        setBrowserDockPeek(false);
        setBrowserDockOpen(true);
      } else if (popupsAllowed()) {
        setBrowserDockPeek(true);
        setBrowserDockOpen(true);
      }
      return;
    }
    setDockTab(tab);
    setDockOpen(true);
  }, [studioShellActive, summonBoardPanel, isMobileLitt]);

  // Media routing for the Files panel (Kimi wiring item 7): opening an
  // image/video/audio file brings the Media surface forward (board:
  // summon the Media panel; classic: the Media dock tab — both are
  // handleOpenDockTab's existing routing). The path is intentionally
  // not forwarded as a selection: workspace files are not Asset Lake
  // entries (StudioAsset carries no workspace path), so summoning the
  // panel is the honest routing — no fake per-file selection.
  const handleOpenMediaFile = useCallback(
    (_path: string) => {
      handleOpenDockTab("media");
    },
    [handleOpenDockTab],
  );

  // Agent-initiated dock intents (STUDIO_EVENT_OPEN_DOCK) are PRESELECTION
  // ONLY (Phase 0, Larry 2026-11-14): they may record which dock tab would
  // show, but they must never open the dock — in either layout. The shell
  // has no dock terminal or dock inspector (the terminal lives in its
  // Terminal station and the inspector in the right panel), so those two
  // intents keep their existing non-dock routing there; in the classic
  // layout, where every tab lives inside the dock, preselection (setting
  // the tab without opening) is all that happens.
  const handlePreselectDockTab = useCallback((tab: StudioDockTab) => {
    if (studioShellActive) {
      // Board-only: there is no dock to preselect and agent intents
      // never open board panels (Phase 0 movement rule) — a genuine
      // no-op. Only the user's hand summons panels.
      return;
    }
    setDockTab(tab);
  }, [studioShellActive]);

  // The query string written by the state→URL effect on its last pass —
  // used by URL→state to recognize (and skip) our own echoes.
  const lastWrittenUrlRef = useRef<string | null>(null);
  // The query string the URL→state effect below last applied. The
  // effect also re-runs when studioShellActive flips WITHOUT any URL
  // change (it is a dep so the station mapping applies when the shell
  // activates) — re-applying the same, already-applied URL on such a
  // re-run is never a navigation and must not touch state.
  const lastAppliedNavKeyRef = useRef<string | null>(null);
  // The project a create/switch navigation is heading to, recorded
  // synchronously BEFORE router.replace is issued. Until that navigation
  // commits, capabilities still resolves the PREVIOUS project — and the
  // state→URL effect below re-runs on the navigation handlers' own
  // setState calls. Without this record the effect derives the project to
  // pin from the stale capabilities value and its replace lands after the
  // navigation's, silently leaving Studio on the old project (ACC-03
  // item 6). Cleared once the URL carries the target id.
  const pendingProjectNavigationRef = useRef<string | null>(null);

  // ── URL → State synchronization (browser back/forward) ───────────
  // When the URL changes (back/forward navigation), update React state
  // to match. Only updates when the canonical value actually changed,
  // preventing update loops with the state→URL effect below.
  useEffect(() => {
    const navKey = searchParams.toString();
    // Already-applied guard: a re-run with an unchanged URL is not a
    // navigation. This matters for state-driven destination changes:
    // the Images station's "Generate image" button sets destination
    // to "create" directly (no URL write by the click), which flips
    // studioShellActive off and re-runs this effect while
    // searchParams still holds the pre-click URL (?tool=images, no
    // ?creator=). Re-applying that stale URL mapped it back to
    // destination "studio" and bounced the creator shut — the first
    // click only landed the state→URL effect's ?creator= write, and
    // the second click worked because the URL then carried the
    // creator param this effect treats as authoritative (the
    // two-click creator defect). The station mapping an unchanged
    // URL could contribute on shell activation is already covered:
    // stageSurface initializes from ?tool=, and the task-binding
    // effect's first sync honors the URL station explicitly.
    if (navKey === lastAppliedNavKeyRef.current) {
      return;
    }
    lastAppliedNavKeyRef.current = navKey;
    // Echo guard: if this exact URL was written by the state→URL effect
    // below, it reflects state we already have — applying it back would
    // create a one-tick-lagged feedback oscillator (state ↔ URL each
    // correcting the other toward a stale view, forever).
    if (navKey === lastWrittenUrlRef.current) {
      lastWrittenUrlRef.current = null;
      return;
    }
    // An explicit ?creator= deep-link (e.g. /studio?creator=image from the
    // Create hub, or the chat image intent's surface) is an authoritative
    // surface change — it wins over ?tool= and over the param-only guard
    // below (a creator URL legitimately carries no ?tool=).
    const creatorDest = resolveCreatorDestination(searchParams.get("creator"));
    if (creatorDest) {
      setDestination((cur) => (cur === "create" ? cur : "create"));
      const newMode = (creatorDest.mode as CreateMode) ?? "image";
      setCreateMode((cur) => (cur === newMode ? cur : newMode));
      return;
    }
    const fromUrl = searchParams.get("tool");
    // A param-carrying URL with no `tool` makes no surface assertion —
    // it is a param-only write (project / conversation / agent / mission
    // churn from other writers, or a partial shared link). Mapping it
    // through the default case would force (studio, preview, conversation)
    // and eject Builder — or bounce any active stage — for no reason.
    // Only an explicit `tool` value is an authoritative surface change.
    // ?mode= is ignored: there is no user-facing mode choice.
    // A fully bare /studio still means "default Studio surface".
    if (fromUrl === null && navKey !== "") {
      return;
    }
    const mapped = mapLegacyToolToDestination(
      fromUrl === "pipeline" ? "workflows" : fromUrl,
      searchParams.get("mission") ?? undefined,
    );

    setDestination((cur) => (cur === mapped.destination ? cur : mapped.destination));
    if (mapped.destination === "studio") {
      const newMode = (mapped.mode as StudioMode) ?? "preview";
      setStudioMode((cur) => (cur === newMode ? cur : newMode));
      // Phase 2: ?tool=design / ?tool=canvas preselect the mode of the
      // ONE Canvas & Design stage they both land in.
      const cdMode = toolParamToCanvasDesignMode(fromUrl);
      if (cdMode) setCanvasDesignMode(cdMode);
      // workSurface is part of the canonical Builder identity —
      // ?tool=build restores it; drawer-overlay routes (e.g. terminal)
      // preserve the active surface — same rule as handleRouteTool;
      // any other explicit Studio tool exits it.
      if (mapped.legacyTool === "build") setWorkSurface("builder");
      else if (!mapped.openDrawer) setWorkSurface("conversation");
      // Shell: a Studio deep-link selects the corresponding stage surface
      // (drawer overlays map to their surfaces too — terminal, files…).
      if (studioShellActive) {
        // The station named in the URL is authoritative; legacy tool
        // values fall back to the old mode/drawer mapping.
        const legacySurface = mapped.openDrawer
          ? (DOCK_TAB_TO_SURFACE[mapped.openDrawer as StudioDockTab | "files"] ?? null)
          : modeToStageSurface(newMode);
        const named = toolParamToStation(fromUrl) ?? legacySurface;
        const surface = named ? centerStation(named) : null;
        if (surface) {
          setStageSurface(surface);
          setMountedSurfaces((prev) => (prev.has(surface) ? prev : new Set(prev).add(surface)));
        }
        if (mapped.openInspector) setInspectorOpen(true);
      }
    }
    if (mapped.destination === "create") {
      const newMode = (mapped.mode as CreateMode) ?? "image";
      setCreateMode((cur) => (cur === newMode ? cur : newMode));
    }
    if (mapped.destination === "more") {
      const newMode = (mapped.mode as MoreMode) ?? "plugins";
      setMoreMode((cur) => (cur === newMode ? cur : newMode));
    }
    if (mapped.destination === "missions") {
      const newMode = (mapped.mode as MissionMode) ?? "overview";
      setMissionMode((cur) => (cur === newMode ? cur : newMode));
    }
    // studioShellActive in deps: entering Studio via URL from another
    // destination must re-apply the surface mapping on the next render.
  }, [searchParams, studioShellActive]);

  // ── Phase D.1: track the last workspace stage when in Studio ──────
  // When the user is in the Studio destination (Plan/Canvas/Code/Preview),
  // record the stage so it persists when a creator is activated.
  useEffect(() => {
    if (destination === "studio") {
      const stage = deriveWorkspaceStage(destination, studioMode);
      if (stage) setLastWorkspaceStage(stage);
    }
  }, [destination, studioMode]);

  // Phase C2.2: the old "unified side panel manager" (StudioSidePanel /
  // littree:studio:side-panel / littree:studio:activity-rail-open) has
  // been removed. It stopped driving any rendered UI once the LiTT
  // panel and Context Drawer became the canonical shell state in C2/
  // C2.1 — it was a ghost state machine that some call sites still
  // wrote to, silently doing nothing. Those call sites now use the
  // real Context Drawer / LiTT state directly (see
  // handleOpenContextInspector, littCollapsed, littActiveTab below).

  // LiTT panel — always present on desktop/laptop, expand/collapse.
  // Phase C2: moved from right to left. Phase C2.1: viewport-tier aware
  // (desktop/laptop rail vs mobile overlay sheet), single canonical tab
  // state, and a first-run default (expanded, left dock — Larry's rule,
  // 2026-11-12) that never overrides an explicit stored user preference.
  const LITT_COLLAPSED_KEY = "littree:studio:litt-collapsed";
  const MOBILE_LITT_OPEN_KEY = "littree:studio:mobile-litt-open";

  // Whether the user has an explicit stored collapse preference — captured
  // once at init (constant state) so the mount-time persistence write below
  // can't race the shell first-run default. Session-scoped only: the old
  // localStorage key was written automatically by the previous behaviour,
  // so a value there is residue, not evidence of a deliberate choice, and
  // no longer counts (Larry's rule, 2026-11-12: the panel always shows on
  // open — a legacy stored "true" must not resurrect a hidden start).
  const [littCollapsedHadStoredPref] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return sessionStorage.getItem(LITT_COLLAPSED_KEY) !== null;
    } catch {
      return false;
    }
  });

  // Studio enters with LiTT Chat + Workspace, not a collapsed rail.
  //
  // Larry's rule (2026-11-12): the left chat panel ALWAYS shows when
  // Studio opens — the user can hide it, but hidden is never the starting
  // state. So the default here is expanded (false), and the only stored
  // value honoured on load is this session's: a manual collapse sticks
  // for the rest of the session (refresh and in-session navigation keep
  // it), but a fresh visit always starts expanded. The legacy
  // localStorage value is deliberately NOT read on load: the previous
  // behaviour wrote it automatically, so an old stored "true" is residue
  // that would otherwise pin the panel shut on every future visit and
  // render the conversation composer hidden — the exact hidden start
  // Larry reported.
  const [littCollapsed, setLittCollapsed] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      const session = sessionStorage.getItem(LITT_COLLAPSED_KEY);
      if (session !== null) return session === "true";
    } catch {
      // noop
    }
    return false;
  });
  useEffect(() => {
    try {
      sessionStorage.setItem(LITT_COLLAPSED_KEY, String(littCollapsed));
    } catch {
      // ignore
    }
  }, [littCollapsed]);

  // Hideable chat (Larry's ruling, 2026-11-25): beyond collapse, the
  // chat panel can fold away ENTIRELY so the workspace (Code) takes
  // the full width for focused editing; a slim Chat tab on the left
  // edge brings it back. Same session-scoped persistence as collapse:
  // a manual hide sticks for the session, a fresh visit always starts
  // with chat showing — chat is the front door, hiding is a view
  // choice, never a removal (the panel stays mounted, display:none,
  // so the conversation, SSE streams, and drafts survive).
  const LITT_HIDDEN_KEY = "littree:studio:litt-hidden";
  const [littHidden, setLittHidden] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return sessionStorage.getItem(LITT_HIDDEN_KEY) === "true";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      sessionStorage.setItem(LITT_HIDDEN_KEY, String(littHidden));
    } catch {
      // ignore
    }
  }, [littHidden]);

  // Chat lives in exactly ONE place: the left LiTT panel (Larry's rule,
  // 2026-11-12). The bottom command layer and the left/bottom dock
  // switcher were removed entirely — there is no dock-position state
  // anymore, and the old littree:studio:chat-dock storage keys are
  // inert residue that nothing reads.

  // Canonical LiTT active tab — single source of truth shared by the
  // desktop rail, the mobile sheet, and header/activity actions.
  const [littActiveTab, setLittActiveTab] = useState<LiTTTab>("chat");

  // Code-view requests (rail consolidation): entry points that target
  // a surface whose home is now inside the Code box record a request
  // here; the classic CodeWorkspace receives it as a prop and applies
  // it on mount and on every new nonce — no event/timing race with a
  // freshly mounted Code box.
  const [codeViewRequest, setCodeViewRequest] = useState<{
    view: "files" | "run";
    section?: string;
    nonce: number;
  } | null>(null);
  const requestCodeView = useCallback((view: "files" | "run", section?: string) => {
    setDestination("studio");
    setStudioMode("code");
    // Any explicit stage selection exits the Builder surface.
    setWorkSurface("conversation");
    setCodeViewRequest((prev) => ({ view, section, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  // Board mode (B3): the single Files instance relocates onto the board,
  // so the LiTT panel's Files/Components tab has no content while the
  // board is active. If that tab is selected when the board takes over
  // (or an open-files intent lands while it is active), fall back to
  // Chat — the panel must never sit on a tab with no pane behind it.
  //
  // Mockup port fix (2026-11-18): the guard keys on studioShellActive —
  // the board body actually being on screen — NOT on boardActive.
  // boardActive is true whenever a user and project are in scope, in
  // EVERY layout, so the old condition fired in the Regular layout too
  // and instantly reset the LiTT panel's Files tab back to Chat: the
  // Regular Files tab was dead (clicking it never left Chat), exactly
  // as the 2026-11-18 site walk found. In Regular the Files tab has
  // real content behind it (the right rail / panel tab), so the guard
  // must not fire there.
  useEffect(() => {
    if (studioShellActive && (littActiveTab === "files" || littActiveTab === "components")) {
      setLittActiveTab("chat");
    }
  }, [studioShellActive, littActiveTab]);

  // Viewport tier (declared above with the canvas state) drives
  // desktop-rail vs mobile-sheet LiTT presentation — null until first
  // client measurement (SSR-safe — see hook docs).
  const [mobileLittOpen, setMobileLittOpen] = useState(false);
  // On mobile, Studio enters with the LiTT chat surface open. Session-scoped
  // for the same reason as the desktop dock: a manual close sticks for this
  // session, a fresh entry restores it. The composer is never focused
  // automatically, so the on-screen keyboard does not pop.
  const [mobileLittHadStoredPref] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return sessionStorage.getItem(MOBILE_LITT_OPEN_KEY) !== null;
    } catch {
      return false;
    }
  });
  // ACC-06b — entry-surface truthfulness. The legacy router's own
  // resolution decides what this entry IS: entries that canonicalize
  // to the LiTT chat surface (no ?tool=, ?tool=chat / ?tool=home, and
  // the creative tools that normalize to chat) report legacyTool
  // "chat". Every explicitly named surface — ?tool=preview / canvas /
  // design / build / terminal, a ?creator= deep link, the non-studio
  // destinations — reports something else (or nothing), and that
  // surface owns the phone screen on entry: the chat sheet must not
  // open over it. Before this, the entry default below opened the
  // sheet on EVERY fresh mobile entry, and the surface-change effect
  // further down only closes the sheet when the surface changes after
  // mount — so a ?tool=preview deep link landed with the sheet
  // covering the Preview station (a blank-looking page holding only
  // the conversation's cards) while the top bar, seeing chatOpen
  // true, hid its Back to chat button. The way back vanished exactly
  // when it was needed (Larry's screenshots, 2026-11-25).
  //
  // Captured ONCE at mount (same pattern as mobileLittHadStoredPref):
  // the state→URL sync canonicalizes a chat entry's URL to
  // ?tool=preview shortly after mount, so a live read would flip a
  // chat entry into a "tool entry" mid-flight and the sheet would
  // never open on plain chat entries.
  const [entryNamesToolSurface] = useState<boolean>(() => initial.legacyTool !== "chat");
  const mobileLittDefaultAppliedRef = useRef(false);
  useEffect(() => {
    if (mobileLittDefaultAppliedRef.current) return;
    if (viewportTier === null) return;
    mobileLittDefaultAppliedRef.current = true;
    if (!isMobileLitt) return;
    if (mobileLittHadStoredPref) return;
    // A tool-surface entry keeps the sheet closed — the named surface
    // is the visible one, and the top bar's Back to chat (rendered
    // while chatOpen is false) is the labeled way back in.
    if (entryNamesToolSurface) return;
    setMobileLittOpen(true);
  }, [viewportTier, isMobileLitt, mobileLittHadStoredPref, entryNamesToolSurface]);
  useEffect(() => {
    // Only persist once the entry default has been applied — otherwise the
    // mount-time write would immediately masquerade as a stored preference.
    if (!mobileLittDefaultAppliedRef.current) return;
    try {
      sessionStorage.setItem(MOBILE_LITT_OPEN_KEY, String(mobileLittOpen));
    } catch {
      // ignore
    }
  }, [mobileLittOpen]);
  // Mobile density redesign: progressive-disclosure sheet state. Both sheets
  // render only while the mobile chat sheet is open (see mounts below).
  const [mobileBuildOpen, setMobileBuildOpen] = useState(false);
  const [mobileToolsOpen, setMobileToolsOpen] = useState(false);

  // Unified assistant + model selector (chat-bar cleanup, Larry
  // 2026-11-20): the selector's trigger left the composer row — the
  // composer row is text box, + (add), mic, and one clear send button.
  // The selector opens on demand from the chat header menu (desktop
  // Conversation menu → "Assistant & model") and the mobile Tools
  // sheet; CommandStudio owns the open state and renders the popover
  // portaled, anchored to the composer (on narrow viewports the
  // popover renders as a bottom sheet and the anchor is unused).
  const [selectorOpen, setSelectorOpen] = useState(false);
  const [selectorRect, setSelectorRect] = useState<SelectorAnchorRect | null>(null);
  const openSelector = useCallback(() => {
    if (typeof window === "undefined") return;
    const composerEl = document.querySelector("[data-testid='studio-command-composer']");
    const rect = composerEl?.getBoundingClientRect();
    setSelectorRect(
      rect
        ? { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width, height: rect.height }
        : {
            top: window.innerHeight - 96,
            bottom: window.innerHeight,
            left: 16,
            right: window.innerWidth - 16,
            width: Math.max(0, window.innerWidth - 32),
            height: 96,
          },
    );
    setSelectorOpen(true);
  }, []);

  // Workspace-first focus: selecting a real work surface collapses the large
  // welcome/chat panel to the compact rail. Chat stays mounted and one click
  // away through the rail, so this only changes emphasis, not availability.
  // Only USER selections count: the task-binding sync below pre-seeds this
  // tracker when it restores a task's remembered surface, so a restore on
  // entry (or on a task switch) never collapses the panel — Larry's rule
  // (2026-11-12): the panel always shows when Studio opens.
  const previousStageSurfaceRef = useRef<StudioStageSurface>(stageSurface);
  useEffect(() => {
    if (previousStageSurfaceRef.current === stageSurface) return;
    previousStageSurfaceRef.current = stageSurface;
    setLittCollapsed(true);
    setMobileLittOpen(false);
  }, [stageSurface]);
  // Mobile density redesign: opening a tool from the Tools sheet closes both
  // sheets so the chosen tool becomes the one dominant surface (this also
  // fixes the old behavior where tool buttons switched the workspace
  // invisibly behind the open chat sheet).
  const openMobileTool = (fn: () => void) => () => {
    fn();
    setMobileToolsOpen(false);
    setMobileLittOpen(false);
  };

  // F1 history: LiTT used to open on the 64px rail. Larry's rule
  // (2026-11-12) reverses that default: the panel opens EXPANDED as the
  // permanent left column (the Slice B floating overlay stays retired
  // 2026-11-10 — no detached pop-outs). The 64px rail is now only a
  // state the user chooses by collapsing. A stored explicit preference
  // is never overridden.
  const laptopDefaultAppliedRef = useRef(false);
  useEffect(() => {
    if (laptopDefaultAppliedRef.current) return;
    if (viewportTier === null) return;
    laptopDefaultAppliedRef.current = true;
    // No auto-collapse — expanded by default on all desktop tiers.
  }, [viewportTier]);

  // Shell first-run default: the left chat dock is persistent per the
  // spec, so it opens EXPANDED on first run in the shell path. A stored
  // explicit preference always wins (captured at init — the persistence
  // effect above writes on mount, so sessionStorage can't be re-read
  // here). Since 2026-11-12 the expanded start is the shared initializer
  // default on BOTH paths (Larry's always-show rule); this effect stays
  // as the shell path's safety net for the stored-preference case.
  const shellDockDefaultAppliedRef = useRef(false);
  useEffect(() => {
    if (shellDockDefaultAppliedRef.current) return;
    if (viewportTier === null) return;
    shellDockDefaultAppliedRef.current = true;
    if (!studioShellActive) return;
    if (!littCollapsedHadStoredPref) setLittCollapsed(false);
  }, [viewportTier, studioShellActive, littCollapsedHadStoredPref]);

  // Esc collapses the left dock. Skipped while typing in an
  // input/textarea/contenteditable.
  useEffect(() => {
    if (!studioShellActive || littCollapsed) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const target = e.target as HTMLElement | null;
      if (target?.tagName === "INPUT" || target?.tagName === "TEXTAREA" || target?.isContentEditable) return;
      setLittCollapsed(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [studioShellActive, littCollapsed]);

  // Resizable pane widths — persisted to localStorage, clamped to min/max.
  // LiTT chat is the PRIMARY surface — wide default (520px) so the
  // conversation has room to breathe. Range 420–640px.
  // NOTE: littResize feeds the LEGACY overlay panel only — it is never
  // touched by the shell dock. The shell dock has its own width state
  // below (littDockResize) under a separate storage key.
  const littResize = useResizableWidth({
    storageKey: "littree:studio:litt-width",
    defaultWidth: 520,
    minWidth: 420,
    maxWidth: 640,
    direction: "left",
  });
  // Shell left-dock width — 360px default, clamped 300–500px, persisted
  // under its own key so the legacy panel sizing is unaffected.
  const littDockResize = useResizableWidth({
    storageKey: "littree:studio:litt-dock-width",
    defaultWidth: 360,
    minWidth: 300,
    maxWidth: 500,
    direction: "left",
  });

  // Keyboard resize for the left-dock handle: ResizeHandle dispatches
  // "studio:resize-keyboard" on ArrowLeft/ArrowRight. Scoped to the dock
  // handle via its testid so other resize handles are unaffected.
  const dockSetWidth = littDockResize.setWidth;
  const dockWidth = littDockResize.width;
  useEffect(() => {
    const onResizeKey = (e: Event) => {
      const active = document.activeElement;
      if (!(active instanceof HTMLElement) || active.getAttribute("data-testid") !== "litt-dock-resize") return;
      const delta = (e as CustomEvent).detail?.delta;
      if (typeof delta !== "number") return;
      dockSetWidth(dockWidth + delta);
    };
    window.addEventListener("studio:resize-keyboard", onResizeKey as EventListener);
    return () => window.removeEventListener("studio:resize-keyboard", onResizeKey as EventListener);
  }, [dockSetWidth, dockWidth]);
  // Context Drawer: 280–480px open, 0px closed (closed handled by `open` prop).
  // Phase 1: repositioned left-of-center, narrower default (~210px) to act
  // as the contextual secondary panel beside the nav rail.
  const contextResize = useResizableWidth({
    storageKey: "littree:studio:context-width",
    defaultWidth: 210,
    minWidth: 180,
    maxWidth: 320,
    direction: "right",
  });
  // Context Drawer — left-of-center contextual panel (Phase 1 reorientation).
  // Default CLOSED; users open it via the Files/Inspector/Work workspace tabs.
  // The choice persists across reloads.
  const CONTEXT_OPEN_KEY = "littree:studio:context-open";
  const CONTEXT_TAB_KEY = "littree:studio:context-tab";
  const [contextDrawerOpen, setContextDrawerOpen] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      const stored = localStorage.getItem(CONTEXT_OPEN_KEY);
      // Default to closed (false) unless explicitly opened before.
      return stored === "true";
    } catch {
      return false;
    }
  });
  const [contextDrawerTab, setContextDrawerTab] = useState<ContextDrawerTab>(() => {
    if (typeof window === "undefined") return "work";
    try {
      const stored = localStorage.getItem(CONTEXT_TAB_KEY);
      if (stored === "work" || stored === "files" || stored === "inspector" || stored === "assets") return stored;
      return "work";
    } catch {
      return "work";
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(CONTEXT_OPEN_KEY, String(contextDrawerOpen));
    } catch {
      // ignore
    }
  }, [contextDrawerOpen]);
  useEffect(() => {
    try {
      localStorage.setItem(CONTEXT_TAB_KEY, contextDrawerTab);
    } catch {
      // ignore
    }
  }, [contextDrawerTab]);

  // Back to chat — the phone top bar's way home from any tool surface
  // (mobile layout card, 2026-11-19). Also used by the Tools sheet's
  // "Back to chat" row.
  const openMobileChat = useCallback(() => {
    setMobileToolsOpen(false);
    setMobileBuildOpen(false);
    // A full-screen tool surface (the mobile dock) must release when
    // the user goes Back to chat — one surface at a time.
    setDockOpen(false);
    setLittActiveTab("chat");
    setMobileLittOpen(true);
  }, []);

  // Label shown beside Back to chat while a tool surface owns the phone
  // screen — truthful surface names only.
  const mobileSurfaceLabel = (() => {
    if (dockOpen) {
      return (
        { activity: "Activity", files: "Files", checks: "Checks", approvals: "Approvals", terminal: "Terminal", inspector: "Inspector", media: "Media", browser: "Browser" }[dockTab] ??
        "Tools"
      );
    }
    if (destination === "create") {
      return { image: "Image", video: "Video", audio: "Audio", music: "Music", environment: "Environment", game: "Game" }[createMode] ?? "Create";
    }
    if (destination !== "studio") return destination === "assets" ? "Assets" : destination === "agents" ? "Agents" : destination === "missions" ? "Missions" : "More";
    switch (studioMode) {
      case "preview": return "Static View";
      case "code": return "Code";
      case "files": return "Canvas";
      case "media": return "Media";
      case "design": return "Design";
      default: return "Workspace";
    }
  })();

  // Derived booleans for downstream components (must be after state declarations)
  // Activity is an OPEN action. It always opens the bottom dock on the
  // Activity tab, where execution telemetry (tool calls, diffs, checks,
  // approvals) now lives. It never merely flips panel state.
  const handleOpenActivity = useCallback(() => {
    handleOpenDockTab("activity");
  }, [handleOpenDockTab]);

  // Files is an OPEN action (Larry, 2026-11-13): the bottom dock's
  // Files tab and the mobile bottom-nav Files entry are retired, so
  // header / MissionCards / ActionPanel open-files actions all land
  // here. Where "here" is depends on the surface: the LiTT sheet
  // (mobile) opens on its Files tab; in the Regular layout the files
  // live in the right rail (mockup port, 2026-11-18), so the rail's
  // Files tab is selected; anywhere else the LiTT panel opens on its
  // Files tab as before.
  const handleOpenFilesPanel = useCallback(() => {
    if (studioShellActive) {
      // Hybrid (2026-12-17): Files is a board panel at every width —
      // summon it (on the phone stack this pulls the board sheet up
      // over the chat). The mobile sheet routing below belongs to
      // the Regular layout only.
      summonBoardPanel("files");
    } else if (isMobileLitt) {
      setMobileToolsOpen(false);
      setMobileLittOpen(true);
      setLittActiveTab("files");
    } else if (!studioShellActive) {
      // Rail consolidation: Files' home is the Code box's Files view.
      requestCodeView("files");
    } else {
      setLittCollapsed(false);
      setLittActiveTab("files");
    }
  }, [isMobileLitt, studioShellActive, requestCodeView, summonBoardPanel]);

  // Listen for "Ask LiTT" events from Canvas and other surfaces.
  // Opens LiTT, switches to Chat, and optionally pre-fills the composer
  // with context from the requesting surface.
  //
  // F1 (Slice A): detail may carry a structured `selection`
  // (StudioSelectionPayload, canonical in StudioContext). It is pinned
  // to the ACTIVE worktab (session-scoped, survives tab switches) and
  // mirrored into the preview selection so the composer context chips
  // (Slice B) and the legacy context line stay in sync. Dispatchers that
  // send only { prompt } (LiTEmptyState, StudioPreviewPanel) keep working
  // unchanged.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as
        | { context?: string; prompt?: string; selection?: StudioSelectionPayload; autoSend?: boolean }
        | undefined;
      if (studioShellActive) {
        // Shell: Ask LiTT reveals the chat — the fixed left column,
        // the only chat surface. On the phone stack that means
        // putting the board sheet back down; the column itself is
        // always mounted.
        setBoardNarrowOpen(false);
        setLittCollapsed(false);
      } else if (isMobileLitt) {
        setMobileLittOpen(true);
      } else {
        setLittCollapsed(false);
      }
      setLittActiveTab("chat");
      if (detail?.prompt) {
        // ACC-05 item 4: an explicit ACTION surface (Static View
        // Publish) marks its request autoSend — the prompt is SENT
        // through the same composer send path a user's own send takes
        // (the deploy still pauses at the ApprovalCard gate), not
        // merely drafted into the composer. Drafting left the Publish
        // click reading as a no-op (Acceptance Run 1 on 8935b2a9).
        // Plain ask-litt intents keep draft semantics: pre-fill, the
        // user confirms. If no sender is mounted yet, fall back to
        // drafting rather than dropping the request.
        const sender = detail.autoSend ? composerSendRef.current : null;
        if (sender) {
          const prompt = detail.prompt;
          void (async () => {
            const result = await sender(prompt).catch(() => null);
            // PR #1114 Greptile thread 3: a send the conversation
            // refuses (busy with another run → { accepted: false })
            // must not silently vanish — Publish stays enabled during
            // a build, so the click lands here. Fall back to the same
            // draft the no-sender path uses, so the deploy request is
            // retained in the composer for the user to send when the
            // current run finishes.
            if (!result || (result as { accepted?: boolean }).accepted !== true) {
              setComposerValue(prompt);
            }
          })();
        } else {
          setComposerValue(detail.prompt);
        }
      }
      if (detail?.selection) {
        // Read the active task id fresh (no stale closure): the shell keeps
        // the execution store's activeTaskId in sync on every switch/bind.
        const activeTaskId = useExecutionStore.getState().activeTaskId;
        const stamped: StudioSelectionPayload = {
          ...detail.selection,
          worktabId: activeTaskId ?? undefined,
        };
        if (activeTaskId) {
          setWorktabSelection(activeTaskId, stamped);
        }
        // Pass the FULL payload (never the legacy mirror): the send path
        // attaches label + sourceFile/route to the real LLM request.
        setPreviewSelection(stamped);
      }
    };
    window.addEventListener("studio:ask-litt", handler);
    return () => window.removeEventListener("studio:ask-litt", handler);
  }, [isMobileLitt, setWorktabSelection, studioShellActive]);

  useEffect(() => {
    const prompt = takeFirstRunPrompt(searchParams.get("prompt"));
    if (!prompt) return;
    setComposerValue((current) => (current.trim() ? current : prompt));
    markFirstRunPromptConsumed();
    if (studioShellActive) {
      // The prompt lands in the column's composer; on the phone
      // stack the board sheet stays down so the chat owns the screen.
      setBoardNarrowOpen(false);
      setLittCollapsed(false);
    } else if (isMobileLitt) {
      // ACC-06b: the prompt still lands in the composer, but on a
      // tool-surface entry (?tool=preview&prompt=…) the sheet stays
      // closed — the named surface owns the screen, and Back to chat
      // in the top bar opens the sheet with the prompt waiting in it.
      if (!entryNamesToolSurface) setMobileLittOpen(true);
    } else {
      setLittCollapsed(false);
    }
    setLittActiveTab("chat");
  }, [searchParams, isMobileLitt, studioShellActive, entryNamesToolSurface]);

  // Canvas ActionPanel events — the studio.* ArtifactActions execute
  // client-side: executeAction dispatches these DOM events and the owning
  // surfaces react. Deploy routes through the existing ask-litt path
  // (pre-fill the composer, user confirms before the agent run starts);
  // the deploy itself still goes through the ApprovalCard gate.
  useEffect(() => {
    const openDock = (e: Event) => {
      const tab = (e as CustomEvent).detail?.tab as StudioDockTab | "files" | undefined;
      if (tab === "files") {
        // The dock's Files tab is retired — open-files intents land on
        // the LiTT panel's top-row Files tab instead.
        handleOpenFilesPanel();
        return;
      }
      if (tab === "activity" || tab === "terminal" || tab === "inspector" || tab === "media" || tab === "browser") {
        // Agent intents preselect only — they never open the dock
        // (Phase 0). The dock opens only by the user's hand. For
        // "browser" the preselection highlights the dock's Browser
        // launcher tab; the side dock itself opens only by hand too.
        handlePreselectDockTab(tab);
      }
    };
    const requestDeploy = (e: Event) => {
      // The Deploy surface passes the user's chosen target; the prompt
      // names it so the agent calls project.deploy with that target and
      // the approval card can name it before anything publishes.
      // ACC-05 item 4: an autoSend flag from the source surface (Static
      // View Publish) passes through — that click IS the user's
      // publish confirmation, so the request is sent, not drafted.
      const deployDetail = (e as CustomEvent).detail as { target?: string; autoSend?: boolean } | undefined;
      const target = deployDetail?.target;
      window.dispatchEvent(
        new CustomEvent("studio:ask-litt", {
          detail: {
            prompt:
              target === "netlify"
                ? "Deploy this project to Netlify"
                : "Deploy this project to production",
            ...(deployDetail?.autoSend ? { autoSend: true } : {}),
          },
        }),
      );
      // ACC-01 F8b: in the board shell the ask-litt handler only sets
      // composer state — the chat itself was never brought forward,
      // so the pre-filled deploy request sat somewhere the user
      // wasn't looking at and the click read as a silent no-op. In
      // the hybrid the chat column is always in front of the user;
      // the chat summon's only job is the narrow stack, where it
      // returns from the full-screen board to the chat.
      if (studioShellActive) {
        summonBoardPanel("chat");
      }
    };
    // Open a file from the ActionPanel's file tree: switch to the LiTT
    // panel's Files tab (the dock's Files tab is retired). The
    // StudioProjectFiles instances listen for the same event and
    // select the file themselves when the project matches.
    const openFile = (e: Event) => {
      const detail = (e as CustomEvent).detail as { projectId?: string; path?: string } | undefined;
      if (typeof detail?.path !== "string" || detail.path.length === 0) return;
      // Board mode (B3): Files lives on the board — the board's Files
      // panel and the Code panel answer this event themselves, and the
      // LiTT panel has no Files tab to route to.
      if (boardActive) return;
      handleOpenFilesPanel();
    };
    window.addEventListener(STUDIO_EVENT_OPEN_DOCK, openDock);
    window.addEventListener(STUDIO_EVENT_REQUEST_DEPLOY, requestDeploy);
    window.addEventListener(STUDIO_EVENT_OPEN_FILE, openFile);
    return () => {
      window.removeEventListener(STUDIO_EVENT_OPEN_DOCK, openDock);
      window.removeEventListener(STUDIO_EVENT_REQUEST_DEPLOY, requestDeploy);
      window.removeEventListener(STUDIO_EVENT_OPEN_FILE, openFile);
    };
  }, [handlePreselectDockTab, handleOpenFilesPanel, boardActive, studioShellActive, summonBoardPanel]);

  // Dock open helpers — both are OPEN actions (switch tab + ensure
  // open), never a toggle-closed. The dock's own close button and the
  // header dock toggle close it. Inspector and Terminal live in the
  // dock; Files lives in the LiTT panel's top row (the dock's Files
  // tab is retired); the permanent left ContextDrawer is gone on
  // desktop. Opening/closing the dock must not change the active surface.
  const handleOpenContextFiles = useCallback(() => {
    handleOpenFilesPanel();
  }, [handleOpenFilesPanel]);
  const handleOpenContextInspector = useCallback(() => {
    handleOpenDockTab("inspector");
  }, [handleOpenDockTab]);

  // Keyboard shortcuts: Ctrl+Shift+A opens the dock Activity tab;
  // Cmd/Ctrl+J toggles the dock.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing = target?.tagName === "INPUT" || target?.tagName === "TEXTAREA" || target?.isContentEditable;
      if (
        event.ctrlKey &&
        event.shiftKey &&
        event.key.toLowerCase() === "a"
      ) {
        event.preventDefault();
        handleOpenActivity();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "j" && !typing) {
        // Don't hijack when xterm has focus — the terminal owns its keys.
        if (document.activeElement?.closest(".xterm")) return;
        event.preventDefault();
        handleToggleDock();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleOpenActivity, handleToggleDock]);

  const [cameraDock, setCameraDock] = useState<{ open: boolean; pos: DockPosition }>({ open: false, pos: "top-right" });
  const [cameraStatus, setCameraStatus] = useState<string>("idle");
  const [screenDock, setScreenDock] = useState<{ open: boolean; pos: DockPosition }>({ open: false, pos: "bottom-left" });
  const [livePanelOpen, setLivePanelOpen] = useState(false);
  const [canvasOpen, setCanvasOpen] = useState(false);
  const [pendingCanvasAction, setPendingCanvasAction] = useState<ArtifactAction | null>(null);
  const [workspaceRevision, setWorkspaceRevision] = useState(0);
  // Stable callback identities for StudioProjectFiles / StudioInspector.
  // Inline arrows at those mount points previously recreated
  // StudioProjectFiles' loadDirectory on every CommandStudio render,
  // re-firing its panel-wiping load effect — the Files panel reloaded
  // on every 15 s capabilities/runtime poll. refreshCapabilities itself
  // changes identity whenever runtime state changes, so it is routed
  // through a ref to keep handleWorkspacePrepared stable.
  const refreshCapabilitiesRef = useRef(refreshCapabilities);
  useEffect(() => {
    refreshCapabilitiesRef.current = refreshCapabilities;
  }, [refreshCapabilities]);
  const handleWorkspaceRevision = useCallback(() => {
    setWorkspaceRevision((value) => value + 1);
  }, []);
  // When the last successful FILE SAVE landed (hand edits in the code
  // editor). Distinct from handleWorkspaceRevision, which also fires
  // for run-driven mutations: only a user save supersedes the settled
  // failure record in the header pill (Duet defect #4).
  const [lastFileSaveAt, setLastFileSaveAt] = useState<number | null>(null);
  const handleFileSaved = useCallback(() => {
    handleWorkspaceRevision();
    setLastFileSaveAt(Date.now());
  }, [handleWorkspaceRevision]);
  const handleWorkspacePrepared = useCallback(() => {
    void refreshCapabilitiesRef.current();
  }, []);
  const [healthRunTrigger, setHealthRunTrigger] = useState(0);
  // viewportTier/layout state declared with the shell block above.

  // Files panel state is now managed by the Context Drawer (Phase C2).
  // The old filesPanelOpen state has been replaced by contextDrawerOpen + contextDrawerTab.

  // New-project dialog state lives up here (not with the other project
  // creation logic below) because the conversation controller references
  // openProjectNameDialog and must be declared after it — same TDZ rule
  // as handleRouteTool.
  const [projectCreateError, setProjectCreateError] = useState<string | null>(null);
  const [projectNameDialogOpen, setProjectNameDialogOpen] = useState(false);

  const openProjectNameDialog = useCallback(() => {
    setProjectCreateError(null);
    setProjectNameDialogOpen(true);
  }, []);

  // handleRouteTool must be declared before useStudioConversation so the
  // conversation controller can reference it without a TDZ error.
  const handleRouteTool = useCallback((tool: StudioTool, command = "") => {
    if (tool === "camera") {
      setCameraDock((v) => ({ ...v, open: true }));
      return;
    }
    if (tool === "screen") {
      setScreenDock((v) => ({ ...v, open: true }));
      return;
    }
    const mapped = ["image", "video", "audio", "music"].includes(tool)
      ? mapMediaIntentToDestination(tool as "image" | "video" | "audio" | "music")
      : mapLegacyToolToDestination(tool, command);
    setDestination(mapped.destination);
    if (mapped.destination === "studio") {
      setStudioMode((mapped.mode as StudioMode) ?? "work");
      // Phase 2: tool routes into Canvas & Design preselect its mode.
      const cdMode = toolParamToCanvasDesignMode(tool);
      if (cdMode) setCanvasDesignMode(cdMode);
      // Explicit Build route → builder surface. Routes that only open a
      // drawer overlay (e.g. terminal) preserve the active surface —
      // everything else returns to the conversation.
      if (tool === "build") setWorkSurface("builder");
      else if (!mapped.openDrawer) setWorkSurface("conversation");
    }
    if (mapped.destination === "create") {
      setCreateMode((mapped.mode as CreateMode) ?? "image");
      if (command.trim() && (tool === "image" || tool === "video")) {
        try {
          sessionStorage.setItem(`litlabs:${tool}:draft`, JSON.stringify({ prompt: command.trim() }));
          // Remount the already-active creator so its mount-only draft
          // effect picks up the new prompt. No-op when it mounts fresh.
          setCreatorDraftEpoch((n) => n + 1);
        } catch {
          // Draft handoff is best-effort; the creator remains usable if storage is unavailable.
        }
      }
    }
    if (mapped.destination === "missions") setMissionMode((mapped.mode as MissionMode) ?? "overview");
    if (mapped.destination === "more") setMoreMode((mapped.mode as MoreMode) ?? "plugins");
    if (mapped.openDrawer) {
      const terminalNeedsExplicitConnect =
        mapped.openDrawer === "terminal" && capabilities.terminalStatus !== "connected" && !command;
      if (!terminalNeedsExplicitConnect) {
        if ((mapped.openDrawer as string) === "files") {
          // The dock's Files tab is retired — a files drawer intent
          // (runtime payloads can carry "files" even though the typed
          // DrawerTab union no longer does) opens the LiTT panel's
          // top-row Files tab.
          handleOpenFilesPanel();
        } else {
          // handleOpenDockTab routes to a stage surface while the shell
          // owns the workspace; classic mode still opens the bottom dock.
          handleOpenDockTab(mapped.openDrawer as StudioDockTab);
        }
      }
    }
    if (mapped.openInspector) {
      handleOpenContextInspector();
      handleOpenInspectorTab(mapped.openInspector);
    }
    // Shell: studio workspace modes select the corresponding stage surface.
    if (studioShellActive && mapped.destination === "studio" && !mapped.openDrawer && !mapped.openInspector) {
      const surface = modeToStageSurface(mapped.mode);
      if (surface) openStageSurface(surface);
    }
    setPendingCommand(command);
  }, [capabilities.terminalStatus, handleOpenContextInspector, handleOpenDockTab, handleOpenFilesPanel, studioShellActive, openStageSurface, handleOpenInspectorTab]);

  // One-chat entry chips retired (board-only cleanup, 2026-11-14):
  // the creation-type chips no longer render in the empty state, so
  // their in-place routing went with them. The content types live on
  // the board (Media / Code / Preview / Canvas & Design panels) and
  // ?creator= deep links still resolve at the page level.

  // P1-1: the chat image intent ("generate an image of X") opens the REAL
  // Image Studio — the create destination's ImageTool — with the user's
  // prompt prefilled. This is what "Opening the image generator." promises.
  // Deliberately separate from handleRouteTool: the legacy "image" tool id
  // normalizes to the chat surface, not the creator.
  const handleOpenImageStudio = useCallback((prompt: string) => {
    setImageStudioPrompt(prompt || null);
    setCreateMode("image");
    setDestination("create");
  }, []);

  const handleOpenVideoStudio = useCallback((prompt: string) => {
    setVideoStudioPrompt(prompt || null);
    setCreateMode("video");
    setDestination("create");
  }, []);

  // One-chat music flow (ART-20261111-035): the chat music intent opens
  // the real Music Studio with the request staged — the pane itself
  // carries no prompt box, so the staged draft is how requests arrive.
  const handleOpenMusicStudio = useCallback((prompt: string) => {
    setMusicStudioPrompt(prompt || null);
    setCreateMode("music");
    setDestination("create");
  }, []);

  // A prefilled image prompt only lives while the create destination is
  // active — leaving clears it so a later Image Studio visit starts clean.
  useEffect(() => {
    if (destination !== "create") {
      setImageStudioPrompt(null);
      setVideoStudioPrompt(null);
      setMusicStudioPrompt(null);
    }
  }, [destination]);

  // The single conversation controller — calls canonical V12 API.
  const conversation = useCanonicalConversation({
    onRouteToolAction: handleRouteTool,
    onRouteInspectorAction: (tab) => {
      handleOpenInspectorTab(tab);
      handleOpenContextInspector();
    },
    onRunHealthChecks: () => {
      // Open the checks panel and trigger run-all
      setInspectorTab("checks");
      handleOpenContextInspector();
      setHealthRunTrigger((n) => n + 1);
    },
    onOpenProjectNameDialog: openProjectNameDialog,
    onOpenImageStudio: handleOpenImageStudio,
    onOpenVideoStudio: handleOpenVideoStudio,
    onOpenMusicStudio: handleOpenMusicStudio,
    // The URL's explicit ?project= is authoritative the instant it's present —
    // capabilities.projectId is resolved by an async fetch that can still be
    // in flight (or, if it started before the URL param was readable, can
    // resolve to the wrong project via resolveCurrentProject's "most
    // recently updated project" fallback). Racing a brand-new conversation
    // create against that fallback attaches it to a stale, unrelated
    // project, which then desyncs the single (non-per-conversation)
    // revision counter and surfaces as a spurious "stale revision" 409 on
    // the very first message. The explicit URL project always wins here;
    // capabilities.projectId is only used when no project is named in the URL.
    serverProjectId: activeProjectId ?? capabilities.projectId,
    cameraState: { active: cameraDock.open, status: cameraStatus },
    previewSelection,
    // Shared capabilities — the hook must not start a second poll stack.
    capabilities,
  });

  const studioTasks = useStudioTasks(boardProjectId);

  // Two-stage pop-outs for LiTT's work itself (Larry, 2026-11-25;
  // repair 2026-12-05): while a run is active, the pop-up area shows
  // a small work peek (WorkPeekCard) that never auto-expands — the
  // #1124 system only ever peeked Browser opens, so ordinary work
  // (reads, edits, builds) produced no peek at all. The stage is
  // per-run: a fresh run always starts at the peek, however the
  // previous run's peek was left (expanded or dismissed).
  const workActive = executionRunning || conversation.busy;
  const [workPeekStage, setWorkPeekStage] = useState<"peek" | "expanded" | "dismissed">("peek");
  // Completion state (Larry, 2026-12-11): when a run finishes, the
  // peek stays as a small Done card with View result until the user
  // dismisses it or a new run starts — never auto-expands.
  const [workPeekFinished, setWorkPeekFinished] = useState(false);
  const workActivePrevRef = useRef(false);
  useEffect(() => {
    if (workActive && !workActivePrevRef.current) {
      setWorkPeekStage("peek");
      setWorkPeekFinished(false);
    }
    if (!workActive && workActivePrevRef.current) setWorkPeekFinished(true);
    workActivePrevRef.current = workActive;
  }, [workActive]);
  const workPeekVisible = workActive || workPeekFinished;
  // Live preview window above chat (Larry spec, 2026-12-12): the
  // actual site being built, embedded above the composer while LiTT
  // works, detachable to his small PiP, fullscreen, or collapsed.
  // Opens on its own when a build/edit run starts in a project;
  // closing dismisses it until the next run or the Show live site tap.
  const [livePreviewOpen, setLivePreviewOpen] = useState(false);
  // Live Site card names the SITE, not the chat project (Larry
  // 2026-12-13: card read "LiTT Chat" over the dog site). Title comes
  // from the built page itself; project name is only a fallback.
  const [liveSiteTitle, setLiveSiteTitle] = useState<string | null>(null);
  useEffect(() => {
    const pid = boardProjectId;
    if (!pid) { setLiveSiteTitle(null); return; }
    let cancelled = false;
    fetch(`/api/preview/${encodeURIComponent(pid)}/index.html`, { credentials: "include" })
      .then((r) => (r.ok ? r.text() : ""))
      .then((html) => {
        if (cancelled) return;
        const m = html.match(/<title[^>]*>([^<]+)<\/title>/i);
        const t = m?.[1]?.replace(/\s+/g, " ").trim();
        setLiveSiteTitle(t && t.length > 2 ? t : null);
      })
      .catch(() => { if (!cancelled) setLiveSiteTitle(null); });
    return () => { cancelled = true; };
  }, [boardProjectId, workspaceRevision]);
  const [livePreviewDismissed, setLivePreviewDismissed] = useState(false);
  // Larry 2026-12-13: no permanent bottom windows. Live View opens
  // only on his tap; approval and browsing pop up when needed.
  const livePreviewVisible = Boolean(boardProjectId) && livePreviewOpen && !livePreviewDismissed;
  // Browsing always on (Larry, 2026-12-13); no toggle in chat.
  useEffect(() => { setWebBrowsingEnabled(true); }, []);
  const executionEvents = useExecutionStore((s) => s.events);
  const browsingActive = executionRunning && [...executionEvents].reverse().find((e) => e.toolId)?.toolId !== undefined && /^(web\.|browser\.|search\.)/.test([...executionEvents].reverse().find((e) => e.toolId)?.toolId ?? "");
  const refreshTasks = studioTasks.refresh;
  const taskSeededRef = useRef<string | null>(null);

  // Item 5a — the Activity truth is the persisted action_events log of the
  // current conversation's run. The existing studio_tasks mapping carries it
  // (activeActionRunId while working, latestActionRunId after settle); no
  // parallel mapping is introduced.
  // ACC-06a item 4: the approval gate this session may SEE and ACT
  // on. The store's pendingApproval is global, but a gate belongs to
  // the conversation (project) whose run requested it — every
  // approval surface below renders this scoped value, never the raw
  // store gate, so another project's gate cannot render or be
  // actioned here (not even for the frames before the
  // project-isolation reset effect runs).
  const visiblePendingApproval = approvalForConversation(pendingApproval, conversation.selectedConversationId);
  // Approval surfacing (2026-12-11 dog-grooming proof): the whole-build
  // approval card sat below the fold for 12 minutes while the PiP read
  // "Planning" — a real user misses that LiTT is waiting on them. A
  // waiting gate now (a) forces the small PiP visible in its
  // approval-needed state, (b) scrolls the card into view once when
  // the gate appears, and (c) PiP tap lands on the card itself.
  const approvalWaiting = approvalAwaitingDecision(visiblePendingApproval, approvalPhase);
  const scrollApprovalCardIntoView = useCallback(() => {
    if (typeof document === "undefined") return;
    const card = document.getElementById("studio-approval-card");
    if (!card) return;
    card.scrollIntoView?.({ behavior: "smooth", block: "center" });
    const approve = card.querySelector<HTMLButtonElement>("button:not([disabled])");
    approve?.focus({ preventScroll: true });
  }, []);
  const approvalGateId = visiblePendingApproval?.pausedRunId ?? null;
  const scrolledGateRef = useRef<string | null>(null);
  useEffect(() => {
    if (!approvalWaiting || !approvalGateId) return;
    if (scrolledGateRef.current === approvalGateId) return;
    scrolledGateRef.current = approvalGateId;
    // On mobile the PiP + card live inside the chat surface — a gate
    // arriving while a tool surface (preview/code) is open must
    // surface the chat once, or the cue exists but is not visible.
    // In the hybrid the card lives in the fixed chat column: on the
    // phone stack the board sheet goes back down. In Regular the
    // mobile chat sheet opens instead.
    if (studioShellActive) {
      setBoardNarrowOpen(false);
    } else if (isMobileLitt) {
      setMobileLittOpen(true);
      setLittActiveTab("chat");
    }
    const timer = setTimeout(scrollApprovalCardIntoView, 80);
    return () => clearTimeout(timer);
  }, [approvalWaiting, approvalGateId, scrollApprovalCardIntoView, isMobileLitt, studioShellActive]);

  const activityTask = studioTasks.tasks.find((task) => task.conversationId === conversation.selectedConversationId);
  const activityRunId = activityTask?.activeActionRunId ?? activityTask?.latestActionRunId ?? null;

  // Phase 4 — project isolation: the URL's explicit ?project= is
  // authoritative the instant it's present (capabilities.projectId can
  // lag a refresh behind), so project-scoped runtime state resets the
  // moment the switch lands, not after the capabilities round-trip.
  useProjectIsolation(activeProjectId ?? capabilities.projectId, userId);


  useEffect(() => {
    const conversationId = conversation.selectedConversationId;
    if (!conversationId) return;
    const matching = studioTasks.tasks.find((task) => task.conversationId === conversationId);
    if (matching && matching.id !== studioTasks.activeTaskId) {
      studioTasks.setActiveTaskId(matching.id);
      // F1: keep the execution store's active task id aligned too, so
      // event tagging + ask-litt selection attribution follow the tab.
      useExecutionStore.getState().setActiveTaskId(matching.id);
    }
  }, [conversation.selectedConversationId, studioTasks]);

  // Existing conversations are adopted into the durable task model once per
  // project. This avoids creating a new conversation/task on every message,
  // while giving pre-Worktab projects a real task immediately.
  useEffect(() => {
    const conversationId = conversation.selectedConversationId;
    if (!boardProjectId || !conversationId || studioTasks.loading) return;
    // Optimistic send placeholders ("pending_<req>") are client-only ids —
    // the server has no conversation row to bind yet, so adopting here is a
    // guaranteed 403. The canonical id replaces the selection when the
    // conversation POST resolves, and this effect re-runs for it.
    if (isOptimisticConversationId(conversationId)) return;
    if (studioTasks.tasks.some((task) => task.conversationId === conversationId)) return;
    if (taskSeededRef.current === conversationId) return;
    taskSeededRef.current = conversationId;
    const selected = conversation.conversations.find((item) => item.id === conversationId);
    void studioTasks.createTask({
      // Untitled conversations stay explicitly first-run until the first
      // prompt gives the task a meaningful name.
      title: resolveAdoptedTaskTitle(
        selected?.title,
        studioTasks.tasks.map((task) => task.title),
      ),
      taskType: "general",
      conversationId,
    });
  }, [boardProjectId, conversation.selectedConversationId, conversation, studioTasks]);

  const activateStudioTask = useCallback(async (task: StudioTask) => {
    const activated = await studioTasks.activateTask(task.id, "studio");
    if (!activated?.conversationId || activated.conversationId === conversation.selectedConversationId) return;
    conversation.selectConversation(activated.conversationId);
    await conversation.loadMessages(activated.conversationId);
  }, [conversation, studioTasks]);

  const createStudioTask = useCallback(async () => {
    const task = await studioTasks.createTask({ title: "New conversation", taskType: "general" });
    if (!task?.conversationId) return;
    // Duplicate-row guard (Larry's photographed duplicate "New
    // conversation" rows, 2026-11-25): this task already owns the
    // conversation, so mark it seeded BEFORE selecting — otherwise
    // the adoption effect above can fire for the same conversation
    // in a render where the task list has not caught up yet and
    // issue a second createTask POST for it. The server adoption is
    // idempotent and the list dedupes by conversation, but the
    // client must not ask twice in the first place.
    taskSeededRef.current = task.conversationId;
    conversation.selectConversation(task.conversationId);
    await conversation.loadMessages(task.conversationId);
  }, [conversation, studioTasks]);

  const closeStudioTask = useCallback(async (task: StudioTask) => {
    await studioTasks.closeTask(task.id);
  }, [studioTasks]);

  useEffect(() => {
    if (!conversation.busy) {
      void refreshTasks();
      return;
    }
    // Item 5a — a new run attaches its actionRunId to the conversation's
    // studio task server-side just after the send is accepted. Refresh
    // once the run is underway so the Activity panel can resolve the run
    // id (and read its persisted events) during the run, not only after.
    const timer = setTimeout(() => { void refreshTasks(); }, 4000);
    return () => clearTimeout(timer);
  }, [conversation.busy, refreshTasks]);

  const launchpadState = useMemo(
    () => deriveFirstMissionLaunchpadState({
      runtime: runtimeState,
      runtimeLoading: runtime ? runtime.loading || capabilitiesLoading : true,
      runtimeError: runtime?.error,
      providerHealth: capabilitiesLoading ? undefined : modelHealth,
      inspection: conversation.busy ? {
        status: "running" as const,
        toolResults: [],
        persistedAssistantResponse: false,
      } : undefined,
    }),
    [runtimeState, runtime, capabilitiesLoading, modelHealth, conversation.busy],
  );

  // ── LiTT Live realtime session ──
  const liveSession = useLiTTRealtimeSession();

  // Sync destination -> URL ?tool= (canonical: tool=chat).
  // The canonical route is always ?tool=chat — LiTT routes the work
  // itself (auto). Workspace stages (code, canvas, preview) get their
  // own ?tool= value for deep-linking. Any stray ?mode= is dropped:
  // there is no user-facing mode choice.
  useEffect(() => {
    // Viewport-tier race (2026-12-30 reload kink): before the tier
    // resolves, studioShellActive is false, so this effect fell into
    // the legacy branch and wrote tool=preview (the default studio
    // mode) into a tool=chat URL; when the shell then activated, the
    // deep-link effect read our own write as an explicit preview
    // request and summoned the Board over casual chat on reload.
    // Write nothing until the tier settles — the next pass
    // canonicalizes with the shell state known.
    if (destination === "studio" && viewportTier === null) return;
    const activeMode =
      destination === "studio" ? studioMode :
      destination === "create" ? createMode :
      destination === "more" ? moreMode :
      undefined;
    const legacyTool = destinationToLegacyTool(destination, activeMode, workSurface);
    try {
      localStorage.setItem("littree:studio:tool", legacyTool);
    } catch {
      // ignore
    }
    // Build the target URL with ?tool=
    const params = new URLSearchParams(searchParams.toString());
    // Pin the active project into the URL: explicit ?project= (or the
    // first-run handoff) wins; otherwise the server-resolved project
    // (capabilities) is written back so context is durable across
    // refresh and surface navigation instead of silently re-resolving
    // to a different project (audit ART-20261111-082). While a create /
    // switch navigation is still committing, its target is the explicit
    // selection: it outranks BOTH the not-yet-refreshed capabilities
    // value and the stale ?project= the URL still carries from the
    // previously open project — ranking it only above capabilities left
    // the common case (creating while another project is open) to the
    // stale param, whose replace landed last (ACC-03 item 6; Greptile
    // PR #1109).
    const pendingProjectId = pendingProjectNavigationRef.current;
    if (
      shouldClearPendingProjectNavigation(
        pendingProjectId,
        searchParams.get("project"),
        capabilities.projectId,
      )
    ) {
      pendingProjectNavigationRef.current = null;
    }
    const projectId = resolveActiveProjectIdForUrl(
      pendingProjectId ?? searchParams.get("project"),
      pendingProjectId ?? capabilities.projectId ?? conversationAttachProjectId,
    );
    if (projectId) params.set("project", projectId);
    params.delete("prompt");

  // Canonical: always tool=chat for the LiTT conversation surface.
    // Workspace stages (code/canvas/preview) get their own tool value.
    // The create destination (Image Studio et al) is deep-linkable via
    // ?creator=<mode> — the ONLY URL route into the creator surfaces.
    // Writing ?tool=image here would NOT round-trip: legacy creative
    // tool URLs normalize to the chat surface on load by design.
    if (destination === "create") {
      params.delete("tool");
      params.set("creator", createMode);
    } else if (destination === "studio" && studioShellActive && workSurface !== "builder") {
      // Shell: the URL names the station the center actually renders —
      // but chat-only entry is tool=chat, never the default preview
      // station. Writing tool=preview here made the deep-link effect
      // treat our own canonicalization as an explicit preview request
      // and summon the Board (with its failed-preview empty state)
      // over plain casual chat (Larry, 2026-12-30: "what's up"
      // started going to Preview and failed).
      // The front Board panel names the tool (phone test
      // 2026-12-30): Images/Code open must read tool=images/code,
      // never the stale stage's tool=preview. On a reload landing
      // chat-first, the readied panel's tool stays in the URL so
      // the Board state/tab survives the reload and one tap
      // reopens the same tab — chat still rules the landing.
      const frontTool = boardPanelToToolParam(boardFrontPanelId);
      params.set(
        "tool",
        !boardCollapsed
          ? frontTool ?? stationToToolParam(stageSurface)
          : entryNavigationType === "reload" && frontTool && frontTool !== "chat"
            ? frontTool
            : "chat",
      );
      params.delete("creator");
    } else {
      params.set("tool", legacyTool);
      params.delete("creator");
    }
    // Drop any ?mode=: the router always behaves as auto, and mode is
    // never a user-facing choice. Also preserve agent and conversation params.
    params.delete("mode");
    // Preserve agent param if present
    const agent = searchParams.get("agent");
    if (agent) params.set("agent", agent);
    const target = `${pathname}${params.toString() ? `?${params.toString()}` : ""}`;
    const current = `${pathname}${searchParams.toString() ? `?${searchParams.toString()}` : ""}`;
    if (target !== current) {
      // Mark the URL we are about to write so the URL→state effect can
      // recognize the echo and not re-apply it as a navigation.
      lastWrittenUrlRef.current = params.toString();
      router.replace(target, { scroll: false });
    }
    // capabilities.projectId is a dep so the resolved project is pinned
    // into the URL as soon as resolution completes, not only on the next
    // destination change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [destination, studioMode, createMode, moreMode, workSurface, pathname, router, studioShellActive, stageSurface, boardCollapsed, capabilities.projectId, conversationAttachProjectId, searchParams, viewportTier, boardFrontPanelId, entryNavigationType]);

  // Handle legacy "studio:switch-tool" events emitted from inside tools.
  useEffect(() => {
    const handler = (e: Event) => {
      const tool = (e as CustomEvent<string>).detail as StudioTool;
      if (!tool) return;
      handleRouteTool(tool);
    };
    window.addEventListener("studio:switch-tool", handler);
    return () => window.removeEventListener("studio:switch-tool", handler);
  }, [handleRouteTool]);

  // Handle canvas action execution from chat.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<ArtifactAction>).detail;
      if (detail) {
        setPendingCanvasAction(detail);
        setCanvasOpen(true);
      }
    };
    window.addEventListener("canvas:execute-action", handler);
    return () => window.removeEventListener("canvas:execute-action", handler);
  }, []);

  const [creatingProject, setCreatingProject] = useState(false);
  // Submission key bound to the name fingerprint: an identical retry
  // (lost response, transient failure) reuses it; an edit, cancel or
  // reopened dialog mints a fresh one.
  const createSubmissionRef = useRef<CreateSubmission | null>(null);

  // Phase 0 (chat-first redesign, Larry 2026-11-14): the bottom dock NEVER
  // auto-opens. A chat send / run start must not change dock open state in
  // either layout — the dock opens only by the user's hand (header toggle,
  // the collapsed strip, Cmd/Ctrl+J, Esc, explicit drawer deep links). Run
  // progress stays visible on the collapsed strip's activity pulse dot.
  // (The busy-edge auto-reveal effect that used to live here is deleted.)

  // ── Auto-switch workspace to Media when LiTT generates an artifact ──
  // When a new assistant message contains an image/video/music artifact,
  // automatically switch the workspace to the Media tab so the user can
  // see the result. This is invariant 10: generated artifacts automatically
  // open the correct workspace surface.
  const prevMessageCountRef = useRef(conversation.messages.length);
  useEffect(() => {
    const newCount = conversation.messages.length;
    if (newCount <= prevMessageCountRef.current) {
      prevMessageCountRef.current = newCount;
      return;
    }
    // Check the newest messages for artifact indicators
    const newMessages = conversation.messages.slice(prevMessageCountRef.current);
    prevMessageCountRef.current = newCount;
    const hasImageArtifact = newMessages.some((m) => {
      const content = typeof m.content === "string" ? m.content : "";
      return content.includes("data:image") || content.includes("/api/media/") ||
             content.includes("![") || content.includes('"type":"image"');
    });
    const hasVideoArtifact = newMessages.some((m) => {
      const content = typeof m.content === "string" ? m.content : "";
      return content.includes("/api/media/") && content.includes("video") ||
             content.includes('"type":"video"');
    });
    const hasMusicArtifact = newMessages.some((m) => {
      const content = typeof m.content === "string" ? m.content : "";
      return content.includes("/api/music/") || content.includes('"type":"audio"') ||
             content.includes('"type":"music"');
    });
    if (hasImageArtifact || hasVideoArtifact || hasMusicArtifact) {
      setDestination("studio");
      setStudioMode("media" as StudioMode);
    }
  }, [conversation.messages]);

  const handleComposerSend = useCallback(async (value: string, attachments?: string[]) => {
    // The canonical controller provisions a starter project and conversation
    // when needed. Do not block first-time users at the composer boundary.
    if (isMobileLitt) {
      mobileDiag("composer", "send_attempt", {
        hasProject: !!capabilities.projectId,
        attachmentCount: attachments?.length ?? 0,
      });
    }
    try {
      const result = await conversation.send(value, attachments);
      if (isMobileLitt) {
        // errorKind is already a small, non-content-bearing enum
        // ("auth" | "network" | "conflict" | "provider" | "validation") —
        // safe to log verbatim.
        mobileDiag(
          result?.errorKind === "auth" ? "auth" : "chat_api",
          result?.accepted ? "send_accepted" : "send_rejected",
          { errorKind: result?.errorKind ?? null, persisted: !!result?.persisted },
        );
      }
      if (result?.accepted) {
        // Meaningful task names: the first accepted prompt names the
        // task — kills the "Untitled N" tab explosion. Only renames
        // auto-titled tasks; user-named tasks are untouched.
        const execTaskId = useExecutionStore.getState().activeTaskId;
        const activeTask = studioTasks.tasks.find((t) => t.id === execTaskId);
        if (activeTask) {
          const current = activeTask.title?.trim() ?? "";
          if (!current || /^untitled/i.test(current) || current === "New task" || current === "New conversation") {
            const derived = value.trim().replace(/\s+/g, " ").slice(0, 60);
            if (derived) void studioTasks.updateTask(activeTask.id, { title: derived });
          }
        }
        const execution = useExecutionStore.getState();
        const changes = execution.changesSummary ?? { added: 0, modified: 0, deleted: 0, renamed: 0 };
        const filesChanged = changes.added + changes.modified + changes.deleted + changes.renamed;
        const repaired = execution.events.some((event) => event.type === "repair_attempt");
        // The launch flow can start/refresh the workspace preview without any
        // file writes (e.g. template preview, or model failure after preview
        // start). Re-poll preview status in that case so the iframe appears.
        const previewReady = execution.events.some((event) => event.type === "preview" && event.success);
        // Also refresh if any tool execution events fired (the agent may have
        // written files but the changesSummary wasn't populated — the SSE
        // stream may have ended before the done event carried the summary).
        const hadToolExecution = execution.events.some(
          (event) => event.type === "tool_start" || event.type === "tool_result",
        );
        if ((filesChanged > 0 || previewReady || hadToolExecution) && boardProjectId) {
          setWorkspaceRevision((revision) => revision + 1);
          window.dispatchEvent(new CustomEvent("studio:files-changed", { detail: { projectId: boardProjectId, source: "assistant" } }));
        }
        if (result.pendingApproval) {
          // The run paused at an approval gate — it is NOT done. Keep the
          // user on the Chat tab: the actionable ApprovalCard is pinned
          // in the chat transcript right above the composer (Larry's
          // approve-in-chat directive, 2026-11-11 — never send the user
          // hunting for Approve in the Activity/Live tab while the run
          // waits). Still no false "Done · No files changed" card.
          // FR-077 exception — the PUBLISH gate only: when the gate is
          // project.deploy and the build itself landed with a ready
          // preview, the work the customer asked for IS built; only
          // the deploy awaits their approval. The ready moment renders
          // in the transcript above the pinned approval card, so the
          // bare approval ask is never the first thing the customer
          // meets after a build. Every other gate keeps the no-card
          // behaviour: that run is paused mid-work, not finished.
          if (
            result.pendingApproval.toolId === "project.deploy" &&
            previewReady &&
            (filesChanged > 0 || repaired)
          ) {
            setCompletion({
              changes,
              previewUpdated: true,
              repaired,
              siteName: capabilities.projectName ?? null,
              awaitingPublishApproval: true,
            });
          }
          setLittActiveTab("chat");
          if (isMobileLitt) {
            setMobileLittOpen(true);
          } else if (studioShellActive) {
            // Shell: expand the left LiTT panel so the approval card is visible.
            setLittCollapsed(false);
          } else {
            setLittCollapsed(false);
          }
        } else if (result.awaitingInput) {
          // A clarifying question is a paused turn, not completed work.
          // Keep the mission truthful and avoid the false completion card.
          execution.setPhase("awaiting_input");
          setLittActiveTab("chat");
        } else if (result.suppressCompletion) {
          // P1-1: the image intent opened the Image Studio surface — this
          // send was not an agent run, so no completion card. Rendering
          // "Done · No files changed" here would fake a generation success.
          setLittActiveTab("chat");
        } else {
          // Conversational lifecycle repair (2026-11-29): EXECUTION STATE,
          // NOT INTENT, IS THE AUTHORITY for the completion card. The card
          // exists to present landed work (Keep / Undo / Open Preview), so
          // it is set only when this turn actually landed changes, readied
          // a preview, or repaired something. A plain conversation, a
          // read-only tool answer, an inspection, or a credit-spending but
          // non-mutating turn lands as an ordinary chat reply — no card —
          // whatever its turnKind says and however many tools it ran.
          // Failed sends never reach this branch: the hook returns
          // accepted:false for them, and the transcript offers Continue
          // from the failed run's own terminal state.
          const changeBearing = filesChanged > 0 || previewReady || repaired;
          if (changeBearing) {
            setCompletion({ changes, previewUpdated: previewReady, repaired, siteName: capabilities.projectName ?? null });
            setContextDrawerOpen(false);
            // The golden path ends with the user looking at the result,
            // not just a "Done" card — when the run finished with a live
            // preview, switch the workspace surface to it automatically.
            if (previewReady) {
              setDestination("studio");
              setStudioMode("preview");
              // Shell: the live preview takes the stage.
              if (studioShellActive) openStageSurface("preview");
            }
          }
          setLittActiveTab("chat");
        }
        if (!capabilities.projectId) {
          // Fire-and-forget: awaiting the health-check round-trip here holds
          // the composer's synchronous submit lock, so a fast follow-up send
          // is silently dropped. Nothing below depends on the refreshed
          // capabilities, and the 15s interval refresh covers staleness.
          void refreshCapabilities();
        }
      }
      return result;
    } catch (err) {
      // Restore the typed message so the user doesn't lose input, and
      // surface the error so the user knows why their message didn't send.
      setComposerValue(value);
      console.error("[Studio] Composer send failed:", err);
      if (isMobileLitt) {
        mobileDiag("chat_api", "send_threw", {
          errorName: err instanceof Error ? err.name : typeof err,
        });
      }
      return { accepted: false, persisted: false, errorKind: "network" as const };
    }
  }, [conversation, capabilities.projectId, capabilities.projectName, refreshCapabilities, isMobileLitt, studioShellActive, openStageSurface, studioTasks]);
  // Code quick actions (Explain/Fix/Refactor) send through main chat.
  useEffect(() => {
    const onQuick = (e: Event) => { const prompt = (e as CustomEvent<{ prompt?: string }>).detail?.prompt; if (prompt) { setLittActiveTab("chat"); setMobileLittOpen(true); setLittCollapsed(false); void handleComposerSend(prompt); } };
    window.addEventListener("studio:quick-action", onQuick);
    return () => window.removeEventListener("studio:quick-action", onQuick);
  }, [handleComposerSend]);

  // ACC-05 item 4: keep the ask-litt listener's send ref current.
  useEffect(() => {
    composerSendRef.current = handleComposerSend;
  }, [handleComposerSend]);

  // Approval decisions resume the SAME paused server-side execution — never
  // a new run. The approval lifecycle only settles when the resumed run
  // reaches a terminal state: the card stays mounted through submitting
  // and executing, and a non-2xx POST or a failed run keeps the card
  // visible with the backend error and a Retry affordance (re-POSTs the
  // same pausedRunId; the server re-runs the same record). Nothing
  // silently clears, nothing auto re-requests.
  // Exception: a resumed run that pauses on a NEW gate stays on Live so the
  // fresh Approve/Reject card is visible.
  // Single-flight guard for approval outcomes (§6.3): the poller and
  // the watcher both observe the same paused-run outcome, and the
  // second observer must not re-apply it once a nested gate is mounted
  // (that duplicates the "Approved" entry). The guard lives in a ref
  // so it survives re-renders and both observers share one set.
  const approvalOutcomeGuardRef = useRef(createApprovalOutcomeGuard());
  const applyApprovalOutcome = useCallback((opts: {
    conversationId: string;
    resolution: "approved" | "rejected" | "expired" | "gone";
    runResult?: ApprovalRunResult | null;
    runError?: string | null;
    retryable?: boolean;
    expired?: boolean;
    /** Whether the approval decision reached the server (see approval-polling). */
    decisionRecorded?: boolean;
    /** Paused run this outcome belongs to — the single-flight key. */
    pausedRunId?: string;
  }) => {
    // The poller and the watcher both report the same outcome. Only the
    // first observer processes a given pausedRunId; the second is a
    // no-op, so a nested gate mounted in between cannot collect a
    // phantom "Approved" entry. Failure outcomes stay retryable: a
    // failed POST re-issues the same pausedRunId and its later success
    // must still apply.
    if (!approvalOutcomeGuardRef.current.shouldProcess(opts.pausedRunId, { resolution: opts.resolution, runError: opts.runError })) {
      return;
    }
    const exec = useExecutionStore.getState();
    if (opts.resolution === "rejected") {
      if (opts.runError) {
        // The rejection POST itself failed — keep the card with the error
        // and a retry affordance instead of clearing a decision that never
        // landed server-side.
        exec.failApproval(opts.runError, opts.retryable);
        return;
      }
      exec.resolveApproval("rejected");
      // The resumed run's outcome was written back onto the conversation
      // transcript server-side — pull it instead of fabricating anything.
      void conversation.loadMessages(opts.conversationId);
      // A rejection is terminal: nothing resumes. End the execution
      // phase, or the run keeps showing as working (PR #1114 Greptile
      // thread 1 — resolveApproval alone leaves phase "editing").
      // ACC-06a item 2: attribute the settle to the run's own
      // conversation so its worktab clears even if another is active.
      exec.settleResumedRun("rejected", opts.conversationId);
      setLittActiveTab("chat");
      return;
    }
    if (opts.resolution === "expired" || opts.resolution === "gone") {
      // The gate can no longer be actioned — but the run is not dead. Keep
      // the card mounted in the failed state with a "Request again"
      // affordance: one tap re-issues the SAME gate with a fresh TTL via
      // the re-request endpoint, instead of re-running the whole agent
      // loop from scratch. No decision is logged — the user never made one.
      exec.failApproval(
        "This approval expired before a decision was made.",
        true,
        { expired: true },
      );
      return;
    }
    // resolution === "approved"
    if (opts.runError) {
      // The approval POST failed or the resumed run failed afterwards.
      // decisionRecorded tells the store whether the gate is dead (run
      // executed and failed → clear Approve/Reject, phase "failed") or
      // still pending (POST never landed → card stays mounted with the
      // error and a true retry). An expiry failure keeps the card too, but
      // retry re-requests a fresh gate instead of re-POSTing the dead
      // pausedRunId.
      exec.failApproval(opts.runError, opts.retryable, { expired: opts.expired, decisionRecorded: opts.decisionRecorded });
      void conversation.loadMessages(opts.conversationId);
      return;
    }
    // Idempotent on the click path — pendingApproval is already null, so
    // this clears state without logging a duplicate decision event.
    exec.resolveApproval("approved");
    // The resumed run's outcome was written back onto the conversation
    // transcript server-side — pull it instead of fabricating anything.
    void conversation.loadMessages(opts.conversationId);
    // The resumed run may have mutated workspace files — refresh the file
    // tree and preview like a normal completed send would.
    if (opts.runResult?.toolCalls.some((c) => c.mutating && c.success)) {
      setWorkspaceRevision((revision) => revision + 1);
      if (boardProjectId) {
        window.dispatchEvent(new CustomEvent("studio:files-changed", { detail: { projectId: boardProjectId, source: "assistant" } }));
      }
    }
    if (opts.runResult?.pendingApproval?.pausedRunId) {
      exec.setPendingApproval({
        toolId: opts.runResult.pendingApproval.toolId,
        reason: opts.runResult.pendingApproval.reason,
        pausedRunId: opts.runResult.pendingApproval.pausedRunId,
        // Bind to the gate's own conversation — the resumed run that
        // produced this gate — not whatever happens to be selected now.
        conversationId: opts.conversationId,
        userConstraints: opts.runResult.pendingApproval.userConstraints,
      });
      // The fresh gate's card lives in the chat transcript — land the
      // user there, wherever the decision was made from (approve-in-chat
      // directive, 2026-11-11; supersedes the old "stays on Live so the
      // fresh card is visible" behavior).
      setLittActiveTab("chat");
      return;
    }
    // Approved and finished, with no follow-up gate mounted above: the
    // resumed run is over. End the execution phase — resolveApproval
    // leaves it at "editing", so without this the completed run shows
    // as working forever (PR #1114 Greptile thread 1).
    // ACC-06a item 2: attribute the settle to the run's own
    // conversation so its worktab clears even if another is active.
    exec.settleResumedRun("completed", opts.conversationId);
    setLittActiveTab("chat");
  }, [conversation, capabilities.projectId]);

  // Approval decisions resume the SAME paused server-side execution — never
  // a new run. When no pausedRunId exists (persistence failed or the paused
  // run expired), silently dropping the click would leave the user thinking
  // the work resumed while nothing ran — surface a truthful error instead.
  //
  // The card is NOT cleared on click: it stays mounted through submitting
  // and executing so a non-2xx POST or a failed run surfaces visibly with
  // a Retry affordance instead of silently clearing.
  const handleResolveApproval = useCallback((decision: "approved" | "rejected") => {
    const exec = useExecutionStore.getState();
    const pending = exec.pendingApproval;
    // ACC-06a item 4: a gate bound to a DIFFERENT conversation must
    // never be actioned from this session, even if a stale surface
    // still invokes this handler. The gate stays pending in its own
    // conversation, where it can be decided; nothing is posted.
    if (pending?.conversationId && pending.conversationId !== conversation.selectedConversationId) {
      conversation.reportSendError?.(
        "This approval belongs to a different conversation — open that conversation to approve or reject it.",
      );
      return;
    }
    // The gate's OWN conversation wins: a pausedRunId posted to a different
    // conversation deterministic-403s ("Conversation mismatch") and used to
    // dead-end the card as unretryable. Falls back to the current selection
    // only for gates mounted before conversation binding existed.
    const resolved = pending?.conversationId ?? conversation.selectedConversationId;
    // An optimistic "pending_*" fallback can never host a server-side
    // paused run — POSTing it is a guaranteed 403.
    const convId = resolved && !isOptimisticConversationId(resolved) ? resolved : null;
    if (pending?.pausedRunId && convId) {
      exec.beginApprovalSubmit();
      submitApprovalAndPoll({
        conversationId: convId,
        pausedRunId: pending.pausedRunId,
        decision,
        onAccepted: () => {
          // A rejection runs nothing server-side — settle immediately so the
          // user lands back on the composer instead of a dead Live tab.
          if (decision === "rejected") {
            applyApprovalOutcome({ conversationId: convId, resolution: "rejected", pausedRunId: pending.pausedRunId });
          } else {
            exec.approvalAccepted();
          }
        },
        onCompleted: (result) => {
          applyApprovalOutcome({ conversationId: convId, resolution: decision, runResult: result, pausedRunId: pending.pausedRunId });
        },
        onFailed: (error, info) => {
          applyApprovalOutcome({
            conversationId: convId,
            resolution: decision,
            runError: error || "The resumed run failed on the server.",
            retryable: info?.retryable,
            expired: info?.expired,
            decisionRecorded: info?.decisionRecorded,
            pausedRunId: pending.pausedRunId,
          });
        },
      });
    } else {
      useExecutionStore.getState().resolveApproval(decision);
      // pending === null means the gate already settled — the detached
      // resumed run completed (the watcher pulled its outcome), the
      // decision was recorded on another session, or this click is a
      // duplicate of one already submitted. That is a stale card, not a
      // failed resume: converge quietly. The banner below stays honest —
      // it only fires when a gate is mounted but has no resume identity.
      if (pending && decision === "approved") {
        conversation.reportSendError?.(
          "This approval could not be resumed — the paused run expired or was not saved. Please resend your request.",
        );
      }
      setLittActiveTab("chat");
    }
  }, [conversation, applyApprovalOutcome]);

  // Re-request an EXPIRED approval gate: one tap issues a fresh pending run
  // carrying the same frozen inputs/reason, with a new TTL — no new agent
  // loop, no duplicate side effects (nothing executes until approved).
  // Used when the card is in the failed-expired state; the card's Retry
  // button routes here instead of re-POSTing the dead pausedRunId.
  const handleReRequestApproval = useCallback(async () => {
    const exec = useExecutionStore.getState();
    const pending = exec.pendingApproval;
    // ACC-06a item 4: same scope rule as handleResolveApproval — a
    // gate from another conversation is never re-requested from
    // this session; it stays pending in its own conversation.
    if (pending?.conversationId && pending.conversationId !== conversation.selectedConversationId) {
      return;
    }
    // Same gate-bound conversation rule as handleResolveApproval — the
    // re-request must recreate the gate in its own conversation.
    const resolved = pending?.conversationId ?? conversation.selectedConversationId;
    // An optimistic "pending_*" fallback can never host a paused run.
    const convId = resolved && !isOptimisticConversationId(resolved) ? resolved : null;
    if (!pending?.pausedRunId || !convId) return;
    exec.beginApprovalSubmit();
    try {
      const token = await getToken?.();
      const res = await fetch(
        `/api/studio/conversations/${convId}/approvals/re-request`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ pausedRunId: pending.pausedRunId }),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Re-request failed (${res.status})`);
      }
      if (!data.pausedRunId) {
        throw new Error("The server did not return a new approval gate.");
      }
      // Swap in the fresh gate — the card returns to pending and the
      // watcher re-arms on the new pausedRunId.
      exec.setPendingApproval({
        toolId: data.toolId ?? pending.toolId,
        reason: data.reason ?? pending.reason,
        pausedRunId: data.pausedRunId,
        inputs: pending.inputs,
        conversationId: pending.conversationId ?? conversation.selectedConversationId ?? undefined,
        userConstraints: pending.userConstraints,
      });
    } catch (err) {
      exec.failApproval(
        err instanceof Error ? err.message : "Could not re-request the approval.",
        true,
        { expired: true },
      );
    }
  }, [conversation, getToken]);

  // An approval gate can settle without this client clicking anything:
  // approved/rejected on another device or session, a reload while the
  // resumed run was still executing (loadMessages rehydrates the gate), or
  // server-side TTL expiry. The card alone cannot converge in those cases —
  // watch the server-authoritative status and fold the outcome back into
  // the store + transcript, returning the user to Chat. The click path keeps
  // the card mounted through submitting/executing, so this watcher stays
  // armed alongside submitApprovalAndPoll's own polling — applyApprovalOutcome
  // is idempotent, so whichever path observes the terminal state first
  // settles and the other converges quietly.
  const applyApprovalOutcomeRef = useRef(applyApprovalOutcome);
  useEffect(() => {
    applyApprovalOutcomeRef.current = applyApprovalOutcome;
  });
  const watchPausedRunId = useExecutionStore((s) => s.pendingApproval?.pausedRunId ?? null);
  // Watch (and poll) against the gate's OWN conversation so a conversation
  // switch after the gate mounted cannot redirect the status GET either.
  const watchConversationId = useExecutionStore((s) => s.pendingApproval?.conversationId)
    ?? conversation.selectedConversationId;
  useEffect(() => {
    // Deps are only the gate identity — applyApprovalOutcome changes every
    // render (conversation identity is unstable), and re-arming on each
    // render would restart the poll loop per SSE event.
    if (!watchPausedRunId || !watchConversationId) return;
    return watchApprovalResolution({
      conversationId: watchConversationId,
      pausedRunId: watchPausedRunId,
      onSettled: (outcome) => {
        applyApprovalOutcomeRef.current({
          conversationId: watchConversationId,
          resolution: outcome.status,
          runResult: outcome.runResult,
          runError: outcome.runError
            ?? (outcome.runStatus === "failed" ? "The resumed run failed on the server." : null),
          // The watcher only observes post-decision states: a failed
          // runStatus means the decision was recorded, so the gate is dead.
          decisionRecorded: outcome.runStatus === "failed" ? true : undefined,
          pausedRunId: watchPausedRunId,
        });
      },
    });
  }, [watchPausedRunId, watchConversationId]);

  const handleStartBlank = useCallback(async (name: string) => {
    if (creatingProject) return;
    setCreatingProject(true);
    setProjectCreateError(null);
    createSubmissionRef.current = takeSubmissionKey(createSubmissionRef.current, name.trim());
    try {
      const project = await createManagedStudioProject({
        name,
        templateId: "blank-static",
        getToken,
        idempotencyKey: createSubmissionRef.current.key,
      });
      // Persist the new project ID to localStorage immediately so that
      // the conversation controller can find it via getActiveProjectId's
      // localStorage fallback. The key is scoped by user.
      if (typeof window !== "undefined") {
        try {
          const key = userId ? `litt:active-project-id:${userId}` : "litt:active-project-id";
          localStorage.setItem(key, project.id);
        } catch {
          // ignore
        }
      }
      recordLastOpenedProject(project.id);
      // Rebind the chat to the NEW project synchronously, before the router
      // settles: the old conversation stays selected otherwise and the first
      // message goes to a conversation that belongs to the previous project
      // ("Project mismatch"). Mirrors handleSelectProject's reset.
      useConversationStore.getState().resetForProject();
      // Update URL with project ID — and clear the stale conversation +
      // agent-instance params so nothing can re-bind to the old chat.
      const params = new URLSearchParams(searchParams.toString());
      params.set("project", project.id);
      params.delete("conversation");
      params.delete("agentInstance");
      // Record the navigation target before issuing it: the state→URL
      // effect re-runs on the setState calls below while capabilities
      // still resolves the previous project, and must pin THIS project,
      // not the stale one (ACC-03 item 6).
      pendingProjectNavigationRef.current = project.id;
      window.dispatchEvent(new CustomEvent("studio:project-switching"));
      router.replace(`${pathname}?${params.toString()}`, { scroll: false });
      // Refresh capabilities so projectId propagates
      await refreshCapabilities();
      setDestination("studio");
      setStudioMode("work");
      setWorkSurface("conversation");
      setProjectNameDialogOpen(false);
      createSubmissionRef.current = null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error while creating project.";
      setProjectCreateError(msg);
      console.error("[handleStartBlank] Error:", err);
      if (isMobileLitt) mobileDiag("project", "create_threw", { errorName: err instanceof Error ? err.name : typeof err });
    } finally {
      setCreatingProject(false);
    }
  }, [creatingProject, searchParams, pathname, router, refreshCapabilities, userId, getToken, isMobileLitt]);

  const handlePrepareWorkspace = useCallback(async () => {
    if (!runtimeState.projectId) return;
    // Already settled this session: explain, never re-POST.
    if (isHostExecSettled(runtimeState.projectId)) {
      // The click is an attempt: resurface the sandbox notice once
      // in the board banner too (its show-once memory lives in
      // lib/studio/host-exec-notice).
      noteHostExecAttempt(runtimeState.projectId);
      setProjectCreateError(HOST_EXECUTION_UNAVAILABLE_MESSAGE);
      return;
    }
    setCreatingProject(true);
    setProjectCreateError(null);
    try {
      const token = await getToken?.();
      const response = await fetch(
        `/api/studio-projects/${encodeURIComponent(runtimeState.projectId)}/workspace/prepare`,
        {
          method: "POST",
          credentials: "include",
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        },
      );
      const payload = await response.json().catch(() => ({})) as {
        error?: string;
        code?: string;
        workspaceStatus?: string;
      };
      if (!response.ok) {
        // The coded host-execution refusal is a policy verdict, not a
        // failed attempt: record it in the session guard (so the files
        // panel / terminal drawer settle without re-attempting) and show
        // the honest explanation instead of the raw server text.
        if (isHostExecDisabledResponse(response.status, payload)) {
          markHostExecSettled(runtimeState.projectId);
          noteHostExecAttempt(runtimeState.projectId);
          setProjectCreateError(HOST_EXECUTION_UNAVAILABLE_MESSAGE);
          return;
        }
        throw new Error(payload.error ?? `Workspace preparation failed (${response.status})`);
      }
      await Promise.all([refreshCapabilities(), runtime?.refresh() ?? Promise.resolve()]);
    } catch (error) {
      setProjectCreateError(error instanceof Error ? error.message : "Workspace preparation failed.");
      if (isMobileLitt) mobileDiag("project", "workspace_prepare_failed", { errorName: error instanceof Error ? error.name : typeof error });
    } finally {
      setCreatingProject(false);
    }
  }, [getToken, refreshCapabilities, runtime, runtimeState.projectId, isMobileLitt]);

  const handleSelectProject = useCallback((projectId: string) => {
    // Synchronous signal first — an in-flight send must see the switch
    // before router state settles.
    pendingProjectNavigationRef.current = projectId;
    window.dispatchEvent(new CustomEvent("studio:project-switching"));
    // Returning-owner landing (piece 4): the same key the /projects
    // page's Resume affordance already reads/writes, so a bare
    // /studio visit next time restores this project instead of
    // showing the Select-project gate.
    recordLastOpenedProject(projectId);
    const params = new URLSearchParams(searchParams.toString());
    params.set("project", projectId);
    params.delete("conversation");
    params.delete("agentInstance");
    setWorkspaceRevision(0);
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  }, [pathname, router, searchParams]);

  /**
   * The project switcher only fires this after the server confirms the
   * deletion. When the deleted project was the active one, drop it from
   * the URL so the studio stops pointing at a project that no longer
   * exists — the capabilities refresh then settles to the no-project state.
   */
  const handleDeleteProject = useCallback((deletedProjectId: string) => {
    if (pendingProjectNavigationRef.current === deletedProjectId) {
      pendingProjectNavigationRef.current = null;
    }
    if (capabilities.projectId !== deletedProjectId) return;
    window.dispatchEvent(new CustomEvent("studio:project-switching"));
    const params = new URLSearchParams(searchParams.toString());
    params.delete("project");
    params.delete("conversation");
    params.delete("agentInstance");
    setWorkspaceRevision(0);
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
    void refreshCapabilities();
  }, [capabilities.projectId, pathname, router, searchParams, refreshCapabilities]);

  // Header actions — truthful.
  const handlePreview = useCallback(() => {
    if (studioShellActive) {
      // Board-only: Preview is a board panel — summon it.
      summonBoardPanel("preview");
      return;
    }
    setDestination("studio");
    setStudioMode("preview");
  }, [studioShellActive, summonBoardPanel]);
  // Real deploy runs through LiTT in chat (project.deploy tool with
  // approval). This prefills the composer with a deploy request and opens
  // the chat surface — one tap, no developer tooling.
  const handleDeployRequest = useCallback(() => {
    window.dispatchEvent(new CustomEvent("studio:ask-litt", {
      detail: { prompt: "Deploy this project to a live public URL" },
    }));
  }, []);
  const handleOpenTerminal = useCallback(() => {
    // Terminal lives in the dock — a pure overlay action that must not
    // eject the active surface (e.g. Builder).
    handleOpenDockTab("terminal");
  }, [handleOpenDockTab]);

  const handleFirstMissionAction = useCallback((action: FirstMissionActionId) => {
    switch (action) {
      case "start_website":
      case "start_app":
      case "start_blank_project":
        openProjectNameDialog();
        break;
      case "open_templates":
      case "open_existing":
        router.push("/projects");
        break;
      case "prepare_workspace":
      case "retry_workspace":
        void handlePrepareWorkspace();
        break;
      case "configure_provider":
        router.push("/settings");
        break;
      case "connect_terminal":
        handleOpenTerminal();
        break;
      case "prepare_inspection":
        setExecutionMode("plan");
        setComposerValue(FIRST_INSPECTION_PROMPT);
        break;
      case "start_video":
        handleOpenVideoStudio("");
        break;
      case "start_audio":
        setCreateMode("audio");
        setDestination("create");
        break;
      case "start_image":
        handleOpenImageStudio("");
        break;
    }
  }, [handleOpenTerminal, handleOpenImageStudio, handleOpenVideoStudio, handlePrepareWorkspace, openProjectNameDialog, router, setExecutionMode]);

  // Real rollback: call restore_checkpoint via the Studio API (git reset --hard <sha>).
  // Falls back to opening Terminal if no checkpoint or API call fails.
  const handleRollback = useCallback(async () => {
    const ckpt = useExecutionStore.getState().checkpoint;
    if (!ckpt?.gitSha || !boardProjectId) {
      handleOpenTerminal();
      return;
    }
    try {
      const res = await fetch("/api/studio/rollback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: boardProjectId, sha: ckpt.gitSha }),
      });
      if (res.ok) {
        void refreshCapabilities();
      } else {
        handleOpenTerminal();
      }
    } catch {
      handleOpenTerminal();
    }
  }, [boardProjectId, handleOpenTerminal, refreshCapabilities]);

  const handleUndoCompletion = useCallback(async () => {
    await handleRollback();
    setCompletion(null);
    if (boardProjectId) {
      setWorkspaceRevision((revision) => revision + 1);
      window.dispatchEvent(new CustomEvent("studio:files-changed", { detail: { projectId: boardProjectId, source: "rollback" } }));
    }
  }, [boardProjectId, handleRollback]);

  // Context line for the composer.
  const contextLine: ComposerContextLine = useMemo(() => ({
    workspace: capabilities.projectName ?? "Private LiTT workspace — created when you send",
    repo: capabilities.repositoryName ?? undefined,
    branch: capabilities.activeBranch ?? (typeof window !== "undefined" ? (searchParams.get("branch") ?? undefined) : undefined),
    // writeAccess means "a writable surface exists", not "writes bypass
    // approval" — the label must agree with the ACT/AUTO gate policy.
    permissionMode: !capabilities.writeAccess
      ? "No write surface"
      : executionMode === "plan"
        ? "Read-only (PLAN mode)"
        : executionMode === "act"
          ? "Writes require approval"
          : "Writes allowed",
    selectedElement: previewSelection?.label,
  }), [capabilities.activeBranch, capabilities.projectName, capabilities.repositoryName, capabilities.writeAccess, executionMode, previewSelection?.label, searchParams]);

  // P0.13: Select a conversation from the empty state's Recent Chats section.
  const handleSelectConversation = useCallback((conversationId: string) => {
    const store = useConversationStore.getState();
    store.selectConversation(conversationId);
    void conversation.loadMessages(conversationId);
  }, [conversation]);

  // ── F1: Worktabs — shell UI over the DURABLE server task model ────
  // Tabs ARE server tasks (GET/POST/PATCH /api/studio/tasks via
  // useStudioTasks, defined above — the runtime lane owns that API; the
  // shell consumes it as-is). The bar binds each task to a conversation +
  // a workspace surface + an ask-litt selection. Switching never stops an
  // in-flight run: chat fetch streams and execution SSE live in
  // shell-level stores/hooks keyed by conversationId/taskId, and
  // selectConversation + loadMessages never touch the send
  // AbortController. Closing a tab closes the server task (status=closed,
  // reopenable via the ↺ affordance) — the server-side conversation is
  // never deleted.
  // Encoded workspace surface — declared BEFORE the worktab views because
  // a task without a recorded surface inherits the shell's current one.
  // Encoded workspace surface, e.g. "studio/preview" | "create/image".
  // The Builder is dynamic work-surface state inside studio/work (not a
  // destination of its own) — it is encoded as a ":builder" suffix so tab
  // restores never eject it (or drag it onto a conversation tab).
  const currentSurface = useMemo(
    () =>
      destination === "studio"
        ? `studio/${studioMode}${studioMode === "work" ? `:${workSurface}` : ""}`
        : destination === "create"
          ? `create/${createMode}`
          : `${destination}/`,
    [destination, studioMode, createMode, workSurface],
  );

  const serverTasks = studioTasks.tasks;
  const serverActiveTaskId = studioTasks.activeTaskId;
  // Dog site, not "LiTT Chat" (Larry 2026-12-13): generic project
  // names yield to the built page's own title everywhere below.
  const displayProjectName = resolveProjectDisplayName(capabilities.projectName, liveSiteTitle);
  const projectDisplayName = displayProjectName;

  // Keep stale placeholder rows recoverable on the server, but do not make
  // a new user stare at inherited "Untitled N" / "Current work" tabs. The
  // active row is retained so its conversation remains bound; the existing
  // send path renames it as soon as the user provides a real request.
  const visibleServerTasks = useMemo(
    () => dedupeVisibleTasks(serverTasks, serverActiveTaskId),
    [serverActiveTaskId, serverTasks],
  );

  const worktabTabs = useMemo<Worktab[]>(
    () =>
      visibleServerTasks.map((t) =>
        mapStudioTaskToWorktab(t, {
          // Server truth first; a task that never recorded a surface
          // inherits the shell's current one (persisted on next switch).
          surface: t.lastOpenedSurface || currentSurface,
          selection: worktabSelections[t.id] ?? null,
          fallbackTitle: projectDisplayName,
        }),
      ),
    [visibleServerTasks, worktabSelections, currentSurface, projectDisplayName],
  );
  const activeWorktabId = serverActiveTaskId;
  const activeWorktab = worktabTabs.find((t) => t.id === activeWorktabId) ?? null;

  // Keep the execution store's conversation→task index fed from server
  // truth, so SSE events attribute to the OWNING tab even while another
  // tab is active (background runs keep their own badge).
  useEffect(() => {
    useExecutionStore.getState().setTaskConversationIndex(serverTasks);
  }, [serverTasks]);

  const restoreWorktabSurface = useCallback((surface: string) => {
    const sep = surface.indexOf("/");
    const dest = (sep === -1 ? surface : surface.slice(0, sep)) as StudioDestination;
    let mode = sep === -1 ? "" : surface.slice(sep + 1);
    // Optional ":workSurface" suffix for studio/work (builder vs conversation).
    let work: string | null = null;
    const colon = mode.indexOf(":");
    if (colon !== -1) {
      work = mode.slice(colon + 1);
      mode = mode.slice(0, colon);
    }
    if (dest === "studio" && mode) {
      setDestination("studio");
      setStudioMode(mode as StudioMode);
      // Restore the dynamic work surface. Without this a Builder tab
      // restore would eject back to the conversation view (or a stale
      // Builder would linger on a conversation tab).
      if (work === "builder" || work === "conversation") {
        setWorkSurface(work as WorkSurface);
      }
    } else if (dest === "create" && mode) {
      setCreateMode(mode as CreateMode);
      setDestination("create");
    } else if (dest) {
      setDestination(dest);
    }
  }, []);

  // Store action via selector (not getState) so this also works wherever the
  // store is a thin mock — the action is stable in the real zustand store.
  const selectConversationAction = useConversationStore((s) => s.selectConversation);

  const bindWorktab = useCallback((tab: Worktab) => {
    if (tab.conversationId) {
      handleSelectConversation(tab.conversationId);
    } else {
      // Fresh tab — clear the selection; the canonical controller lazily
      // provisions a conversation on first send (no new conversation API).
      selectConversationAction(null);
    }
    restoreWorktabSurface(tab.surface);
    // Restore the tab's ask-litt selection into the composer chip line —
    // the full payload, so the next send carries it to the LLM.
    setPreviewSelection(tab.selection);
  }, [handleSelectConversation, restoreWorktabSurface, selectConversationAction]);

  const handleSwitchWorktab = useCallback((id: string) => {
    const task = serverTasks.find((t) => t.id === id);
    if (!task || id === serverActiveTaskId) return;
    // F1: execution events attribute per-task; keep the active task id in
    // sync so the per-task phase mirror tracks the visible tab.
    useExecutionStore.getState().setActiveTaskId(id);
    const view = worktabTabs.find((t) => t.id === id);
    // PATCH lastOpenedSurface (server truth for restores) + lastOpenedAt,
    // then bind the tab's conversation/surface/selection.
    void studioTasks.activateTask(id, view?.surface ?? currentSurface);
    if (view) bindWorktab(view);
    // Shell: the task-change effect restores this task's stage surface.
  }, [serverTasks, serverActiveTaskId, worktabTabs, bindWorktab, currentSurface, studioTasks]);

  const handleNewWorktab = useCallback(async () => {
    // Reuse an existing empty placeholder tab instead of minting
    // another identical "New conversation" (Larry 2026-12-13).
    const empty = serverTasks.find((t) => !t.conversationId && isPlaceholderTaskTitle(t.title));
    if (empty) {
      useExecutionStore.getState().setActiveTaskId(empty.id);
      void studioTasks.activateTask(empty.id, currentSurface);
      bindWorktab(mapStudioTaskToWorktab(empty, { surface: currentSurface, selection: null, fallbackTitle: projectDisplayName }));
      if (studioShellActive) setLittCollapsed(false);
      return;
    }
    const task = await studioTasks.createTask({
      title: "New conversation",
      taskType: "general",
    });
    if (!task) return;
    useExecutionStore.getState().setActiveTaskId(task.id);
    // Fresh task: no conversation yet (the canonical controller lazily
    // provisions one on first send); bind clears the selection and
    // restores the current surface.
    bindWorktab(
      mapStudioTaskToWorktab(task, { surface: currentSurface, selection: null, fallbackTitle: projectDisplayName }),
    );
    // Shell: a fresh task expands the left LiTT panel — it's where the
    // task gets its first prompt (which also names the task).
    if (studioShellActive) setLittCollapsed(false);
  }, [serverTasks, studioTasks, bindWorktab, currentSurface, projectDisplayName, studioShellActive]);

  const handleCloseWorktab = useCallback(async (id: string) => {
    const idx = serverTasks.findIndex((t) => t.id === id);
    if (idx === -1) return;
    const wasActive = id === serverActiveTaskId;
    const closedSurface = serverTasks[idx].lastOpenedSurface || currentSurface;
    const ok = await studioTasks.closeTask(id);
    if (!ok) return;
    // Closing a background tab leaves the active tab untouched.
    if (!wasActive) return;
    const remaining = serverTasks.filter((t) => t.id !== id);
    if (remaining.length === 0) {
      // Never leave zero tabs — seed a fresh server task. The closed
      // task's conversation stays on the server (close, never delete).
      // Use an explicit first-run label; implementation-generated numbered
      // placeholders must never become visible user identity.
      const task = await studioTasks.createTask({
        title: "New conversation",
        taskType: "general",
      });
      if (task) {
        useExecutionStore.getState().setActiveTaskId(task.id);
        bindWorktab(
          mapStudioTaskToWorktab(task, { surface: closedSurface, selection: null, fallbackTitle: projectDisplayName }),
        );
      }
      return;
    }
    // Re-bind the neighbor tab (same index rule as a tab strip).
    const next = remaining[Math.min(idx, remaining.length - 1)];
    const view = mapStudioTaskToWorktab(next, {
      surface: next.lastOpenedSurface || currentSurface,
      selection: worktabSelections[next.id] ?? null,
      fallbackTitle: projectDisplayName,
    });
    useExecutionStore.getState().setActiveTaskId(next.id);
    void studioTasks.activateTask(next.id, view.surface);
    bindWorktab(view);
  }, [serverTasks, serverActiveTaskId, currentSurface, worktabSelections, bindWorktab, projectDisplayName, studioTasks]);

  const handleReopenWorktab = useCallback(async (id: string) => {
    const task = await studioTasks.reopenTask(id);
    if (!task) return;
    const view = mapStudioTaskToWorktab(task, {
      surface: task.lastOpenedSurface || currentSurface,
      selection: worktabSelections[task.id] ?? null,
      fallbackTitle: projectDisplayName,
    });
    useExecutionStore.getState().setActiveTaskId(task.id);
    bindWorktab(view);
  }, [studioTasks, currentSurface, worktabSelections, bindWorktab, projectDisplayName]);

  // Clearing the selection (composer chip × or legacy strip) clears both
  // the active tab's pinned selection and the preview-selection mirror.
  const handleClearWorktabSelection = useCallback(() => {
    const id = useExecutionStore.getState().activeTaskId;
    if (id) setWorktabSelection(id, null);
    setPreviewSelection(null);
  }, [setWorktabSelection]);

  // First load per project: bind the active server task (restores its
  // conversation + surface + ask-litt selection) once the task list has
  // loaded. Runs once — later active-task changes go through the
  // switch/close/reopen handlers above, so this never yanks the tab.
  const initialBindProjectRef = useRef<string | null>(null);
  useEffect(() => {
    const projectId = boardProjectId;
    if (!projectId || studioTasks.loading) return;
    if (initialBindProjectRef.current === projectId) return;
    initialBindProjectRef.current = projectId;
    const tab = worktabTabs.find((t) => t.id === serverActiveTaskId) ?? worktabTabs[0] ?? null;
    // No tasks yet — the bar shows [+] until the user starts real work.
    if (!tab) return;
    if (serverActiveTaskId !== tab.id) studioTasks.setActiveTaskId(tab.id);
    useExecutionStore.getState().setActiveTaskId(tab.id);
    bindWorktab(tab);
  }, [boardProjectId, studioTasks, worktabTabs, serverActiveTaskId, bindWorktab]);

  // (Deleted — Phase 3: the old "track the active tab's surface" writer.
  //  It raced the surface→task effect below with a different vocabulary
  //  (encoded workspace surface vs shell stage surface), so each PATCH
  //  re-triggered the other: infinite PATCH oscillation. There is now
  //  exactly one persist effect; see below.)

  // The runtime auto-adopts a freshly provisioned conversation into a new
  // server task (auto-seed effect above). When that new task supersedes
  // the empty [+] tab it was born from, close the empty tab so stray
  // "Untitled" tabs don't accumulate. Tight guards: only a just-created
  // (<15s), conversation-bound task taking over from an empty
  // previously-active tab — manual switches to older tabs never trigger.
  const prevActiveTaskIdRef = useRef<string | null>(null);
  useEffect(() => {
    const prevId = prevActiveTaskIdRef.current;
    const activeId = serverActiveTaskId;
    prevActiveTaskIdRef.current = activeId;
    if (!prevId || prevId === activeId || !activeId) return;
    const next = serverTasks.find((t) => t.id === activeId);
    const prev = serverTasks.find((t) => t.id === prevId);
    if (!next || !prev) return;
    if (prev.conversationId !== null) return;
    if (next.conversationId !== conversation.selectedConversationId) return;
    const ageMs = Date.now() - Date.parse(next.createdAt);
    if (Number.isNaN(ageMs) || ageMs > 15000) return;
    void studioTasks.closeTask(prev.id);
  }, [serverActiveTaskId, serverTasks, conversation.selectedConversationId, studioTasks]);

  // F1: per-worktab status badges — derived ONLY from the execution store
  // (per-task phases, SSE-fed real states) and the server action-run
  // projection. Never optimistic: "ready" requires real completion
  // evidence; unknown tabs read "idle".
  const worktabBadges = useWorktabBadges(worktabTabs);

  // ── StudioShell ↔ durable task binding ─────────────────────────────
  // Task → surface: switching the active worktab restores that task's
  // remembered stage surface (server `lastOpenedSurface` is the truth).
  // Runs BEFORE the persist effect below so a task switch never
  // overwrites the new task's stored surface.
  const lastSyncedTaskRef = useRef<string | null>(null);
  const didInitialTaskSyncRef = useRef(false);
  useEffect(() => {
    if (!studioShellActive) return;
    if (serverActiveTaskId === lastSyncedTaskRef.current) return;
    lastSyncedTaskRef.current = serverActiveTaskId;
    const isFirstSync = !didInitialTaskSyncRef.current;
    didInitialTaskSyncRef.current = true;
    const task = serverTasks.find((t) => t.id === serverActiveTaskId);
    // First load: an explicit ?tool= deep link beats the remembered
    // surface (acceptance: tool=preview rendered the stale "plan" surface).
    const urlStation = isFirstSync ? toolParamToStation(searchParams.get("tool")) : null;
    const mapped = urlStation ?? centerStation(resolveStageSurface(task?.lastOpenedSurface));
    // A restored surface is not a user stage selection: seed the
    // workspace-first tracker with the restored value BEFORE applying
    // it, so the auto-collapse effect above does not read the restore
    // as "user picked a work surface" and collapse the chat panel.
    // Without this, any task whose remembered surface differs from the
    // initial station (e.g. "design" vs the Preview default) opened
    // Studio on the 64px rail — violating Larry's always-show rule
    // (2026-11-12) — and the phantom collapse was then persisted to
    // sessionStorage as if it were a deliberate choice. Explicit
    // selections (rail, dock, deep links) do not pass through here and
    // keep the workspace-first collapse.
    previousStageSurfaceRef.current = mapped;
    setStageSurface((current) => (current === mapped ? current : mapped));
    setMountedSurfaces((prev) => (prev.has(mapped) ? prev : new Set(prev).add(mapped)));
    // searchParams is read only on the first sync — deliberately not a dep.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [studioShellActive, serverActiveTaskId, serverTasks]);

  // Phase 3 — SINGLE authoritative surface-persist path. A user-initiated
  // surface switch persists onto the active server task (server truth for
  // restores). This is the only automatic writer of lastOpenedSurface:
  // the canonical value and the in-sync guard both live in
  // canonicalSurfaceToPersist(), and persistSurface() itself no-ops when
  // the server value already matches — so no PATCH oscillation and no
  // surface loops are possible by construction.
  useEffect(() => {
    const id = serverActiveTaskId;
    if (!boardProjectId || !id || studioTasks.loading) return;
    const task = serverTasks.find((t) => t.id === id);
    if (!task) return;
    const toPersist = canonicalSurfaceToPersist({
      shellActive: studioShellActive,
      stageSurface,
      currentSurface,
      storedSurface: task.lastOpenedSurface,
    });
    if (toPersist === null) return;
    void studioTasks.persistSurface(id, toPersist);
  }, [studioShellActive, stageSurface, currentSurface, serverActiveTaskId, serverTasks, boardProjectId, studioTasks]);

  // An approval gate must never strand hidden: a paused run expands the
  // left LiTT panel so the approve/reject decision stays reachable.
  // ACC-06a item 4: only THIS conversation's gate expands the panel —
  // another project's gate must not reach into this session at all.
  useEffect(() => {
    if (!studioShellActive || !visiblePendingApproval) return;
    setLittCollapsed(false);
  }, [studioShellActive, visiblePendingApproval]);

  // ── LiTT Live session context (must be after contextLine) ──
  const liveContext = useMemo<LiTTLiveSessionContext>(() => ({
    userId: userId ?? undefined,
    userName: profile?.displayName ?? appUser?.username ?? undefined,
    projectId: boardProjectId || undefined,
    projectName: capabilities.projectName || undefined,
    repository: capabilities.repositoryName || undefined,
    branch: capabilities.activeBranch || contextLine.branch,
    currentTool: destination === "studio" ? studioMode : destination === "create" ? createMode : destination,
    approvedTools: capabilities.writeAccess ? ["terminal", "files"] : [],
    conversationId: conversation.selectedConversationId ?? undefined,
    agentSlug: conversation.activeAgentId as string | undefined,
  }), [userId, profile, appUser, capabilities, contextLine, destination, studioMode, createMode, conversation.selectedConversationId, conversation.activeAgentId]);

  // Sync Live transcripts into canonical conversation (P0.4 fix)
  // Instead of calling conversation.send() (which triggers a second LLM call),
  // we accumulate user+assistant transcripts and persist them directly.
  const liveTurnAccumulator = useRef<{ userText: string; assistantText: string }>({
    userText: "",
    assistantText: "",
  });

  // New Chat from the Tools menu / mobile sheet — opens the chat sheet
  // on a fresh conversation (declared after `conversation` exists).
  const startNewMobileChat = useCallback(() => {
    setMobileToolsOpen(false);
    setMobileBuildOpen(false);
    setLittActiveTab("chat");
    setMobileLittOpen(true);
    void conversation.createConversation({ forceNew: true });
  }, [conversation]);

  const handleLiveTranscript = useCallback(async (role: "user" | "assistant", text: string) => {
    if (!text.trim()) return;

    // Accumulate the turn parts
    if (role === "user") {
      liveTurnAccumulator.current.userText = text.trim();
    } else {
      liveTurnAccumulator.current.assistantText = text.trim();
    }

    // Only persist when we have BOTH user and assistant text
    const { userText, assistantText } = liveTurnAccumulator.current;
    if (!userText || !assistantText) return;

    // Reset accumulator
    liveTurnAccumulator.current = { userText: "", assistantText: "" };

    // Get the active conversation ID
    const convId = conversation.selectedConversationId;
    if (!convId) return;

    // Add messages to the local store immediately (optimistic)
    const liveTurnId = `live_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const timestamp = new Date().toISOString();
    const store = useConversationStore.getState();
    store.addMessage(convId, {
      id: `live_user_${liveTurnId}`,
      role: "user",
      content: userText,
      agentSlug: null,
      agentMode: null,
      status: "completed",
      createdAt: timestamp,
      parentMessageId: null,
      regenerationOfMessageId: null,
    });
    store.addMessage(convId, {
      id: `live_assistant_${liveTurnId}`,
      role: "assistant",
      content: assistantText,
      agentSlug: (liveContext.agentSlug ?? "litt") as import("@/lib/studio/types").AgentSlug,
      agentMode: "standard",
      status: "completed",
      createdAt: timestamp,
      parentMessageId: null,
      regenerationOfMessageId: null,
    });

    // Persist to server (no LLM call — direct message storage).
    // Optimistic "pending_*" ids have no server row — the local echo
    // above still renders the turn; the transcript lands under the
    // canonical conversation on the next persisted turn.
    if (isOptimisticConversationId(convId)) return;
    try {
      const token = await getToken?.();
      const res = await fetch(`/api/studio/conversations/${convId}/live-transcript`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        credentials: "include",
        body: JSON.stringify({
          userText,
          assistantText,
          liveTurnId,
          timestamp: Date.now(),
        }),
      });
      if (res.ok) {
        const data = await res.json() as {
          userMessage: { id: string; createdAt: string };
          assistantMessage: { id: string; createdAt: string };
          revision: number;
        };
        // Replace optimistic IDs with server IDs
        store.updateMessage(convId, `live_user_${liveTurnId}`, {
          id: data.userMessage.id,
          createdAt: data.userMessage.createdAt,
        });
        store.updateMessage(convId, `live_assistant_${liveTurnId}`, {
          id: data.assistantMessage.id,
          createdAt: data.assistantMessage.createdAt,
        });
        store.setRevision(data.revision);
      }
    } catch {
      // Non-fatal — messages are already in the local store
    }
  }, [conversation.selectedConversationId, liveContext.agentSlug, getToken]);

  // Resolve the legacy tool to render for the active destination/mode.
  // Studio/Work renders the conversation (transcript + composer) unless
  // the legacy tool is "build" (Builder adapter) — not ChatTool.
  const activeLegacyTool: StudioTool | null = useMemo(() => {
    if (destination === "studio") {
      if (studioMode === "code") return "code";
      if (studioMode === "files") return "canvas";
      if (studioMode === "design") return "design";
      if (studioMode === "preview") return "preview";
      if (studioMode === "media") return null; // Media has its own panel, no legacy tool
      // Work mode: dynamic surface state, not initial URL
      return workSurface === "builder" ? "build" : null;
    }
    if (destination === "create") {
      if (createMode === "video") return "video";
      if (createMode === "audio") return "audio";
      if (createMode === "music") return "music";
      if (createMode === "environment") return "space";
      // Game must NOT fall through to the Image studio (the silent swap
      // ART-20261111-035 removes): it resolves to its own honest surface.
      if (createMode === "game") return "game";
      return "image";
    }
    if (destination === "assets") return "assets";
    if (destination === "agents") return "agents";
    if (destination === "missions") return "workflows";
    if (destination === "more") return moreMode as StudioTool;
    return null;
  }, [destination, studioMode, createMode, moreMode, workSurface]);

  const WorkspaceComponent = activeLegacyTool ? TOOL_COMPONENTS[activeLegacyTool] : null;
  // Assets is a project surface (audit ART-20261111-082): it receives
  // the active project's name and the SAME picker callbacks as the
  // header, so its shared StudioProjectPicker shows — and can change —
  // the project the user is in. Other tools get no extra props.
  const assetsProjectProps = activeLegacyTool === "assets"
    ? {
        projectName: capabilities.projectName,
        onProjectSelectAction: handleSelectProject,
        onCreateProjectAction: openProjectNameDialog,
        onDeleteProjectAction: handleDeleteProject,
        onProjectRenamedAction: (renamedId: string, name: string) => {
          if (capabilities.projectId !== renamedId) return;
          refreshCapabilities();
          window.dispatchEvent(new CustomEvent("studio:project-renamed", { detail: { projectId: renamedId, name } }));
        },
      }
    : {};
  const isPlan = destination === "studio" && studioMode === "work" && workSurface !== "builder";
  const isCanvas = destination === "studio" && studioMode === "files";
  // Phase 2: the legacy `design` mode renders the SAME unified
  // Canvas & Design stage as `files` — the retired DesignCanvas tool
  // is never rendered again.
  const isCanvasDesign = isCanvas || (destination === "studio" && studioMode === "design");
  const isCode = destination === "studio" && studioMode === "code";
  const isPreview = destination === "studio" && studioMode === "preview";
  const isMedia = destination === "studio" && studioMode === "media";
  useEffect(() => {
    if (destination === "studio" && (studioMode === "preview" || studioMode === "files" || studioMode === "design")) {
      setStudioMode("code");
    }
  }, [destination, studioMode]);
  // The stage's effective mode: the legacy design mode (creator route,
  // ?tool=design) forces Design; the in-stage toggle owns the rest.
  const effectiveCanvasDesignMode: CanvasDesignMode =
    studioMode === "design" ? "design" : canvasDesignMode;
  const handleCanvasDesignModeChange = useCallback(
    (mode: CanvasDesignMode) => {
      setCanvasDesignMode(mode);
      if (mode === "design") {
        // Design mode = styling: the style properties live in the
        // inspector (element/builder property panels), so surface it.
        setStudioMode("design");
        setInspectorOpen(true);
      } else if (studioMode === "design") {
        setStudioMode("files");
      }
      if (studioShellActive) openStageSurface("design");
    },
    [studioMode, studioShellActive, openStageSurface],
  );
  // Canvas-first 2-zone layout: exactly one primary workspace surface at a
  // time. The live preview is the Preview workspace tab — never a second
  // column beside the workspace.

  // Primary workspace tabs — Phase 2: the five Directive stages
  // (Plan | Canvas & Design | Code | Preview | Media), presented the
  // same on desktop and mobile. They map through
  // directiveStageToMode() to legacy StudioMode internals; the older
  // taxonomies keep working underneath (adapter, not replacement).
  // Chat lives inside the LiTT left panel (Chat | Live tabs).
  // Media shows generated images, video, music, and audio artifacts.
  // Simplification (Larry YES 2026-12-13): one Code workspace carries
  // Files | Editor | Preview; Design controls live inside Preview
  // (inspector). Separate Static View + Canvas & Design top-level
  // tabs removed — Plan | Code | Media only.
  const workspaceTabs: { id: DirectiveStage; label: string }[] = DIRECTIVE_STAGES
    .filter((id) => id !== "canvas-design" && id !== "preview")
    .map((id) => ({ id, label: DIRECTIVE_STAGE_LABELS[id] }));

  // LiTT Chat/Live content — built ONCE per render and reused by whichever
  // single LiTT surface is actually mounted (desktop/laptop rail via
  // LiTTPanel, or the mobile overlay via LiTTMobileSheet). Exactly one of
  // those two ever renders at a time (gated by viewportTier), so there is
  // never a second CommandComposer / LiTTLiveActivity instance (Phase C2.1).
  // On mobile the sheet stays mounted and toggles via display:none so chat
  // state survives Chat <-> Canvas switching.
  // Shared MissionCards wiring — used by the desktop rail and by the mobile
  // Build status sheet (showActions={false}). One definition, no duplication.
  const missionCardsHandlers = {
    capabilities,
    modelLabel,
    onOpenCode: () => { setDestination("studio"); setStudioMode("code"); },
    onOpenCanvas: () => { setDestination("studio"); setStudioMode("files"); },
    onOpenPreview: handlePreview,
    onOpenTerminal: handleOpenTerminal,
    onOpenActivity: () => handleOpenDockTab("activity"),
    onOpenFiles: handleOpenFilesPanel,
    onRollback: handleRollback,
  };

  // Error + approval chrome rendered inside the LiTT panel's transcript
  // (and the mobile sheet / classic panel via littChatContent).
  const chatErrorBanner = (conversation.requiresReauth || conversation.sendError || projectCreateError) ? (
    <div
      className="flex min-w-0 shrink-0 flex-wrap items-center gap-3 border-b px-3 py-2.5 text-[12px]"
      style={{
        borderColor: "rgba(239,68,68,0.3)",
        backgroundColor: "rgba(239,68,68,0.08)",
        color: "#fca5a5",
      }}
    >
      <span className="min-w-0 flex-1 font-medium">
        {conversation.requiresReauth
          ? "Your session expired. Sign in again to continue."
          : isMobileLitt && conversation.sendError
            ? // Mobile card rule: chat shows only the safe copy — raw
              // provider/server error text never renders on the phone.
              // The one exception is a SAFE coded refusal (walk2 D2,
              // 2026-12-19): its detail is a plain explanation written
              // for the user (the host-execution sandbox message), and
              // flattening it to "We hit a snag" is what swallowed
              // Larry's home-project build answer on his phone.
              isSafeRefusalCode(conversation.sendErrorCode)
              ? conversation.sendError
              : "We hit a snag, try again."
            : conversation.sendError ?? projectCreateError}
      </span>
      <div className="flex shrink-0 items-center gap-2">
        {!conversation.requiresReauth && (conversation.sendError || projectCreateError) && (
          <button
            type="button"
            onClick={() => { conversation.clearSendError(); setProjectCreateError(null); }}
            className="whitespace-nowrap rounded px-2 py-1 text-[10px] font-bold hover:bg-black/5"
            aria-label="Dismiss error"
          >
            ✕
          </button>
        )}
        {conversation.requiresReauth ? (
          <button
            type="button"
            onClick={() => {
              conversation.clearRequiresReauth();
              window.location.href = "/sign-in?redirect_url=" + encodeURIComponent(window.location.pathname + window.location.search);
            }}
            className="whitespace-nowrap rounded border border-red-400/30 px-2 py-1 text-[10px] font-bold hover:bg-red-500/10"
          >
            Sign in again
          </button>
        ) : (
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="whitespace-nowrap rounded border border-red-400/30 px-2 py-1 text-[10px] font-bold hover:bg-red-500/10"
          >
            Refresh session
          </button>
        )}
      </div>
    </div>
  ) : null;

  // ACC-06a item 4: the card renders ONLY for this conversation's
  // own gate (visiblePendingApproval) — another project's gate
  // derives to null and never mounts here.
  const chatApprovalCard = visiblePendingApproval ? (
    <div className="shrink-0 px-3 pt-2" id="studio-approval-card" data-testid="studio-approval-card-wrap">
      <ApprovalCard
        approval={visiblePendingApproval}
        onResolve={handleResolveApproval}
        isDeploy={visiblePendingApproval.toolId === "project.deploy"}
        phase={approvalPhase}
        error={approvalError}
        retryable={approvalRetryable}
        expired={approvalExpired}
        // Mode pill: the client's currently selected execution mode.
        // This is display-only — the mode is not yet bound into the
        // server-side approval request (mode-pill honesty track), so
        // the card shows the user's selection, never a guessed lane.
        mode={executionMode}
        // An expired gate's "Retry" re-requests a fresh gate — re-POSTing
        // the dead pausedRunId would 409. Other failures retry the
        // approval POST as before.
        onRetry={approvalExpired ? handleReRequestApproval : () => handleResolveApproval("approved")}
        // Names the target of zero-arg gates (project.deploy): the card's
        // structural subject uses the run's own project name verbatim.
        projectName={displayProjectName || undefined}
        constraints={[
          ...((visiblePendingApproval.userConstraints ?? []).map((c) => ({
            label: c,
            detail: "From your request — held in the plan and checked in the built page.",
            state: "held" as const,
          }))),
          ...(displayProjectName
            ? [{ label: "Project scope", detail: `Only ${displayProjectName} is touched by this gate.`, state: "held" as const }]
            : []),
          {
            label: "Mode",
            detail:
              executionMode === "plan"
                ? "PLAN mode: inspect and explain, no file changes."
                : executionMode === "act"
                  ? "ACT mode: writes require your approval."
                  : "AUTO mode: LiTT chooses when to plan and when to act; deploy still requires you.",
            state: "held" as const,
          },
          {
            label: visiblePendingApproval.toolId === "project.deploy" ? "Publish gate" : "Approval gate",
            detail:
              visiblePendingApproval.toolId === "project.deploy"
                ? "Nothing goes live until you approve this exact deploy."
                : "This action does not run until you approve it.",
            state: "waiting" as const,
          },
          {
            label: "Conversation scope",
            detail: "This gate belongs to this conversation only; other projects cannot approve it.",
            state: "held" as const,
          },
        ]}
      />
    </div>
  ) : null;

  // Settled-run truth from the persisted conversation. The execution
  // store is live-only — after a reload it reports idle/empty even when
  // the last run failed — so the header pill, operator bar, and Activity
  // tab all derive the settled outcome from the messages instead, and
  // can never disagree with the transcript.
  const selectedRunOutcome = latestRunOutcome(conversation.messages);
  const selectedRunSettledAt = latestRunSettledAt(conversation.messages);
  const lastRunActivity = latestRunActivity(conversation.messages);

  // Project-level fallback (wave-3 Finding 3): when the OPEN conversation
  // has no settled run of its own — a fresh conversation in a project
  // whose only build failed — the header must still reflect the PROJECT's
  // last run, not a bare green "Ready". The store selectors scan the
  // project's conversations in recency order (open conversation first)
  // through the same projectLastRun derivation; they return primitives,
  // so this component re-renders only when the truth actually changes.
  const projectRunOutcome = useConversationStore((s) => {
    const selectedId = s.selectedConversationId;
    const byId = s.messagesByConversationId ?? {};
    const ordered: (readonly { role: string; status?: string | null; content?: string | null }[] | undefined)[] = [];
    if (selectedId) ordered.push(byId[selectedId]);
    for (const c of s.conversations) {
      if (c.id !== selectedId) ordered.push(byId[c.id]);
    }
    return projectLastRun(ordered)?.outcome ?? null;
  });
  const projectRunFailureNote = useConversationStore((s) => {
    const selectedId = s.selectedConversationId;
    const byId = s.messagesByConversationId ?? {};
    const ordered: (readonly { role: string; status?: string | null; content?: string | null }[] | undefined)[] = [];
    if (selectedId) ordered.push(byId[selectedId]);
    for (const c of s.conversations) {
      if (c.id !== selectedId) ordered.push(byId[c.id]);
    }
    const truth = projectLastRun(ordered);
    return truth?.outcome === "failed" ? truth.failureNote : null;
  });
  // FR-076: when the project's last run failed, WHEN it failed — the
  // header pill and operator bar date the persisted failure so it reads
  // as that run's record, not as the current state on open. Same
  // recency-ordered scan as the outcome selectors above; a primitive,
  // so this re-renders only when the timestamp actually changes.
  const projectRunSettledAt = useConversationStore((s) => {
    const selectedId = s.selectedConversationId;
    const byId = s.messagesByConversationId ?? {};
    const ordered: (readonly { role: string; status?: string | null; content?: string | null; createdAt?: number | string | null }[] | undefined)[] = [];
    if (selectedId) ordered.push(byId[selectedId]);
    for (const c of s.conversations) {
      if (c.id !== selectedId) ordered.push(byId[c.id]);
    }
    return projectLastRunSettledAt(ordered);
  });
  // Which conversations already have messages in the store — a joined
  // primitive, so the fallback loader below re-runs only when the set of
  // loaded conversations actually changes.
  const loadedConversationIds = useConversationStore((s) =>
    Object.keys(s.messagesByConversationId ?? {}).join(""),
  );
  // The failed run's finish time, from whichever derivation produced
  // the outcome: the open conversation's own settled run when it has
  // one, otherwise the project fallback's. Null when the record
  // carries no usable timestamp — surfaces then keep the undated label.
  const settledFailedAt = (selectedRunOutcome ?? projectRunOutcome) !== "failed"
    ? null
    : selectedRunOutcome === "failed"
      ? selectedRunSettledAt
      : selectedRunOutcome === null
        ? projectRunSettledAt
        : null;
  // A successful hand-edit save AFTER the failure settled is newer
  // truth than the failure record (Duet defect #4): the pill clears
  // instead of showing a stale "Failed" over a workspace the user has
  // since saved successfully.
  const failureClearedBySave = failureSupersededBySave(settledFailedAt, lastFileSaveAt);
  const lastRunFailed =
    (selectedRunOutcome ?? projectRunOutcome) === "failed" && !failureClearedBySave;
  // A new run supersedes the old failure record: while work is live the
  // preview must not keep showing "last build failed" starter copy.
  const lastRunFailureNote =
    executionRunning || conversation.busy || failureClearedBySave ? null : projectRunFailureNote;
  const lastRunFailedAt = !lastRunFailed ? null : settledFailedAt;

  // Load the project's other conversations (most recent first, bounded)
  // until a settled run surfaces for the fallback above. Without this,
  // a reload straight into a fresh conversation would never see the
  // failed run that lives in the previous conversation's messages.
  const fallbackLoadsRef = useRef<{ projectKey: string; attempted: Set<string> }>({
    projectKey: "",
    attempted: new Set<string>(),
  });
  useEffect(() => {
    if (selectedRunOutcome !== null || projectRunOutcome !== null) return;
    const projectKey = activeProjectId ?? capabilities.projectId ?? "";
    if (fallbackLoadsRef.current.projectKey !== projectKey) {
      fallbackLoadsRef.current = { projectKey, attempted: new Set<string>() };
    }
    const attempted = fallbackLoadsRef.current.attempted;
    if (attempted.size >= 5) return;
    const loadedIds = new Set(loadedConversationIds ? loadedConversationIds.split(" ") : []);
    const next = conversation.conversations.find(
      (c) =>
        c.id !== conversation.selectedConversationId &&
        !attempted.has(c.id) &&
        !loadedIds.has(c.id),
    );
    if (!next) return;
    attempted.add(next.id);
    void conversation.loadMessages(next.id);
  }, [
    selectedRunOutcome,
    projectRunOutcome,
    loadedConversationIds,
    conversation.conversations,
    conversation.selectedConversationId,
    conversation.loadMessages,
    activeProjectId,
    capabilities.projectId,
  ]);

  // Clean entry (Larry 2026-12-16): no project + empty chat = chat
  // takes the FULL body width with the approved start options.
  // Never a half panel beside a huge empty black workspace.
  const cleanEntry =
    !activeProjectId &&
    !capabilities.projectId &&
    conversation.messages.length === 0 &&
    launchpadState.key === "no_project";

  // Phone entry state (Larry, 2026-12-18 18:03, superseding the
  // same-day entry hug + bottom anchor): the hug packed the entry
  // card, composer and Board pull-up tab into one group, and the
  // bottom anchor then packed that group to the bottom of the
  // screen — Larry's phone proof showed the result: the slim top
  // bar at the top, a large dead stretch of black in the middle,
  // and everything crammed at the bottom. His ruling from that
  // proof: the entry card sits up under the slim top bar, and the
  // composer + Board pull-up tab stay put at the bottom. That is
  // the ordinary full-height column — card at the top of the
  // transcript region, composer and tab docked at the column's
  // end, the region between them is the chat area — so the entry
  // state no longer changes the layout geometry at all, on phone
  // or desktop. The one entry-only behavior that stays is the
  // duplicate-intro suppression: the entry card opens with its own
  // first line, so the chat panel's welcome line stays off in this
  // state (BoardChatPanel's entryState).
  const phoneEntryState = cleanEntry && boardNarrow;

  // The LiTT chat content: transcript region + composer bar. Shared by
  // the left panel, the mobile sheet, and the classic panel path via
  // littChatContent = transcript + composer.
  const littTranscript = (
    <>
      {/* Live Site card removed from chat (Larry 2026-12-13): access only via settings gear toggle. */}
      {/* Mission cards — compact pinned intelligence above the chat.
          The Plan workspace tab's live summary, folded into collapsible
          cards: mission · checkpoints · next actions. All data comes from
          the same stores as the plan surface; no fabricated content.
          Mobile (<1024px): the card stack is replaced by the Build
          status sheet (MissionCards), opened from the Tools sheet's
          "Build status" row. Chat-bar cleanup (Larry, 2026-11-20): the
          old MobileBuildStatusBar strip ("Idle LiTT · ACT") that sat in
          the LiTTMobileSheet header under the project name is REMOVED —
          run status lives in the Jobs/Build-status surfaces only, never
          as a permanent strip in the Chat view. */}
      <StudioWorkSurface
        messages={conversation.messages}
        conversationId={conversation.selectedConversationId ?? null}
        busy={conversation.busy}
        loading={conversation.loading}
        activeAgentId={conversation.activeAgentId}
        fallbackNotice={conversation.fallbackNotice}
        onRouteToolAction={handleRouteTool}
        onRegenerateAction={(assistantMessageId) => {
          // FR-092: Retry bypasses handleComposerSend, so run the same
          // post-run preview refresh when it settles.
          void Promise.resolve(conversation.regenerate(assistantMessageId)).finally(() => {
            setWorkspaceRevision((revision) => revision + 1);
            if (boardProjectId) {
              window.dispatchEvent(new CustomEvent("studio:files-changed", { detail: { projectId: boardProjectId, source: "assistant" } }));
            }
          });
        }}
        launchpadState={launchpadState}
        onFirstMissionAction={handleFirstMissionAction}
        // Welcome gate (layout order §4): only a brand-new account —
        // no conversation history beyond the fresh first one — ever
        // sees the welcome screen. Returning users resume (§2).
        brandNewAccount={conversation.conversations.length <= 1}
        completion={completion}
        onDismissCompletion={() => setCompletion(null)}
        onUndoCompletion={handleUndoCompletion}
        suppressEmptyState={
          isOnboardingComplete(userId, activeProjectId) || Boolean(composerValue.trim())
        }
        // Canonical runtime truth: the visible PTY is interactive right now.
        ptyUsable={runtime?.terminal?.usable ?? false}
        onContinueCompletion={() => {
          const textarea = document.querySelector<HTMLTextAreaElement>("[data-testid='studio-command-composer'] textarea");
          textarea?.focus();
          setCompletion(null);
        }}
        onOpenPreview={() => summonBoardPanel("preview")}
        onPublishCompletion={handleDeployRequest}
      />
      {chatErrorBanner}
      {/* Stop-and-ask project guard — pinned with the other decision
          chrome: a send stopped on a project mismatch stays stopped
          until the user explicitly chooses Switch / move / Stay. */}
      {conversation.projectDecisionPrompt && (
        <ProjectDecisionPrompt
          prompt={conversation.projectDecisionPrompt}
          onConfirm={conversation.confirmProjectDecision}
          onDismiss={conversation.dismissProjectDecision}
        />
      )}
      {/* Approval gate — pinned directly above the composer so the
          approve/deny decision is always one glance away. Deploy
          approvals are visually distinct: project.deploy always
          requires a human, even in AUTO. */}
      {chatApprovalCard}
    </>
  );

  const previewShown = livePreviewVisible && (littActiveTab === "chat" || approvalWaiting);
  const workPeekShown = (approvalWaiting || browsingActive) && (littActiveTab === "chat" || approvalWaiting);

  const littComposer = (
    <>
      {/* Browser session chip — above the composer so takeover state is
          visible whether the LiTT layer is collapsed or expanded. */}
      <StudioBrowserStatusChip
        conversationId={conversation.selectedConversationId ?? undefined}
        active={conversation.busy}
      />
      {/* Small floating PiP (Larry, 2026-12-11): a little picture-in-
          picture window detached from both edges, right-aligned just
          above the composer line and no higher — never a full-width
          bar covering the chat. Same window on desktop, anchored
          above the composer corner. Never auto-expands. */}
      {/* Windows side by side in ONE row (Larry, 2026-12-13): live
          preview + work PiP share the row above the composer, never
          stacked full-width taking the screen. PiP alone stays the
          small 208px floating window right-aligned. */}
      {(previewShown || workPeekShown) && (
        <div
          className="pointer-events-none flex shrink-0 flex-col items-stretch gap-2 px-3 pb-2"
          data-testid="studio-windows-row"
        >
          {previewShown && (
        <LivePreviewWindow
          compact={workPeekShown}
          title={(liveSiteTitle ?? capabilities.projectName) ? `Live site — ${liveSiteTitle ?? capabilities.projectName}` : "Live site"}
          onClose={() => { setLivePreviewOpen(false); setLivePreviewDismissed(true); }}
        >
          <StudioPreviewPanel
            projectId={boardProjectId}
            projectName={displayProjectName}
            repositoryName={boardCapabilitiesAligned ? capabilities.repositoryName : null}
            branch={boardCapabilitiesAligned ? capabilities.activeBranch : null}
            sourceKind={boardCapabilitiesAligned ? capabilities.sourceKind : null}
            sourceStatus={boardCapabilitiesAligned ? capabilities.sourceStatus : null}
            versionControl={boardCapabilitiesAligned ? capabilities.versionControl : undefined}
            workspaceStatus={boardCapabilitiesAligned ? capabilities.workspaceStatus ?? null : null}
            lastRunFailureNote={lastRunFailureNote}
            onSelectionChange={setPreviewSelection}
            refreshKey={previewRefreshKey + workspaceRevision}
            onViewLogs={() => summonBoardPanel("terminal")}
          />
        </LivePreviewWindow>
          )}
          {workPeekShown && (
            <div data-testid={isMobileLitt ? "mobile-work-peek-above-composer" : "desktop-work-peek-above-composer"}>
          <WorkPeekCard
            compact={previewShown}
            variant={isMobileLitt ? "mobile" : "area"}
            showAutoPopupsSwitch
            onExpand={() => {
              if (approvalWaiting) {
                // Review approval lands ON the card, never the Live tab.
                setLittActiveTab("chat");
                if (studioShellActive) setBoardNarrowOpen(false);
                else if (isMobileLitt) setMobileLittOpen(true);
                setTimeout(scrollApprovalCardIntoView, 80);
                return;
              }
              // Hybrid: the live view is the board's Activity panel.
              if (studioShellActive) summonBoardPanel("activity");
              else if (isMobileLitt) setLittActiveTab("live");
              else setWorkPeekStage("expanded");
            }}
            onClose={() => setWorkPeekStage("dismissed")}
          />
            </div>
          )}
        </div>
      )}
      {/* No Chat/Browser tabs (Larry 2026-12-13): chat stays clean;
          the browser/live surface pops only when browsing or live
          preview is actually needed (work peek / Live Site card). */}
      <CommandComposer
        key={activeProjectId ?? "studio-unbound-composer"}
        projectId={activeProjectId}
        projectName={displayProjectName}
        value={composerValue}
        onChange={setComposerValue}
        onSend={handleComposerSend}
        onCancel={conversation.cancel}
        busy={conversation.busy || creatingProject}
        disabled={conversation.requiresReauth}
        onToggleCamera={() => setCameraDock((v) => ({ ...v, open: !v.open }))}
        onOpenLiveSite={() => { if (livePreviewVisible) { setLivePreviewOpen(false); setLivePreviewDismissed(true); } else { setLivePreviewOpen(true); setLivePreviewDismissed(false); } }}
        liveSiteOn={livePreviewVisible}
        onToggleLive={() => {
          // The live voice overlay (z-[10020]) renders under the mobile sheet
          // (z-[10021]) — close the sheet so the voice session is visible.
          setMobileLittOpen(false);
          setLivePanelOpen((v) => !v);
        }}
        liveActive={livePanelOpen && liveSession.isLive}
        contextLine={contextLine}
        hideContextLine={isMobileLitt}
        compact={isMobileLitt}
        // F1: the ACTIVE worktab's ask-litt selection drives the structured
        // context chips (Slice B). Legacy preview-click selections still
        // flow through contextLine.selectedElement as fallback.
        selection={activeWorktab?.selection ?? null}
        onClearSelectionItem={handleClearWorktabSelection}
        onClearSelectedElement={handleClearWorktabSelection}
        executionMode={executionMode}
        onExecutionModeChange={setExecutionMode}
        executionHint={executionHint}
        modelLabel={modelLabel}
        onOpenSelector={openSelector}
      />
    </>
  );

  // Classic + mobile surfaces render transcript and composer together.
  const littChatContent = (
    <>
      {littTranscript}
      {littComposer}
    </>
  );

  const littLiveContent = (
    <LiTTLiveActivity
      lastRun={lastRunActivity}
      onOpenFile={(_filePath) => {
        setDestination("studio");
        setStudioMode("code");
      }}
      onOpenDiff={() => {
        handleOpenDockTab("activity");
      }}
      onOpenCheck={() => {
        handleOpenDockTab("terminal");
      }}
      onOpenTerminal={handleOpenTerminal}
      onStop={() => {
        conversation.cancel("litt_live_stop");
        useExecutionStore.getState().endRun("cancelled");
      }}
      onRollback={handleRollback}
      // ACC-06a item 4: the Activity card scopes its gate to this
      // conversation — another project's gate never renders there.
      conversationId={conversation.selectedConversationId}
    />
  );

  // The run-state strip (StudioOperatorBar) — rendered at the top of
  // the left panel's chat content (littLeftPanelContent). Approval
  // behavior is owned by the separate approval-fix lane.
  const operatorBar = (
    <StudioOperatorBar
      onOpenTerminal={() =>
        studioShellActive ? summonBoardPanel("terminal") : openStageSurface("terminal")
      }
      onOpenActivity={() =>
        studioShellActive ? summonBoardPanel("activity") : openStageSurface("activity")
      }
      onRollback={handleRollback}
      onStop={() => {
        conversation.cancel("operator_stop");
        useExecutionStore.getState().endRun("cancelled");
      }}
      // Option A utility bar (Larry, 2026-12-18): New Chat lives in
      // the bar now (the button above the conversation is removed);
      // its three-dot menu carries Chat History (the same select +
      // load the empty state's Recent Chats uses) and Clear Chat,
      // which deletes the current conversation after the bar's own
      // confirmation — the same delete the header menu runs.
      onNewChat={() => {
        void conversation.createConversation({ forceNew: true });
      }}
      onOpenChatHistory={handleSelectConversation}
      onClearChat={() => { void conversation.deleteConversation(); }}
      terminalStatus={terminalHealthOf(capabilities).label}
      modelLabel={modelLabel}
      // No lastRunFailed props (C+, 2026-12-19): the utility bar no
      // longer renders a status/failure line — the composer's C+
      // header is the one live status. The header keeps its own
      // settled-failure record via its separate props below.
    />
  );

  // Left-dock chat column: transcript (scrolls) + operator bar + composer
  // pinned to the panel bottom. littTranscript (which already contains the
  // in-conversation ApprovalCard) and littComposer move as whole elements —
  // nothing inside them is edited here.
  const littLeftPanelContent = (
    <>
      <div
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
        data-testid="litt-dock-transcript"
      >
        {littTranscript}
      </div>
      {operatorBar}
      <div
        className="shrink-0 border-t px-1 pb-1 pt-1"
        style={{ borderColor: "color-mix(in srgb, var(--color-accent) 12%, transparent)" }}
        data-testid="litt-dock-composer"
      >
        {littComposer}
      </div>
    </>
  );

  // The Regular layout's Jobs tab body: the SAME shared ChatJobsView
  // the board chat panel's Jobs tab renders (Larry's decided chat
  // structure, 2026-11-18 — Chat | Jobs in both layouts, the run-status
  // strip mounted only inside Jobs). Its Checks summon opens the Code
  // box's run section on its Checks tab — the Regular layout's one
  // Checks home after the rail consolidation (2026-11-25).
  const littJobsContent = (
    <ChatJobsView
      projectId={boardProjectId}
      conversationId={conversation.selectedConversationId}
      jobsBusy={conversation.busy}
      jobsRefreshKey={workspaceRevision}
      siteTitle={displayProjectName}
      onOpenChecks={() => requestCodeView("run", "checks")}
    />
  );

  // The Command Center chat content: the SAME transcript + composer
  // elements the left dock carried, inside the BoardChatPanel chrome.
  // In the hybrid shell this renders in the fixed left column beside
  // the board — it is the ONE chat surface; the board itself never
  // mounts it as a panel. The panel carries NO Chat / Jobs tab row
  // anymore (Larry, 2026-12-18 23:54): the row duplicated the
  // surface he is already on (Chat) and a window he already has
  // (Jobs is its own Board window). New Chat lives in the utility
  // bar above the composer (Option A).
  // The hamburger drop-down's site destinations (phone top-bar
  // slimming, Larry 2026-12-18): the same visible main nav the app
  // bar carries, minus Studio itself — the current workspace, which
  // the app bar's phone row also leaves out.
  const phoneNavItems = getVisibleMainNav().flatMap((item) =>
    item.label !== "Studio" && item.href
      ? [{ label: item.label, href: item.href, icon: item.icon }]
      : [],
  );

  const boardChatContent = (
    <BoardChatPanel
      projectName={displayProjectName}
      entryState={phoneEntryState}
      transcript={littTranscript}
      composer={
        <div
          className="shrink-0 border-t px-1 pb-1 pt-1"
          style={{ borderColor: "color-mix(in srgb, var(--color-accent) 12%, transparent)" }}
          data-testid="litt-dock-composer"
        >
          {littComposer}
        </div>
      }
      operatorBar={operatorBar}
      conversationId={conversation.selectedConversationId}
      onOpenPreview={() => summonBoardPanel("preview")}
      onOpenFiles={() => summonBoardPanel("files")}
      onUndo={() => { void handleUndoCompletion(); }}
      onReviewChanges={() => {
        setInspectorTab("changes");
        // Inspector is retired as a board panel (Amendments 2-3): changes
        // live in the chat panel's Jobs tab now, so land on chat.
        summonBoardPanel("chat");
      }}
    />
  );

  // ── Phase 2 shared compositions ─────────────────────────────────
  // The ONE Canvas & Design stage (Master Build Directive §5): the
  // existing visual builder under a Build/Design mode toggle. Build =
  // structure, components, layout (the builder's own palette/layers);
  // Design = styling, where the style properties live in the
  // inspector's existing element/builder property panels — switching
  // to Design surfaces the inspector. Both modes operate on the same
  // project through the builder's existing write paths (untouched).
  // Shared by the shell stage and the classic/mobile workspace so the
  // stage is identical in every layout.
  const renderCanvasDesignStage = () => (
    <div className="flex h-full min-h-0 flex-col overflow-hidden" data-testid="canvas-design-stage">
      <div
        className="flex shrink-0 items-center gap-2 border-b px-2 py-1"
        style={{ borderColor: "var(--studio-border)", background: "var(--studio-surface)" }}
      >
        <span
          className="text-[11px] font-black uppercase tracking-[0.12em]"
          style={{ color: "var(--text-secondary)" }}
        >
          Canvas &amp; Design
        </span>
        <div
          role="tablist"
          aria-label="Canvas and Design mode"
          className="flex items-center gap-0.5 rounded-lg border p-0.5"
          style={{ borderColor: "var(--studio-border)" }}
        >
          {(["build", "design"] as CanvasDesignMode[]).map((m) => {
            const selected = effectiveCanvasDesignMode === m;
            return (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={selected}
                data-testid={`canvas-design-mode-${m}`}
                onClick={() => handleCanvasDesignModeChange(m)}
                className="min-h-7 rounded-md px-2.5 text-[11px] font-bold transition-colors"
                style={{
                  color: selected ? "var(--text-main)" : "var(--text-muted)",
                  backgroundColor: selected
                    ? "color-mix(in srgb, var(--color-accent) 14%, transparent)"
                    : "transparent",
                }}
              >
                {m === "build" ? "Build" : "Design"}
              </button>
            );
          })}
        </div>
        <span className="hidden truncate text-[11px] lg:block" style={{ color: "var(--text-muted)" }}>
          {effectiveCanvasDesignMode === "build"
            ? "Structure, components, layout"
            : "Colors, typography, spacing — style the selected element in the inspector"}
        </span>
      </div>
      <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
        <VisualCanvasBuilder
          onPreviewSelectionChange={(sel) => setPreviewSelection(sel)}
          mode={effectiveCanvasDesignMode}
          onAskAboutSelection={handleAskAboutPreviewSelection}
        />
      </div>
    </div>
  );

  // The project-files composition (header + StudioProjectFiles) —
  // ONE element definition mounted in exactly one home per layout:
  // the Regular layout's Code box Files view (rail consolidation,
  // 2026-11-25 — it previously lived in the right rail's Files tab,
  // and before that in the LiTT panel's top-row Files tab), the
  // board's own Files panel (shell), the mobile LiTT sheet's Files
  // tab, and the mobile ContextDrawer's Files tab.
  // The shell's standalone Files sidebar slot was retired 2026-11-14
  // (Larry: Files already lives in the chat tab) — it mounted this
  // same element a second time beside the chat, running two live
  // StudioProjectFiles instances on one screen. The file tree is the
  // same component with the same wiring everywhere it appears, and
  // never twice at once.
  const projectFilesContent = (
    <div className="flex h-full flex-col overflow-hidden">
      <div
        className="flex shrink-0 items-center justify-between border-b px-2.5 py-2"
        style={{ borderColor: "var(--studio-border)" }}
      >
        <span
          className="text-[10px] font-black uppercase tracking-[0.12em]"
          style={{ color: "var(--text-secondary)" }}
        >
          Files / Components
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto studio-scroll">
        <StudioProjectFiles
          projectId={boardProjectId}
          repositoryName={boardCapabilitiesAligned ? capabilities.repositoryName : null}
          branch={boardCapabilitiesAligned ? capabilities.activeBranch ?? capabilities.defaultBranch : null}
          workspaceStatus={boardCapabilitiesAligned ? capabilities.workspaceStatus : null}
          writeAccess={boardCapabilitiesAligned ? capabilities.writeAccess : false}
          executionGate={boardCapabilitiesAligned ? executionGateFor(boardProjectId) : null}
          onSaved={handleFileSaved}
          onMutation={handleWorkspaceRevision}
          onWorkspacePrepared={handleWorkspacePrepared}
          onOpenMediaFile={handleOpenMediaFile}
        />
      </div>
    </div>
  );

  // The ONE shared Preview element (Code-box build, mapping §1 — the
  // filesContent pattern): StudioPreviewPanel with the board binding's
  // full prop set, built once here and threaded through
  // BoardPanelBindings. Exactly one home renders it at a time — the
  // standalone Preview panel or the Code box's preview region; the
  // other home shows a pointer card. CommandStudio owns the
  // previewRefreshKey state passed into it; CodeWorkspace's save path
  // bumps it via onPreviewRefreshRequest.
  // PiP ownership (2026-12-16): while the phone/chat PiP
  // (LivePreviewWindow in littComposer) is shown it OWNS the one
  // interactive preview instance; every stage/board/code home gets a
  // pointer card instead of mounting a second StudioPreviewPanel
  // (two panels = two iframes, two probes, split selection state).
  // Closing/dismissing the PiP hands ownership back here.
  const previewContent = previewShown ? (
    <div
      className="flex h-full min-h-0 items-center justify-center px-4 text-center text-[12px] font-medium"
      style={{ color: "var(--text-muted)" }}
      data-testid="preview-in-pip-pointer"
    >
      Preview is showing in the floating window above chat. Close it to bring the preview here.
    </div>
  ) : (
    <StudioPreviewPanel
      projectId={boardProjectId}
      projectName={displayProjectName}
      repositoryName={boardCapabilitiesAligned ? capabilities.repositoryName : null}
      branch={boardCapabilitiesAligned ? capabilities.activeBranch : null}
      sourceKind={boardCapabilitiesAligned ? capabilities.sourceKind : null}
      sourceStatus={boardCapabilitiesAligned ? capabilities.sourceStatus : null}
      versionControl={boardCapabilitiesAligned ? capabilities.versionControl : undefined}
      workspaceStatus={boardCapabilitiesAligned ? capabilities.workspaceStatus ?? null : null}
      lastRunFailureNote={lastRunFailureNote}
      onSelectionChange={setPreviewSelection}
      refreshKey={previewRefreshKey + workspaceRevision}
      // Walk fix (2026-12-18): this shared element is the BOARD
      // preview's home — its Maximize must stay inside the Board
      // window, not escape to a viewport layer the chat column and
      // shell chrome overlap. The floating PiP instance above keeps
      // the default viewport behavior.
      maximizeScope="container"
      // Kimi wiring item 1: the failure surface's View logs summons the
      // Terminal/Logs panel. In the pre-layout tree the board binding
      // wired this prop on its own panel instance; the shared element
      // carries it now (this element IS the board binding's full prop
      // set), summoning the board Terminal panel.
      onViewLogs={() => summonBoardPanel("terminal")}
    />
  );

  // The browser-jobs surface element — StudioBrowserJobsPanel, driven
  // by the plain browserJobsSurfaceActive state above, NOT by any
  // InspectorTab value. The component is unchanged; this is its
  // chat-side / stage-side home after the Inspector browser tab's
  // retirement.
  const browserJobsContent = (
    <StudioBrowserJobsPanel
      projectId={boardProjectId}
      conversationId={conversation.selectedConversationId}
    />
  );

  // The Inspector's data bag — ONE definition feeding both the shell
  // ContextInspector's default content and the board Inspector panel
  // (B3), so the two homes can never drift apart.
  const studioInspectorData: StudioInspectorData = {
    capabilities,
    executionMode,
    modelLabel,
    modelHealth,
    activeAgentName: AGENT_META[activeAgentId]?.displayName ?? "LiTT",
    destination,
    surface: studioMode,
    messages: conversation.messages,
    busy: conversation.busy,
    conversationId: conversation.selectedConversationId,
    workspaceRevision,
    healthRunTrigger,
    executionGate: executionGateFor(capabilities.projectId),
    onFilesSaved: handleFileSaved,
    onWorkspacePrepared: handleWorkspacePrepared,
  };

  // "Ask LiTT to change this" for a live preview element — the exact
  // handler the shell inspector's ElementInspectorPanel uses, shared
  // with the board Inspector panel (B3) so both ask identically.
  const handleAskAboutPreviewSelection = useCallback(() => {
    const sel: StudioSelectionPayload | null = activeWorktab?.selection
      ?? (previewSelection && boardProjectId
        ? {
            kind: "preview-element",
            label: previewSelection.label,
            selector: previewSelection.selector,
            tagName: previewSelection.tagName,
            sourceFile: previewSelection.attrs?.["data-source"],
            projectId: boardProjectId,
            timestamp: Date.now(),
          }
        : null);
    if (sel) {
      window.dispatchEvent(new CustomEvent("studio:ask-litt", { detail: { selection: sel } }));
    } else {
      setLittCollapsed(false);
    }
  }, [activeWorktab, previewSelection, boardProjectId]);

  // B3 board bindings: StudioBoard's renderPanel hook. Every panel is
  // the real system with the same props/handlers as its fixed-layout
  // home (see BoardPanelBindings). Files passes the single
  // projectFilesContent element — while the board is active the shell's
  // LiTT panel does NOT receive it (see the leftPanel prop below), so
  // exactly one StudioProjectFiles instance exists at any time.
  const renderBoardPanel = (id: BoardPanelId): ReactNode => (
    <BoardPanelBindings
      id={id}
      userId={userId ?? ""}
      projectId={boardProjectId ?? ""}
      capabilities={capabilities}
      lastRunFailureNote={lastRunFailureNote}
      onPreviewSelectionChange={setPreviewSelection}
      filesContent={projectFilesContent}
      previewContent={previewContent}
      onPreviewRefreshRequest={handlePreviewRefreshRequest}
      workspaceRevision={workspaceRevision}
      healthRunTrigger={healthRunTrigger}
      previewSelection={previewSelection}
      showElementInspector={Boolean(previewSelection) && !builderSelectedNodeId}
      onAskAboutSelection={handleAskAboutPreviewSelection}
      onClearSelection={handleClearWorktabSelection}
      inspectorTab={inspectorTab}
      onInspectorTabChange={setInspectorTab}
      inspectorData={studioInspectorData}
      onDeployRequest={(target) => {
        window.dispatchEvent(
          new CustomEvent(STUDIO_EVENT_REQUEST_DEPLOY, { detail: { target } }),
        );
      }}
      chatContent={boardChatContent}
      conversationId={conversation.selectedConversationId}
      onAttachedToChat={(id) => {
        void conversation.loadMessages(id);
      }}
      canvasContent={renderCanvasDesignStage()}
      summonPanel={summonBoardPanel}
      activityRunId={activityRunId}
      activityBusy={conversation.busy}
      activityModelLabel={modelLabel}
      activityTerminalStatus={terminalHealthOf(capabilities).label}
      onRollback={handleRollback}
    />
  );

  // A bottom-dock tab whose canonical home is another slot (the
  // Terminal station / the right Inspector). Honest jump panel — the
  // dock never starts a competing PTY or a second inspector.
  const dockJumpPanel = (
    title: string,
    text: string,
    actionLabel: string,
    onAction: () => void,
    testId: string,
  ) => (
    <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center" data-testid={testId}>
      <span className="text-xs font-bold" style={{ color: "var(--text-main)" }}>{title}</span>
      <span className="max-w-sm text-[11px] leading-5" style={{ color: "var(--text-muted)" }}>{text}</span>
      <button
        type="button"
        onClick={onAction}
        className="mt-1 min-h-8 rounded-md border px-3 text-xs font-bold hover:bg-black/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]"
        style={{ borderColor: "var(--studio-border)", color: "var(--text-main)" }}
      >
        {actionLabel}
      </button>
    </div>
  );

  // The shell's bottom panel (Phase 2): the existing StudioDock with
  // Terminal/Output/Activity homes. Activity carries its real content;
  // Terminal, Inspector, and Browser jump to their single homes (the
  // Browser's home is its board panel — the dock never mounts a second
  // one). Files is not a dock tab anymore — it lives in the LiTT
  // panel's top row.
  const shellBottomDock = (
    <StudioDock
      open={shellDockOpen}
      activeTab={dockTab}
      onTabChange={setDockTab}
      onClose={() => setShellDockOpen(false)}
      onToggle={() => setShellDockOpen((v) => !v)}
      height={dockHeight}
      onHeightChange={setDockHeight}
      activityPulse={conversation.busy}
      terminalBadge={["error", "pty_failed", "auth_failed"].includes(capabilities.terminalStatus)}
      activityContent={
        // No MissionCards here: in shell mode the mission cards live
        // on the Activity surface (their single home — the shell test
        // pins exactly one mounted instance); the dock's Activity tab
        // carries the live activity feed.
        <StudioActivityPanel
          runId={activityRunId}
          busy={conversation.busy}
          modelLabel={modelLabel}
          projectName={displayProjectName}
          terminalStatus={terminalHealthOf(capabilities).label}
        />
      }
      terminalContent={dockJumpPanel(
        "Terminal",
        "The workspace terminal runs as its own station so its PTY session stays live and attached to this project.",
        "Open terminal",
        () => { setShellDockOpen(false); openStageSurface("terminal"); },
        "dock-terminal-jump",
      )}
      inspectorContent={dockJumpPanel(
        "Inspector",
        "The contextual inspector lives in the right-hand panel — plan, changes, files, preview, checks, and approvals for the current selection.",
        "Open inspector",
        () => setInspectorOpen(true),
        "dock-inspector-jump",
      )}
      mediaContent={<MediaUtilityDock />}
      browserContent={dockJumpPanel(
        "Browser",
        "The web browser lives on the board as its own panel, so its tabs and pages stay in one place.",
        "Open browser",
        () => { setShellDockOpen(false); summonBoardPanel("browser"); },
        "dock-browser-jump",
      )}
    />
  );

  // ── Stage surface content — the shell's central Stage renders the
  // active workspace surface for the active task. Visited surfaces stay
  // mounted (hidden) so preview iframes, PTY sessions, files, and canvas
  // state survive switching. Render-scoped, not memoized.
  const renderStageSurface = (surface: StudioStageSurface, active: boolean) => {
    const projectId = capabilities.projectId;
    switch (surface) {
      case "plan":
        return (
          <StudioPlanSurface
            capabilities={capabilities}
            modelLabel={modelLabel}
            onOpenCode={() => openStageSurface("code")}
            onOpenCanvas={() => openStageSurface("design")}
            onOpenPreview={() => openStageSurface("preview")}
            onOpenTerminal={() => openStageSurface("terminal")}
            onOpenActivity={() => openStageSurface("activity")}
            onOpenFiles={handleOpenContextFiles}
            onRollback={handleRollback}
          />
        );
      case "design":
        // Phase 2: the design surface IS the unified Canvas & Design
        // stage (Build/Design toggle around the same builder).
        return renderCanvasDesignStage();
      case "preview":
        // The ONE shared preview element — the same element the board
        // Preview panel and the Code box relocate between homes.
        return previewContent;
      case "browser":
        // Browser-jobs surface — driven by the plain
        // browserJobsSurfaceActive local state, not InspectorTab.
        return browserJobsContent;
      case "code":
        return (
          <CodeWorkspace
            previewContent={previewContent}
            canvasContent={renderCanvasDesignStage()}
            planCapabilities={capabilities}
            planModelLabel={modelLabel}
            onOpenPlanStage={() => openStageSurface("plan")}
            onOpenCanvasStage={() => openStageSurface("design")}
            onPreviewRefreshRequest={handlePreviewRefreshRequest}
            onSummonPanel={(panelId) => {
              if (panelId === "terminal") openStageSurface("terminal");
              else if (panelId === "activity") openStageSurface("activity");
            }}
            onRollback={handleRollback}
            projectId={capabilities.projectId}
            repositoryName={capabilities.repositoryName}
            branch={capabilities.activeBranch}
            workspaceStatus={capabilities.workspaceStatus ?? null}
            writeAccess={capabilities.writeAccess ?? true}
          />
        );
      case "files":
        return (
          <StudioProjectFiles
            projectId={projectId}
            repositoryName={capabilities.repositoryName}
            branch={capabilities.activeBranch ?? capabilities.defaultBranch}
            workspaceStatus={capabilities.workspaceStatus}
            writeAccess={capabilities.writeAccess}
            executionGate={executionGateFor(projectId)}
            onSaved={handleFileSaved}
            onMutation={handleWorkspaceRevision}
            onWorkspacePrepared={handleWorkspacePrepared}
            onOpenMediaFile={handleOpenMediaFile}
          />
        );
      case "images":
        return (
          <ImageStudio
            projectId={projectId}
            onOpenCreate={() => { setCreateMode("image"); setDestination("create"); }}
          />
        );
      case "assets":
        return <AssetsPanel projectId={projectId} />;
      case "deploy":
        return (
          <StudioDeploySurface
            projectId={projectId}
            onDeployRequest={(target) => {
              window.dispatchEvent(
                new CustomEvent(STUDIO_EVENT_REQUEST_DEPLOY, { detail: { target } }),
              );
            }}
          />
        );
      case "activity":
        return (
          <StudioActivityPanel
            runId={activityRunId}
            busy={conversation.busy}
            modelLabel={modelLabel}
            projectName={displayProjectName}
            terminalStatus={terminalHealthOf(capabilities).label}
            missionContent={
              <MissionCards
                capabilities={capabilities}
                modelLabel={modelLabel}
                onOpenCode={() => openStageSurface("code")}
                onOpenCanvas={() => openStageSurface("design")}
                onOpenPreview={() => openStageSurface("preview")}
                onOpenTerminal={() => openStageSurface("terminal")}
                onOpenActivity={() => openStageSurface("activity")}
                onOpenFiles={() => openStageSurface("files")}
                onRollback={handleRollback}
              />
            }
          />
        );
      case "terminal":
        return (
          <StudioTerminalDrawer
            projectId={projectId}
            repositoryName={capabilities.repositoryName}
            branch={capabilities.activeBranch ?? capabilities.defaultBranch}
            visible={active}
          />
        );
      default:
        return null;
    }
  };

  // Project source-export (ZIP) — single-flight; the toast reports the
  // server's real outcome (filename / error), never a fake success.
  const [exportJob, setExportJob] = useState<{ status: "idle" | "working" | "done" | "error"; text?: string }>({ status: "idle" });
  const handleExportProject = useCallback(async () => {
    const pid = boardProjectId;
    if (!pid || exportJob.status === "working") return;
    setExportJob({ status: "working" });
    const result = await downloadProjectExport(pid, getToken);
    if (result.ok) {
      setExportJob({ status: "done", text: `Exported ${result.filename}${result.fileCount !== null ? ` (${result.fileCount} files)` : ""}${result.truncated ? " — truncated" : ""}` });
      window.setTimeout(() => setExportJob((j) => (j.status === "done" ? { status: "idle" } : j)), 6000);
    } else {
      setExportJob({ status: "error", text: result.error });
    }
  }, [boardProjectId, getToken, exportJob.status]);

  // ── Phase D.1: canonical StudioContext (controlled props) ─────────
  // The four authoritative values are controlled props — the provider
  // does NOT mirror them. workspaceMode is INDEPENDENT from creator:
  // when a creator is active, we use the last workspace stage so the
  // context can represent { workspaceMode: "code", creator: "image" }.
  const studioWorkspaceMode = destination === "studio"
    ? (deriveWorkspaceStage(destination, studioMode) ?? lastWorkspaceStage)
    : lastWorkspaceStage;
  const studioCreator = deriveCreator(destination, studioMode, createMode);
  // sessionId: reuse the canonical conversationId when available.
  // Deterministic fallback: project-scoped if a project is active,
  // otherwise a stable "studio:default" — never random.
  const studioSessionId = conversation.selectedConversationId
    ?? (capabilities.projectId ? `project:${capabilities.projectId}` : "studio:default");

  // Rail consolidation: the Regular layout's Browser side dock
  // element — rendered by the classic body only, in one of two
  // mutually exclusive slots: docked-left (before <main>) or
  // docked-right / free (after </main>, where the retired rail sat).
  // It mounts only while open, and the browser panel inside it is
  // the ONE BoardBrowserPanel (its tabs live in the browser store,
  // so a flip that remounts it loses nothing).
  const browserSideDockElement = browserDockOpen ? (
    <StudioBrowserSideDock
      side={browserDockSide}
      onSideChange={setBrowserDockSide}
      width={browserDockWidth}
      onWidthChange={setBrowserDockWidth}
      free={browserDockFree}
      onFreeChange={setBrowserDockFree}
      onClose={() => {
        setBrowserDockOpen(false);
        setBrowserDockFree(false);
        setBrowserDockPeek(false);
      }}
    >
      <BoardBrowserPanel />
    </StudioBrowserSideDock>
  ) : null;

  return (
    <StudioContextProvider
      projectId={boardProjectId ?? null}
      sessionId={studioSessionId}
      workspaceMode={studioWorkspaceMode}
      creator={studioCreator}
      selection={studioSelection}
      onSelectionChange={(next) => {
        // Map the F1 selection value (legacy shape or full payload) onto
        // the preview-selection mirror that drives the composer chips.
        if (!next) {
          setPreviewSelection(null);
          return;
        }
        const label = next.label ?? next.content ?? next.elementId ?? "selection";
        setPreviewSelection({
          label,
          selector: next.selector ?? next.elementId ?? label,
          tagName: next.tagName ?? next.componentName ?? "element",
        });
      }}
      onWorkspaceModeChange={(mode) => {
        const mapped = workspaceStageToMode(mode);
        setStudioMode(mapped);
        setDestination("studio");
        // Explicit stage selection exits the Builder surface.
        setWorkSurface("conversation");
      }}
      onCreatorChange={(c) => {
        if (c === null) {
          // Exit creator surface — return to the last workspace stage.
          setDestination("studio");
          setStudioMode(workspaceStageToMode(lastWorkspaceStage));
          return;
        }
        // Delegate to existing routing: create-mode creators go through
        // the Create destination; "design" goes through Studio/design.
        if (c === "design") {
          setStudioMode("design");
          setDestination("studio");
        } else {
          setCreateMode(c as CreateMode);
          setDestination("create");
        }
      }}
    >
    <ElementEditsContext.Provider value={elementEdits}>
    <>
      <AgentVoiceSync />

      <div
        className="studio-shell flex h-full w-full flex-col overflow-hidden"
        data-layout={theme.layoutStyle}
        data-studio-chrome
        style={{
          backgroundColor: "var(--bg-main)",
          color: "var(--text-main)",
          backgroundImage: "radial-gradient(ellipse 80% 50% at 50% -20%, rgba(23,122,54,0.05), transparent)",
        }}
      >
        {/* One compact header — replaces AutonomicLoopBanner + StudioTopBar.
            Desktop/laptop keep the full CommandStudioHeader; the phone
            (<lg, the mobile viewport tier) gets the slim chat-first top
            bar instead — project name + New Chat + one menu button, with
            Back to chat while a tool surface is open (layout card,
            2026-11-19). */}
        {isMobileLitt ? (
          studioShellActive ? (
            // Hybrid on the phone (Larry, 2026-12-17): the slim bar
            // renders while CHAT is up. While the board sheet is up,
            // the bar steps aside entirely (Duet, 2026-12-17): its
            // Back to chat + "Board" row stacked directly over the
            // sheet handle's identical row — two navigation headers,
            // three ways back with the board nav's Chat entry. The
            // sheet handle is the ONE header while the board is up.
            // Phone top-bar slimming (Larry, 2026-12-18) supersedes
            // the 2026-12-17 split of the controls: the ONE slim row
            // carries the compact picker and the hamburger.
            // Amendment 2 (Larry, 2026-12-18) took the Chat / Jobs
            // toggle out of every row — switching lives in the
            // hamburger drop-down, above the site destinations (plus
            // a Board entry that still pulls the sheet up). The
            // walk follow-up (Larry, 2026-12-18 23:06–23:07) then
            // took the logo and the "+ New Chat" pill out of this
            // row too: the logo renders one bar up in the AppShell
            // top row, and the utility bar above the composer holds
            // the one phone New Chat. The chat panel's own Chat /
            // Jobs tab row is gone entirely (2026-12-18 23:54);
            // the lifted phonePanelTab state stays here for the
            // hamburger's Chat entry alone.
            boardNarrow && boardNarrowOpen ? null : (
            <MobileStudioTopBar
              projectId={boardProjectId}
              projectName={displayProjectName}
              onProjectSelect={handleSelectProject}
              onCreateProject={openProjectNameDialog}
              onDeleteProject={handleDeleteProject}
              onProjectRenamed={(projectId, name) => {
                if (capabilities.projectId !== projectId) return;
                refreshCapabilities();
                window.dispatchEvent(new CustomEvent("studio:project-renamed", { detail: { projectId, name } }));
              }}
              chatOpen={!boardNarrowOpen}
              surfaceLabel={boardNarrowOpen ? "Board" : undefined}
              onBackToChat={() => setBoardNarrowOpen(false)}
              onOpenMenu={() => setBoardNarrowOpen(true)}
              onOpenDrawer={() => setMobileDrawerOpen(true)}
              panelTab={phonePanelTab}
              onPanelTabChange={setPhonePanelTab}
              navItems={phoneNavItems}
              busy={conversation.busy}
            />
            )
          ) :
          // One phone header at a time (Larry, 2026-12-10): while the
          // chat sheet is open it owns the header (project picker,
          // Back to Studio, one menu); this bar renders
          // only over tool surfaces, leading with Back to chat.
          mobileLittOpen ? null : (
          <MobileStudioTopBar
            projectId={boardProjectId}
            projectName={displayProjectName}
            onProjectSelect={handleSelectProject}
            onCreateProject={openProjectNameDialog}
            onDeleteProject={handleDeleteProject}
            onProjectRenamed={(projectId, name) => {
              if (capabilities.projectId !== projectId) return;
              refreshCapabilities();
              window.dispatchEvent(new CustomEvent("studio:project-renamed", { detail: { projectId, name } }));
            }}
            chatOpen={mobileLittOpen}
            surfaceLabel={mobileSurfaceLabel}
            onBackToChat={openMobileChat}
            onOpenMenu={() => setMobileToolsOpen(true)}
            onOpenDrawer={() => setMobileDrawerOpen(true)}
            busy={conversation.busy}
          />
          )
        ) : (
        <CommandStudioHeader
          onPreviewAction={handlePreview}
          onToggleDockAction={studioShellActive ? undefined : handleToggleDock}
          // Header menu items are direct user clicks — they carry
          // userInitiated so the pop-up area's Auto pop-ups gate
          // never blocks the user opening a surface manually.
          onOpenDockTabAction={(tab) => handleOpenDockTab(tab, { userInitiated: true })}
          dockOpen={dockOpen}
          onProjectSelectAction={handleSelectProject}
          onCreateProjectAction={openProjectNameDialog}
          onDeleteProjectAction={handleDeleteProject}
          onProjectRenamedAction={(projectId, name) => {
            if (capabilities.projectId !== projectId) return;
            refreshCapabilities();
            window.dispatchEvent(new CustomEvent("studio:project-renamed", { detail: { projectId, name } }));
          }}
          onDeployAction={handleDeployRequest}
          onClearChatAction={conversation.clear}
          onNewChatAction={studioShellActive ? undefined : () => { void conversation.createConversation({ forceNew: true }); }}
          onDeleteChatAction={() => { void conversation.deleteConversation(); }}
          onRenameChatAction={() => {
            const title = window.prompt("Rename conversation:", conversation.conversations.find((c) => c.id === conversation.selectedConversationId)?.title ?? "");
            if (title) void conversation.renameConversation(title);
          }}
          onExportChatAction={() => conversation.exportConversation()}
          onExportProjectAction={boardProjectId ? () => { void handleExportProject(); } : undefined}
          exportBusy={exportJob.status === "working"}
          hasConversation={Boolean(conversation.selectedConversationId)}
          runtime={runtimeState}
          runtimeLoading={runtime ? runtime.loading || capabilitiesLoading : true}
          mutationActionsAllowed={launchpadState.mutationActionsAllowed}
          capabilities={capabilities}
          busy={conversation.busy}
          // Shared derivation (lib/approval-awaiting): a gate whose
          // decision already landed (submitting/executing) is not
          // "Approval needed" anymore, even though pendingApproval
          // stays mounted while the resumed run executes.
          approvalPending={approvalAwaitingDecision(visiblePendingApproval, approvalPhase)}
          lastRunFailed={lastRunFailed}
          lastRunFailedAt={lastRunFailedAt}
          executionMode={executionMode}
          onExecutionModeChange={setExecutionMode}
          onOpenSelectorAction={openSelector}
          // No layout props for the header: the Board demotion
          // (Larry, 2026-11-22) removed the header's layout switch —
          // the Board is enabled from Settings ("Enable advanced
          // workspace"), and this component keeps owning the choice
          // through useStudioLayoutMode above.
          onReconnectWorkspaceAction={handlePrepareWorkspace}
        />
        )}

        {/* Export result toast — reports the server's real outcome. */}
        {exportJob.status !== "idle" && (
          <div
            role="status"
            aria-live="polite"
            data-testid="export-project-toast"
            className="fixed bottom-4 right-4 z-[250] flex max-w-sm items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-[12px] font-bold shadow-2xl"
            style={{
              borderColor: exportJob.status === "error" ? "rgba(239,68,68,0.4)" : "rgba(23,122,54,0.35)",
              backgroundColor: "var(--studio-elevated)",
              color: exportJob.status === "error" ? "#b91c1c" : "var(--text-primary)",
            }}
          >
            <span className="min-w-0 flex-1">
              {exportJob.status === "working" ? "Exporting project…" : exportJob.text}
            </span>
            {exportJob.status !== "working" && (
              <button
                type="button"
                onClick={() => setExportJob({ status: "idle" })}
                className="shrink-0 rounded px-1.5 py-0.5 text-[10px] hover:bg-black/5"
                style={{ color: "var(--text-muted)" }}
                aria-label="Dismiss export result"
              >
                Dismiss
              </button>
            )}
          </div>
        )}

        {/* Body: LiTT rail | Workspace — canvas-first 2-zone layout.
            This comment block describes the NON-shell branch below.
            The shell branch (StudioShell) composes differently: the
            chat lives in the left LiTT panel — the only chat surface —
            with the stage beside it.
            - LiTTPanel never reserves a permanent desktop column (F1):
              collapsed it is the 64px ambient HUD rail in flow; expanded
              it widens in flow (Slice B's floating overlay panel was
              retired 2026-11-10 — no detached pop-outs).
            - The workspace <main> is the canvas zone: the WorktabBar sits
              directly above it, then Design / Code / Preview consume ALL
              remaining width. No permanent secondary columns are reserved.
            - Files, Terminal, Inspector, Assets, Media live in the
              toggleable bottom StudioDock; advanced tools open as
              drawers/sheets/overlays.
            Mobile behavior is unchanged: ContextDrawer is a right-side fixed
            overlay, LiTTPanel is a mobile sheet, Preview is a workspace tab. */}
        <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden" data-studio-body>
        {/* Persistent destination rail (slice-1 wiring, 2026-12-27):
            a sibling of the skeleton/hybrid-shell/classic-body
            branches below, not nested inside any one of them, so it
            stays mounted across a destination switch — switching
            away from "studio" flips `studioShellActive` off and
            swaps the branch beneath, but the rail itself never
            unmounts. Desktop only (hidden below 1024px); mobile
            keeps its own top bar + menu sheet for the same switch. */}
        <CommandStudioNav
          active={destination}
          onSelect={setDestination}
          onSelectMoreMode={setMoreMode}
          onSelectStage={(stage) => {
            setDestination("studio");
            setStudioMode(stage);
            // Staging fail #1 (2026-12-27): the sidebar is a manual
            // summon like any other (rail, LiTT panel control, deep
            // link) — it must bring the Board in focused, the same
            // as Browser/Terminal/Deploy already do via
            // onSummonBoardPanel. Setting studioMode alone only
            // drives the retired classic layout; the live hybrid
            // shell renders nothing without this.
            summonBoardPanel(stage);
          }}
          projectId={boardProjectId}
          projectName={displayProjectName}
          onSelectProject={handleSelectProject}
          onCreateProject={openProjectNameDialog}
          onDeleteProject={handleDeleteProject}
          onNewChat={() => { void conversation.createConversation({ forceNew: true }); }}
          onSummonBoardPanel={summonBoardPanel}
          recentConversations={conversation.conversations}
          selectedConversationId={conversation.selectedConversationId}
          onSelectConversation={handleSelectConversation}
          onSummonTool={summonBoardPanel}
        />
        {/* Mobile left drawer — same nav IA over a scrim. */}
        <CommandStudioNav
          variant="drawer"
          drawerOpen={mobileDrawerOpen}
          onCloseDrawer={() => setMobileDrawerOpen(false)}
          active={destination}
          onSelect={setDestination}
          onSelectMoreMode={setMoreMode}
          onSelectStage={(stage) => {
            setDestination("studio");
            setStudioMode(stage);
            summonBoardPanel(stage);
          }}
          projectId={boardProjectId}
          projectName={displayProjectName}
          onSelectProject={handleSelectProject}
          onCreateProject={openProjectNameDialog}
          onDeleteProject={handleDeleteProject}
          onNewChat={() => { void conversation.createConversation({ forceNew: true }); }}
          onSummonBoardPanel={summonBoardPanel}
          recentConversations={conversation.conversations}
          selectedConversationId={conversation.selectedConversationId}
          onSelectConversation={handleSelectConversation}
          onSummonTool={summonBoardPanel}
        />
        {viewportTier === null && destination === "studio" ? (
          // First paint before the viewport tier resolves (Studio
          // entry fix, Larry 2026-11-18): render the CHOSEN layout's
          // skeleton in place — classic-shaped by default, board when
          // the advanced workspace is enabled — instead of falling
          // through to the classic body (whose chat column is gated
          // on a resolved tier, which is what produced the brief
          // centered-chat flash before the real layout took over).
          classicOverride ? (
            <StudioEntryClassicSkeleton />
          ) : (
            <StudioEntrySkeleton />
          )
        ) : studioShellActive ? (
          // Hybrid shell (Larry, 2026-12-17): no stage rail, no
          // bottom Developer bar — and no third mode. (The
          // destination nav rail returned 2026-12-27, slice-1 — it
          // sits above this branch, a sibling, not inside it.) The
          // body is a plain flex row: the chat column is
          // fixed on the left (the ONE chat surface — the same
          // transcript + composer the board chat panel carried),
          // and the Board canvas fills ALL the remaining space to
          // its right, so board panels can never pile over the
          // chat. The column is plain flex layout — its width is a
          // class, never an animated state write — and layout state
          // commits instantly; any motion is cosmetic only.
          // On the narrow stack (phones and small tablets) the row
          // becomes layers: chat first, like a chat app — the chat
          // column is the base layer and stays mounted — and the
          // board is a pull-up sheet over it: it leaves a strip of
          // the chat visible at the top, carries its own drag
          // handle with a Back to chat control, and goes back down
          // without ever unmounting the chat beneath it.
          <div
            className="relative flex min-h-0 min-w-0 flex-1"
            data-testid="studio-board-shell"
          >
            {userId ? (
              <>
                <aside
                  data-testid="studio-hybrid-chat-column"
                  aria-label="LiTT chat"
                  className={
                    boardNarrow
                      ? // Full-height column in every state (Larry,
                        // 2026-12-18 18:03): the entry card rides at
                        // the top of the transcript region under the
                        // slim top bar; the composer and the Board
                        // pull-up tab below it stay docked at the
                        // column's end. No bottom anchor, no hug.
                        "flex min-h-0 min-w-0 flex-1 flex-col"
                      : previewFocus
                        ? "hidden"
                        : boardCollapsed
                          ? "flex min-h-0 min-w-0 flex-1 flex-col"
                          : "flex min-h-0 shrink-0 flex-col transition-[width] duration-200 ease-out"
                  }
                  style={{
                    borderColor: "var(--studio-border)",
                    backgroundColor: "var(--studio-surface)",
                    ...(boardNarrow || boardCollapsed || previewFocus
                      ? {}
                      : { width: chatColumnWidth, maxWidth: "75vw", minWidth: 320 }),
                  }}
                >
                  <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                    {boardChatContent}
                  </div>
                  {boardNarrow && !boardNarrowOpen && (
                    // The pull-up tab: the board's standing footprint
                    // on the phone — one tap pulls the sheet up over
                    // the chat. It sits in the column's flow, under
                    // the composer, never floating over the chat.
                    // Drag (P1, Duet 2026-12-17): the tab itself
                    // follows the finger UP and lets go into the open
                    // sheet — it used to open on tap only, with no
                    // drag at all. The follow is a transform on the
                    // tab (cosmetic); releasing past the threshold —
                    // or a plain tap — commits the open.
                    <button
                      type="button"
                      data-testid="studio-hybrid-board-pullup"
                      aria-label="Pull up the board"
                      onClick={() => setBoardNarrowOpen(true)}
                      onPointerDown={(event) => {
                        boardPullupDragStartRef.current = {
                          pointerId: event.pointerId,
                          startY: event.clientY,
                        };
                        try {
                          event.currentTarget.setPointerCapture(event.pointerId);
                        } catch {
                          // Capture is a drag nicety only.
                        }
                      }}
                      onPointerMove={(event) => {
                        const drag = boardPullupDragStartRef.current;
                        if (!drag || drag.pointerId !== event.pointerId) return;
                        const dy = event.clientY - drag.startY;
                        // Up only — the tab never follows a finger down.
                        setBoardPullupDragY(dy < 0 ? Math.max(dy, -160) : null);
                      }}
                      onPointerUp={(event) => {
                        const drag = boardPullupDragStartRef.current;
                        boardPullupDragStartRef.current = null;
                        setBoardPullupDragY(null);
                        if (!drag || drag.pointerId !== event.pointerId) return;
                        if (drag.startY - event.clientY >= 48) setBoardNarrowOpen(true);
                      }}
                      onPointerCancel={() => {
                        boardPullupDragStartRef.current = null;
                        setBoardPullupDragY(null);
                      }}
                      className="flex shrink-0 touch-none items-center justify-center gap-1.5 border-t py-2 text-[11px] font-bold"
                      style={{
                        borderColor: "var(--studio-border)",
                        color: "var(--text-secondary)",
                        transform:
                          boardPullupDragY !== null
                            ? `translateY(${boardPullupDragY}px)`
                            : undefined,
                      }}
                    >
                      <ChevronUp size={14} className="pointer-events-none" aria-hidden />
                      <span className="pointer-events-none">Board</span>
                    </button>
                  )}
                </aside>
                {!boardNarrow && (
                  <div className="relative z-30 flex shrink-0 flex-col items-center">
                  <div
                    data-testid="studio-chat-board-divider"
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="Resize chat column"
                    aria-valuemin={320}
                    aria-valuemax={800}
                    aria-valuenow={Math.round(chatColumnWidth)}
                    aria-valuetext={`${Math.round(chatColumnWidth)} pixels`}
                    tabIndex={boardCollapsed || previewFocus ? -1 : 0}
                    aria-disabled={boardCollapsed || previewFocus || undefined}
                    className="relative z-30 w-2 flex-1 cursor-col-resize touch-none border-r hover:bg-white/10 focus:bg-white/10 focus:outline-none"
                    style={{ borderColor: "var(--studio-border)" }}
                    onPointerDown={(event) => {
                      if (boardCollapsed || previewFocus) return;
                      event.preventDefault();
                      event.currentTarget.focus();
                      // Stored width must never exceed the visible
                      // 42vw cap, or shrinking it has no visible
                      // effect and the divider feels dead (PR #1373).
                      const maxWidth = Math.max(
                        320,
                        Math.min(800, Math.floor((window.innerWidth - RAIL_W) * 0.75)),
                      );
                      const clampWidth = (w: number) =>
                        Math.min(maxWidth, Math.max(320, w));
                      const startX = event.clientX;
                      const startWidth = clampWidth(chatColumnWidth);
                      // Pointer capture keeps move/up flowing to the
                      // divider even over the Preview iframe, where a
                      // release would otherwise be swallowed and the
                      // drag would keep resizing on return (PR #1373).
                      try {
                        event.currentTarget.setPointerCapture(event.pointerId);
                      } catch {
                        // Capture is best-effort; window listeners below
                        // still end the drag on up/cancel/blur.
                      }
                      const onMove = (move: PointerEvent) => {
                        setChatColumnWidth(
                          clampWidth(startWidth + move.clientX - startX),
                        );
                      };
                      const onEnd = () => {
                        window.removeEventListener("pointermove", onMove);
                        window.removeEventListener("pointerup", onEnd);
                        window.removeEventListener("pointercancel", onEnd);
                        window.removeEventListener("blur", onEnd);
                      };
                      window.addEventListener("pointermove", onMove);
                      window.addEventListener("pointerup", onEnd);
                      window.addEventListener("pointercancel", onEnd);
                      window.addEventListener("blur", onEnd);
                    }}
                    onKeyDown={(event) => {
                      if (boardCollapsed || previewFocus) return;
                      const maxWidth = Math.max(
                        320,
                        Math.min(800, Math.floor((window.innerWidth - RAIL_W) * 0.75)),
                      );
                      if (event.key === "ArrowLeft") {
                        event.preventDefault();
                        setChatColumnWidth((w) =>
                          Math.max(320, Math.min(w, maxWidth) - 16),
                        );
                      } else if (event.key === "ArrowRight") {
                        event.preventDefault();
                        setChatColumnWidth((w) => Math.min(maxWidth, w + 16));
                      } else if (event.key === "Home") {
                        event.preventDefault();
                        setChatColumnWidth(320);
                      } else if (event.key === "End") {
                        event.preventDefault();
                        setChatColumnWidth(maxWidth);
                      }
                    }}
                  />
                  </div>
                )}
                <div
                  data-testid="studio-hybrid-board-region"
                  className={
                    boardNarrow
                      ? boardNarrowOpen
                        ? // Snap points (contract drag/fit addendum):
                          // half (top-10) leaves a strip of chat
                          // visible above the sheet; full (top-0)
                          // takes the sheet to the very top — the
                          // sheet used to be capped at top-10 forever,
                          // stuck under the (now removed) doubled
                          // header strip (P2, Duet 2026-12-17).
                          `absolute inset-x-0 bottom-0 ${boardSheetFull ? "top-0" : "top-10"} z-30 flex min-h-0 min-w-0 flex-col overflow-hidden rounded-t-2xl border-t shadow-2xl`
                        : "hidden"
                      : boardCollapsed
                        ? "hidden"
                        : "relative flex min-h-0 min-w-0 flex-1 flex-col"
                  }
                  style={
                    boardNarrow && boardSheetDragY !== null
                      ? { transform: `translateY(${boardSheetDragY}px)` }
                      : undefined
                  }
                >
                  {/* Board title row merged into the pill tab strip
                      below (prototype, 2026-12-29) — one chrome row,
                      Hide Board rides at its right end. */}
                  {!boardNarrow && (
                    // Board tab strip (approved-redesign piece 6,
                    // 2026-12-27): the 7 real tools, horizontal, theme-
                    // aware — replaces the old floating vertical pill
                    // column, which hardcoded dark bg-black/55 colors
                    // regardless of theme (a real "light toggle
                    // doesn't behave" bug, not just a style choice).
                    // Checks has no tab of its own here — it now rides
                    // inside the Deploy tab's own panel content
                    // (BoardPanelBindings.tsx) instead of competing for
                    // an 8th slot. Focus stays a small separate toggle,
                    // not counted among the 7.
                    <div
                      data-testid="studio-board-rail"
                      role="tablist"
                      aria-label="Board tools"
                      className="flex shrink-0 items-center gap-1 overflow-x-auto border-b px-2 py-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                      style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-surface)" }}
                    >
                      <span className="shrink-0 px-1 text-[11px] font-black uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>Board</span>
                      {BOARD_TOOLS.map(([id, Icon, label]) => (
                        <button
                          key={id}
                          type="button"
                          role="tab"
                          aria-selected={boardFrontPanelId === id}
                          data-testid={`studio-summon-${id}`}
                          aria-label={`Open ${label}`}
                          title={label}
                          className="flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[12px] font-bold transition-colors hover:bg-black/5"
                          style={
                            boardFrontPanelId === id
                              ? { backgroundColor: "var(--color-accent)", borderColor: "var(--color-accent)", color: "#fff" }
                              : { color: "var(--text-secondary)", borderColor: "var(--studio-border)", backgroundColor: "var(--studio-elevated)" }
                          }
                          onClick={() => summonBoardPanel(id)}
                        >
                          <Icon size={14} aria-hidden />
                          {label}
                        </button>
                      ))}
                      <div className="min-w-0 flex-1" />
                      <button
                        type="button"
                        data-testid="studio-preview-focus-toggle"
                        aria-label={previewFocus ? "Exit Preview focus" : "Focus Preview"}
                        aria-pressed={previewFocus}
                        title={previewFocus ? "Exit Preview focus" : "Focus Preview"}
                        className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[12px] font-bold transition-colors hover:bg-black/5"
                        style={{ color: previewFocus ? "var(--litt-primary)" : "var(--text-muted)" }}
                        onClick={() => { if (!previewFocus) { summonBoardPanel("preview"); dispatchWorkspace({ type: "FOCUS_TOOL" }); } else dispatchWorkspace({ type: "EXIT_FOCUS" }); }}
                      >
                        <Eye size={14} aria-hidden />
                        {previewFocus ? "Exit focus" : "Focus"}
                      </button>
                      <button type="button" data-testid="studio-board-hide" aria-label="Hide Board" className="flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[12px] font-bold hover:opacity-80" style={{ borderColor: "var(--studio-border-strong)", backgroundColor: "var(--studio-elevated)", color: "var(--text-primary)" }} onClick={() => dispatchWorkspace({ type: "CLOSE_TOOL" })}>
                        <PanelRightClose size={14} aria-hidden /> Hide Board
                      </button>
                    </div>
                  )}
                  {boardNarrow && (
                    // The sheet's own chrome — and, while the sheet
                    // is up, the ONE navigation header (the phone top
                    // bar steps aside; see the header branch above):
                    // a real drag handle with a labeled Back to chat
                    // control. The drag runs both ways (Duet,
                    // 2026-12-17): pull UP from half to snap the
                    // sheet full-height, pull DOWN from full back to
                    // half, and pull down from half past the same
                    // ~110px threshold as always to put the sheet
                    // away — a shorter pull springs back (P3: that
                    // behavior is kept exactly).
                    <div
                      data-testid="studio-hybrid-board-sheet-handle"
                      className="flex shrink-0 cursor-grab touch-none items-center gap-2 border-b px-3 py-1.5 active:cursor-grabbing"
                      style={{
                        backgroundColor: "var(--studio-surface)",
                        borderColor: "var(--studio-border)",
                      }}
                      onPointerDown={(event) => {
                        boardSheetDragStartRef.current = {
                          pointerId: event.pointerId,
                          startY: event.clientY,
                          startFull: boardSheetFull,
                        };
                        try {
                          event.currentTarget.setPointerCapture(event.pointerId);
                        } catch {
                          // Capture is a drag nicety only — the move/up
                          // handlers still land on the handle itself.
                        }
                      }}
                      onPointerMove={(event) => {
                        const drag = boardSheetDragStartRef.current;
                        if (!drag || drag.pointerId !== event.pointerId) return;
                        const dy = event.clientY - drag.startY;
                        // From full the sheet can only travel down;
                        // from half it can travel down freely, or up
                        // the remaining 40px to the top — never past
                        // the top edge.
                        setBoardSheetDragY(drag.startFull ? Math.max(0, dy) : Math.max(-40, dy));
                      }}
                      onPointerUp={(event) => {
                        const drag = boardSheetDragStartRef.current;
                        boardSheetDragStartRef.current = null;
                        if (!drag || drag.pointerId !== event.pointerId) return;
                        const dy = event.clientY - drag.startY;
                        setBoardSheetDragY(null);
                        if (drag.startFull) {
                          if (dy > 110) setBoardSheetFull(false);
                        } else if (dy < -20) {
                          setBoardSheetFull(true);
                        } else if (dy > 110) {
                          setBoardNarrowOpen(false);
                        }
                      }}
                      onPointerCancel={() => {
                        boardSheetDragStartRef.current = null;
                        setBoardSheetDragY(null);
                      }}
                    >
                      {/* Drawer opener stays reachable while the
                          Board sheet owns the phone (the top bar
                          steps aside here): without it the mobile
                          home drawer had no way in from tool=preview
                          (staging 2026-12-29 opened: none). */}
                      <button
                        type="button"
                        data-testid="mobile-board-drawer-open"
                        aria-label="Open navigation"
                        aria-haspopup="dialog"
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={() => setMobileDrawerOpen(true)}
                        className="grid min-h-11 min-w-11 shrink-0 place-items-center rounded-lg"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        <Menu size={20} className="pointer-events-none" aria-hidden />
                      </button>
                      <button
                        type="button"
                        data-testid="studio-hybrid-board-back-to-chat"
                        aria-label="Back to chat"
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={() => setBoardNarrowOpen(false)}
                        className="flex min-h-9 shrink-0 items-center gap-1 rounded-lg px-1.5 text-[12px] font-bold"
                        style={{ color: "var(--litt-primary)" }}
                      >
                        <ChevronLeft size={16} className="pointer-events-none" aria-hidden />
                        <span className="pointer-events-none">Back to chat</span>
                      </button>
                      <span
                        className="text-[11px] font-bold"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        Board
                      </span>
                      <div className="flex-1" />
                      <span
                        aria-hidden
                        className="h-1 w-10 shrink-0 rounded-full bg-black/20"
                      />
                    </div>
                  )}
                  {boardNarrow && boardNarrowOpen && (
                    // Phone sheet tab strip (piece 6): same 7 tools,
                    // compact, horizontally scrollable so it fits the
                    // sheet at any phone width without wrapping.
                    <div
                      data-testid="studio-board-rail"
                      role="tablist"
                      aria-label="Board tools"
                      className="flex shrink-0 items-center gap-1 overflow-x-auto border-b px-2 py-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                      style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-surface)" }}
                    >
                      {BOARD_TOOLS.map(([id, Icon, label]) => (
                        <button
                          key={id}
                          type="button"
                          role="tab"
                          aria-selected={boardFrontPanelId === id}
                          data-testid={`studio-summon-${id}`}
                          aria-label={`Open ${label}`}
                          title={label}
                          className="flex min-h-9 shrink-0 items-center gap-1 rounded-full border px-2.5 text-[11px] font-bold"
                          style={
                            boardFrontPanelId === id
                              ? { backgroundColor: "var(--color-accent)", borderColor: "var(--color-accent)", color: "#fff" }
                              : { color: "var(--text-secondary)", borderColor: "var(--studio-border)", backgroundColor: "var(--studio-elevated)" }
                          }
                          onClick={() => summonBoardPanel(id)}
                        >
                          <Icon size={13} aria-hidden />
                          {label}
                        </button>
                      ))}
                    </div>
                  )}
                  <StudioBoard
                    singlePanel
                    externalTabs
                    userId={userId}
                    projectId={boardScopeProjectId}
                    projectType={boardProjectType}
                    renderPanel={renderBoardPanel}
                    noProject={!boardProjectId}
                    onPickProject={() => router.push("/projects")}
                    onStartProject={openProjectNameDialog}
                    onReturnToChat={() => setBoardNarrowOpen(false)}
                  />
                </div>
              </>
            ) : (
              // Auth still resolving (no user yet): the skeleton
              // occupies the hybrid's geometry — chat column on the
              // left holding the real conversation, panel
              // placeholders in the board region beside it. This is
              // a loading transient only: the moment a user exists,
              // the real board above mounts — with a project, or
              // under the no-project scope with the "Select or start
              // a project" empty state (live defect, Larry
              // 2026-12-17: the skeleton used to sit there forever
              // whenever no project was selected, reading as three
              // empty, undraggable windows).
              <StudioEntrySkeleton chatContent={boardChatContent} />
            )}
          </div>
        ) : (
          <>
            {/* Desktop ContextDrawer removed (P2): Files, Inspector, Activity,
              and the terminal now live in the bottom StudioDock, toggled
              from the top command bar. The mobile ContextDrawer overlay
              below is unchanged. */}

          {/* F1 workspace-first: LiTT never reserves a permanent desktop
              column. Collapsed → the 64px ambient HUD rail in flow
              (Slice B column mode). Expanded → the same in-flow column,
              widened — Slice B's floating `overlay` panel was retired
              by Larry's no-detached-pop-out ruling (2026-11-10). One
              LiTTPanel instance at the same tree position, so chat
              content, SSE streams, scroll position, and composer
              drafts survive the toggle. Below 1024px, LiTT is NOT
              rendered here at all — it is accessed via the mobile
              trigger + overlay sheet below (Phase C2.1). */}
          {/* Hideable chat (Larry, 2026-11-25): while chat is hidden,
              this slim tab is its only footprint on the left edge —
              one click brings the panel back, content untouched. */}
          {viewportTier !== null && !isMobileLitt && littHidden && (
            <button
              type="button"
              onClick={() => setLittHidden(false)}
              className="flex w-9 shrink-0 flex-col items-center gap-2 border-r py-3 transition-colors hover:bg-black/5"
              style={{
                borderColor: "var(--studio-border)",
                backgroundColor: "var(--studio-surface)",
                color: "var(--text-secondary)",
              }}
              aria-label="Show chat"
              title="Show chat"
              data-testid="litt-chat-restore-tab"
            >
              <MessageSquare size={15} className="pointer-events-none" />
              <span
                className="text-[10px] font-black uppercase tracking-[0.18em]"
                style={{ writingMode: "vertical-rl" }}
              >
                Chat
              </span>
            </button>
          )}
          {viewportTier !== null && !isMobileLitt && (
            <LiTTPanel
              // Integrated, never a detached pop-out (Larry's ruling,
              // 2026-11-10): the non-shell branch used to expand into
              // Slice B's floating fixed panel (overlay). It now stays
              // an in-flow docked column when expanded, like the shell
              // docks. Mobile keeps its own full-width sheet.
              overlay={false}
              onCollapse={() => setLittCollapsed(true)}
              onExpand={() => setLittCollapsed(false)}
              hidden={littHidden}
              onHide={() => setLittHidden(true)}
              activeTab={littActiveTab}
              onTabChange={setLittActiveTab}
              voiceConnected={liveSession.isLive}
              microphoneStatus={liveSession.indicators.microphone}
              chatContent={littChatContent}
              jobsContent={littJobsContent}
              // Mockup port (2026-11-18): no liveContent / filesContent
              // here anymore — in this non-shell desktop body the
              // Activity feed lives in the Code box's run section and
              // the Files surface in the Code box's Files view (rail
              // consolidation, 2026-11-25 — both were in the retired
              // right rail), so this panel carries Chat + Jobs only,
              // matching the mockup's Regular layout (chat column =
              // conversation + composer, Jobs tab = the run's
              // settlement home). The mobile sheet keeps its own tabs
              // and contents.
              expandedWidth={littResize.width}
              fullWidth={cleanEntry}
              collapsed={cleanEntry ? false : littCollapsed}
            />
          )}

          {/* Browser side dock, docked on the LEFT (rail
              consolidation, 2026-11-25): the left slot of the
              on-demand Browser dock — it renders only while open and
              only when flipped to this side. The right/free slot is
              after </main>, where the retired right rail sat. */}
          {viewportTier !== null && !isMobileLitt && !browserDockFree && browserDockSide === "left" && browserSideDockElement}

          <main className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden overflow-x-hidden" style={cleanEntry ? { display: "none" } : undefined} data-clean-entry-hidden={cleanEntry || undefined}>
            {/* F1 Worktabs — directly above the workspace. Each tab binds
                a conversation to a surface + ask-litt selection; the bar
                scrolls horizontally at narrow widths (390px-safe: the bar
                scrolls, the page never overflows). */}
            <WorktabBar
              tabs={worktabTabs}
              activeId={activeWorktabId}
              badges={worktabBadges}
              onSwitch={handleSwitchWorktab}
              onClose={(id) => { void handleCloseWorktab(id); }}
              onNew={() => { void handleNewWorktab(); }}
              closedTabs={studioTasks.closedTasks.map((t) => ({
                id: t.id,
                title: displayWorktabTitle(t.title, projectDisplayName),
              }))}
              onReopen={(id) => { void handleReopenWorktab(id); }}
            />
            {/* Persistent primary workspace switcher. The main workspace has
                one mode at a time; the Preview tab is the live preview —
                it always consumes the full workspace width. */}
            <div
              className="glass-shell no-scrollbar flex h-9 shrink-0 items-center gap-0.5 overflow-x-auto border-b px-1.5 lg:h-8"
              style={{
                backgroundColor: "var(--studio-surface)",
                borderColor: "var(--studio-border)",
              }}
            >
              {workspaceTabs.map((t) => {
                const tabMode = directiveStageToMode(t.id);
                const isActive = destination === "studio" && modeToDirectiveStage(studioMode) === t.id
                  && (t.id !== "plan" || workSurface !== "builder");
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => {
                      setDestination("studio");
                      setStudioMode(tabMode);
                      // Entering the stage from its tab starts in Build
                      // mode; the in-stage toggle switches to Design.
                      if (t.id === "canvas-design") setCanvasDesignMode("build");
                      // Any explicit stage selection exits the Builder surface.
                      setWorkSurface("conversation");
                    }}
                    className={`relative shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-[12px] font-bold transition-all lg:py-0.5 ${isActive ? "glass-active" : ""}`}
                    style={{
                      color: isActive ? "var(--text-main)" : "var(--text-dim)",
                      backgroundColor: isActive ? "color-mix(in srgb, var(--color-accent) 10%, transparent)" : "transparent",
                    }}
                    aria-label={t.label}
                    data-testid={`workspace-tab-${t.id}`}
                  >
                    {t.label}
                    {isActive && (
                      <span
                        className="absolute -bottom-px left-2 right-2 h-0.5 rounded-full"
                        style={{
                          background: "var(--color-accent)",
                          boxShadow: "0 0 6px rgba(23,122,54,0.4)",
                        }}
                        aria-hidden
                      />
                    )}
                  </button>
                );
              })}
              {/* Work/Files removed (P2): they now live in the bottom dock,
                  toggled from the top command bar. */}
            </div>

            {/* Amendment 8 — the regular layout's right side works hand
                in hand with chat: while a run is live, the workspace
                shows the run as it happens — the run's file changes
                (RunChangesPanel, refreshed by the same workspace
                revision the board passes its Jobs tab). It mounts only
                while a run is active; the settled record stays in the
                chat transcript and the dock Activity tab.
                Mockup port (2026-11-18): the ActionRunStatusPanel strip
                no longer renders here either — Larry ruled the runtime
                strip lives ONLY in the Jobs tab (see StudioWorkSurface).
                This region keeps the live header and the file changes,
                which are the workspace's own hand-in-hand view, not the
                strip. */}
            {conversation.selectedConversationId && (executionRunning || conversation.busy) && (
              <div
                className="max-h-64 shrink-0 overflow-y-auto border-b"
                style={{
                  borderColor: "var(--studio-border)",
                  backgroundColor: "var(--studio-surface)",
                }}
                data-testid="classic-live-run"
              >
                <div className="flex items-center gap-2 px-3 pt-2">
                  <span
                    className="h-1.5 w-1.5 animate-pulse rounded-full"
                    style={{ backgroundColor: "var(--color-accent)" }}
                    aria-hidden
                  />
                  <span
                    className="text-[10px] font-black uppercase tracking-[0.12em]"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    Live — LiTT is working
                  </span>
                  <div className="flex-1" />
                  <button
                    type="button"
                    onClick={() => handleOpenDockTab("activity")}
                    className="rounded px-1.5 py-0.5 text-[10px] font-bold hover:bg-black/5"
                    style={{ color: "var(--text-muted)" }}
                    data-testid="classic-live-run-open-activity"
                  >
                    Open activity
                  </button>
                </div>
                {capabilities.projectId && (
                  <div className="px-3 pb-3" data-testid="classic-live-run-changes">
                    <RunChangesPanel
                      projectId={capabilities.projectId}
                      busy={executionRunning || conversation.busy}
                      refreshKey={workspaceRevision}
                    />
                  </div>
                )}
              </div>
            )}

            {/* Workspace content — a single primary surface. No second pane
                is ever reserved beside it; the canvas zone takes all
                remaining width whether chat is expanded or collapsed. */}
            <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
              <div
                className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                data-testid="studio-center-workspace"
              >
                {isPlan ? (
                  <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
                    <StudioPlanSurface
                      capabilities={capabilities}
                      modelLabel={modelLabel}
                      onOpenCode={() => { setDestination("studio"); setStudioMode("code"); }}
                      onOpenCanvas={() => { setDestination("studio"); setStudioMode("files"); }}
                      onOpenPreview={() => { setDestination("studio"); setStudioMode("preview"); }}
                      onOpenTerminal={handleOpenTerminal}
                      onOpenActivity={() => handleOpenDockTab("activity")}
                      onOpenFiles={handleOpenContextFiles}
                      onRollback={handleRollback}
                    />
                  </div>
                ) : isCanvasDesign ? (
                  <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
                    {renderCanvasDesignStage()}
                  </div>
                ) : isCode ? (
                  <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
                    <CodeWorkspace
                      projectId={capabilities.projectId}
                      repositoryName={capabilities.repositoryName}
                      branch={capabilities.activeBranch}
                      workspaceStatus={capabilities.workspaceStatus ?? null}
                      writeAccess={capabilities.writeAccess ?? true}
                      previewContent={previewContent}
                      canvasContent={renderCanvasDesignStage()}
                      // Rail consolidation (2026-11-25): in Regular,
                      // Files' only home is this box's Files view, and
                      // the run section (Plan · Checks · Approvals ·
                      // Changes · Activity · Deploy) lives in this
                      // box's Run view. The contents are the same
                      // surfaces the retired right rail carried.
                      filesContent={projectFilesContent}
                      viewRequest={codeViewRequest}
                      runContent={{
                        checks: (
                          <StudioHealthPanel
                            mode="checks"
                            projectId={capabilities.projectId}
                            refreshKey={workspaceRevision}
                            runTrigger={healthRunTrigger}
                          />
                        ),
                        approvals: (
                          <StudioHealthPanel
                            mode="approvals"
                            projectId={capabilities.projectId}
                            conversationId={conversation.selectedConversationId ?? null}
                            refreshKey={workspaceRevision}
                          />
                        ),
                        changes: capabilities.projectId ? (
                          <RunChangesPanel
                            projectId={capabilities.projectId}
                            busy={executionRunning || conversation.busy}
                            refreshKey={workspaceRevision}
                          />
                        ) : (
                          <div
                            className="flex h-full items-center justify-center px-4 text-center text-[12px] font-medium"
                            style={{ color: "var(--text-muted)" }}
                          >
                            Select a project to see its run changes.
                          </div>
                        ),
                        activity: littLiveContent,
                        deploy: (
                          <StudioDeploySurface
                            projectId={capabilities.projectId}
                            onDeployRequest={(target) => {
                              window.dispatchEvent(
                                new CustomEvent(STUDIO_EVENT_REQUEST_DEPLOY, { detail: { target } }),
                              );
                            }}
                          />
                        ),
                      }}
                      planCapabilities={capabilities}
                      planModelLabel={modelLabel}
                      onOpenPlanStage={() => {
                        setDestination("studio");
                        setStudioMode("work");
                        // Any explicit stage selection exits the Builder surface.
                        setWorkSurface("conversation");
                      }}
                      onOpenCanvasStage={() => {
                        setDestination("studio");
                        setStudioMode("files");
                      }}
                      onPreviewRefreshRequest={handlePreviewRefreshRequest}
                      onSummonPanel={(panelId) => {
                        if (panelId === "terminal") handleOpenTerminal();
                        else if (panelId === "activity") handleOpenDockTab("activity");
                      }}
                      onRollback={handleRollback}
                    />
                  </div>
                ) : isPreview ? (
                  /* Preview is the primary workspace tab — the live preview
                     consumes the full workspace width. No second preview
                     column is ever mounted beside it (canvas-first 2-zone
                     layout). Amendment 8: this renders the ONE shared
                     preview element (previewContent) — the same element
                     the board's Preview panel, the Code box, and this
                     layout's Code view relocate between homes — instead
                     of a separate StudioPreviewPanel instance, so the
                     classic Preview tab gets the shared element's
                     refresh key (Code saves bump it) and there is never
                     a second preview implementation on this surface. */
                  <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
                    {previewContent}
                  </div>
                ) : isMedia ? (
                  <div className="min-h-0 min-w-0 flex-1 overflow-auto pb-28 lg:pb-0">
                    <MediaWorkspacePanel
                      projectId={capabilities.projectId}
                      onOpenCreate={() => handleOpenDockTab("media")}
                      conversationId={conversation.selectedConversationId}
                      onAttachedToChat={(id) => {
                        void conversation.loadMessages(id);
                      }}
                    />
                  </div>
                ) : WorkspaceComponent ? (
                  <div className="min-h-0 min-w-0 flex-1 overflow-auto pb-28 lg:pb-0">
                    {studioCreator ? (
                      <StudioCreatorHost>
                        <WorkspaceComponent
                          key={creatorDraftEpoch}
                          projectId={capabilities.projectId}
                          initialPrompt={activeLegacyTool === "video" ? videoStudioPrompt : activeLegacyTool === "music" ? musicStudioPrompt : imageStudioPrompt}
                          {...assetsProjectProps}
                        />
                      </StudioCreatorHost>
                    ) : (
                      <WorkspaceComponent
                        key={creatorDraftEpoch}
                        projectId={capabilities.projectId}
                        initialPrompt={activeLegacyTool === "video" ? videoStudioPrompt : activeLegacyTool === "music" ? musicStudioPrompt : imageStudioPrompt}
                        {...assetsProjectProps}
                      />
                    )}
                  </div>
                ) : (
                  <StudioUnavailableSurface
                    destination={destination}
                    capabilities={capabilities}
                    modelLabel={modelLabel}
                  />
                )}
              </div>
            </div>

            {/* Studio dock — bottom (P2/P3). Replaces the old bottom
                StudioDrawer and the desktop ContextDrawer: Activity |
                Files | Terminal | Inspector | Media. The terminal stays
                mounted (display:none when inactive) so the PTY survives
                tab switches and auto-connect keeps working.
                Mobile (2026-11-19 card): the dock is the full-screen
                tool surface — an overlay bounded by the studio body so
                Back to chat in the slim top bar stays reachable; in-flow
                it keeps its desktop bottom-panel geometry. */}
            <div
              className={
                isMobileLitt && dockOpen
                  ? // Absolute (not fixed) so the overlay is bounded by
                    // data-studio-body — it starts BELOW the slim top bar
                    // (and the global banner) instead of covering them.
                    "absolute inset-0 z-[10040] flex flex-col"
                  : "contents"
              }
              style={
                isMobileLitt && dockOpen
                  ? { backgroundColor: "var(--studio-surface)" }
                  : undefined
              }
              data-testid={isMobileLitt && dockOpen ? "mobile-dock-overlay" : undefined}
            >
            <StudioDock
              open={dockOpen}
              fill={isMobileLitt}
              activeTab={dockTab}
              onTabChange={setDockTab}
              onClose={() => setDockOpen(false)}
              onToggle={handleToggleDock}
              height={dockHeight}
              onHeightChange={setDockHeight}
              activityPulse={conversation.busy}
              terminalBadge={["error", "pty_failed", "auth_failed"].includes(capabilities.terminalStatus)}
              activityContent={
                // MissionCards live in the dock Activity tab (classic
                // desktop topology) and in the shell's center `activity`
                // stage surface; mobile keeps the build-status sheet.
                <StudioActivityPanel
                  runId={activityRunId}
                  busy={conversation.busy}
                  modelLabel={modelLabel}
                  projectName={displayProjectName}
                  terminalStatus={terminalHealthOf(capabilities).label}
                  missionContent={
                    <MissionCards
                      capabilities={capabilities}
                      modelLabel={modelLabel}
                      onOpenCode={() => { setDestination("studio"); setStudioMode("code"); }}
                      onOpenCanvas={() => { setDestination("studio"); setStudioMode("files"); }}
                      onOpenPreview={handlePreview}
                      onOpenTerminal={handleOpenTerminal}
                      onOpenActivity={() => handleOpenDockTab("activity")}
                      onOpenFiles={handleOpenFilesPanel}
                      onRollback={handleRollback}
                    />
                  }
                />
              }
              terminalContent={
                <StudioTerminalDrawer
                  projectId={capabilities.projectId}
                  repositoryName={capabilities.repositoryName}
                  branch={capabilities.activeBranch ?? capabilities.defaultBranch}
                  visible={dockOpen && dockTab === "terminal"}
                />
              }
              inspectorContent={
                <StudioInspector
                  embedded
                  open={true}
                  onToggle={() => setDockOpen(false)}
                  activeTab={inspectorTab}
                  onTabChange={setInspectorTab}
                  data={{
                    capabilities,
                    executionMode,
                    modelLabel,
                    modelHealth,
                    activeAgentName: AGENT_META[activeAgentId]?.displayName ?? "LiTT",
                    destination,
                    surface: studioMode,
                    messages: conversation.messages,
                    busy: conversation.busy,
                    conversationId: conversation.selectedConversationId,
                    workspaceRevision,
                    healthRunTrigger,
                    onFilesSaved: handleFileSaved,
                    onWorkspacePrepared: handleWorkspacePrepared,
                  }}
                />
              }
              mediaContent={<MediaUtilityDock />}
              // Rail consolidation (2026-11-25), desktop Regular only:
              // the bottom drawer by Developer tools offers LAUNCHER
              // entries for Files / Checks / Approvals — not dock
              // tabs (Files is not a dock tab, Larry 2026-11-13; the
              // hardening test pins it). Each launcher closes the
              // dock and opens the surface in its one home: the Code
              // box's Files view, or the Run section's Checks /
              // Approvals panes — the same StudioHealthPanel instances
              // the Code box already mounts, never a second copy. The
              // Browser rides as a launcher for the side dock. Mobile
              // passes none of these and keeps its current dock exactly.
              onOpenFiles={
                isMobileLitt
                  ? undefined
                  : () => { setDockOpen(false); handleOpenFilesPanel(); }
              }
              onOpenChecks={
                isMobileLitt
                  ? undefined
                  : () => { setDockOpen(false); requestCodeView("run", "checks"); }
              }
              onOpenApprovals={
                isMobileLitt
                  ? undefined
                  : () => { setDockOpen(false); requestCodeView("run", "approvals"); }
              }
              onBrowserLaunch={
                isMobileLitt
                  ? undefined
                  : () => {
                      // A direct launcher click always opens the
                      // Browser (asking is asking) and brings the
                      // pop-up area back if it was hidden. It opens
                      // the full dock — no peek for an explicit ask.
                      usePopupAreaStore.getState().setAreaVisible(true);
                      setBrowserDockPeek(false);
                      setBrowserDockOpen(true);
                    }
              }
              browserActive={!isMobileLitt && browserDockOpen}
              browserContent={<BoardBrowserPanel />}
            />
            </div>
          </main>

          {/* Browser side dock, docked on the RIGHT or popped out
              free (rail consolidation, 2026-11-25) — this slot
              replaces the retired permanent right rail (Files ·
              Activity · Checks · Approvals at 300px, mockup port
              2026-11-18). Those surfaces now live in the Code box
              (Files view + Run section) and the bottom dock; the
              right side is free unless the user opens the Browser,
              which docks here on demand — side-by-side with the
              workspace — and closes away again. Desktop-only and
              non-shell only; the board has its own Browser panel. */}
          {/* The pop-up area's hidden state (Larry, 2026-11-25): a
              slim right-edge tab is the area's only footprint — one
              click brings the area and its open surface back. */}
          {viewportTier !== null && !isMobileLitt && !popupAreaVisible && (
            <PopupAreaRestoreTab />
          )}
          {/* Stage one (the small PiP peek) floats above the composer
              in littComposer — not a side column. Stage two of the work pop-out: the full live view in the
              area itself (the same LiTTLiveActivity element the Code
              box's Run > Activity view and the mobile Live tab show —
              one live feed, opened here only on the user's click).
              Minimize returns to the peek; Close dismisses the pop-out
              for this run. */}
          {viewportTier !== null && !isMobileLitt && popupAreaVisible && !browserDockOpen && workPeekVisible && popupAutoPopups && workPeekStage === "expanded" && (
            <div className="flex shrink-0 flex-col" data-testid="popup-area" style={{ width: 360 }}>
              <PopupAreaChrome />
              <div
                className="flex shrink-0 items-center gap-2 border-b px-2.5 py-1.5"
                style={{
                  borderColor: "var(--studio-border)",
                  backgroundColor: "var(--studio-surface)",
                }}
              >
                <span
                  className="text-[10px] font-black uppercase tracking-[0.14em]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  Activity
                </span>
                <div className="flex-1" />
                <button
                  type="button"
                  onClick={() => setWorkPeekStage("peek")}
                  className="grid h-6 w-6 place-items-center rounded-md transition hover:bg-black/5"
                  style={{ color: "var(--text-muted)" }}
                  aria-label="Minimize live view to the peek"
                  title="Minimize to the peek"
                  data-testid="work-peek-minimize"
                >
                  <Minimize2 size={13} className="pointer-events-none" />
                </button>
                <button
                  type="button"
                  onClick={() => setWorkPeekStage("dismissed")}
                  className="grid h-6 w-6 place-items-center rounded-md transition hover:bg-black/5"
                  style={{ color: "var(--text-muted)" }}
                  aria-label="Close live view"
                  title="Close for this run"
                  data-testid="work-peek-expanded-close"
                >
                  <X size={13} className="pointer-events-none" />
                </button>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto">
                {littLiveContent}
              </div>
            </div>
          )}
          {/* The area's idle footprint (repair 2026-12-05): while the
              area is visible but empty — no dock, no peek — a slim
              edge tab carries its presence, and its click opens the
              area's own chrome (Auto pop-ups + Hide). Before this,
              an empty area rendered nothing, so the switch existed
              nowhere in the DOM until a surface happened to open. */}
          {viewportTier !== null && !isMobileLitt && popupAreaVisible && !browserDockOpen && !(workPeekVisible && popupAutoPopups && workPeekStage !== "dismissed") && (
            <PopupAreaEdgeTab />
          )}
          {/* Two-stage pop-outs, stage one (Larry, 2026-11-25): a
              LiTT-driven Browser open shows ONLY this small peek card
              in the area — it never auto-expands. The full dock below
              replaces it when the user clicks Open. */}
          {viewportTier !== null && !isMobileLitt && popupAreaVisible && browserDockOpen && browserDockPeek && !browserDockFree && browserDockSide === "right" && (
            <div className="flex shrink-0 flex-col" data-testid="popup-area">
              <PopupAreaChrome />
              <BrowserPeekCard
                conversationId={conversation.selectedConversationId}
                onExpand={() => setBrowserDockPeek(false)}
                onClose={() => {
                  setBrowserDockOpen(false);
                  setBrowserDockPeek(false);
                }}
              />
            </div>
          )}
          {viewportTier !== null && !isMobileLitt && popupAreaVisible && !browserDockPeek && (browserDockFree || browserDockSide === "right") && browserSideDockElement && (
            browserDockFree ? (
              // Free pop-out: the panel floats with its own header
              // chrome; the area gate above still applies (hiding the
              // area hides the pop-out; the tab brings it back).
              browserSideDockElement
            ) : (
              // Docked right: the area carries its own chrome — the
              // "Auto pop-ups" switch and the Hide control live ON
              // the area, never in Settings (Larry, 2026-11-25).
              <div className="flex shrink-0 flex-col" data-testid="popup-area">
                <PopupAreaChrome />
                {browserSideDockElement}
              </div>
            )
          )}

          {/* Mobile Context Drawer — right-side fixed overlay (unchanged).
              On mobile, the ContextDrawer is NOT repositioned to the left;
              it stays as a right-side overlay (position defaults to "right").
              Only the desktop instance above uses position="left". */}
          {viewportTier !== null && isMobileLitt && (
            <ContextDrawer
              open={contextDrawerOpen}
              activeTab={contextDrawerTab}
              onTabChange={setContextDrawerTab}
              onClose={() => setContextDrawerOpen(false)}
              width={contextResize.width}
              workContent={littLiveContent}
              filesContent={projectFilesContent}
              assetsContent={
                <AssetsPanel projectId={capabilities.projectId} />
              }
              inspectorContent={
                <StudioInspector
                  embedded
                  open={true}
                  onToggle={() => setContextDrawerOpen(false)}
                  activeTab={inspectorTab}
                  onTabChange={setInspectorTab}
                  data={{
                    capabilities,
                    executionMode,
                    modelLabel,
                    modelHealth,
                    activeAgentName: AGENT_META[activeAgentId]?.displayName ?? "LiTT",
                    destination,
                    surface: studioMode,
                    messages: conversation.messages,
                    busy: conversation.busy,
                    conversationId: conversation.selectedConversationId,
                    workspaceRevision,
                    healthRunTrigger,
                    onFilesSaved: handleFileSaved,
                    onWorkspacePrepared: handleWorkspacePrepared,
                  }}
                />
              }
            />
          )}
        </>
        )}
        </div>

        {/* Persistent music player — survives tool switches while audio plays */}
        <PersistentMusicPlayer />

        {/* Mobile work-surface dock — RETIRED on the phone by the
            2026-11-19 chat-first layout card: Chat · Static View · Files ·
            More are now behind the slim top bar's menu, and tool surfaces
            return via Back to chat. MobileCommandNav remains for
            reference/tests but is no longer mounted on the mobile tier. */}

        {/* Mobile floating Chat|Canvas switcher + LiTT FAB — RETIRED by
            the 2026-11-19 chat-first layout card ("nothing floats"). The
            slim top bar's Back to chat / menu own those affordances now;
            a busy run is signalled by the top bar's working dot. */}
        {/* Mobile Chat surface — stays MOUNTED on the mobile tier and
            toggles via display (same pattern as LiTTPanel's display:none
            collapse), so SSE connections, scroll position, and unsent
            composer drafts survive Chat <-> Canvas switching. The backdrop
            and sheet are fixed-position, so the display:none wrapper hides
            the whole overlay without affecting layout. Regular layout
            only: in the hybrid shell the chat lives in the fixed left
            column — mounting this sheet too would put a SECOND chat
            surface (a second transcript + composer) on the phone. */}
        {isMobileLitt && !studioShellActive && (
          <div
            style={{ display: mobileLittOpen ? undefined : "none" }}
            data-testid="litt-mobile-sheet-mount"
            aria-hidden={!mobileLittOpen}
          >
            <LiTTMobileSheet
              activeTab={littActiveTab}
              onTabChange={setLittActiveTab}
              onClose={() => { setMobileLittOpen(false); setMobileBuildOpen(false); setMobileToolsOpen(false); }}
              chatContent={littChatContent}
              liveContent={littLiveContent}
              filesContent={projectFilesContent}
              projectName={displayProjectName}
              branch={capabilities.activeBranch}
              onOpenTools={() => setMobileToolsOpen(true)}
              modelLabel={modelLabel}
              onOpenSelector={openSelector}
              onNewChat={startNewMobileChat}
              projectPicker={
                <StudioProjectPicker
                  projectId={boardProjectId}
                  projectName={displayProjectName}
                  onSelect={(id) => handleSelectProject(id)}
                  onCreateProject={openProjectNameDialog}
                  onDeleteProject={handleDeleteProject}
                  onProjectRenamed={(projectId, name) => {
                    if (capabilities.projectId !== projectId) return;
                    refreshCapabilities();
                    window.dispatchEvent(new CustomEvent("studio:project-renamed", { detail: { projectId, name } }));
                  }}
                />
              }
            />
          </div>
        )}
        {/* Mobile density redesign: Build status sheet — the existing
            MissionCards with the actions card hidden (actions live in the
            Tools sheet; hints render above the mission card). */}
        {isMobileLitt && !studioShellActive && mobileLittOpen && mobileBuildOpen && (
          <MobileBottomSheet
            open={mobileBuildOpen}
            onClose={() => setMobileBuildOpen(false)}
            title="Build status"
            testId="mobile-build-sheet"
          >
            <MissionCards {...missionCardsHandlers} showActions={false} />
          </MobileBottomSheet>
        )}
        {/* Mobile density redesign: Tools sheet — Code, Canvas, Preview,
            Files, Terminal, Activity in one place. */}
        {isMobileLitt && !studioShellActive && mobileToolsOpen && (
          <MobileBottomSheet
            open={mobileToolsOpen}
            onClose={() => setMobileToolsOpen(false)}
            title="Tools"
            testId="mobile-tools-dialog"
          >
            <MobileToolsSheet
              onOpenChat={openMobileChat}
              onNewChat={startNewMobileChat}
              onExportChat={() => { conversation.exportConversation(); setMobileToolsOpen(false); }}
              onOpenSelector={() => { setMobileToolsOpen(false); openSelector(); }}
              onOpenBuildStatus={() => { setMobileToolsOpen(false); setMobileBuildOpen(true); }}
              executionMode={executionMode}
              onExecutionModeChange={setExecutionMode}
              onOpenCode={openMobileTool(() => { setDestination("studio"); setStudioMode("code"); })}
              onOpenCanvas={openMobileTool(() => { setDestination("studio"); setStudioMode("files"); })}
              onOpenPreview={openMobileTool(handlePreview)}
              onOpenFiles={handleOpenFilesPanel}
              onOpenTerminal={openMobileTool(handleOpenTerminal)}
              onOpenActivity={openMobileTool(() => handleOpenDockTab("activity"))}
              onOpenImage={openMobileTool(() => { setCreateMode("image"); setDestination("create"); })}
              onOpenVideo={openMobileTool(() => { setCreateMode("video"); setDestination("create"); })}
              onOpenAudio={openMobileTool(() => { setCreateMode("audio"); setDestination("create"); })}
              onOpenMusic={openMobileTool(() => { setCreateMode("music"); setDestination("create"); })}
              onOpenLeads={openMobileTool(() => { setDestination("more"); setMoreMode("leads"); })}
              tasks={studioTasks.tasks}
              activeTaskId={studioTasks.activeTaskId}
              onSelectTask={(task) => { void activateStudioTask(task); setMobileToolsOpen(false); }}
              onCreateTask={() => { void createStudioTask(); setMobileToolsOpen(false); }}
              onCloseTask={(task) => { void closeStudioTask(task); }}
              closedTasks={studioTasks.closedTasks}
              onReopenTask={(task) => { void studioTasks.reopenTask(task.id); setMobileToolsOpen(false); }}
            />
          </MobileBottomSheet>
        )}
        {/* Unified assistant + model selector (chat-bar cleanup,
            2026-11-20): opened on demand from the chat header menu and
            the mobile Tools sheet; anchored to the composer. */}
        {selectorOpen && selectorRect &&
          createPortal(
            <UnifiedSelectorPopover
              rect={selectorRect}
              activeAgentId={conversation.activeAgentId ?? activeAgentId}
              selectedModelId={selectedModel.id}
              providerHealth={providerHealth}
              onClose={() => setSelectorOpen(false)}
              onAgentSelect={(agentId) => setActiveAgent(agentId)}
              onModelSelect={selectModel}
            />,
            document.body,
          )}
        {/* TEMPORARY: real-phone diagnostic HUD — opt-in only (?mobileDiag=1),
            remove once mobile Studio is confirmed working end-to-end on device. */}
        {isMobileLitt && isMobileDiagEnabled(searchParams) && <MobileDiagOverlay />}
      </div>

      <ProjectNameDialog
        open={projectNameDialogOpen}
        busy={creatingProject}
        error={projectCreateError}
        onCancel={() => { if (!creatingProject) { createSubmissionRef.current = null; setProjectNameDialogOpen(false); } }}
        onSubmit={(name) => { void handleStartBlank(name); }}
      />

      {/* Canvas overlay — opens when a canvas action is executed from chat */}
      {canvasOpen && (
        <aside
          className="fixed z-[10009] flex flex-col overflow-hidden border shadow-2xl md:bottom-0 md:right-0 md:top-[calc(var(--studio-header-h)+4px)] md:w-full md:max-w-[520px] md:border-l bottom-[env(safe-area-inset-bottom)] left-0 right-0 top-auto h-[55dvh] rounded-t-2xl border-t"
          style={{
            backgroundColor: "var(--studio-elevated)",
            borderColor: "var(--studio-border-strong)",
          }}
        >
          <div className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-black/20 md:hidden" />
          <div
            className="flex h-9 shrink-0 items-center justify-between px-3 border-b"
            style={{ borderColor: "var(--studio-border)" }}
          >
            <span className="text-[10px] font-black uppercase tracking-[0.18em]" style={{ color: "var(--text-secondary)" }}>
              Canvas
            </span>
            <button
              onClick={() => setCanvasOpen(false)}
              className="grid h-7 w-7 place-items-center rounded-lg hover:bg-black/5"
              style={{ color: "var(--text-muted)" }}
              aria-label="Close Canvas panel"
            >
              ✕
            </button>
          </div>
          <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
            <CanvasPanel pendingAction={pendingCanvasAction} onActionExecuted={() => setPendingCanvasAction(null)} />
          </div>
        </aside>
      )}

      {/* Persistent media overlays (camera/screen docks) */}
      <MediaOverlayHost
        cameraDock={cameraDock}
        screenDock={screenDock}
        onCameraClose={() => { setCameraDock((v) => ({ ...v, open: false })); setCameraStatus("idle"); }}
        onScreenClose={() => setScreenDock((v) => ({ ...v, open: false }))}
        onCameraPosChange={(pos) => setCameraDock((v) => ({ ...v, pos }))}
        onScreenPosChange={(pos) => setScreenDock((v) => ({ ...v, pos }))}
        onCameraStatusChange={setCameraStatus}
      />

      {/* LiTT Live — centered overlay for realtime voice + vision session.
          Replaces the old side panel with a proper fullscreen overlay. */}
      {livePanelOpen && (
        <LiveVoiceOverlay
          session={liveSession}
          context={liveContext}
          onTranscript={handleLiveTranscript}
          onEnd={() => setLivePanelOpen(false)}
        />
      )}

    </>
    </ElementEditsContext.Provider>
    </StudioContextProvider>
  );
}

function StudioUnavailableSurface({
  destination,
  capabilities,
  modelLabel,
}: {
  destination: StudioDestination;
  capabilities: import("../hooks/useConnectionSummary").ConnectionCapabilities;
  modelLabel: string;
}) {
  const sourceRow = describeSourceRows(capabilities);
  return (
    <div className="flex h-full min-h-0 items-center justify-center overflow-y-auto px-4 py-8" aria-live="polite">
      <div className="w-full max-w-lg space-y-4 rounded-2xl border p-5" style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)" }}>
        <div>
          <div className="text-[10px] font-black uppercase tracking-[0.18em]" style={{ color: "var(--litt-primary)" }}>{destination}</div>
          <h2 className="mt-1 text-lg font-black" style={{ color: "var(--text-primary)" }}>Pick a workspace</h2>
          <p className="mt-1 text-[11px] leading-5" style={{ color: "var(--text-secondary)" }}>
            Select a tool from the sidebar or pick one below to get started.
          </p>
        </div>
        <div className="grid grid-cols-2 gap-2">
          {[
            { label: "Chat", desc: "Talk to LiTT", dest: "studio" as const, mode: "work" as const },
            { label: "Create", desc: "Image, video, audio", dest: "create" as const, mode: "image" as const },
            { label: "Code", desc: "Edit project files", dest: "studio" as const, mode: "code" as const },
            { label: "Static View", desc: "Live preview", dest: "studio" as const, mode: "preview" as const },
          ].map((tool) => (
            <a
              key={tool.label}
              href={`?tool=${tool.dest === "studio" ? (tool.mode === "work" ? "chat" : tool.mode === "preview" ? "preview" : "code") : tool.mode}`}
              className="block rounded-lg border p-3 transition hover:opacity-80"
              style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-surface)" }}
            >
              <div className="text-[11px] font-black" style={{ color: "var(--text-primary)" }}>{tool.label}</div>
              <div className="mt-0.5 text-[9px]" style={{ color: "var(--text-muted)" }}>{tool.desc}</div>
            </a>
          ))}
        </div>
        {/*
          Project facts. Source ownership, version control and GitHub are
          THREE separate rows because they are three separate things: a
          managed project has durable source and real Git history while
          having no GitHub repository, and collapsing them produced the
          misleading "Repository: Not connected" on a healthy project.
          grid-cols-1 on narrow widths so the rows are never crushed.
        */}
        <div className="grid grid-cols-1 gap-2 text-[10px] sm:grid-cols-2" data-testid="studio-project-facts">
          <div className="rounded-lg border p-2" style={{ borderColor: "var(--studio-border)" }}><span style={{ color: "var(--text-muted)" }}>Project</span><div className="mt-1 truncate font-bold" style={{ color: "var(--text-primary)" }}>{capabilities.projectName ?? "Not selected"}</div></div>
          <div className="rounded-lg border p-2" style={{ borderColor: "var(--studio-border)" }}><span style={{ color: "var(--text-muted)" }}>Model</span><div className="mt-1 truncate font-bold" style={{ color: "var(--text-primary)" }}>{modelLabel}</div></div>
          <div className="rounded-lg border p-2" style={{ borderColor: "var(--studio-border)" }}><span style={{ color: "var(--text-muted)" }}>Source</span><div className="mt-1 truncate font-bold" style={{ color: capabilities.sourceStatus === "error" ? "var(--text-primary)" : "var(--litt-primary)" }} data-testid="project-fact-source">{sourceRow.source}</div></div>
          <div className="rounded-lg border p-2" style={{ borderColor: "var(--studio-border)" }}><span style={{ color: "var(--text-muted)" }}>Version control</span><div className="mt-1 truncate font-bold" style={{ color: "var(--text-primary)" }} data-testid="project-fact-vcs">{sourceRow.versionControl}</div></div>
          <div className="rounded-lg border p-2" style={{ borderColor: "var(--studio-border)" }}><span style={{ color: "var(--text-muted)" }}>Branch</span><div className="mt-1 truncate font-bold" style={{ color: "var(--text-primary)" }} data-testid="project-fact-branch">{sourceRow.branch}</div></div>
          <div className="rounded-lg border p-2" style={{ borderColor: "var(--studio-border)" }}><span style={{ color: "var(--text-muted)" }}>Workspace</span><div className="mt-1 truncate font-bold" style={{ color: capabilities.workspaceStatus === "ready" ? "var(--litt-primary)" : "var(--text-primary)" }} data-testid="project-fact-workspace">{sourceRow.workspace}</div></div>
          <div className="rounded-lg border p-2" style={{ borderColor: "var(--studio-border)" }}><span style={{ color: "var(--text-muted)" }}>Write access</span><div className="mt-1 truncate font-bold" style={{ color: capabilities.writeAccess ? "var(--litt-primary)" : "var(--text-primary)" }} data-testid="project-fact-write">{capabilities.writeAccess ? "Allowed" : "Not available"}</div></div>
          <div className="rounded-lg border p-2" style={{ borderColor: "var(--studio-border)" }}><span style={{ color: "var(--text-muted)" }}>GitHub</span><div className="mt-1 truncate font-bold" style={{ color: capabilities.githubConnected ? "var(--litt-primary)" : "var(--text-primary)" }} data-testid="project-fact-github">{sourceRow.github}</div></div>
          <div className="rounded-lg border p-2" style={{ borderColor: "var(--studio-border)" }}><span style={{ color: "var(--text-muted)" }}>Terminal</span><div className="mt-1 truncate font-bold" style={{ color: capabilities.terminalStatus === "connected" ? "var(--litt-primary)" : "var(--text-primary)" }}>{capabilities.terminalStatus}</div></div>
        </div>
      </div>
    </div>
  );
}

export { describeSourceRows };

/* ── Media workspace panel — generated images, video, music, audio ──
   Classic-layout Media surface. Backed by the SAME Asset Lake read the
   board's BoardMediaPanel uses (GET /api/assets?scope=project — the
   round-10 merged scope: project assets + generation jobs bound to the
   project), so what LiTT generates in chat shows up here too. This
   surface was a hard-coded placeholder until 2026-11-17: it ignored
   projectId and always rendered "No media artifacts yet." The empty
   line below now renders ONLY when the scope is genuinely empty, and
   a failed fetch shows the real error instead of a fake empty. */
export function MediaWorkspacePanel({
  projectId,
  onOpenCreate,
  conversationId,
  onAttachedToChat,
}: {
  projectId: string | null;
  onOpenCreate: () => void;
  /**
   * The current conversation of the current project (CommandStudio's
   * selected conversation), for the detail view's "Add to chat"
   * action. Null/absent — or an optimistic, not-yet-persisted id —
   * means there is no server-known conversation to attach into, and
   * the action guides the user instead of posting.
   */
  conversationId?: string | null;
  /** Called after a successful attach so the chat reloads its messages. */
  onAttachedToChat?: (conversationId: string) => void;
}) {
  const refreshTrigger = useAssetsRefreshTrigger();
  const { attaching, addToChat } = useMediaAttachToChat({ conversationId, onAttachedToChat });
  const [assets, setAssets] = useState<StudioAsset[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [actionNote, setActionNote] = useState<string | null>(null);

  const fetchAssets = useCallback(async () => {
    if (!projectId) {
      setAssets([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      params.set("projectId", projectId);
      params.set("scope", "project");
      params.set("limit", "100");
      const res = await fetch(`/api/assets?${params.toString()}`, {
        headers: { "Content-Type": "application/json" },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setError(body.error || `HTTP ${res.status}`);
        setAssets([]);
        return;
      }
      const data = await res.json();
      setAssets(data.assets ?? []);
    } catch {
      setError("Failed to load media.");
      setAssets([]);
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void fetchAssets();
  }, [fetchAssets, refreshTrigger]);

  const selected = useMemo(
    () => assets.find((a) => a.id === selectedId) ?? null,
    [assets, selectedId],
  );

  // Selection changes reset the per-item action state.
  useEffect(() => {
    setConfirmDelete(false);
    setActionNote(null);
  }, [selectedId]);

  // "Add to chat" — the shared attach hook posts through the
  // server-verified media-attach route and resolves to the note to
  // show (success, or plain-words guidance/failure).
  const addSelectedToChat = async () => {
    if (!selected || attaching) return;
    setActionNote(await addToChat(selected));
  };

  const deleteSelected = async () => {
    if (!selected || deleting) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setDeleting(true);
    setActionNote(null);
    try {
      const params = new URLSearchParams();
      if (projectId) params.set("projectId", projectId);
      const qs = params.toString();
      const res = await fetch(
        `/api/assets/${encodeURIComponent(selected.id)}${qs ? `?${qs}` : ""}`,
        { method: "DELETE" },
      ).catch(() => null);
      if (!res || !res.ok) {
        setActionNote("Delete failed — the item is still in the library.");
        return;
      }
      setSelectedId(null);
      setConfirmDelete(false);
      // Announce so every asset surface refetches; the deleted item is
      // gone from the underlying list, not just hidden here.
      notifyAssetsChanged();
      await fetchAssets();
    } finally {
      setDeleting(false);
    }
  };

  const kindLabel = (asset: StudioAsset) =>
    asset.kind.charAt(0).toUpperCase() + asset.kind.slice(1);

  return (
    <div className="flex h-full flex-col overflow-hidden" data-testid="classic-media-panel">
      <div
        className="flex shrink-0 items-center justify-between border-b px-4 py-3"
        style={{ borderColor: "var(--studio-border)" }}
      >
        <div className="flex items-center gap-2">
          <span
            className="text-[10px] font-black uppercase tracking-[0.12em]"
            style={{ color: "var(--litt-primary)" }}
          >
            Media
          </span>
          <span className="text-[10px]" style={{ color: "var(--text-muted)" }}>
            Your creations, in one place
          </span>
        </div>
        {!loading && !error && assets.length > 0 && (
          <span className="text-[10px] tabular-nums" style={{ color: "var(--text-muted)" }}>
            {assets.length} item{assets.length === 1 ? "" : "s"}
          </span>
        )}
      </div>

      {!projectId ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <p className="text-center text-xs" style={{ color: "var(--text-muted)" }}>
            Select a project to see its media.
          </p>
        </div>
      ) : error ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <div className="text-center">
            <p className="text-sm font-bold" style={{ color: "var(--text-secondary)" }}>
              Media could not be loaded
            </p>
            <p className="mt-1 text-xs" style={{ color: "var(--text-muted)" }} data-testid="classic-media-error">
              {error}
            </p>
            <button
              type="button"
              onClick={() => void fetchAssets()}
              className="mt-4 inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold transition hover:opacity-80"
              style={{
                backgroundColor: "rgba(77,255,98,0.12)",
                color: "var(--litt-primary)",
                border: "1px solid rgba(77,255,98,0.3)",
              }}
              data-testid="classic-media-retry"
            >
              <RefreshCw size={12} aria-hidden /> Try again
            </button>
          </div>
        </div>
      ) : loading && assets.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6" data-testid="classic-media-loading">
          <div className="flex items-center gap-2" style={{ color: "var(--text-muted)" }}>
            <LoaderCircle size={16} className="animate-spin" aria-hidden />
            <span className="text-xs">Loading media…</span>
          </div>
        </div>
      ) : assets.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-6">
          <div className="text-center" style={{ color: "var(--text-muted)" }} data-testid="classic-media-empty">
            <div
              className="mx-auto mb-3 grid h-12 w-12 place-items-center rounded-2xl"
              style={{
                background: "linear-gradient(135deg, rgba(23,122,54,0.10), rgba(23,122,54,0.04))",
                border: "1px solid rgba(23,122,54,0.2)",
              }}
            >
              <ImageIcon size={20} style={{ color: "var(--litt-primary)" }} />
            </div>
            <p className="text-sm font-bold" style={{ color: "var(--text-secondary)" }}>
              No media artifacts yet
            </p>
            <p className="mt-1 text-xs">
              Use the media tools in this workspace to create an image, video, or audio asset.
            </p>
            <button
              type="button"
              onClick={onOpenCreate}
              className="mt-4 rounded-xl px-4 py-2 text-xs font-bold transition hover:opacity-80"
              style={{
                backgroundColor: "rgba(77,255,98,0.12)",
                color: "var(--litt-primary)",
                border: "1px solid rgba(77,255,98,0.3)",
              }}
            >
              Open media tools
            </button>
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {selected && (
            <div
              className="mb-4 rounded-xl border p-3"
              style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-surface)" }}
              data-testid="classic-media-detail"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-bold" style={{ color: "var(--text-primary)" }}>
                    {selected.name}
                  </p>
                  <p className="mt-0.5 text-[10px]" style={{ color: "var(--text-muted)" }}>
                    {kindLabel(selected)} · {selected.source}
                    {selected.provider ? ` · ${selected.provider}` : ""}
                  </p>
                </div>
                <button
                  type="button"
                  aria-label="Close details"
                  data-testid="classic-media-detail-close"
                  className="shrink-0 rounded-md p-1 transition hover:opacity-70"
                  style={{ color: "var(--text-muted)" }}
                  onClick={() => setSelectedId(null)}
                >
                  <X size={14} aria-hidden />
                </button>
              </div>

              <div className="mt-3">
                {selected.kind === "image" ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={selected.url}
                    alt={selected.name}
                    className="max-h-72 w-full rounded-lg object-contain"
                  />
                ) : selected.kind === "video" ? (
                  <video
                    src={selected.previewUrl ?? selected.url}
                    controls
                    className="max-h-72 w-full rounded-lg"
                  />
                ) : selected.kind === "music" || selected.kind === "audio" ? (
                  <audio src={selected.previewUrl ?? selected.url} controls className="w-full" />
                ) : (
                  <a
                    href={selected.url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-xs font-bold underline"
                    style={{ color: "var(--litt-primary)" }}
                  >
                    Open file
                  </a>
                )}
              </div>

              {selected.prompt && (
                <p className="mt-2 text-[11px] leading-4" style={{ color: "var(--text-muted)" }}>
                  {selected.prompt}
                </p>
              )}

              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                {selected.kind === "image" && (
                  <button
                    type="button"
                    data-testid="classic-media-action-add-to-chat"
                    disabled={attaching}
                    className="flex items-center gap-1 rounded-full border px-3 py-1.5 text-[11px] font-semibold transition hover:opacity-80 disabled:opacity-50"
                    style={{ borderColor: "var(--studio-border)", color: "var(--text-primary)" }}
                    onClick={() => void addSelectedToChat()}
                  >
                    {attaching ? (
                      <LoaderCircle size={11} className="animate-spin" aria-hidden />
                    ) : (
                      <MessageSquare size={11} aria-hidden />
                    )}{" "}
                    Add to chat
                  </button>
                )}
                {!confirmDelete ? (
                  <button
                    type="button"
                    data-testid="classic-media-action-delete"
                    className="flex items-center gap-1 rounded-full border px-3 py-1.5 text-[11px] font-semibold transition hover:opacity-80"
                    style={{ borderColor: "var(--studio-border)", color: "var(--text-primary)" }}
                    onClick={() => void deleteSelected()}
                  >
                    <Trash2 size={11} aria-hidden /> Delete
                  </button>
                ) : (
                  <>
                    <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                      Delete this item permanently?
                    </span>
                    <button
                      type="button"
                      data-testid="classic-media-action-delete-confirm"
                      disabled={deleting}
                      className="flex items-center gap-1 rounded-full px-3 py-1.5 text-[11px] font-semibold text-white transition disabled:opacity-50"
                      style={{ backgroundColor: "#B3382E" }}
                      onClick={() => void deleteSelected()}
                    >
                      {deleting ? (
                        <LoaderCircle size={11} className="animate-spin" aria-hidden />
                      ) : (
                        <Trash2 size={11} aria-hidden />
                      )}{" "}
                      Delete
                    </button>
                    <button
                      type="button"
                      data-testid="classic-media-action-delete-cancel"
                      className="flex items-center gap-1 rounded-full border px-3 py-1.5 text-[11px] font-semibold transition hover:opacity-80"
                      style={{ borderColor: "var(--studio-border)", color: "var(--text-primary)" }}
                      onClick={() => setConfirmDelete(false)}
                    >
                      <X size={11} aria-hidden /> Cancel
                    </button>
                  </>
                )}
              </div>

              {actionNote && (
                <p className="mt-2 text-[11px] leading-4" style={{ color: "var(--text-muted)" }} data-testid="classic-media-action-note">
                  {actionNote}
                </p>
              )}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-4">
            {assets.map((asset) => (
              <button
                key={asset.id}
                type="button"
                data-testid={`classic-media-asset-${asset.id}`}
                aria-pressed={selectedId === asset.id}
                className="overflow-hidden rounded-xl border text-left transition hover:opacity-90"
                style={{
                  borderColor: selectedId === asset.id ? "var(--litt-primary)" : "var(--studio-border)",
                  backgroundColor: "var(--studio-surface)",
                }}
                onClick={() => setSelectedId(asset.id)}
                title={asset.name}
              >
                <span className="block h-28 w-full">
                  {asset.kind === "image" ? (
                    // Grid cells load a small optimizer thumbnail, not the
                    // full original — assets almost never carry a real
                    // thumbnailUrl (see lib/assets/thumbnail.ts).
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={mediaThumbnailSrc(asset)}
                      alt={asset.name}
                      className="h-full w-full object-cover"
                      loading="lazy"
                      onError={(e) => { const t = e.currentTarget; if (t.src !== asset.url) { t.src = asset.url; } else { t.style.display = "none"; } }}
                    />
                  ) : (
                    <span
                      className="flex h-full w-full items-center justify-center"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {asset.kind === "video" ? (
                        <Video size={22} aria-hidden />
                      ) : asset.kind === "music" || asset.kind === "audio" ? (
                        <Music size={22} aria-hidden />
                      ) : (
                        <ImageIcon size={22} aria-hidden />
                      )}
                    </span>
                  )}
                </span>
                <span className="block px-2.5 py-2">
                  <span className="block truncate text-[11px] font-semibold" style={{ color: "var(--text-primary)" }}>
                    {asset.name}
                  </span>
                  <span className="mt-0.5 block text-[10px]" style={{ color: "var(--text-muted)" }}>
                    {kindLabel(asset)}
                    {typeof asset.durationSeconds === "number"
                      ? ` · ${Math.floor(asset.durationSeconds / 60)}:${String(Math.round(asset.durationSeconds % 60)).padStart(2, "0")}`
                      : ""}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/* ── Studio/Work surface: empty state OR real transcript ──────── */
function StudioWorkSurface({
  messages,
  conversationId,
  busy,
  loading,
  activeAgentId,
  fallbackNotice,
  onRouteToolAction,
  onRegenerateAction,
  launchpadState,
  onFirstMissionAction,
  completion,
  onDismissCompletion,
  onUndoCompletion,
  onContinueCompletion,
  onOpenPreview,
  onPublishCompletion,
  ptyUsable = false,
  suppressEmptyState = false,
  brandNewAccount = false,
}: {
  messages: import("../stores/useStudioAgentStore").ChatMessage[];
  conversationId: string | null;
  busy: boolean;
  loading: boolean;
  activeAgentId: import("../stores/useStudioAgentStore").AgentId;
  fallbackNotice: string | null;
  onRouteToolAction: (tool: StudioTool, command?: string) => void;
  onRegenerateAction: (assistantMessageId?: string) => void;
  launchpadState: FirstMissionLaunchpadState;
  onFirstMissionAction: (action: FirstMissionActionId) => void;
  completion?: { changes: MutationSummary; previewUpdated: boolean; repaired: boolean; siteName?: string | null; awaitingPublishApproval?: boolean } | null;
  onDismissCompletion?: () => void;
  onUndoCompletion?: () => void;
  onContinueCompletion?: () => void;
  onOpenPreview?: () => void;
  /** FR-077 ready moment "Publish": the existing deploy-request path
   *  (handleDeployRequest) — the deploy still pauses at the
   *  ApprovalCard gate. */
  onPublishCompletion?: () => void;
  /** Canonical runtime truth: is the interactive PTY usable right now. */
  ptyUsable?: boolean;
  suppressEmptyState?: boolean;
  /** Layout order §4 gate: the account has no conversation history
   *  (brand-new). Only then may the welcome screen show, and only
   *  while no conversation is active. */
  brandNewAccount?: boolean;
}) {
  const isEmpty = messages.length === 0 && !loading && !suppressEmptyState;
  // "Just Chat" dismisses the welcome for this conversation only;
  // a different conversation re-evaluates the gate.
  const [welcomeDismissed, setWelcomeDismissed] = useState(false);
  useEffect(() => {
    setWelcomeDismissed(false);
  }, [conversationId]);
  const showWelcome = isEmpty && brandNewAccount && !welcomeDismissed;
  return (
    <div
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      style={{
        background: "linear-gradient(180deg, var(--studio-surface) 0%, var(--bg-main) 100%)",
      }}
      data-studio-surface
    >
      {fallbackNotice && (
        <div
          className="flex shrink-0 items-center gap-2 border-b px-3 py-2 text-[10px] font-bold"
          style={{
            borderColor: "var(--studio-border)",
            backgroundColor: "rgba(227,179,65,0.08)",
            color: "#e3b341",
          }}
        >
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" />
          {fallbackNotice}
        </div>
      )}
      {/* Jobs-only runtime strip (Larry, 2026-11-18): the run-status
          block (RUNTIME line + stage chips) used to render here, at the
          top of the chat surface, AND again in the Jobs tab — he ruled
          it lives ONLY in the Jobs tab. The Chat surface is
          conversation + composer only, so the strip no longer renders
          here in either layout. Its one home is the Jobs tab of the
          board chat panel (BoardChatPanel). */}
      {conversationId && <ChatBrowserLiveView conversationId={conversationId} />}
      {isEmpty ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          {showWelcome ? (
            <StudioWelcome
              onQuickAction={onFirstMissionAction}
              onJustChat={() => setWelcomeDismissed(true)}
            />
          ) : (
            <LiTEmptyState
              launchpadState={launchpadState}
              onPrimaryAction={onFirstMissionAction}
            />
          )}
        </div>
      ) : loading && messages.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <div
            className="h-6 w-6 animate-spin rounded-full border-2 border-t-transparent"
            style={{ borderColor: "var(--litt-primary)", borderTopColor: "transparent" }}
            aria-label="Loading conversations"
          />
        </div>
      ) : (
        <StudioTranscript
          messages={messages}
          busy={busy}
          activeAgentId={activeAgentId}
          onRouteToolAction={onRouteToolAction}
          onRegenerateAction={onRegenerateAction}
          completion={completion}
          onDismissCompletion={onDismissCompletion}
          onUndoCompletion={onUndoCompletion}
          onContinueCompletion={onContinueCompletion}
          onOpenPreview={onOpenPreview}
          onPublishCompletion={onPublishCompletion}
          // Canonical runtime truth — the ONLY consumer path for PTY
          // usability outside useProjectRuntime itself.
          ptyUsable={ptyUsable}
          // Scroll-position restore key (layout order §2).
          conversationId={conversationId}
        />
      )}
    </div>
  );
}

/* ── Media overlay host (camera/screen docks) ──────────────────── */
function MediaOverlayHost({
  cameraDock,
  screenDock,
  onCameraClose,
  onScreenClose,
  onCameraPosChange,
  onScreenPosChange,
  onCameraStatusChange,
}: {
  cameraDock: { open: boolean; pos: DockPosition };
  screenDock: { open: boolean; pos: DockPosition };
  onCameraClose: () => void;
  onScreenClose: () => void;
  onCameraPosChange: (pos: DockPosition) => void;
  onScreenPosChange: (pos: DockPosition) => void;
  onCameraStatusChange?: (status: string) => void;
}) {
  if (!cameraDock.open && !screenDock.open) return null;
  return (
    <>
      {cameraDock.open && (
        <CameraDock pos={cameraDock.pos} onClose={onCameraClose} onMove={() => onCameraPosChange(nextPos(cameraDock.pos))} onStatusChange={onCameraStatusChange} />
      )}
      {screenDock.open && (
        <ScreenDock pos={screenDock.pos} onClose={onScreenClose} onMove={() => onScreenPosChange(nextPos(screenDock.pos))} />
      )}
    </>
  );
}

function nextPos(pos: DockPosition): DockPosition {
  const order: DockPosition[] = ["top-right", "bottom-right", "bottom-left", "top-left"];
  return order[(order.indexOf(pos) + 1) % order.length];
}

function DockFrame({
  pos,
  label,
  onClose,
  onMove,
  children,
}: {
  pos: DockPosition;
  label: string;
  onClose: () => void;
  onMove: () => void;
  children?: React.ReactNode;
}) {
  const posClass =
    pos === "top-right" ? "top-2 right-2" :
    pos === "bottom-right" ? "bottom-2 right-2" :
    pos === "bottom-left" ? "bottom-2 left-2" :
    "top-2 left-2";
  return (
    <div
      // z-[10050]: the docks must sit ABOVE every other Studio overlay
      // — the mobile full-screen dock overlay is z-[10040], the diag
      // overlay z-[10030], the live-voice overlay z-[10020]. At
      // z-[10010] the camera dock opened UNDER the mobile dock overlay
      // on phones: present in the tree, Start camera unreachable
      // (live evidence 2026-12-05).
      // No fixed height: the old 180px frame clipped CameraSession's
      // live view (a 256px-wide 16:9 video ≈144px + its toolbar ≈45px
      // never fit the ~147px content box under overflow-hidden), so
      // the Snapshot/Stop controls were cut off even on desktop. The
      // frame now sizes to its content, bounded by the viewport.
      className={`fixed z-[10050] flex max-h-[78dvh] w-64 flex-col overflow-hidden rounded-xl border shadow-2xl ${posClass}`}
      style={{
        backgroundColor: "var(--studio-elevated)",
        borderColor: "var(--studio-border-strong)",
      }}
    >
      <div className="flex shrink-0 items-center gap-1 border-b px-2 py-1.5" style={{ borderColor: "var(--studio-border)" }}>
        <span className="h-1.5 w-1.5 rounded-full bg-red-500 animate-pulse" aria-hidden />
        <span className="flex-1 text-[9px] font-black uppercase tracking-wider" style={{ color: "var(--text-secondary)" }}>{label}</span>
        <button type="button" onClick={onMove} className="grid h-6 w-6 place-items-center rounded hover:bg-black/5" style={{ color: "var(--text-muted)" }} aria-label="Move dock">⇮</button>
        <button type="button" onClick={onClose} className="grid h-6 w-6 place-items-center rounded hover:bg-black/5" style={{ color: "var(--text-muted)" }} aria-label="Close dock">✕</button>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">{children}</div>
    </div>
  );
}

function CameraDock({ pos, onClose, onMove, onStatusChange }: { pos: DockPosition; onClose: () => void; onMove: () => void; onStatusChange?: (status: string) => void }) {
  return (
    <DockFrame pos={pos} label="Camera" onClose={onClose} onMove={onMove}>
      <CameraTool onStatusChange={onStatusChange} />
    </DockFrame>
  );
}

function ScreenDock({ pos, onClose, onMove }: { pos: DockPosition; onClose: () => void; onMove: () => void }) {
  return (
    <DockFrame pos={pos} label="Screen" onClose={onClose} onMove={onMove}>
      <ScreenTool />
    </DockFrame>
  );
}
