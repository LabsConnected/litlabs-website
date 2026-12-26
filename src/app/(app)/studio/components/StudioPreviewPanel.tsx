"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, Copy, Download, ExternalLink, Eye, Globe, KeyRound, Loader2, Monitor, MoreHorizontal, MousePointer2, RefreshCw, RotateCcw, Smartphone, Square, Tablet, X } from "lucide-react";
import { useClerkAuth } from "@/hooks/useClerkAuth";
import { formatSourceSummary, isRepoWorkspaceGated } from "@/lib/projects/project-source";
import { HOST_EXECUTION_DISABLED_CODE, extractEmbeddedErrorCode } from "@/lib/host-execution-guard";
import {
  HOST_EXECUTION_UNAVAILABLE_LABEL,
  HOST_EXECUTION_UNAVAILABLE_MESSAGE,
} from "@/lib/projects/runtime-state";
import { useExecutionStore } from "../stores/useExecutionStore";
import {
  useBoardPanelStatusStore,
  type BoardPanelStatus,
} from "../stores/useBoardPanelStatusStore";
import { StudioSecretsPanel } from "./StudioSecretsPanel";
import { STUDIO_EVENT_REQUEST_DEPLOY } from "@/lib/canvas/panel-actions";
import { downloadProjectExport } from "../lib/export-project";
import {
  PREVIEW_SERVICE_SLEEPING_CODE,
  PREVIEW_SERVICE_SLEEPING_MESSAGE,
  isSleptServiceText,
} from "@/lib/studio/slept-service-error";
import { noteHostExecAttempt } from "@/lib/studio/host-exec-notice";

/**
 * Preview states — the five canonical states the UI explicitly supports.
 * These are NEVER collapsed into a generic "Preview unavailable":
 *   not_started  — workspace/runtime never provisioned (auto-starts)
 *   starting      — workspace provisioning + dev server starting + health check
 *   ready         — dev server healthy, preview URL available
 *   unreachable   — runtime status check failed (terminal server down/network)
 *   failed        — startup or health check failed (reason exposed)
 *
 * Internal transitional states (loading, stale, restarting) are kept for
 * UX but map onto the canonical five for display.
 */
type PreviewState = "loading" | "not_started" | "starting" | "ready" | "stale" | "unreachable" | "failed" | "restarting";
type DeviceMode = "desktop" | "tablet" | "mobile";

export interface PreviewSelection {
  label: string;
  selector: string;
  tagName: string;
  /** Element attributes (id, class, src, href, alt, role, …) — used to
      verify source-file matches and to prefill the inspector. */
  attrs?: Record<string, string>;
  /** Computed-style subset captured at selection time. */
  styles?: Record<string, string>;
  /** Visible text content (trimmed, ≤240 chars). */
  text?: string;
  /** Full ancestor chain selector (stronger than `selector`). */
  path?: string;
  /** Rendered size at selection time. */
  rect?: { width: number; height: number };
}

const DEVICE_DIMENSIONS: Record<DeviceMode, { w: number; h: number; label: string }> = {
  desktop: { w: 0, h: 0, label: "1280 × 720" },
  tablet: { w: 768, h: 1024, label: "768 × 1024" },
  mobile: { w: 390, h: 844, label: "390 × 844" },
};

/** Runtime status indicator color by state. */
const STATUS_DOT_COLOR: Record<PreviewState, string> = {
  loading: "var(--color-accent)",
  starting: "#e3b341",
  restarting: "#e3b341",
  ready: "#48EE38",
  stale: "#e3b341",
  unreachable: "#6b7280",
  failed: "#EF4444",
  not_started: "#6b7280",
};

/**
 * Startup phase for the staged loading display. The runtime reports one
 * aggregated "starting" state — the only HONEST distinctions derivable from
 * the existing status logic are:
 *   provision  — the workspace lifecycle itself is still provisioning
 *                (workspaceStatus "preparing"/"provisioning")
 *   devserver  — workspace provisioning is done (workspaceStatus "ready")
 *                while the runtime still reports "starting"
 * "Health check" is never marked current: nothing in the status payload
 * distinguishes it, so it stays upcoming until the preview is ready.
 * null means the stage cannot be distinguished — the panel then renders the
 * single honest "Preparing preview…" state instead of inventing stages.
 */
type StartPhase = "provision" | "install" | "build" | "devserver" | null;

/**
 * Workspace content truth, as reported by /api/studio-projects/[id]/workspace-state.
 * Tri-state on purpose — "unknown" is a real, blocking state:
 *   unknown     — the lookup is in flight (or was never run). Auto-start is
 *                 BLOCKED. A `state !== "not_started"`-only check treats the
 *                 pre-load `null` as permission to start, which fires a
 *                 preview for an untouched project before we know the truth.
 *   has_content — the project carries real user/build output; normal
 *                 auto-start is allowed.
 *   no_content  — brand-new/untouched workspace, or the lookup failed. Auto-start
 *                 stays blocked (fail-safe: never boot a preview that would only
 *                 serve the starter welcome screen or a default page).
 */
type WorkspaceTruth = "unknown" | "has_content" | "no_content";
const START_STAGES = ["Provision", "Dev server"] as const;
/** Production-build starts have two more real stages (health-fix):
    the runtime's own [preview] log lines mark them, so the panel can
    show Install and Build instead of sitting on "Dev server" through
    a 30-minute install+build. */
const PROD_START_STAGES = ["Provision", "Install", "Build", "Server"] as const;
const START_PHASE_ORDER: Record<string, number> = { provision: 0, install: 1, build: 2, devserver: 3 };
/** A not_started preview with nothing in flight must fail visibly after this. */
const STUCK_NOT_STARTED_MS = 20000;
/** How long the preview URL gets to answer before "ready" is rejected. */
const FRAME_PROBE_TIMEOUT_MS = 20000;

function deriveStartPhase(state: PreviewState, workspaceStatus: string | null, runtimeStatusRaw: string | null, payload?: PreviewPayload | null): StartPhase {
  if (state !== "starting" && state !== "restarting") return null;
  // A restart re-starts the dev server; provisioning is not repeated.
  if (state === "restarting") return "devserver";
  if (workspaceStatus === "preparing" || workspaceStatus === "provisioning") return "provision";
  if (payload?.serveMode === "production-build" && workspaceStatus === "ready" && runtimeStatusRaw === "starting") {
    // The latest phase signal in the runtime's own logs wins: scan
    // from the end so a later stage supersedes an earlier one.
    const logs = Array.isArray(payload.logs) ? (payload.logs as string[]) : [];
    for (let i = logs.length - 1; i >= 0; i--) {
      const line = logs[i];
      if (typeof line !== "string") continue;
      if (line.includes("in sandbox on port")) return "devserver";
      if (line.includes("Building production bundle")) return "build";
      if (line.includes("Installing dependencies")) return "install";
    }
    return "install";
  }
  if (workspaceStatus === "ready" && runtimeStatusRaw === "starting") return "devserver";
  return null;
}

interface PreviewPayload {
  runtimeStatus?: unknown;
  previewUrl?: unknown;
  runtimeError?: unknown;
  runtimeErrorCode?: unknown;
  framework?: unknown;
  developmentCommand?: unknown;
  packageManager?: unknown;
  serveMode?: unknown;
  logs?: unknown;
  port?: unknown;
}

function describePreviewElement(element: HTMLElement): string {
  const explicitLabel = element.getAttribute("aria-label") || element.getAttribute("data-testid") || element.getAttribute("role");
  if (explicitLabel) return explicitLabel.replace(/[-_]/g, " ").replace(/\s+/g, " ").trim();
  const semanticLabels: Record<string, string> = {
    nav: "Navigation",
    header: "Header",
    main: "Main content",
    footer: "Footer",
    form: "Form",
    button: "Button",
    a: "Link",
    img: "Image",
    h1: "Heading",
    h2: "Heading",
    section: "Section",
  };
  if (semanticLabels[element.tagName.toLowerCase()]) return semanticLabels[element.tagName.toLowerCase()];
  const text = element.textContent?.replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 42) : element.tagName.toLowerCase();
}

const PREVIEW_ATTR_PROPS = ["id", "class", "data-testid", "src", "href", "alt", "role", "aria-label", "type", "name", "value", "placeholder"];
const PREVIEW_STYLE_PROPS = ["color", "background-color", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "text-align", "padding", "margin", "display", "gap", "justify-content", "align-items", "border", "border-radius", "width", "height", "opacity"];

function isRecordMap(value: unknown): value is Record<string, string> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRect(value: unknown): value is { width: number; height: number } {
  return typeof value === "object" && value !== null
    && typeof (value as { width?: unknown }).width === "number"
    && typeof (value as { height?: unknown }).height === "number";
}

/** Element identity + current styles for the same-origin selection path
    (the cross-origin inspector.ts payload mirrors this shape). */
function previewElementDetails(element: HTMLElement): Pick<PreviewSelection, "attrs" | "styles" | "text" | "path" | "rect"> {
  const attrs: Record<string, string> = {};
  for (const name of PREVIEW_ATTR_PROPS) {
    const value = element.getAttribute(name);
    if (value != null && value !== "") attrs[name] = value.slice(0, 200);
  }
  const styles: Record<string, string> = {};
  try {
    const computed = window.getComputedStyle(element);
    for (const prop of PREVIEW_STYLE_PROPS) {
      const value = computed.getPropertyValue(prop);
      if (value) styles[prop] = value.slice(0, 120);
    }
  } catch { /* detached element */ }
  const text = (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim().slice(0, 240);
  const pathParts: string[] = [];
  let current: HTMLElement | null = element;
  while (current && current.tagName && pathParts.length < 8) {
    const tag = current.tagName.toLowerCase();
    const parent: HTMLElement | null = current.parentElement;
    const siblings = parent ? Array.from(parent.children).filter((c: Element) => c.tagName === current!.tagName) : [];
    const index = siblings.indexOf(current) + 1;
    pathParts.unshift(`${tag}${siblings.length > 1 ? `:nth-of-type(${index})` : ""}`);
    current = parent;
  }
  let rect = { width: 0, height: 0 };
  try {
    const r = element.getBoundingClientRect();
    rect = { width: Math.round(r.width), height: Math.round(r.height) };
  } catch { /* detached */ }
  return { attrs, styles, text, path: pathParts.join(" > ").slice(0, 600), rect };
}

function selectorForPreviewElement(element: HTMLElement): string {
  if (element.id) return `#${element.id}`;
  const testId = element.getAttribute("data-testid");
  if (testId) return `[data-testid=\"${testId}\"]`;
  const parts: string[] = [];
  let current: HTMLElement | null = element;
  while (current && current.tagName.toLowerCase() !== "body" && parts.length < 4) {
    const tag = current.tagName.toLowerCase();
    const currentTagName = current.tagName;
    const parent: HTMLElement | null = current.parentElement;
    const siblings: Element[] = parent ? Array.from(parent.children).filter((child: Element) => child.tagName === currentTagName) : [];
    const index = siblings.indexOf(current) + 1;
    parts.unshift(`${tag}${siblings.length > 1 ? `:nth-of-type(${index})` : ""}`);
    current = parent;
  }
  return parts.join(" > ") || element.tagName.toLowerCase();
}

function statusFromPayload(payload: PreviewPayload, workspaceStatus: string | null): { state: PreviewState; url: string | null; error: string | null; errorCode: string | null } {
  const runtimeStatus = typeof payload.runtimeStatus === "string" ? payload.runtimeStatus : "stopped";
  const url = typeof payload.previewUrl === "string" && payload.previewUrl ? payload.previewUrl : null;
  const error = typeof payload.runtimeError === "string" && payload.runtimeError ? payload.runtimeError : null;
  // The structured field wins; when a server path omits it, recover the
  // code embedded in the message text itself (the terminal-server's 503
  // body survives storage only as serialized text — see
  // extractEmbeddedErrorCode). Without this, a HOST_EXECUTION_DISABLED
  // failure arriving on a code-less payload poses as a generic crash.
  const errorCode = typeof payload.runtimeErrorCode === "string" && payload.runtimeErrorCode ? payload.runtimeErrorCode : extractEmbeddedErrorCode(error);
  if (runtimeStatus === "ready" && url) return { state: "ready", url, error: null, errorCode: null };
  // A slept preview service is availability, not a failed start. Older
  // stored payloads may carry Railway's raw edge JSON with no code;
  // classify it here so the pane shows plain copy and a Retry re-check.
  if (errorCode === PREVIEW_SERVICE_SLEEPING_CODE || isSleptServiceText(error)) {
    return {
      state: "unreachable",
      url: null,
      error: PREVIEW_SERVICE_SLEEPING_MESSAGE,
      errorCode: PREVIEW_SERVICE_SLEEPING_CODE,
    };
  }
  if (runtimeStatus === "starting") return { state: "starting", url, error, errorCode };
  if (runtimeStatus === "restarting") return { state: "restarting", url, error, errorCode };
  if (runtimeStatus === "failed") return { state: "failed", url, error: error ?? "The preview failed to start", errorCode };
  if (runtimeStatus === "unreachable") return { state: "unreachable", url, error: error ?? "Preview runtime is unreachable", errorCode };
  if (runtimeStatus === "not_started") return { state: "not_started", url, error, errorCode };
  if (["preparing", "provisioning"].includes(workspaceStatus ?? "")) return { state: "starting", url, error, errorCode };
  if (workspaceStatus === "failed" || workspaceStatus === "error") return { state: "failed", url, error: error ?? "Workspace preparation failed", errorCode };
  if (runtimeStatus === "stopped") {
    // Workspace exists but dev server isn't running — treat as not_started so
    // the auto-start flow kicks in (it's idempotent for an existing workspace).
    return { state: "not_started", url, error, errorCode };
  }
  if (workspaceStatus !== "ready") return { state: "not_started", url, error, errorCode };
  return { state: "unreachable", url, error, errorCode };
}

/**
 * Server error text is log material, not UI copy: some failure paths
 * persist the terminal-server's raw response body inside the message
 * (e.g. `Workspace prepare failed (503): {"error":"…","code":"…"}`), and
 * rendering that verbatim dumps machine JSON on the user (Larry's
 * production screenshot, 2026-11-10). Serialized payloads map to null so
 * each state's existing human fallback sentence takes over; plain
 * human-readable messages pass through untouched. The raw text remains
 * available server-side (the project's stored runtime/workspace error
 * and the terminal-server logs) — it just never renders in this pane.
 */
function humanizePreviewError(error: string | null): string | null {
  if (!error) return null;
  if (isSleptServiceText(error) || error.includes(PREVIEW_SERVICE_SLEEPING_CODE)) {
    return PREVIEW_SERVICE_SLEEPING_MESSAGE;
  }
  const trimmed = error.trim();
  const looksSerialized =
    /\{\s*"(error|code|status|message|request_id)"\s*:/.test(trimmed) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"));
  return looksSerialized ? null : error;
}

export default function StudioPreviewPanel({
  projectId,
  projectName,
  repositoryName,
  branch,
  workspaceStatus,
  sourceKind = null,
  sourceStatus = null,
  versionControl = "none",
  refreshKey = 0,
  startGraceMs = STUCK_NOT_STARTED_MS,
  lastRunFailureNote = null,
  onSelectionChange,
  onViewLogs,
  lockSelection = false,
  inspectorTool = "select",
  snapEnabled = true,
  onBridgeMessage,
  maximizeScope = "viewport",
}: {
  projectId: string | null;
  projectName: string | null;
  /** Connected GitHub repository ("owner/repo"), or null. OPTIONAL. */
  repositoryName: string | null;
  branch: string | null;
  workspaceStatus: string | null;
  /** Who owns the durable source: LiTT ("managed") or GitHub. */
  sourceKind?: "managed" | "github" | null;
  /** Provisioning state of the source itself. */
  sourceStatus?: "provisioning" | "ready" | "error" | "needs_setup" | "unavailable" | null;
  /** Whether the workspace has a Git repository. Managed projects do. */
  versionControl?: "git" | "none";
  refreshKey?: number;
  /** How long a not_started preview may sit idle before it fails visibly. Overridable for tests. */
  startGraceMs?: number;
  /**
   * Why the project's last build run failed (the failed message's own
   * words), when it did. Lets the starter-template state say the build
   * failed — and why — instead of presenting the scaffold as a site.
   */
  lastRunFailureNote?: string | null;
  onSelectionChange?: (selection: PreviewSelection | null) => void;
  /** "View logs" on the failure surface (Kimi wiring item 1): the board
   *  binding summons the Terminal / Logs panel. Absent outside the
   *  board — the failure surface then falls back to this panel's own
   *  logs strip when it has lines. */
  onViewLogs?: () => void;
  /** Canvas mode: selection stays on regardless of the toolbar toggle. */
  lockSelection?: boolean;
  /** Active canvas tool forwarded to the in-frame inspector bridge. */
  inspectorTool?: "select" | "pan" | "edit";
  /** Whether in-frame drag/resize gestures snap to alignment lines. */
  snapEnabled?: boolean;
  /** Every recognized bridge message (select/hover/geometry-commit/…). */
  onBridgeMessage?: (type: string, payload: unknown) => void;
  /**
   * Where this panel's own Maximize goes (walk fix, 2026-12-18).
   * "viewport" (default) keeps the original behavior: the panel
   * escapes to a fixed full-screen layer — right for the floating
   * PiP home. "container" keeps the maximized panel INSIDE its
   * positioned ancestor (the Board window): as a Board panel the
   * viewport layer slid under shell chrome that outranks z-300 and
   * let the chat column cover the preview's left side, cutting the
   * headline. The Board instance passes "container"; every other
   * home is unchanged.
   */
  maximizeScope?: "viewport" | "container";
}) {
  const { getToken } = useClerkAuth();
  const [state, setState] = useState<PreviewState>(projectId ? "loading" : "not_started");
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  // Refusal code reported by the workspace-state lookup (its
  // workspaceErrorCode field, recovered server-side from the stored
  // workspaceError). The preview payload does not reliably carry the
  // code: the preview GET threads it only when the stored workspace
  // status/error still carry it, and this panel's own timeout paths null
  // errorCode when they force "failed" — on Larry's production path the
  // pane settled code-less as a generic failure with a futile Restart.
  // The workspace-state lookup runs on every mount and names the
  // refusal directly; hostExecBlocked below consumes both channels.
  const [workspaceRefusalCode, setWorkspaceRefusalCode] = useState<string | null>(null);
  // Render-time mirror of hostExecKnown (derived below) for the async
  // prepare path: preparePreview is defined before the derivation, so
  // it reads this ref to refuse a prepare that can never succeed.
  const hostExecKnownRef = useRef(false);
  const [frameKey, setFrameKey] = useState(0);
  const [deviceMode, setDeviceMode] = useState<DeviceMode>("desktop");
  const [maximized, setMaximized] = useState(false);
  const [framework, setFramework] = useState<string | null>(null);
  const [devCommand, setDevCommand] = useState<string | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [logsOpen, setLogsOpen] = useState(false);
  const [iframeFailed, setIframeFailed] = useState(false);
  const [urlCopied, setUrlCopied] = useState(false);
  // Style-probe result from the injected inspector script: whether the
  // preview page intends Tailwind (browser CDN) and whether its utilities
  // actually applied. A Tailwind-intended page that renders unstyled (the
  // v4 @import trap) must never keep the green "Preview ready" badge.
  const [styleProbe, setStyleProbe] = useState<{ tailwindDetected: boolean; styled: boolean } | null>(null);
  const [selectionMode, setSelectionMode] = useState(true);
  // Canvas hosts (Design surface) lock selection on and drive the
  // in-frame tool/snap state through props rather than the toolbar.
  const effectiveSelectionMode = lockSelection || selectionMode;
  const inspectorToolRef = useRef(inspectorTool);
  const snapEnabledRef = useRef(snapEnabled);
  const onBridgeMessageRef = useRef(onBridgeMessage);
  // Refs mirror the latest props for the postMessage bridge callbacks,
  // which outlive individual renders (attachSelection, message handler).
  useEffect(() => {
    inspectorToolRef.current = inspectorTool;
    snapEnabledRef.current = snapEnabled;
    onBridgeMessageRef.current = onBridgeMessage;
  }, [inspectorTool, snapEnabled, onBridgeMessage]);
  const [selectedElement, setSelectedElement] = useState<PreviewSelection | null>(null);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [menuMaxHeight, setMenuMaxHeight] = useState<number | null>(null);
  // Panel-based menu height cap (PR #1376 review): a viewport-based
  // cap (100dvh) still overflows when the Board panel itself is
  // shorter than the viewport — BoardPanel clips overflow, so the
  // menu's scroll area extended past the panel bottom and the last
  // actions could never scroll into view. Measure the actual space
  // from the toolbar's bottom edge to the panel's bottom edge
  // (minus the 6px menu offset and an 8px bottom margin), cap at
  // 28rem, and re-measure on panel/toolbar resize while open.
  useLayoutEffect(() => {
    if (!menuOpen) return;
    const measure = () => {
      const panel = panelRef.current;
      const toolbar = toolbarRef.current;
      if (!panel || !toolbar) return;
      const panelRect = panel.getBoundingClientRect();
      if (panelRect.height <= 0) return;
      const available = panelRect.bottom - toolbar.getBoundingClientRect().bottom - 14;
      setMenuMaxHeight(Math.min(448, Math.max(0, available)));
    };
    measure();
    window.addEventListener("resize", measure);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measure);
      if (panelRef.current) observer.observe(panelRef.current);
      if (toolbarRef.current) observer.observe(toolbarRef.current);
    }
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [menuOpen]);
  // Escape ownership (PR #1376 review): CommandStudio's Board Escape
  // handler defers to any open [role="menu"], but this menu's own
  // onKeyDown only fires with focus inside it — focus stays on the
  // More button after a click, so Escape dead-ended (menu stayed
  // open, Board never closed). While open, the menu owns Escape at
  // window capture: close, swallow the event so the Board handler
  // does not also fire, and return focus to the More button. A
  // second Escape then reaches the Board handler as before.
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setMenuOpen(false);
      moreButtonRef.current?.focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [menuOpen]);
  const [startPhase, setStartPhase] = useState<StartPhase>(null);
  // Serve mode reported by the runtime's status payloads (health-fix):
  // a production-build start gets the longer poll bound and the
  // Install/Build stages; dev starts keep the existing behavior.
  const [serveMode, setServeMode] = useState<"dev" | "production-build">("dev");
  // Content truth gates auto-start. Starts as "unknown" (blocking) so the
  // very first render can never auto-start on an unresolved truth.
  const [workspaceTruth, setWorkspaceTruth] = useState<WorkspaceTruth>("unknown");
  // Raw workspace-state content facts (same lookup as workspaceTruth):
  // `starterContent` = the entry page is still the seeded welcome
  // scaffold; `touched` = real activity beyond the seed commit. Null
  // until the lookup resolves — starter labeling waits for the truth
  // rather than guessing.
  const [workspaceContent, setWorkspaceContent] = useState<{ touched: boolean; starterContent: boolean; unfinishedDraft: boolean; unfinishedDraftReason: string | null } | null>(null);
  // ACC-01 F3: bumped on every completed preview-status load. The
  // workspace-state effect keys on it so the starter/content truth is
  // refetched whenever the panel learns anything new about the runtime
  // — a status transition dep alone can be collapsed by React batching
  // when starting → ready land in the same tick.
  const [statusTick, setStatusTick] = useState(0);
  // Project secrets editor (Clerk keys for the preview runtime). Toggled
  // from the toolbar; auto-opened from the auth-config error CTA.
  const [secretsOpen, setSecretsOpen] = useState(false);
  // Source-export (ZIP) state — single-flight; the notice strip shows the
  // server's real outcome (downloaded filename / error), never fake success.
  const [exporting, setExporting] = useState(false);
  const [exportNotice, setExportNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const selectionCleanupRef = useRef<(() => void) | null>(null);
  const selectedElementRef = useRef<PreviewSelection | null>(null);
  const selectedNodeRef = useRef<HTMLElement | null>(null);
  const selectedNodeStyleRef = useRef<{ outline: string; outlineOffset: string; boxShadow: string } | null>(null);
  // Cross-origin inspector bridge state. The preview iframe is served from
  // the terminal-server host, so iframe.contentDocument is inaccessible;
  // the proxy injects a postMessage bridge (terminal-server/preview/
  // inspector.ts) that reports hover/select events instead.
  const bridgeRef = useRef<{ origin: string; token: string; ready: boolean; target: Window | null } | null>(null);
  const bridgeTimerRef = useRef<number | null>(null);
  // Single-flight guard: ensures only one preview start is in flight at a
  // time. Mobile rerenders and rapid prop changes cannot launch duplicate
  // runtimes. The guard persists across renders (useRef) and is checked at
  // the start of preparePreview and auto-start.
  const startInFlightRef = useRef(false);
  // Track which projectId we've auto-started for so we don't re-trigger on
  // every render of the same project (e.g. after it reaches "ready").
  const autoStartedForRef = useRef<string | null>(null);
  // Sequence counter for status fetches — late responses from an older
  // request must never overwrite newer state.
  const statusSeqRef = useRef(0);
  // Bounded startup polling: a start that never resolves must become a
  // terminal failure, never an infinite spinner.
  const startPollAttemptsRef = useRef(0);
  // A status request is in flight: the poller must not stack another one on
  // top (each new request supersedes the previous, so a slow API would never
  // get a response applied).
  const statusInFlightRef = useRef(false);
  // Once the slept service answers, automatic status/probe/iframe loads
  // stop. Only the visible manual Retry may check again.
  const previewSleepingRef = useRef(false);
  const MAX_START_POLL_ATTEMPTS = 420; // 420 × 3s ≈ 21 min — with the terminal's async accept (C3/C4), the poll is the start's verdict channel, so its window must cover the terminal's own worst case: sandbox install budget (900s) + start health-probe window (120s) + provision/launch slack. The old 110 (≈330s, matched to the start-POST budget) declared "took too long" over starts that were still legitimately installing.
  // Production-build starts carry one more server phase the dev
  // window never priced: the build itself (≤900s) plus the longer
  // production health window (300s). 900 × 3s = 45 min covers
  // provision (480s) + install (900s) + build (900s) + health (300s)
  // with slack; the old 420 declared "took too long" ~19 min before
  // a legitimate production start could finish (health-fix).
  const PROD_MAX_START_POLL_ATTEMPTS = 900;
  const maxStartPollAttempts = serveMode === "production-build" ? PROD_MAX_START_POLL_ATTEMPTS : MAX_START_POLL_ATTEMPTS;
  // Which project this panel is showing right now, and a token per start
  // attempt: late results for a previous project are discarded, not applied.
  const activeProjectRef = useRef<string | null>(projectId);
  const startTokenRef = useRef(0);
  // Whether the preview URL actually answers. "Preview ready" is only shown
  // once this is "ok" — a runtime that reports ready over a 404 is not ready.
  const [frameCheck, setFrameCheck] = useState<"checking" | "ok" | "failed">("checking");
  const [frameError, setFrameError] = useState<string | null>(null);
  const probedUrlRef = useRef<string | null>(null);
  // Set by the files-changed handler so the next status check that reports
  // ready also reloads the iframe (a "stale" preview must actually refresh).
  const reloadFrameOnNextReadyRef = useRef(false);

  const postInspectorCommand = useCallback((type: string, extra?: Record<string, unknown>) => {
    const bridge = bridgeRef.current;
    if (!bridge?.target) return;
    try {
      bridge.target.postMessage({ source: "litt-inspector", type, token: bridge.token, ...(extra ?? {}) }, bridge.origin);
    } catch {
      // Frame navigated away mid-flight — the next load re-attaches.
    }
  }, []);

  /** Push the current tool/snap state into the frame (idempotent). */
  const pushInspectorState = useCallback(() => {
    postInspectorCommand("tool", { tool: inspectorToolRef.current });
    postInspectorCommand("snap", { enabled: snapEnabledRef.current });
  }, [postInspectorCommand]);

  // Prop-driven tool/snap changes reach the frame immediately; the
  // "ready" handshake inside attachSelection re-sends them after reloads.
  useEffect(() => {
    pushInspectorState();
  }, [inspectorTool, snapEnabled, pushInspectorState]);

  const clearSelection = useCallback((notify = true) => {
    postInspectorCommand("clear");
    if (!selectedNodeRef.current && !selectedElementRef.current) return;
    if (selectedNodeRef.current && selectedNodeStyleRef.current) {
      selectedNodeRef.current.style.outline = selectedNodeStyleRef.current.outline;
      selectedNodeRef.current.style.outlineOffset = selectedNodeStyleRef.current.outlineOffset;
      selectedNodeRef.current.style.boxShadow = selectedNodeStyleRef.current.boxShadow;
    }
    selectedNodeRef.current = null;
    selectedNodeStyleRef.current = null;
    selectedElementRef.current = null;
    setSelectedElement(null);
    if (notify) onSelectionChange?.(null);
  }, [onSelectionChange, postInspectorCommand]);

  const attachSelection = useCallback(() => {
    selectionCleanupRef.current?.();
    selectionCleanupRef.current = null;
    if (!effectiveSelectionMode) return;
    let documentInFrame: Document | null = null;
    try {
      documentInFrame = iframeRef.current?.contentDocument ?? null;
    } catch {
      documentInFrame = null;
    }

    if (!documentInFrame) {
      // Static previews can NEVER answer the bridge handshake: the frame
      // is sandboxed to an opaque origin (no allow-same-origin — that
      // sandbox is the security boundary for user content, see
      // PREVIEW_SECURITY_HEADERS in the /api/preview route) and the
      // static route injects no inspector. Say so immediately and
      // precisely instead of timing out a doomed handshake and reporting
      // a generic failure that reads as transient (wave-3 Finding 5).
      // Cross-origin preview (the normal case — previews are served by the
      // terminal-server host). Try the injected inspector bridge; if the
      // frame is not instrumented the bridge never answers and we report
      // selection as unavailable rather than pretending it works.
      let origin: string;
      let token: string;
      try {
        // Static previews are opaque-origin ("null"): the injected
        // inspector answers postMessage with targetOrigin "*", gated
        // by the per-attach token verified on every reply.
        const parsed = new URL(previewUrl ?? "", window.location.href);
        origin = framework === "static" ? "*" : parsed.origin;
        token = parsed.searchParams.get("token") ?? "";
      } catch {
        setSelectionError("Element selection is unavailable for this preview.");
        return;
      }
      const target = iframeRef.current?.contentWindow ?? null;
      if (!target) {
        setSelectionError("Element selection is unavailable for this preview.");
        return;
      }
      const bridge = { origin, token, ready: false, target };
      bridgeRef.current = bridge;
      const onMessage = (event: MessageEvent) => {
        if (bridgeRef.current !== bridge) return;
        if (event.source !== bridge.target || (bridge.origin === "*" ? event.origin !== "null" : event.origin !== bridge.origin)) return;
        const data = event.data as { source?: unknown; type?: unknown; token?: unknown; payload?: unknown } | null;
        if (!data || data.source !== "litt-inspector" || typeof data.type !== "string" || data.token !== token) return;
        if (data.type === "ready") {
          bridge.ready = true;
          if (bridgeTimerRef.current) {
            window.clearTimeout(bridgeTimerRef.current);
            bridgeTimerRef.current = null;
          }
          setSelectionError(null);
          pushInspectorState();
          return;
        }
        onBridgeMessageRef.current?.(data.type, data.payload);
        if (data.type === "select") {
          const p = data.payload as Record<string, unknown> | null;
          if (p && typeof p.label === "string" && typeof p.selector === "string" && typeof p.tagName === "string") {
            const nextSelection: PreviewSelection = {
              label: p.label.slice(0, 120),
              selector: p.selector.slice(0, 400),
              tagName: p.tagName.slice(0, 40),
              ...(isRecordMap(p.attrs) ? { attrs: p.attrs } : {}),
              ...(isRecordMap(p.styles) ? { styles: p.styles } : {}),
              ...(typeof p.text === "string" ? { text: p.text.slice(0, 240) } : {}),
              ...(typeof p.path === "string" ? { path: p.path.slice(0, 600) } : {}),
              ...(isRect(p.rect) ? { rect: p.rect } : {}),
            };
            selectedElementRef.current = nextSelection;
            setSelectedElement(nextSelection);
            onSelectionChange?.(nextSelection);
          }
        }
      };
      window.addEventListener("message", onMessage);
      // "enable" doubles as the handshake: the injected script replies
      // "ready" on receipt. No reply within the window means the preview
      // is not instrumented (external URL, CSP block, older terminal
      // server) — surface that truthfully.
      try {
        target.postMessage({ source: "litt-inspector", type: "enable", token }, origin);
        pushInspectorState();
      } catch {
        // Frame navigated away; the load handler will re-attach.
      }
      bridgeTimerRef.current = window.setTimeout(() => {
        bridgeTimerRef.current = null;
        if (!bridge.ready) {
          setSelectionError("Element selection is unavailable for this preview.");
        }
      }, 2500);
      selectionCleanupRef.current = () => {
        window.removeEventListener("message", onMessage);
        if (bridgeTimerRef.current) {
          window.clearTimeout(bridgeTimerRef.current);
          bridgeTimerRef.current = null;
        }
        bridgeRef.current = null;
      };
      return;
    }

    // Same-origin preview — direct DOM instrumentation.
    setSelectionError(null);
    const handleClick = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const element = (target.closest("nav,header,main,section,footer,form,button,a,[role]") ?? target) as HTMLElement;
      event.preventDefault();
      event.stopPropagation();
      clearSelection(false);
      selectedNodeRef.current = element;
      selectedNodeStyleRef.current = {
        outline: element.style.outline,
        outlineOffset: element.style.outlineOffset,
        boxShadow: element.style.boxShadow,
      };
      element.style.outline = "2px solid #9b4dff";
      element.style.outlineOffset = "2px";
      element.style.boxShadow = "0 0 0 4px rgba(155,77,255,0.16)";
      const nextSelection: PreviewSelection = {
        label: describePreviewElement(element),
        selector: selectorForPreviewElement(element),
        tagName: element.tagName.toLowerCase(),
        ...previewElementDetails(element),
      };
      selectedElementRef.current = nextSelection;
      setSelectedElement(nextSelection);
      onSelectionChange?.(nextSelection);
    };
    documentInFrame.addEventListener("click", handleClick, true);
    selectionCleanupRef.current = () => documentInFrame.removeEventListener("click", handleClick, true);
  }, [clearSelection, onSelectionChange, effectiveSelectionMode, previewUrl, pushInspectorState, framework]);

  const handleIframeLoad = useCallback(() => {
    setIframeFailed(false);
    clearSelection(false);
    window.setTimeout(attachSelection, 0);
  }, [attachSelection, clearSelection]);

  useEffect(() => () => {
    selectionCleanupRef.current?.();
    clearSelection(false);
  }, [clearSelection]);

  const authHeaders = useCallback(async (): Promise<HeadersInit> => {
    const token = await getToken?.();
    return token ? { Authorization: `Bearer ${token}` } : {};
  }, [getToken]);

  const loadStatus = useCallback(async (stale = false, manual = false) => {
    if (previewSleepingRef.current && !manual) return;
    if (!projectId) {
      setState("not_started");
      setPreviewUrl(null);
      setError(null);
      clearSelection(false);
      return;
    }
    const seq = ++statusSeqRef.current;
    statusInFlightRef.current = true;
    if (stale) setState((current) => current === "ready" ? "stale" : current);
    else setState("loading");
    setIframeFailed(false);
    try {
      const response = await fetch(`/api/studio-projects/${encodeURIComponent(projectId)}/preview`, {
        cache: "no-store",
        credentials: "include",
        headers: await authHeaders(),
        // A hung status check must not wedge the panel in "loading" forever.
        signal: AbortSignal.timeout(15000),
      });
      // Ignore late responses — a newer request has already superseded this one.
      if (seq !== statusSeqRef.current) return;
      const payload = await response.json().catch(() => null) as PreviewPayload | null;
      if (seq !== statusSeqRef.current) return;
      if (!response.ok || !payload) {
        throw new Error(typeof payload?.runtimeError === "string" ? payload.runtimeError : `Preview status failed (${response.status})`);
      }
      const next = statusFromPayload(payload, workspaceStatus);
      const runtimeStatusRaw = typeof payload.runtimeStatus === "string" ? payload.runtimeStatus : null;
      if (payload.serveMode === "production-build" || payload.serveMode === "dev") {
        setServeMode(payload.serveMode);
      }
      // Display-only: pin the staged-loading indicator to what the status
      // logic can truthfully distinguish. null → the honest single state.
      setStartPhase(deriveStartPhase(next.state, workspaceStatus, runtimeStatusRaw, payload));
      setState((prevState) => {
        // Only reload iframe when transitioning from non-ready to ready,
        // or when a file change explicitly requested a refresh.
        const shouldReloadFrame =
          (next.state === "ready" && prevState !== "ready" && prevState !== "stale") ||
          (next.state === "ready" && reloadFrameOnNextReadyRef.current);
        if (shouldReloadFrame) {
          reloadFrameOnNextReadyRef.current = false;
          setFrameKey((value) => value + 1);
        }
        return next.state;
      });
      previewSleepingRef.current =
        next.errorCode === PREVIEW_SERVICE_SLEEPING_CODE;
      setPreviewUrl(next.url);
      setStatusTick((tick) => tick + 1);
      setError(next.error);
      setErrorCode(next.errorCode);
      setFramework(typeof payload.framework === "string" ? payload.framework : null);
      setDevCommand(typeof payload.developmentCommand === "string" ? payload.developmentCommand : null);
      setLogs(Array.isArray(payload.logs) ? payload.logs as string[] : []);
    } catch (loadError) {
      if (seq !== statusSeqRef.current) return;
      setState("unreachable");
      const message = loadError instanceof Error ? loadError.message : "Preview runtime is unreachable";
      if (isSleptServiceText(message) || message.includes(PREVIEW_SERVICE_SLEEPING_CODE)) {
        previewSleepingRef.current = true;
        setPreviewUrl(null);
        setError(PREVIEW_SERVICE_SLEEPING_MESSAGE);
        setErrorCode(PREVIEW_SERVICE_SLEEPING_CODE);
      } else {
        setError(humanizePreviewError(message) ?? "Preview runtime is unreachable");
        setErrorCode(extractEmbeddedErrorCode(message));
      }
    } finally {
      if (seq === statusSeqRef.current) statusInFlightRef.current = false;
    }
  }, [authHeaders, clearSelection, projectId, workspaceStatus]);

  useEffect(() => {
    // Reset auto-start tracking when the project changes so a new project
    // gets a fresh auto-start.
    autoStartedForRef.current = null;
    startPollAttemptsRef.current = 0;
    reloadFrameOnNextReadyRef.current = false;
    statusSeqRef.current++;
    setStartPhase(null);
    void loadStatus();
  }, [loadStatus]);

  // Workspace content truth. Re-read on project change and on refreshKey so a
  // first build/edit unblocks auto-start. Fails safe: any error, non-OK
  // response, or unreadable payload leaves truth at "no_content", which keeps
  // auto-start blocked rather than booting a default/welcome preview.
  useEffect(() => {
    if (!projectId) {
      setWorkspaceTruth("no_content");
      setWorkspaceContent(null);
      setWorkspaceRefusalCode(null);
      return;
    }
    let cancelled = false;
    setWorkspaceTruth("unknown");
    setWorkspaceContent(null);
    (async () => {
      try {
        const res = await fetch(`/api/studio-projects/${encodeURIComponent(projectId)}/workspace-state`, {
          cache: "no-store",
          credentials: "include",
          headers: await authHeaders(),
          signal: AbortSignal.timeout(8000),
        });
        if (cancelled) return;
        if (!res.ok) {
          setWorkspaceTruth("no_content");
          setWorkspaceRefusalCode(null);
          return;
        }
        const payload = await res.json().catch(() => null) as { scaffolded?: unknown; touched?: unknown; starterContent?: unknown; workspaceErrorCode?: unknown; unfinishedDraft?: unknown; unfinishedDraftReason?: unknown } | null;
        if (cancelled) return;
        if (!payload) {
          setWorkspaceTruth("no_content");
          setWorkspaceRefusalCode(null);
          return;
        }
        // Set the refusal BEFORE the content truth: the auto-start gate
        // reads both, and the refusal must already be visible in the
        // same render that first reports has_content.
        setWorkspaceRefusalCode(typeof payload.workspaceErrorCode === "string" && payload.workspaceErrorCode ? payload.workspaceErrorCode : null);
        // Same signal CommandStudio uses: a second git commit or a consumed
        // scaffold manifest both mean real content exists.
        const hasContent = payload.touched === true || payload.scaffolded === false;
        setWorkspaceTruth(hasContent ? "has_content" : "no_content");
        setWorkspaceContent({
          touched: payload.touched === true,
          starterContent: payload.starterContent === true,
          unfinishedDraft: payload.unfinishedDraft === true,
          unfinishedDraftReason:
            typeof payload.unfinishedDraftReason === "string" && payload.unfinishedDraftReason
              ? payload.unfinishedDraftReason
              : null,
        });
      } catch {
        if (!cancelled) {
          setWorkspaceTruth("no_content");
          setWorkspaceRefusalCode(null);
        }
      }
    })();
    return () => { cancelled = true; };
    // ACC-01 F3: `statusTick` is a dependency on purpose. The workspace
    // truth was previously fetched once at mount (plus parent-driven
    // refreshKey bumps the standalone Static View never receives), so
    // a panel opened on a brand-new project kept reporting the starter
    // scaffold forever — the header claimed "nothing has been built"
    // while the frame below it rendered the built site. Every
    // completed status load bumps the tick, so the truth is refetched
    // whenever the panel learns anything new about the runtime.
  }, [projectId, refreshKey, authHeaders, statusTick]);

  // Refresh when refreshKey prop changes (used by CodeWorkspace split view
  // and the permanent preview column's workspaceRevision prop)
  useEffect(() => {
    if (refreshKey > 0) void loadStatus(true);
  }, [loadStatus, refreshKey]);

  // Welcome-screen bridge: the blank-state preview (terminal-server/
  // workspace/welcome-screen.ts) posts `litt-welcome` messages when the user
  // taps a starter prompt or the Start Building CTA. Turn those into the
  // canonical `studio:ask-litt` event so LiTT chat opens with the prompt
  // pre-filled. The message is only honored when it comes from this panel's
  // own preview iframe — anything else is ignored.
  useEffect(() => {
    const handler = (event: MessageEvent) => {
      const frame = iframeRef.current?.contentWindow ?? null;
      if (!frame || event.source !== frame) return;
      const data = event.data as { source?: unknown; type?: unknown; prompt?: unknown } | null;
      if (!data || data.source !== "litt-welcome" || typeof data.type !== "string") return;
      if (data.type === "starter-prompt") {
        if (typeof data.prompt !== "string") return;
        const prompt = data.prompt.slice(0, 500).trim();
        if (!prompt) return;
        window.dispatchEvent(new CustomEvent("studio:ask-litt", { detail: { prompt } }));
        return;
      }
      if (data.type === "welcome-cta") {
        window.dispatchEvent(new CustomEvent("studio:ask-litt", { detail: {} }));
      }
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, []);

  // Style-probe listener: the injected inspector script reports whether
  // Tailwind utilities actually applied in the preview frame. The probe
  // runs on every frame load, so reset on previewUrl change — a stale
  // "styled" verdict must never mask a fresh unstyled page.
  useEffect(() => {
    if (!projectId || !previewUrl) return;
    setStyleProbe(null);
    let previewOrigin: string;
    try {
      previewOrigin = new URL(previewUrl, window.location.href).origin;
    } catch {
      return;
    }
    const handler = (event: MessageEvent) => {
      if (event.origin !== previewOrigin) return;
      const data = event.data as { source?: unknown; type?: unknown; token?: unknown; payload?: unknown } | null;
      if (!data || data.source !== "litt-inspector" || data.type !== "style-probe") return;
      const p = data.payload as { tailwindDetected?: unknown; styled?: unknown } | null;
      setStyleProbe({
        tailwindDetected: p?.tailwindDetected === true,
        // A malformed payload must not false-alarm: only an explicit
        // styled:false on a Tailwind-intended page counts as a failure.
        styled: p?.styled !== false,
      });
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, [projectId, previewUrl]);

  // The terminal-server proxy serves an honest error page (instead of the
  // backend's white "Cannot GET /") when the dev server 404s the entry
  // path at proxy time, and that page postMessages us. Flip the badge
  // immediately instead of waiting for the 30s status poll — the user
  // must never see "Preview ready" over a dead iframe.
  useEffect(() => {
    if (!projectId || !previewUrl) return;
    let previewOrigin: string | null = null;
    try {
      previewOrigin = new URL(previewUrl, window.location.href).origin;
    } catch {
      return;
    }
    const handler = (event: MessageEvent) => {
      if (event.origin !== previewOrigin) return;
      const data = event.data as { source?: unknown; type?: unknown } | null;
      if (!data || data.source !== "litt-preview" || data.type !== "preview-entry-missing") return;
      void loadStatus(true);
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, [projectId, previewUrl, loadStatus]);

  // Listen for file change events from CodeWorkspace or other sources.
  // This covers the standalone Preview tab which doesn't receive refreshKey.
  // A file change while the preview is live marks it stale and re-checks
  // status; when the check reports ready the iframe is actually reloaded
  // (reloadFrameOnNextReadyRef) so "stale" is a real transition, not a
  // dead end.
  useEffect(() => {
    if (!projectId) return;
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.projectId === projectId) {
        // FR-092: reload the frame and re-read workspace truth
        // immediately; do not strand the refresh behind a status
        // transition that may never come (steady-ready static view).
        reloadFrameOnNextReadyRef.current = true;
        setFrameKey((k) => k + 1);
        setStatusTick((t) => t + 1);
        void loadStatus(true);
      }
    };
    window.addEventListener("studio:files-changed", handler);
    return () => window.removeEventListener("studio:files-changed", handler);
  }, [projectId, loadStatus]);

  // The canvas ActionPanel's "Inspect element" action dispatches this event.
  // Enabling selection mode is enough — the inspector bridge enables itself
  // on iframe load, so this just turns the click-to-select UI back on.
  useEffect(() => {
    const handler = () => setSelectionMode(true);
    window.addEventListener("studio:activate-inspector", handler);
    return () => window.removeEventListener("studio:activate-inspector", handler);
  }, []);

  // Auto-poll while starting, restarting, or loading — BOUNDED. A start that
  // never resolves becomes a terminal "failed" instead of an infinite
  // spinner. The counter resets whenever the panel leaves the polling set
  // (e.g. reaching ready) or the project changes.
  useEffect(() => {
    // Only a start in progress is polled. "loading" is a single bounded request
    // (15s timeout -> unreachable); polling it re-issued the request every 3s.
    if (state !== "starting" && state !== "restarting") {
      startPollAttemptsRef.current = 0;
      return;
    }
    const interval = setInterval(() => {
      if (statusInFlightRef.current) return;
      startPollAttemptsRef.current += 1;
      if (startPollAttemptsRef.current >= maxStartPollAttempts) {
        clearInterval(interval);
        statusSeqRef.current++;
        statusInFlightRef.current = false;
        setState("failed");
        setStartPhase(null);
        setError("The preview is taking much longer than a start should. It may still be starting on the server — check the logs, or try restarting.");
        setErrorCode(null);
        return;
      }
      void loadStatus(true);
    }, 3000);
    return () => clearInterval(interval);
  }, [state, loadStatus, serveMode]);

  // Health check while ready. A dev server that dies AFTER reaching ready
  // must not keep the green "Preview ready" dot over a dead iframe.
  // Polls lightly (30s), pauses while the tab is hidden, and surfaces a
  // truthful terminal state with a working Retry if the runtime is gone.
  // Static projects skip this: no dev server to health-check.
  useEffect(() => {
    if (state !== "ready" || !projectId) return;
    if (framework === "static") return;
    let cancelled = false;
    const check = async () => {
      if (cancelled || document.hidden) return;
      try {
        const response = await fetch(`/api/studio-projects/${encodeURIComponent(projectId)}/preview`, {
          cache: "no-store",
          credentials: "include",
          headers: await authHeaders(),
          signal: AbortSignal.timeout(15000),
        });
        if (cancelled) return;
        const payload = await response.json().catch(() => null) as PreviewPayload | null;
        if (cancelled) return;
        if (!response.ok || !payload) {
          const code = typeof payload?.runtimeErrorCode === "string" ? payload.runtimeErrorCode : null;
          const message = typeof payload?.runtimeError === "string" ? payload.runtimeError : "";
          if (code === PREVIEW_SERVICE_SLEEPING_CODE || isSleptServiceText(message)) {
            previewSleepingRef.current = true;
            setState("unreachable");
            setPreviewUrl(null);
            setError(PREVIEW_SERVICE_SLEEPING_MESSAGE);
            setErrorCode(PREVIEW_SERVICE_SLEEPING_CODE);
          }
          return;
        }
        const next = statusFromPayload(payload, workspaceStatus);
        if (next.state !== "ready") {
          // The runtime died post-ready. statusFromPayload maps a stopped
          // dev server to not_started — but auto-start is already spent for
          // this project, so surface it as failed with an honest message
          // and a working Retry instead of a dead "auto-preparing" state.
          const died = next.state === "not_started";
          statusSeqRef.current++;
          const nextState = died ? "failed" : next.state;
          setState(nextState);
          setStartPhase(deriveStartPhase(nextState, workspaceStatus, typeof payload.runtimeStatus === "string" ? payload.runtimeStatus : null, payload));
          setError(died ? "The preview dev server stopped unexpectedly." : next.error);
          setErrorCode(next.errorCode);
          if (!died) setPreviewUrl(next.url);
        }
      } catch {
        // Transient network blip — stay ready; the next 30s tick retries.
        // A persistently dead runtime is caught by the iframe onError and
        // by the user-visible Retry path.
      }
    };
    const interval = setInterval(check, 30000);
    const onVisible = () => { if (!document.hidden) void check(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [state, projectId, authHeaders, workspaceStatus, framework]);

  // Keyboard shortcut: Cmd/Ctrl+R refreshes preview when the panel is focused.
  // This matches the universal "refresh" mental model without hijacking the
  // browser's native reload (we preventDefault to avoid full-page reload).
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "r" && state !== "loading" && state !== "starting" && state !== "restarting") {
        e.preventDefault();
        setFrameKey((v) => v + 1);
        void loadStatus(true);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [loadStatus, state]);

  const setPreviewPreparing = useExecutionStore((s) => s.setPreviewPreparing);

  const preparePreview = useCallback(async (opts?: { forceRestart?: boolean }) => {
    if (!projectId) return;
    // Single-flight guard: only one preview start in flight at a time.
    // Mobile rerenders and rapid prop changes cannot launch duplicate runtimes.
    if (startInFlightRef.current) return;
    // A known host-execution refusal means prepare can never succeed on
    // this deployment — no mount or handler (toolbar Restart, pane CTA,
    // auto-start, retry) may fire the doomed POST.
    if (hostExecKnownRef.current) {
      // A user-initiated start/restart that hits the refusal is an
      // attempt: resurface the sandbox notice once for this project
      // (auto-start never reaches this call on a refused project —
      // its effect returns earlier on the same verdict).
      noteHostExecAttempt(projectId);
      return;
    }
    startInFlightRef.current = true;
    // Per-call token: a start launched for a previous project must never
    // clear the in-flight flag or write state for the project now on screen.
    const startToken = ++startTokenRef.current;
    const isCurrent = () => startTokenRef.current === startToken && activeProjectRef.current === projectId;
    setState("starting");
    setError(null);
    setErrorCode(null);
    setIframeFailed(false);
    setPreviewPreparing(true);
    let isStatic = framework === "static";
    try {
      // Pre-flight status check: a remount (or a second panel instance)
      // racing the first start must NOT fire a duplicate POST. If the
      // server already reports starting/restarting/ready, adopt that
      // state and let the poll effect take over.
      try {
        const preflight = await fetch(`/api/studio-projects/${encodeURIComponent(projectId)}/preview`, {
          cache: "no-store",
          credentials: "include",
          headers: await authHeaders(),
          signal: AbortSignal.timeout(15000),
        });
        const preflightPayload = await preflight.json().catch(() => null) as PreviewPayload | null;
        if (!isCurrent()) return;
        if (preflight.ok && preflightPayload) {
          if (preflightPayload.framework === "static") isStatic = true;
          const adopted = statusFromPayload(preflightPayload, workspaceStatus);
          if (
            adopted.state === "starting" ||
            adopted.state === "restarting" ||
            adopted.state === "ready" ||
            adopted.errorCode === PREVIEW_SERVICE_SLEEPING_CODE
          ) {
            previewSleepingRef.current =
              adopted.errorCode === PREVIEW_SERVICE_SLEEPING_CODE;
            setState(adopted.state);
            setPreviewUrl(adopted.url);
            setError(adopted.error);
            setErrorCode(adopted.errorCode);
            return;
          }
        }
      } catch {
        // Pre-flight is best-effort — a failed check falls through to POST.
      }
      if (!isCurrent()) return;
      if (isStatic) {
        // The server rejects POST /preview for static projects by design (400):
        // there is no dev server. "Started" means index.html is actually served.
        const staticUrl = `/api/preview/${encodeURIComponent(projectId)}/index.html`;
        const probe = await fetch(staticUrl, {
          cache: "no-store",
          credentials: "include",
          headers: await authHeaders(),
          signal: AbortSignal.timeout(15000),
        }).catch(() => null);
        if (!isCurrent()) return;
        if (probe?.ok) {
          setState("ready");
          setPreviewUrl(staticUrl);
          setError(null);
          setErrorCode(null);
          setFrameKey((value) => value + 1);
        } else {
          const probeText = probe ? await probe.text().catch(() => "") : "";
          const sleeping =
            probe?.status === 503 &&
            (probeText.includes(PREVIEW_SERVICE_SLEEPING_CODE) ||
              isSleptServiceText(probeText));
          previewSleepingRef.current = sleeping;
          setState(sleeping ? "unreachable" : "failed");
          setPreviewUrl(null);
          setError(sleeping ? PREVIEW_SERVICE_SLEEPING_MESSAGE : probe?.status === 404 ? "Nothing to preview yet — this project has no index.html built. Build it in chat, then Retry." : probe ? `index.html is not being served for this project (HTTP ${probe.status}).` : "The static preview could not be reached. Retry to check it again.");
          setErrorCode(sleeping ? PREVIEW_SERVICE_SLEEPING_CODE : null);
        }
        return;
      }
      const response = await fetch(`/api/studio-projects/${encodeURIComponent(projectId)}/preview`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...(await authHeaders()) },
        // Round 13: an explicit Restart on a FAILED preview sends
        // { restart: true } so the web route takes the terminal's
        // force-restart path. A plain start can silently adopt a
        // wedged in-flight runtime (the start path's reuse gate),
        // which made Restart a no-op against the failure it was
        // meant to clear. Every other start sends an empty body.
        body: JSON.stringify(opts?.forceRestart ? { restart: true } : {}),
        // Starting a dev server can take a while: the web route behind
        // this POST can legitimately spend 180s provisioning plus 120s
        // starting (TERMINAL_TIMEOUTS) back-to-back — a 300s worst
        // case. The panel budget must outlast that: at 120s the
        // browser aborted starts the terminal was still completing,
        // and the rejection surfaced verbatim as "signal timed out"
        // (live failure 2026-11-15). 330s covers the route's budgets
        // plus its own non-fetch work (auth, DB writes, secrets) and
        // still terminates a start the route itself has given up on.
        // C3/C4: the terminal now ACCEPTS starts (answers once the
        // "starting" runtime is registered), so this POST normally
        // returns in seconds; 330s remains only as the outer bound,
        // and if it ever fires the catch below keeps polling instead
        // of declaring the start dead.
        signal: AbortSignal.timeout(330000),
      });
      const payload = await response.json().catch(() => null) as PreviewPayload | null;
      if (!isCurrent()) return;
      if (!response.ok) {
        // A failed start still returns a shaped payload (runtimeStatus /
        // runtimeError / runtimeErrorCode) — run it through
        // statusFromPayload so the machine code survives (wave-4
        // threading). This branch used to throw payload.runtimeError into
        // the catch below, which hard-nulled errorCode and rendered the
        // serialized server text verbatim: a HOST_EXECUTION_DISABLED
        // refusal arriving via auto-start/Restart (the production path)
        // then posed as a generic "Preview failed to start" with the raw
        // JSON as its detail and a Restart that can never succeed. Only
        // an unshaped body (no runtime fields at all) keeps the old throw.
        const shaped = payload !== null && (typeof payload.runtimeStatus === "string" || typeof payload.runtimeError === "string" || typeof payload.runtimeErrorCode === "string");
        if (!shaped) throw new Error(typeof payload?.runtimeError === "string" ? payload.runtimeError : `Preview preparation failed (${response.status})`);
        const failedNext = statusFromPayload(payload, workspaceStatus);
        previewSleepingRef.current =
          failedNext.errorCode === PREVIEW_SERVICE_SLEEPING_CODE;
        setState(failedNext.errorCode === PREVIEW_SERVICE_SLEEPING_CODE ? "unreachable" : "failed");
        setPreviewUrl(null);
        setError(failedNext.error ?? "The preview did not start. Retry, or check that the project has an index.html.");
        setErrorCode(failedNext.errorCode);
        return;
      }
      if (!payload) throw new Error(`Preview preparation failed (${response.status})`);
      const next = statusFromPayload(payload, workspaceStatus);
      if (next.state === "not_started") {
        // A start that answers "not started" has not started. Say so with a
        // Retry instead of falling back to an indefinite "Preparing…".
        setState("failed");
        setPreviewUrl(null);
        setError(next.error ?? "The preview did not start. Retry, or check that the project has an index.html.");
        setErrorCode(next.errorCode);
        return;
      }
      setState(next.state);
      setPreviewUrl(next.url);
      setStatusTick((tick) => tick + 1);
      setError(next.error);
      setErrorCode(next.errorCode);
      if (next.state === "ready") setFrameKey((value) => value + 1);
    } catch (prepareError) {
      if (!isCurrent()) return;
      // Async start (C3/C4): everything that reaches this catch is a
      // TRANSPORT-class failure — the POST itself rejected (network
      // error, the 330s abort) or answered an unshaped body (an edge
      // 502/524 while the web route was still working). None of that
      // means the start failed: the terminal accepts the start and
      // completes it in the background, and the status poll is the
      // verdict channel. Shaped failures (a payload carrying
      // runtimeStatus/runtimeError) never reach here — they settle
      // above with their code intact. So: stay in "starting", clear
      // the error, and give the poll a full fresh window. The poll
      // resolves the truth — ready surfaces when the start lands, a
      // failed runtime surfaces its real error, and a start that
      // truly never landed ends at the poll bound or re-arms
      // auto-start from not_started.
      void prepareError;
      setState("starting");
      setError(null);
      setErrorCode(null);
      startPollAttemptsRef.current = 0;
    } finally {
      if (startTokenRef.current === startToken) {
        startInFlightRef.current = false;
        setPreviewPreparing(false);
      }
    }
  }, [authHeaders, projectId, setPreviewPreparing, workspaceStatus, framework]);

  // Project switch: drop everything that belonged to the previous project.
  // Keyed on the project ID only — never the display name, which is not unique.
  useEffect(() => {
    activeProjectRef.current = projectId;
    previewSleepingRef.current = false;
    startTokenRef.current++;
    startInFlightRef.current = false;
    setPreviewPreparing(false);
    setPreviewUrl(null);
    setError(null);
    setErrorCode(null);
    setWorkspaceRefusalCode(null);
    setFramework(null);
    setDevCommand(null);
    setLogs([]);
    setIframeFailed(false);
    setStyleProbe(null);
    setFrameCheck("checking");
    setFrameError(null);
    setState(projectId ? "loading" : "not_started");
  }, [projectId, setPreviewPreparing]);

  // Never an infinite "Preparing…": if nothing has started and nothing is in
  // flight after the grace period, surface a failure with a working Retry.
  useEffect(() => {
    if (state !== "not_started" || !projectId || workspaceTruth === "no_content") return;
    const timer = setTimeout(() => {
      if (startInFlightRef.current) return;
      setState("failed");
      setError("The preview did not start in time. Retry to start it again.");
      setErrorCode(null);
    }, startGraceMs);
    return () => clearTimeout(timer);
  }, [state, projectId, workspaceTruth, startGraceMs]);

  // New content (refreshKey) re-arms auto-start for a project whose first
  // attempt was spent or failed, so a later edit can recover it.
  useEffect(() => {
    if (refreshKey <= 0) return;
    if (state === "failed" || state === "not_started") autoStartedForRef.current = null;
  }, [refreshKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-start: when the preview is not_started (workspace/runtime never
  // provisioned or dev server not running), automatically start it. The
  // normal user path must NOT require pressing "Prepare preview".
  //
  // Single-flight is enforced by startInFlightRef (checked in preparePreview)
  // and autoStartedForRef (prevents re-triggering for the same project after
  // the first attempt, regardless of outcome). A ready preview does not
  // restart — auto-start only fires for the not_started state.
  //
  // workspaceTruth is a hard gate: not_started alone is NOT sufficient. Until
  // the workspace-state lookup resolves ("unknown") or reports no content, we
  // must not start a preview — otherwise the first render races the lookup and
  // boots a dev server for an untouched project.
  useEffect(() => {
    if (state !== "not_started") return;
    if (!projectId) return;
    if (workspaceTruth !== "has_content") return;
    // A refusal already told us prepare can never succeed on this
    // deployment — do not fire the doomed POST just to learn it again;
    // the refusal renders as the honest notice instead. The code can
    // arrive on EITHER channel: the workspace-state lookup
    // (workspaceRefusalCode) or the preview payload itself (errorCode).
    // #901's guard read only the first; a payload-only refusal still
    // auto-started into the wall.
    if (workspaceRefusalCode === HOST_EXECUTION_DISABLED_CODE || errorCode === HOST_EXECUTION_DISABLED_CODE) return;
    if (errorCode === PREVIEW_SERVICE_SLEEPING_CODE) return;
    if (autoStartedForRef.current === projectId) return;
    if (startInFlightRef.current) return;
    autoStartedForRef.current = projectId;
    void preparePreview();
  }, [state, projectId, preparePreview, workspaceTruth, workspaceRefusalCode, errorCode]);

  // Static projects use the static preview endpoint (no dev server).
  // Framework comes from the preview payload; "static" means HTML/CSS/JS only.
  // Use explicit /index.html so relative assets (style.css, app.js) resolve correctly.
  // ACC-01 F3: this effective URL — the one the iframe actually displays —
  // is also what Copy and Open-in-new-tab must use. Both previously used
  // the raw runtime `previewUrl`, which for a static project points at a
  // dev server that does not exist, so "Open Static View in new tab"
  // opened nothing.
  const isStaticProject = framework === "static";
  const staticPreviewUrl = isStaticProject && projectId
    ? `/api/preview/${encodeURIComponent(projectId)}/index.html`
    : null;
  const effectivePreviewUrl = isStaticProject ? staticPreviewUrl : previewUrl;

  const handleCopyUrl = useCallback(async () => {
    if (!effectivePreviewUrl) return;
    try {
      // Copy a complete URL: the static preview path is origin-relative,
      // and pasted text must carry the site address with it (Greptile,
      // PR #1103). window.open resolves relative paths on its own; the
      // clipboard cannot.
      await navigator.clipboard.writeText(new URL(effectivePreviewUrl, window.location.origin).href);
      setUrlCopied(true);
      setTimeout(() => setUrlCopied(false), 2000);
    } catch {
      // Clipboard API may be blocked — ignore silently
    }
  }, [effectivePreviewUrl]);

  const stopPreview = async () => {
    if (!projectId) return;
    const token = startTokenRef.current;
    const isCurrent = () => startTokenRef.current === token && activeProjectRef.current === projectId;
    setState("loading");
    setError(null);
    try {
      const response = await fetch(`/api/studio-projects/${encodeURIComponent(projectId)}/preview`, {
        method: "DELETE",
        credentials: "include",
        headers: await authHeaders(),
        signal: AbortSignal.timeout(15000),
      });
      if (!isCurrent()) return;
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as PreviewPayload | null;
        throw new Error(typeof payload?.runtimeError === "string" ? payload.runtimeError : `Preview stop failed (${response.status})`);
      }
      setState("not_started");
      setPreviewUrl(null);
      setError(null);
      setLogs([]);
    } catch (stopError) {
      if (!isCurrent()) return;
      setState("failed");
      setError(stopError instanceof Error ? stopError.message : "Preview stop failed");
    }
  };

  const handleHardRefresh = useCallback(() => {
    // Force iframe reload by incrementing frameKey, then re-check status
    setFrameKey((v) => v + 1);
    void loadStatus(true);
  }, [loadStatus]);

  const displayUrl = effectivePreviewUrl ? `${effectivePreviewUrl}${effectivePreviewUrl.includes("?") ? "&" : "?"}studioRefresh=${frameKey}` : null;
  const isAuthConfigError = errorCode === "preview_clerk_config_error" || errorCode === "preview_auth_config_error";
  // Wave-4 truth: a HOST_EXECUTION_DISABLED failure is the hosted service's
  // fail-closed execution policy, not a transient crash — repo-backed
  // workspaces cannot open there until a verified sandbox exists, so the
  // pane names that state and offers no restart that can never succeed.
  // The code can arrive on either of two channels: the preview payload
  // (errorCode, wave-4/#887 threading) or the workspace-state lookup
  // (workspaceRefusalCode) — the latter is the reliable carrier when the
  // preview channel settles code-less (including a not_started settle,
  // where the refusal is already known before any start is attempted).
  // Both feed this one derivation; there is no second detection path.
  const hostExecKnown = errorCode === HOST_EXECUTION_DISABLED_CODE || workspaceRefusalCode === HOST_EXECUTION_DISABLED_CODE;
  const previewSleeping = errorCode === PREVIEW_SERVICE_SLEEPING_CODE;
  // hostExecBlocked is the state-scoped presentation derivation (label,
  // detail, notice card, source line): the honest notice replaces the
  // generic failure copy only in the settled states #901 covered.
  const hostExecBlocked = hostExecKnown && (state === "failed" || state === "not_started");
  // Repo gate (B2): when the project's live workspace is not offered on
  // the hosted service, there is no preview runtime to configure — the
  // Project secrets editor (Clerk keys FOR the preview) is a dead end
  // and is not rendered at all. Known either from a refusal this session
  // (hostExecKnown) or from the canonical runtime state, which now
  // reports gated repo projects as sourceStatus "unavailable" from the
  // first poll.
  const repoWorkspaceGated = hostExecKnown || isRepoWorkspaceGated({ kind: sourceKind, status: sourceStatus });
  // The RESTART GATES, however, key on hostExecKnown in ANY state
  // (follow-up to #901, production f9ad12cd): the refusal can be known
  // while the panel sits in "unreachable" — a state hostExecBlocked
  // excludes — where the pane CTA (handleRetry → preparePreview) still
  // offered a prepare that can never succeed and the toolbar/pane
  // rendered "Restart preview" over the honest notice. Once the refusal
  // is known, no restart affordance renders and no prepare fires; the
  // toolbar Refresh (a status re-check, not a prepare) stays available.
  useEffect(() => {
    hostExecKnownRef.current = hostExecKnown;
  }, [hostExecKnown]);
  // The v4 @import trap: a Tailwind-intended preview that renders unstyled
  // must surface honestly — never a green "Preview ready" over dead CSS.
  const stylingFailed = state === "ready" && styleProbe?.tailwindDetected === true && styleProbe.styled === false;
  // An untouched project has nothing to preview yet — say so honestly instead
  // of an indefinite "Preparing your preview automatically…".
  const awaitingFirstContent = state === "not_started" && workspaceTruth === "no_content";
  const frameFailed = iframeFailed || frameCheck === "failed";
  // Raw serialized server payloads never render — see humanizePreviewError.
  const humanError = humanizePreviewError(error);
  // This panel's own status copy names the panel "Static View"
  // (Larry, 2026-11-18) — the surface's name, in both layouts. The
  // detail/body strings below keep "preview" for the dev-server
  // session and its content, which is the machinery sense, and the
  // Code panel's own preview concept is untouched.
  const label = !projectId ? "Select a project" : state === "loading" ? "Checking preview…" : state === "starting" ? "Preparing preview…" : state === "restarting" ? "Restarting dev server…" : state === "ready" ? (frameFailed ? "Preview failed to load" : stylingFailed ? "Preview styling failed to apply" : frameCheck === "ok" ? "Preview ready" : "Loading preview…") : state === "stale" ? "Preview may be stale" : state === "not_started" ? (hostExecBlocked ? HOST_EXECUTION_UNAVAILABLE_LABEL : awaitingFirstContent ? "No preview yet" : "Preview not started") : state === "unreachable" ? (previewSleeping ? "Preview service is asleep" : "Preview service is not answering") : state === "failed" ? (isAuthConfigError ? "Authentication configuration error" : hostExecBlocked ? HOST_EXECUTION_UNAVAILABLE_LABEL : "Preview failed to start") : "Preview service is not answering";
  const detail = !projectId ? "Choose an existing project or start a blank project to launch a preview." : state === "ready" && frameFailed ? (frameError ?? "The preview address did not load. Retry to check it again.") : state === "not_started" ? (hostExecBlocked ? HOST_EXECUTION_UNAVAILABLE_MESSAGE : awaitingFirstContent ? "Build something in this project and the preview will start automatically. Already have files? Start it manually." : "Preparing your preview automatically…") : state === "unreachable" ? (previewSleeping ? PREVIEW_SERVICE_SLEEPING_MESSAGE : "The preview service is not answering right now — your site and files are safe. Tap Retry to reconnect it.") : state === "starting" ? (serveMode === "production-build" ? "Provisioning the workspace, installing dependencies, and running the production build…" : "Provisioning the workspace and starting the dev server…") : state === "restarting" ? "Restarting the dev server…" : state === "stale" ? "A file changed — reloading the preview…" : state === "failed" ? (isAuthConfigError ? (humanError ?? "The Clerk secret key or publishable key is invalid, stale, or mismatched. This is NOT a generic preview failure — add both keys to this project's Studio secrets or the workspace .env.local, then restart the preview.") : hostExecBlocked ? HOST_EXECUTION_UNAVAILABLE_MESSAGE : humanError ?? "The preview failed to start. Try restarting it.") : humanError ?? "The preview surface reports only real project runtime state.";
  const dotColor = stylingFailed ? STATUS_DOT_COLOR.stale : STATUS_DOT_COLOR[state];
  const isLive = state === "ready" || state === "stale";

  // Starter-template truth (wave-3 Finding 4 — Larry's screenshot
  // 2026-11-10: a failed-build project rendered its seeded welcome
  // scaffold under a green "Preview ready"). When the entry page is
  // still the starter scaffold, the frame may still render (the welcome
  // screen's starter prompts are a real onboarding surface) but it must
  // be LABELED as the starter template everywhere — header, footer, and
  // a notice strip — never as the project's built site.
  const entryIsStarter = workspaceContent?.starterContent === true;
  const starterTouched = entryIsStarter && workspaceContent?.touched === true;
  const showStarterNotice = isLive && entryIsStarter;
  const starterDetail = lastRunFailureNote
    ? `The last build failed — ${lastRunFailureNote} Nothing has been built yet, so the preview still shows the starter template.`
    : starterTouched
      ? "This project's entry page is still the starter template — edits so far haven't replaced it. It is not a built site yet."
      : "Nothing has been built in this project yet — the preview is showing the starter template. Build something and the real preview will replace it.";
  const starterStripText = lastRunFailureNote
    ? `Starter template — the last build failed: ${lastRunFailureNote}`
    : starterTouched
      ? "Starter template — the entry page hasn't been replaced by a build yet."
      : "Starter template — nothing has been built in this project yet.";
  const displayLabel = showStarterNotice ? "Starter template — not built yet" : label;
  const displayDetail = showStarterNotice ? starterDetail : detail;
  const displayDotColor = showStarterNotice ? STATUS_DOT_COLOR.not_started : dotColor;

  // Unfinished-draft truth (Duet defect #2, 2026-12-17): the last
  // build/edit run wrote files and then failed or was stopped, and no
  // completed run has cleared the marker since. The frame may render —
  // the partial work is real and worth seeing — but it must be labeled
  // as an unfinished draft, never as the finished site. The starter
  // notice takes precedence: a project still on the scaffold has its
  // own, more specific label.
  const showDraftNotice = isLive && !entryIsStarter && workspaceContent?.unfinishedDraft === true;
  const draftStripText = workspaceContent?.unfinishedDraftReason
    ? `Unfinished draft — the last build did not finish: ${workspaceContent.unfinishedDraftReason}`
    : "Unfinished draft — the last build did not finish. What you see is partial work, not the finished site.";

  // ── Kimi wiring item 1: staged-loading timer + curtain reveal ──────
  // Elapsed time is measured from the moment THIS panel entered a start
  // state — a real measurement of the wait, never a simulated progress
  // value. It resets when the start settles.
  const isStarting = state === "starting" || state === "restarting";
  const startStampRef = useRef<number | null>(null);
  const [startElapsedMs, setStartElapsedMs] = useState(0);
  useEffect(() => {
    if (!isStarting) {
      startStampRef.current = null;
      setStartElapsedMs(0);
      return;
    }
    if (startStampRef.current === null) startStampRef.current = Date.now();
    const id = window.setInterval(() => {
      if (startStampRef.current !== null) {
        setStartElapsedMs(Date.now() - startStampRef.current);
      }
    }, 100);
    return () => window.clearInterval(id);
  }, [isStarting]);

  // Curtain-lift reveal: each transition INTO ready (from a start or a
  // failure — not ready↔stale wobble) replays one short blur→sharp lift
  // with an accent scanline. Reduced motion collapses it to a plain
  // opacity fade (globals.css kills the scanline/blur there).
  const prevStateRef = useRef(state);
  const [revealing, setRevealing] = useState(false);
  useEffect(() => {
    const prev = prevStateRef.current;
    prevStateRef.current = state;
    if (state !== "ready" || prev === "ready" || prev === "stale") return;
    setRevealing(true);
    const id = window.setTimeout(() => setRevealing(false), 460);
    return () => window.clearTimeout(id);
  }, [state]);

  // ── Kimi wiring item 2: publish this panel's own status for the
  // board header dot. The mapping reads only states this panel already
  // derives — no new data, no blended aggregate.
  const setPanelStatus = useBoardPanelStatusStore((s) => s.setPanelStatus);
  useEffect(() => {
    const status: BoardPanelStatus =
      state === "ready"
        ? frameFailed
          ? { tone: "error", label: "Preview failed to load" }
          : stylingFailed
            ? { tone: "working", label: "Preview styling failed to apply" }
            : { tone: "ready", label: "Preview ready" }
        : state === "starting"
          ? {
              tone: "working",
              label:
                startPhase === "provision"
                  ? "Provisioning workspace"
                  : startPhase === "devserver"
                    ? "Starting dev server"
                    : "Preparing preview…",
              pulse: true,
            }
          : state === "restarting"
            ? { tone: "working", label: "Restarting dev server", pulse: true }
            : state === "loading"
              ? { tone: "working", label: "Checking preview…", pulse: true }
              : state === "stale"
                ? { tone: "working", label: "Preview may be stale" }
                : state === "failed"
                  ? { tone: "error", label: "Preview failed to start" }
                  : state === "unreachable"
                    ? { tone: "error", label: previewSleeping ? "Preview service is asleep" : "Preview service is not answering" }
                    : { tone: "idle", label: "Preview not started" };
    setPanelStatus("preview", status);
  }, [state, startPhase, frameFailed, stylingFailed, previewSleeping, setPanelStatus]);
  useEffect(() => () => setPanelStatus("preview", null), [setPanelStatus]);

  // Verify the preview address answers before calling it ready. Iframes do
  // not raise onError for HTTP 404/5xx, so the probe is what catches a
  // runtime that reports ready while serving nothing.
  useEffect(() => {
    if (!isLive || !effectivePreviewUrl || previewSleeping) {
      probedUrlRef.current = null;
      return;
    }
    if (probedUrlRef.current !== effectivePreviewUrl) {
      probedUrlRef.current = effectivePreviewUrl;
      setFrameCheck("checking");
      setFrameError(null);
    }
    let cancelled = false;
    let timedOut = false;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, FRAME_PROBE_TIMEOUT_MS);
    (async () => {
      try {
        const response = await fetch(effectivePreviewUrl, { cache: "no-store", credentials: "include", signal: controller.signal });
        if (cancelled) return;
        if (response.ok) {
          setFrameCheck("ok");
          setFrameError(null);
        } else {
          const text = await response.text().catch(() => "");
          const sleeping =
            response.status === 503 &&
            (text.includes(PREVIEW_SERVICE_SLEEPING_CODE) ||
              isSleptServiceText(text));
          setFrameCheck("failed");
          if (sleeping) {
            // Stop here: unmounting the iframe ends its repeated 503
            // loads, and the plain asleep state waits for manual Retry.
            previewSleepingRef.current = true;
            setState("unreachable");
            setPreviewUrl(null);
            setError(PREVIEW_SERVICE_SLEEPING_MESSAGE);
            setErrorCode(PREVIEW_SERVICE_SLEEPING_CODE);
            setFrameError(PREVIEW_SERVICE_SLEEPING_MESSAGE);
          } else {
            setFrameError(response.status === 404
              ? "The preview address returned 404 — index.html was not found for this project."
              : `The preview address returned HTTP ${response.status}.`);
          }
        }
      } catch {
        if (cancelled) return;
        setFrameCheck("failed");
        // Round 14: a thrown fetch is two different failures wearing
        // one message. If OUR probe timer fired, the address was
        // reached but never answered in time (a black-holed upstream
        // makes the terminal proxy hang past this probe's budget).
        // Any other throw means the request never completed at all —
        // network failure or a cross-origin rejection in the browser.
        // Say which one happened; the old single "did not respond"
        // hid the distinction the diagnosis needed.
        setFrameError(timedOut
          ? "The preview address did not answer in time — it may still be starting, or the connection is stuck. Retry to check it again."
          : "The preview address could not be reached from your browser. Retry to check it again.");
      } finally {
        clearTimeout(timer);
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [isLive, effectivePreviewUrl, frameKey, previewSleeping]);

  const handleRetry = useCallback(() => {
    setFrameCheck("checking");
    setFrameError(null);
    setIframeFailed(false);
    setFrameKey((value) => value + 1);
    if (previewSleeping) {
      // Retry means "check whether it woke / actual static files are
      // ready now" — never fire a prepare POST into a service Larry
      // intentionally slept.
      previewSleepingRef.current = false;
      void loadStatus(true, true);
      return;
    }
    autoStartedForRef.current = projectId;
    // Round 13: in the failed state this button IS "Restart Static View"
    // — an explicit user restart takes the force path, not a plain
    // start that can adopt the wedged runtime. Other states keep
    // the plain start.
    void preparePreview(state === "failed" ? { forceRestart: true } : undefined);
  }, [loadStatus, preparePreview, previewSleeping, projectId, state]);

  // Export the project's publishable source as a ZIP download. Server-side
  // build — the button only reports what the endpoint actually returned.
  const handleExport = useCallback(async () => {
    if (!projectId || exporting) return;
    setExporting(true);
    setExportNotice(null);
    const result = await downloadProjectExport(projectId, getToken);
    setExporting(false);
    if (result.ok) {
      setExportNotice({
        kind: "ok",
        text: `Exported ${result.filename}${result.fileCount !== null ? ` (${result.fileCount} files)` : ""}${result.truncated ? " — truncated" : ""}`,
      });
    } else {
      setExportNotice({ kind: "err", text: result.error });
    }
  }, [projectId, exporting, getToken]);
  const sourceSummary = hostExecBlocked
    ? "Repo workspace unavailable on the hosted service"
    : formatSourceSummary({
        kind: sourceKind,
        status: sourceStatus,
        versionControl,
        branch,
        githubRepository: repositoryName,
      });

  return (
    <div ref={panelRef} className={`flex h-full min-h-0 flex-col @container ${maximized ? (maximizeScope === "container" ? "absolute inset-0 z-[300] p-3" : "fixed inset-0 z-[300] p-3") : ""}`} data-testid="studio-preview-panel" data-project-id={projectId ?? ""}>
      {/* Compact header — optimized for permanent side column.
          Container-width responsive (live defect, 2026-12-25): the old
          hidden-scrollbar horizontal scroll strip crowded/truncated the
          title and left actions off-screen with no affordance on narrow
          panels. Below 680px panel width the primary row keeps status,
          title, device mode, refresh and maximize; every secondary
          action moves into the labeled More menu below. No scroll strip,
          nothing clipped. */}
      <div ref={toolbarRef} className="relative z-20 flex shrink-0 items-center gap-1.5 border-b px-2 py-1" style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)" }} data-testid="preview-toolbar">
        {/* Runtime status dot */}
        <div
          className="h-2 w-2 shrink-0 rounded-full"
          style={{
            backgroundColor: displayDotColor,
            boxShadow: isLive ? `0 0 6px ${displayDotColor}80` : "none",
          }}
          aria-label={`Runtime status: ${displayLabel}`}
          data-testid="preview-status-dot"
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1">
            <span className="truncate text-[11px] font-bold" style={{ color: "var(--text-primary)" }} title={projectId ? `${projectName ?? "Project"} · ${projectId}` : undefined}>{projectName ?? "Static View"}</span>
            {/*
              `framework` is the RUNTIME technology (static, nextjs, vite,
              expo) — never source ownership. Titled so that "STATIC"
              sitting above the source line cannot read as "no source".
            */}
            {framework && (
              <span className="shrink-0 rounded px-1 py-0.5 text-[8px] font-bold uppercase @max-[679px]:hidden" style={{ backgroundColor: "color-mix(in srgb, var(--color-accent) 12%, transparent)", color: "var(--color-accent-strong)" }} title={`Runtime: ${framework}`} data-testid="preview-runtime-badge">
                {framework}
              </span>
            )}
          </div>
          {/*
            Source line. A managed project has durable source, Git
            history and a branch without any GitHub repository, so this
            must never render "No repository · —" — that reads as "this
            project is empty" for a perfectly healthy project.
          */}
          <div className="truncate text-[9px] @max-[679px]:hidden" style={{ color: "var(--text-muted)" }} title={sourceSummary} data-testid="preview-source-summary">{sourceSummary}</div>
        </div>
        {/* Device mode selector — compact. Below 420px panel width it
            leaves the row (PR #1376 review: at 320px its ~114px plus
            refresh/maximize/More crowded the title to nothing and
            clipped More at the card edge); the same three modes move
            into the More menu there. */}
        {isLive && (
          <div className="flex items-center gap-0.5 rounded-lg border p-0.5 @max-[420px]:hidden" style={{ borderColor: "var(--studio-border)" }} data-testid="preview-device-selector">
            {([
              { mode: "desktop" as const, icon: Monitor, label: "Desktop (1280×720)" },
              { mode: "tablet" as const, icon: Tablet, label: "Tablet (768×1024)" },
              { mode: "mobile" as const, icon: Smartphone, label: "Mobile (390×844)" },
            ]).map(({ mode, icon: Icon, label: modeLabel }) => (
              <button
                key={mode}
                type="button"
                onClick={() => setDeviceMode(mode)}
                className="grid min-h-9 min-w-9 lg:min-h-7 lg:min-w-7 place-items-center rounded-md transition"
                style={{
                  backgroundColor: deviceMode === mode ? "rgba(114,242,56,0.12)" : "transparent",
                  color: deviceMode === mode ? "var(--litt-primary)" : "var(--text-muted)",
                }}
                aria-label={modeLabel}
                aria-pressed={deviceMode === mode}
                title={modeLabel}
              >
                <Icon size={11} className="pointer-events-none" />
              </button>
            ))}
          </div>
        )}
        {/* Lightweight visual selection — the preview remains the source of truth. */}
        {isLive && !lockSelection && (
          <button
            type="button"
            // Static previews cannot serve element selection (the
            // attach path rejects them and shows the "unavailable"
            // banner) — the toggle must not render ON/active there.
            // Honest disabled state instead (Larry's polish pass,
            // 2026-11-13).
            onClick={() => {
              const next = !selectionMode;
              setSelectionMode(next);
              if (!next) {
                clearSelection();
                postInspectorCommand("disable");
              } else {
                attachSelection();
              }
            }}
            className="grid min-h-9 min-w-9 lg:min-h-7 lg:min-w-7 shrink-0 place-items-center rounded-lg transition hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent @max-[679px]:hidden"
            style={{
              backgroundColor: selectionMode ? "color-mix(in srgb, var(--color-accent) 12%, transparent)" : "transparent",
              color: selectionMode ? "var(--color-accent-strong)" : "var(--text-muted)",
            }}
            aria-label={selectionMode ? "Disable preview element selection" : "Select an element in the preview"}
            aria-pressed={selectionMode}
            title={selectionMode ? "Element selection on" : "Select an element in the preview"}
            data-testid="preview-select"
          >
            <MousePointer2 size={13} className="pointer-events-none" />
          </button>
        )}
        {/* Refresh — hard reload iframe + re-check status */}
        <button
          type="button"
          onClick={handleHardRefresh}
          disabled={state === "loading" || state === "starting" || state === "restarting"}
          className="grid h-8 w-8 shrink-0 place-items-center rounded-lg transition hover:bg-black/5 disabled:opacity-40"
          aria-label="Refresh Static View"
          title="Refresh Static View (Ctrl+R)"
          data-testid="preview-refresh"
        >
          <RefreshCw size={12} className={`pointer-events-none ${state === "stale" ? "animate-spin" : ""}`} />
        </button>
        {/* Restart dev server — hidden for static projects (no dev server)
            and whenever a host-execution refusal is KNOWN, in any state:
            a restart can never succeed on the hosted service (wave-4;
            gating widened from hostExecBlocked to hostExecKnown after
            production f9ad12cd still rendered this button). */}
        {(isLive || state === "failed") && !isStaticProject && !hostExecKnown && (
          <button
            type="button"
            onClick={() => void preparePreview(state === "failed" ? { forceRestart: true } : undefined)}
            className="grid min-h-9 min-w-9 lg:min-h-7 lg:min-w-7 shrink-0 place-items-center rounded-lg transition hover:bg-black/5 @max-[679px]:hidden"
            aria-label="Restart Static View"
            title="Restart preview runtime"
            data-testid="preview-restart"
          >
            <RotateCcw size={12} className="pointer-events-none" />
          </button>
        )}
        {/* Stop dev server — hidden for static projects (no dev server) */}
        {isLive && !isStaticProject && (
          <button
            type="button"
            onClick={() => void stopPreview()}
            className="grid min-h-9 min-w-9 lg:min-h-7 lg:min-w-7 shrink-0 place-items-center rounded-lg transition hover:bg-black/5 @max-[679px]:hidden"
            aria-label="Stop Static View"
            title="Stop preview runtime"
            data-testid="preview-stop"
          >
            <Square size={12} className="pointer-events-none" />
          </button>
        )}
        {/* Copy URL */}
        {isLive && effectivePreviewUrl && (
          <button
            type="button"
            onClick={() => void handleCopyUrl()}
            className="grid min-h-9 min-w-9 lg:min-h-7 lg:min-w-7 shrink-0 place-items-center rounded-lg transition hover:bg-black/5 @max-[679px]:hidden"
            aria-label="Copy Static View URL"
            title="Copy Static View URL"
            data-testid="preview-copy-url"
          >
            {urlCopied ? <Check size={12} className="pointer-events-none" style={{ color: "#48EE38" }} /> : <Copy size={12} className="pointer-events-none" />}
          </button>
        )}
        {/* Publish — routes through the SAME canonical deploy request
            the Deploy panel uses (studio:request-deploy → LiTT chat →
            approval → project.deploy). ACC-03 item 4: this toolbar used
            to mount a second, direct publish implementation whose
            two-step confirm rendered outside the toolbar's visible
            strip, so the button appeared to do nothing at all. One
            publish path only. ACC-05 item 4: Publish is an explicit
            publish ACTION, so the request carries autoSend — the
            canonical path SENDS it (the deploy still pauses at the
            ApprovalCard gate); draft-only dispatch left the click
            reading as a no-op in Acceptance Run 1 on 8935b2a9. */}
        {projectId && (
          <button
            type="button"
            onClick={() =>
              window.dispatchEvent(
                new CustomEvent(STUDIO_EVENT_REQUEST_DEPLOY, { detail: { target: "litt", autoSend: true } }),
              )
            }
            className="grid min-h-9 min-w-9 lg:min-h-7 lg:min-w-7 shrink-0 place-items-center rounded-lg transition hover:bg-black/5 @max-[679px]:hidden"
            style={{ color: "var(--text-muted)" }}
            aria-label="Publish site"
            title="Publish site to a public URL"
            data-testid="publish-button"
          >
            <Globe size={12} className="pointer-events-none" />
          </button>
        )}
        {/* Export — download the project source as a ZIP (server-built) */}
        {projectId && (
          <button
            type="button"
            onClick={() => void handleExport()}
            disabled={exporting}
            className="grid min-h-9 min-w-9 lg:min-h-7 lg:min-w-7 shrink-0 place-items-center rounded-lg transition hover:bg-black/5 disabled:opacity-40 @max-[679px]:hidden"
            aria-label="Export project source as ZIP"
            title="Export project source (.zip)"
            data-testid="preview-export"
          >
            {exporting
              ? <Loader2 size={12} className="pointer-events-none animate-spin" />
              : <Download size={12} className="pointer-events-none" />}
          </button>
        )}
        {/* Project secrets — Clerk keys for the preview runtime.
            Not rendered for repo-gated projects: no preview runtime
            exists there to hold keys (see repoWorkspaceGated). */}
        {!repoWorkspaceGated && (
        <button
          type="button"
          onClick={() => setSecretsOpen((v) => !v)}
          disabled={!projectId}
          className="grid min-h-9 min-w-9 lg:min-h-7 lg:min-w-7 shrink-0 place-items-center rounded-lg transition hover:bg-black/5 disabled:opacity-40 @max-[679px]:hidden"
          style={{
            backgroundColor: secretsOpen ? "rgba(114,242,56,0.12)" : "transparent",
            color: secretsOpen ? "var(--litt-primary)" : "var(--text-muted)",
          }}
          aria-label="Project secrets"
          aria-pressed={secretsOpen}
          title="Project secrets (Clerk keys for the preview)"
          data-testid="preview-secrets-toggle"
        >
          <KeyRound size={12} className="pointer-events-none" />
        </button>
        )}
        {/* Maximize */}
        {isLive && (
          <button
            type="button"
            onClick={() => setMaximized((v) => !v)}
            className="grid min-h-9 min-w-9 lg:min-h-7 lg:min-w-7 shrink-0 place-items-center rounded-lg transition hover:bg-black/5"
            aria-label={maximized ? "Exit fullscreen" : "Maximize preview"}
            title={maximized ? "Exit fullscreen" : "Maximize"}
            data-testid="preview-maximize"
          >
            {maximized ? <span className="text-[12px]">⤓</span> : <span className="text-[12px]">⤢</span>}
          </button>
        )}
        {/* Narrow-panel overflow: every secondary action above, labeled,
            with the same guards and handlers as its inline twin. Only
            rendered below 680px panel width, where the inline twins hide. */}
        <button
          type="button"
          ref={moreButtonRef}
          onClick={() => setMenuOpen((v) => !v)}
          className="grid min-h-9 min-w-9 shrink-0 place-items-center rounded-lg transition hover:bg-black/5 @min-[680px]:hidden"
          style={{ color: "var(--text-muted)" }}
          aria-label="More preview actions"
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          title="More preview actions"
          data-testid="preview-toolbar-more"
        >
          <MoreHorizontal size={14} className="pointer-events-none" />
        </button>
        {menuOpen && (
          <>
            <button
              type="button"
              aria-label="Close preview actions menu"
              data-testid="preview-toolbar-menu-backdrop"
              tabIndex={-1}
              className="fixed inset-0 z-10 cursor-default @min-[680px]:hidden"
              onClick={() => setMenuOpen(false)}
            />
            {/* Height-capped + internally scrollable: up to ten 44px
                items overflow short panels (landscape phone, split
                Board); overflow-hidden cut the bottom actions off.
                The cap is measured from the panel itself (see
                menuMaxHeight above) — a viewport cap still clipped
                inside a short Board panel. max-h-[28rem] is only the
                pre-measure fallback. */}
            <div
              role="menu"
              aria-label="Preview actions"
              data-testid="preview-toolbar-menu"
              className="absolute right-2 top-[calc(100%+6px)] z-20 max-h-[28rem] w-56 max-w-[calc(100%-16px)] overflow-y-auto overscroll-contain rounded-xl border p-1 shadow-xl @min-[680px]:hidden"
              style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)", ...(menuMaxHeight !== null ? { maxHeight: menuMaxHeight } : {}) }}
            >
              {/* Device modes live here below 420px panel width, where
                  the inline selector leaves the row (see above). */}
              {isLive && ([
                { mode: "desktop" as const, icon: Monitor, label: "Desktop preview" },
                { mode: "tablet" as const, icon: Tablet, label: "Tablet preview" },
                { mode: "mobile" as const, icon: Smartphone, label: "Mobile preview" },
              ]).map(({ mode, icon: Icon, label }) => (
                <button key={mode} type="button" role="menuitemradio" data-testid={`preview-menu-device-${mode}`} aria-checked={deviceMode === mode} className="hidden min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-xs font-medium hover:bg-black/5 @max-[420px]:flex" style={{ color: "var(--text-primary)" }} onClick={() => { setMenuOpen(false); setDeviceMode(mode); }}>
                  <Icon size={13} aria-hidden /> {label}{deviceMode === mode ? " ✓" : ""}
                </button>
              ))}
              {isLive && !lockSelection && (
                <button type="button" role="menuitemcheckbox" data-testid="preview-menu-select" aria-checked={selectionMode} className="flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-xs font-medium hover:bg-black/5" style={{ color: "var(--text-primary)" }} onClick={() => { setMenuOpen(false); const next = !selectionMode; setSelectionMode(next); if (!next) { clearSelection(); postInspectorCommand("disable"); } else { attachSelection(); } }}>
                  <MousePointer2 size={13} aria-hidden /> {selectionMode ? "Element selection on" : "Select an element"}
                </button>
              )}
              {(isLive || state === "failed") && !isStaticProject && !hostExecKnown && (
                <button type="button" role="menuitem" data-testid="preview-menu-restart" className="flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-xs font-medium hover:bg-black/5" style={{ color: "var(--text-primary)" }} onClick={() => { setMenuOpen(false); void preparePreview(state === "failed" ? { forceRestart: true } : undefined); }}>
                  <RotateCcw size={13} aria-hidden /> Restart preview
                </button>
              )}
              {isLive && !isStaticProject && (
                <button type="button" role="menuitem" data-testid="preview-menu-stop" className="flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-xs font-medium hover:bg-black/5" style={{ color: "var(--text-primary)" }} onClick={() => { setMenuOpen(false); void stopPreview(); }}>
                  <Square size={13} aria-hidden /> Stop preview
                </button>
              )}
              {isLive && effectivePreviewUrl && (
                <button type="button" role="menuitem" data-testid="preview-menu-copy-url" className="flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-xs font-medium hover:bg-black/5" style={{ color: "var(--text-primary)" }} onClick={() => { setMenuOpen(false); void handleCopyUrl(); }}>
                  {urlCopied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />} {urlCopied ? "URL copied" : "Copy preview URL"}
                </button>
              )}
              {projectId && (
                <button type="button" role="menuitem" data-testid="preview-menu-publish" className="flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-xs font-medium hover:bg-black/5" style={{ color: "var(--text-primary)" }} onClick={() => { setMenuOpen(false); window.dispatchEvent(new CustomEvent(STUDIO_EVENT_REQUEST_DEPLOY, { detail: { target: "litt", autoSend: true } })); }}>
                  <Globe size={13} aria-hidden /> Publish site
                </button>
              )}
              {projectId && (
                <button type="button" role="menuitem" data-testid="preview-menu-export" disabled={exporting} className="flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-xs font-medium hover:bg-black/5 disabled:opacity-40" style={{ color: "var(--text-primary)" }} onClick={() => { setMenuOpen(false); void handleExport(); }}>
                  {exporting ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <Download size={13} aria-hidden />} Export project ZIP
                </button>
              )}
              {!repoWorkspaceGated && (
                <button type="button" role="menuitemcheckbox" data-testid="preview-menu-secrets" disabled={!projectId} aria-checked={secretsOpen} className="flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-xs font-medium hover:bg-black/5 disabled:opacity-40" style={{ color: "var(--text-primary)" }} onClick={() => { setMenuOpen(false); setSecretsOpen((v) => !v); }}>
                  <KeyRound size={13} aria-hidden /> Project secrets
                </button>
              )}
            </div>
          </>
        )}
      </div>
      {/* Project secrets section — collapsible, above the preview surface.
          The !repoWorkspaceGated guard also covers a secretsOpen left
          true by the auth-config CTA: a gated project never mounts it. */}
      {secretsOpen && projectId && !repoWorkspaceGated && (
        <div
          className="max-h-[45%] shrink-0 overflow-y-auto border-b"
          style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)" }}
          data-testid="preview-secrets-section"
        >
          <StudioSecretsPanel
            projectId={projectId}
            getToken={getToken}
            onKeysChanged={() => void loadStatus(true)}
          />
        </div>
      )}
      {exportNotice && (
        <div
          className="flex shrink-0 items-center gap-2 border-b px-2.5 py-1.5 text-[10px]"
          style={{
            borderColor: exportNotice.kind === "err" ? "rgba(239,68,68,0.3)" : "var(--studio-border)",
            backgroundColor: exportNotice.kind === "err" ? "rgba(239,68,68,0.06)" : "rgba(114,242,56,0.05)",
            color: exportNotice.kind === "err" ? "#b91c1c" : "var(--text-secondary)",
          }}
          role="status"
          aria-live="polite"
          data-testid="preview-export-notice"
        >
          <span className="min-w-0 flex-1 truncate">{exportNotice.text}</span>
          <button
            type="button"
            onClick={() => setExportNotice(null)}
            className="shrink-0 rounded p-0.5 hover:bg-black/5"
            aria-label="Dismiss export notice"
          >
            <X size={10} />
          </button>
        </div>
      )}
      {selectedElement && (
        <div
          className="flex shrink-0 items-center gap-2 border-b px-2.5 py-1.5 text-[10px]"
          style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)" }}
          role="status"
          aria-live="polite"
          data-testid="preview-selection"
        >
          <MousePointer2 size={11} className="shrink-0" style={{ color: "var(--color-accent-strong)" }} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate" style={{ color: "var(--text-secondary)" }}>
            Selected: <strong style={{ color: "var(--color-accent-strong)" }}>{selectedElement.label}</strong>
          </span>
          <button
            type="button"
            onClick={() => clearSelection()}
            className="grid min-h-8 min-w-8 shrink-0 place-items-center rounded-md hover:bg-black/5"
            aria-label="Clear selected preview element"
            title="Clear selection"
          >
            <X size={12} className="pointer-events-none" />
          </button>
        </div>
      )}
      {selectionError && selectionMode && (
        <div className="mx-2 mt-1.5 flex max-w-[230px] shrink-0 items-center gap-1 self-start rounded-full border py-0.5 pl-2 pr-1 text-[9px] font-semibold leading-3 shadow-sm" style={{ borderColor: "rgba(180,120,20,0.45)", backgroundColor: "#fff7e0", color: "#6b4a00" }} role="status" data-testid="preview-selection-warning">
          <span className="min-w-0 flex-1 line-clamp-2">{selectionError}</span>
          <button type="button" onClick={() => setSelectionError(null)} className="grid h-5 w-5 shrink-0 place-items-center rounded-full hover:bg-black/10" aria-label="Dismiss element selection warning" title="Dismiss">
            <X size={10} className="pointer-events-none" />
          </button>
        </div>
      )}

      {/* Preview surface — sits on the shell backdrop inside a defined
          surface frame (var(--studio-surface), theme-driven) so a live,
          loading, or blank preview always reads as a framed surface,
          never as an unbounded void. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-0" style={{ backgroundColor: "var(--studio-bg)" }}>
        {showStarterNotice && (
          <div
            className="mb-2 shrink-0 rounded-md border px-3 py-1.5 text-[10px] font-bold"
            style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)", color: "var(--text-secondary)" }}
            role="status"
            data-testid="preview-starter-notice"
          >
            {starterStripText}
          </div>
        )}
        {showDraftNotice && (
          <div
            className="mb-2 shrink-0 rounded-md border px-3 py-1.5 text-[10px] font-bold"
            style={{ borderColor: "rgba(180,120,20,0.45)", backgroundColor: "#fff7e0", color: "#6b4a00" }}
            role="status"
            data-testid="preview-unfinished-draft-notice"
          >
            {draftStripText}
          </div>
        )}
        {/* No-404 gate: the iframe mounts only after the probe above
            proved the address answers OK. Mounting while frameCheck is
            still "checking" rendered the raw 404 document inside the
            PiP/panel until the probe failed; the loading pane below
            covers the checking window instead. */}
        {isLive && displayUrl && frameCheck === "ok" && !frameFailed && !previewSleeping ? (
          <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto" style={{ borderColor: "var(--studio-border-strong)", backgroundColor: "var(--studio-surface)" }}>
            <iframe
              key={frameKey}
              ref={iframeRef}
              title={`${projectName ?? "Project"} preview`}
              src={displayUrl}
              className="border-0 transition-all duration-200"
              style={{
                backgroundColor: "var(--studio-surface)",
                width: deviceMode === "desktop" ? "100%" : `${DEVICE_DIMENSIONS[deviceMode].w}px`,
                height: deviceMode === "desktop" ? "100%" : `${DEVICE_DIMENSIONS[deviceMode].h}px`,
                maxWidth: "100%",
                borderRadius: "8px",
                boxShadow: deviceMode === "desktop" ? "0 1px 3px rgba(14,60,26,0.12)" : "0 4px 24px rgba(0,0,0,0.4)",
                // Curtain lift (Kimi wiring item 1): blur→sharp over the
                // reveal window; the .preview-reveal class in globals.css
                // reduces this to an opacity fade under reduced motion.
                filter: revealing ? "blur(10px)" : "blur(0px)",
                opacity: revealing ? 0.4 : 1,
                transition: "filter 0.4s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.4s cubic-bezier(0.16, 1, 0.3, 1)",
              }}
              sandbox={isStaticProject 
                ? "allow-scripts allow-forms allow-modals allow-popups" 
                : "allow-scripts allow-forms allow-modals allow-same-origin allow-popups"
              }
              onLoad={handleIframeLoad}
              onError={() => setIframeFailed(true)}
              data-testid="preview-iframe"
            />
            {revealing && (
              <div
                aria-hidden
                data-testid="preview-reveal-scanline"
                className="preview-scanline pointer-events-none absolute inset-x-0 h-10"
                style={{
                  background:
                    "linear-gradient(to bottom, transparent, color-mix(in srgb, var(--color-accent) 25%, transparent), transparent)",
                }}
              />
            )}
          </div>
        ) : (
          <div
            className={hostExecBlocked
              ? "flex min-h-[280px] flex-1 flex-col rounded-lg border px-5 py-5 shadow-sm"
              : "flex min-h-[280px] flex-1 flex-col items-center justify-center gap-4 rounded-lg border px-6 text-center shadow-sm"}
            style={{
              borderColor: "var(--studio-border)",
              backgroundColor: "var(--studio-surface)",
              backgroundImage: "radial-gradient(ellipse 60% 50% at 50% 40%, rgba(168,255,47,0.04), transparent)",
            }}
          >
            {hostExecBlocked ? (
              // Host-exec refusal: a compact notice card inside the pane's
              // normal chrome — never a full-pane empty void with the
              // message stranded in the middle (Larry's screenshot rule:
              // unavailable states render as compact notices, not dead
              // panes). Same label/detail copy as the wave-4 notice.
              <div
                data-testid="preview-host-exec-notice"
                className="flex w-full max-w-[560px] items-start gap-3 self-start rounded-xl border p-4 text-left"
                style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)" }}
              >
                <div
                  className="grid h-9 w-9 shrink-0 place-items-center rounded-xl"
                  style={{
                    backgroundColor: "rgba(239,68,68,0.1)",
                    color: "#EF4444",
                    border: "1px solid rgba(239,68,68,0.2)",
                  }}
                >
                  <Eye size={16} />
                </div>
                <div className="min-w-0">
                  <div className="text-sm font-extrabold tracking-tight" style={{ color: "var(--text-primary)" }}>{displayLabel}</div>
                  <div className="mt-1 text-xs leading-5" style={{ color: "var(--text-muted)" }}>{displayDetail}</div>
                </div>
              </div>
            ) : (
              <>
                <div
                  className="grid h-12 w-12 place-items-center rounded-2xl"
                  style={{
                    backgroundColor: state === "failed" ? "rgba(239,68,68,0.1)" : "color-mix(in srgb, var(--color-accent) 10%, transparent)",
                    color: state === "failed" ? "#EF4444" : "var(--litt-primary)",
                    border: `1px solid ${state === "failed" ? "rgba(239,68,68,0.2)" : "color-mix(in srgb, var(--color-accent) 20%, transparent)"}`,
                    boxShadow: state === "failed" ? "0 0 24px rgba(239,68,68,0.1)" : "0 0 24px rgba(168,255,47,0.08)",
                  }}
                >
                  {state === "loading" || state === "starting" || state === "restarting" ? (
                    <Loader2 size={20} className="animate-spin" />
                  ) : (
                    <Eye size={20} />
                  )}
                </div>
                <div>
                  <div className="text-sm font-extrabold tracking-tight" style={{ color: "var(--text-primary)" }}>{displayLabel}</div>
                  <div className="mx-auto mt-1.5 max-w-[280px] text-xs leading-5" style={{ color: "var(--text-muted)" }}>{displayDetail}</div>
                </div>
              </>
            )}
            {/* Staged loading — show honest progress while the preview
                starts (Kimi wiring item 1 presentation over the SAME
                derived stages). Segments render ONLY when startPhase
                distinguishes a stage from real signals; when it cannot,
                no segments appear — the single "Preparing preview…"
                label above and the elapsed timer below are all that is
                claimed. The timer measures this panel's actual wait. */}
            {(state === "starting" || state === "restarting") && (
              <div className="flex flex-col items-center gap-2">
                {startPhase && (
                  <div className="flex items-center gap-2" data-testid="preview-start-stages" aria-label="Static View startup progress">
                    {(serveMode === "production-build" ? PROD_START_STAGES : START_STAGES).map((stageName) => {
                      const stageKey = stageName === "Provision" ? "provision" : stageName === "Install" ? "install" : stageName === "Build" ? "build" : "devserver";
                      const isDone = (START_PHASE_ORDER[stageKey] ?? 0) < (START_PHASE_ORDER[startPhase] ?? 0);
                      const isCurrent = startPhase === stageKey || isDone;
                      return (
                        <div key={stageName} className="flex items-center gap-1.5">
                          <span
                            className={`h-1 w-6 rounded-full ${isCurrent && !isDone ? "animate-pulse" : ""}`}
                            style={{
                              backgroundColor: isDone
                                ? "var(--litt-primary)"
                                : isCurrent
                                  ? "var(--color-accent)"
                                  : "var(--studio-border-strong)",
                            }}
                            aria-hidden
                          />
                          <span
                            className="text-[10px] font-bold"
                            style={{ color: isDone || isCurrent ? "var(--text-primary)" : "var(--text-muted)" }}
                          >
                            {stageName}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
                <span
                  className="font-mono text-[10px] tabular-nums"
                  style={{ color: "var(--text-muted)" }}
                  data-testid="preview-start-elapsed"
                  aria-label="Time spent starting the preview"
                >
                  {(startElapsedMs / 1000).toFixed(1)}s
                </span>
              </div>
            )}
            {/* Retry button for unreachable/failed states. not_started is
                handled by auto-start — no manual button needed. A KNOWN
                host-exec refusal gets NO button in any state (this CTA's
                handler fires a prepare POST): retrying can never succeed
                on the hosted service, so the honest notice stands alone. */}
            {(["unreachable", "failed", "not_started"].includes(state) || (isLive && frameFailed)) && projectId && !hostExecKnown && (
              <>
                <button
                  type="button"
                  onClick={handleRetry}
                  disabled={!projectId || state === "starting" || state === "restarting"}
                  className="flex min-h-10 items-center gap-2 rounded-xl px-4 text-xs font-extrabold transition-all hover:-translate-y-0.5 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:translate-y-0"
                  style={{
                    backgroundColor: "var(--litt-primary)",
                    color: "#000",
                    boxShadow: "0 8px 24px rgba(168,255,47,0.2)",
                  }}
                  data-testid="preview-prepare"
                >
                  <RotateCcw size={12} className="pointer-events-none" />
                  {state === "not_started" ? "Start Static View" : state === "failed" ? "Restart Static View" : "Retry"}
                </button>
                {/* Auth-config failure → the fix is the project's Clerk keys.
                    This button now opens the real secrets editor (shipped
                    with project secrets; the copy above already points here). */}
                {state === "failed" && isAuthConfigError && projectId && (
                  <button
                    type="button"
                    onClick={() => setSecretsOpen(true)}
                    className="flex min-h-9 items-center gap-1.5 rounded-lg border px-3 text-[10px] font-bold transition hover:bg-black/5"
                    style={{ borderColor: "var(--studio-border)", color: "var(--text-secondary)" }}
                    data-testid="preview-add-keys"
                  >
                    <KeyRound size={11} className="pointer-events-none" />
                    Add Clerk keys
                  </button>
                )}
                {/* View logs (Kimi wiring item 1): on the board this
                    summons the Terminal / Logs panel; elsewhere it opens
                    this panel's own logs strip. Rendered only when one
                    of those real log surfaces exists. */}
                {(state === "failed" || state === "unreachable" || (isLive && frameFailed)) &&
                  (onViewLogs || logs.length > 0) && (
                    <button
                      type="button"
                      onClick={() => {
                        if (onViewLogs) onViewLogs();
                        else setLogsOpen(true);
                      }}
                      className="flex min-h-9 items-center gap-1.5 rounded-lg border px-3 text-[10px] font-bold transition hover:bg-black/5"
                      style={{ borderColor: "var(--studio-border)", color: "var(--text-secondary)" }}
                      data-testid="preview-view-logs"
                    >
                      View logs
                    </button>
                  )}
              </>
            )}
          </div>
        )}
      </div>

      {/* Status footer — compact, shows runtime + device info */}
      {isLive && (
        <div className="flex shrink-0 items-center gap-1.5 border-t px-2 py-1" style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)" }}>
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: displayDotColor }}
            aria-hidden
          />
          <span className="min-w-0 flex-1 truncate text-[9px]" style={{ color: state === "stale" ? "#e3b341" : "var(--text-muted)" }}>
            {deviceMode !== "desktop" ? `${DEVICE_DIMENSIONS[deviceMode].label} · ` : ""}
            {displayLabel}
            {devCommand && <span style={{ color: "var(--text-muted)", opacity: 0.7 }}> · {devCommand}</span>}
          </span>
          {logs.length > 0 && (
            <button
              type="button"
              onClick={() => setLogsOpen((v) => !v)}
              className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[9px] font-bold transition hover:bg-black/5"
              style={{ color: "var(--text-secondary)" }}
              aria-label="Toggle logs"
              data-testid="preview-logs-toggle"
            >
              Logs
            </button>
          )}
          {effectivePreviewUrl && (
            <button
              type="button"
              onClick={() => window.open(effectivePreviewUrl, "_blank", "noopener,noreferrer")}
              className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[9px] font-bold transition hover:bg-black/5"
              style={{ color: "var(--text-secondary)" }}
              aria-label="Open Static View in new tab"
              data-testid="preview-open-external"
            >
              <ExternalLink size={10} className="pointer-events-none" />
              Open
            </button>
          )}
        </div>
      )}
      {logsOpen && logs.length > 0 && (
        <div className="max-h-28 shrink-0 overflow-auto border-t px-2 py-1 font-mono text-[9px] leading-3" style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-bg)", color: "var(--text-muted)" }} data-testid="preview-logs">
          {logs.slice(-50).map((line, i) => (
            <div key={i} className="truncate">{line}</div>
          ))}
        </div>
      )}
    </div>
  );
}

