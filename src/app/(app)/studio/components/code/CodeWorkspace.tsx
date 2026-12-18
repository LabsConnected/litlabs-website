"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  FolderPlus,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  X,
  Eye,
  Columns2,
  Monitor,
} from "lucide-react";
import { useClerkAuth } from "@/hooks/useClerkAuth";
import { STUDIO_EVENT_OPEN_CODE_VIEW, STUDIO_EVENT_OPEN_FILE } from "@/lib/canvas/panel-actions";
import type { ConnectionCapabilities } from "../../hooks/useConnectionSummary";
import { StudioFilePreview } from "../StudioFilePreview";
import { attemptWorkspacePrepare } from "@/lib/studio/host-exec-session";
import {
  FILE_SERVICE_SLEEPING_MESSAGE,
  PREVIEW_SERVICE_SLEEPING_CODE,
  isSleptServiceText,
} from "@/lib/studio/slept-service-error";

const StudioPlanSurface = dynamic(() => import("../StudioPlanSurface"), { ssr: false });

const MonacoEditor = dynamic(
  () =>
    Promise.all([import("@monaco-editor/react"), import("@/lib/monaco/setup")]).then(([m, s]) => {
      s.configureBundledMonaco();
      return m.default;
    }),
  { ssr: false },
);

// ─── Types ────────────────────────────────────────────────────────

interface FileEntry {
  name: string;
  type: "file" | "folder";
  path: string;
  size?: number;
  gitStatus?: "M" | "A" | "D" | "U" | "C";
}

type ViewMode = "code" | "split" | "file-preview";

/**
 * Editor-region toggle for the Code box's "Code" view. There is
 * intentionally no "App" option anymore: the live app preview is a
 * permanent third region of the one-box layout (Explorer + editor +
 * preview side by side, spec 2026-11-16 §1), not a mode that hides the
 * editor. The per-file preview (StudioFilePreview) stays available as
 * an editor-side view, distinct from the app preview region.
 */
export const CODE_VIEW_MODES: { id: ViewMode; icon: typeof Columns2; label: string }[] = [
  { id: "split", icon: Columns2, label: "Split" },
  { id: "file-preview", icon: Eye, label: "File" },
  { id: "code", icon: Monitor, label: "Editor" },
];

/**
 * Code-box views. Canvas and Design are ONE inseparable surface
 * (CommandStudio's canvasContent carries its own Build/Design toggle
 * over the same builder), so they are presented as a single
 * "Canvas / Design" view rather than two fake views.
 *
 * Rail consolidation (Larry, 2026-11-25): two more views exist when
 * the parent threads their content in — "files" (the single
 * StudioProjectFiles composition; Files' only home is inside Code)
 * and "run" (the run section: Plan · Checks · Approvals · Changes ·
 * Activity · Deploy). When the run section is threaded in, Plan folds
 * into it as its first section and the standalone Plan view is not
 * offered.
 *
 * Tab consolidation (Larry, 2026-12-05 — supersedes Amendment 4's
 * two-level tab design): exactly ONE stage tab set exists per layout.
 * When the parent owns the Studio stage rail (the shell stage layout
 * and the Regular layout both render Plan / Canvas & Design / Code as
 * top-level stages), it threads onOpenPlanStage / onOpenCanvasStage
 * in, and this box offers NO Plan or Canvas / Design views of its
 * own — those stages are reached from the top-level tabs, and Plan
 * view requests route to the parent's stage. The views that remain
 * inside the box in those mounts (Code, Files, Run) are sections of
 * the Code stage with no top-level equivalent. Mounts whose parent
 * has no stage rail (the board Code panel — its standalone Plan and
 * Canvas panels are retired, so the box is their only home) thread
 * neither handler and keep the original three views: there, the
 * box's tabs are the single tab set.
 */
export type CodeBoxView = "code" | "files" | "plan" | "run" | "canvas-design";

export const CODE_BOX_VIEWS: { id: CodeBoxView; label: string }[] = [
  { id: "code", label: "Code" },
  { id: "plan", label: "Plan" },
  { id: "canvas-design", label: "Canvas / Design" },
];

/** The run section's tabs, in Larry's order (2026-11-20 ruling). */
export type CodeRunSection =
  | "plan"
  | "checks"
  | "approvals"
  | "changes"
  | "activity"
  | "deploy";

export const CODE_RUN_SECTIONS: { id: CodeRunSection; label: string }[] = [
  { id: "plan", label: "Plan" },
  { id: "checks", label: "Checks" },
  { id: "approvals", label: "Approvals" },
  { id: "changes", label: "Changes" },
  { id: "activity", label: "Activity" },
  { id: "deploy", label: "Deploy" },
];

/**
 * The run section's threaded contents — one element per section,
 * composed by CommandStudio from the same surfaces the retired right
 * rail carried (Checks/Approvals read models, the live Activity feed,
 * the run's Changes panel, the Deploy surface). Plan is NOT threaded:
 * it renders from this component's own plan props, like the Plan view.
 */
export interface CodeRunContent {
  checks: ReactNode;
  approvals: ReactNode;
  changes: ReactNode;
  activity: ReactNode;
  deploy: ReactNode;
}

type DialogState =
  | { kind: "file" | "folder"; directory: string; value: string }
  | { kind: "rename"; sourcePath: string; value: string }
  | null;

type MutationAction = "write" | "delete" | "mkdir" | "rename";

const GIT_BADGE_COLORS: Record<NonNullable<FileEntry["gitStatus"]>, { bg: string; color: string; label: string }> = {
  M: { bg: "rgba(227,179,65,0.15)", color: "#b45309", label: "Modified" },
  A: { bg: "rgba(114,242,56,0.15)", color: "#16a34a", label: "Added" },
  D: { bg: "rgba(239,68,68,0.15)", color: "#dc2626", label: "Deleted" },
  U: { bg: "rgba(96,165,250,0.15)", color: "#2563eb", label: "Untracked" },
  C: { bg: "rgba(34,211,238,0.15)", color: "#0891b2", label: "Conflict" },
};

function normalizePath(value: string): string {
  const path = value.replace(/\\/g, "/").trim();
  if (!path || path === ".") return ".";
  if (path.startsWith("/") || path.includes("\0")) throw new Error("Invalid workspace path");
  const segments = path.split("/").filter(Boolean);
  if (segments.some((segment) => segment === ".." || segment === ".")) {
    throw new Error("Parent paths are not allowed");
  }
  return segments.join("/");
}

function parentPath(path: string): string {
  const normalized = normalizePath(path);
  const slash = normalized.lastIndexOf("/");
  return slash === -1 ? "." : normalized.slice(0, slash);
}

function baseName(path: string): string {
  const normalized = normalizePath(path);
  return normalized.split("/").pop() ?? normalized;
}

function joinPath(directory: string, name: string): string {
  const cleanName = name.trim();
  if (!cleanName || cleanName === "." || cleanName === ".." || /[\\/\0]/.test(cleanName)) {
    throw new Error("Use a single valid file or folder name");
  }
  const base = directory === "." ? "" : normalizePath(directory);
  return base ? `${base}/${cleanName}` : cleanName;
}

const TEXT_EXTENSIONS = new Set([
  "astro", "css", "csv", "env", "html", "js", "jsx", "json", "md", "mdx",
  "mjs", "scss", "sh", "sql", "svg", "toml", "ts", "tsx", "txt", "yaml", "yml",
]);

function isTextFile(path: string): boolean {
  const name = path.split("/").pop() ?? path;
  if (["Dockerfile", "LICENSE", "Makefile", "README"].includes(name) || name.startsWith(".env")) return true;
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return TEXT_EXTENSIONS.has(ext);
}

/** Relative "saved" phrasing for the save-status line (Kimi wiring
 *  item 15): "just now" under 5s, then Ns / Nm / Nh ago. */
export function formatSavedAgo(at: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.floor(minutes / 60)}h ago`;
}

function getLanguage(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript",
    json: "json", css: "css", scss: "scss", html: "html", md: "markdown",
    yaml: "yaml", yml: "yaml", sh: "shell", sql: "sql", svg: "xml",
    astro: "typescript", toml: "ini", env: "ini", txt: "plaintext",
  };
  return map[ext] ?? "plaintext";
}

// ─── Component ────────────────────────────────────────────────────

export function CodeWorkspace({
  projectId,
  repositoryName,
  branch,
  workspaceStatus,
  writeAccess,
  previewContent,
  previewPlaceholder,
  canvasContent,
  filesContent,
  runContent,
  viewRequest,
  planCapabilities,
  planModelLabel,
  onPreviewRefreshRequest,
  onSummonPanel,
  onRollback,
  onOpenPlanStage,
  onOpenCanvasStage,
}: {
  projectId: string | null;
  repositoryName: string | null;
  branch: string | null;
  workspaceStatus: string | null;
  writeAccess: boolean;
  /**
   * The ONE shared preview element, built by CommandStudio and
   * relocated into this box when the Code panel is the preview's home
   * (mapping §1, the filesContent pattern). CodeWorkspace never mounts
   * its own StudioPreviewPanel — a second mount would be a second
   * preview session driver.
   */
  previewContent?: ReactNode;
  /**
   * Rendered in the preview region when the live preview's home is
   * the standalone Preview panel (the pointer card, supplied by
   * BoardPanelBindings).
   */
  previewPlaceholder?: ReactNode;
  /** The Canvas & Design stage element, built by CommandStudio. */
  canvasContent?: ReactNode;
  /**
   * Rail consolidation: the ONE project-files composition
   * (CommandStudio's projectFilesContent), threaded in by the Regular
   * layout so Files' only home is inside this box. Rendered as the
   * "Files" Code-box view. Absent on mounts where Files lives
   * elsewhere (the board has its own Files panel).
   */
  filesContent?: ReactNode;
  /**
   * Rail consolidation: the run section's contents (Checks, Approvals,
   * Changes, Activity, Deploy), threaded in by the Regular layout.
   * When present, the box offers a "Run" view whose first section is
   * Plan (rendered from planCapabilities/planModelLabel), and the
   * standalone Plan view folds into it.
   */
  runContent?: CodeRunContent;
  /**
   * Rail consolidation: an external request to show the Files view or
   * a run section, issued by CommandStudio when a chat/dock entry
   * point targets a surface whose home is inside this box. Applied on
   * mount and whenever `nonce` changes. Requests for views this mount
   * was not given content for are ignored.
   */
  viewRequest?: { view: "files" | "run"; section?: string; nonce: number } | null;
  /** Plan view data — StudioPlanSurface renders inside the Code box. */
  planCapabilities?: ConnectionCapabilities;
  planModelLabel?: string;
  /**
   * Save / external-change → preview refresh coupling, re-threaded
   * through CommandStudio, which owns the previewRefreshKey state
   * passed into the shared preview element.
   */
  onPreviewRefreshRequest?: () => void;
  /** Board summon for surfaces that keep their own board home
   *  (Terminal, Activity, …). */
  onSummonPanel?: (id: string) => void;
  onRollback?: () => void;
  /**
   * Tab consolidation (Larry, 2026-12-05): the parent's top-level
   * stage navigation. When threaded in, the parent owns the Plan and
   * Canvas & Design stages, so this box drops its duplicate Plan /
   * Canvas & Design views and routes Plan requests and the Plan
   * surface's Open-Canvas action to these handlers instead. Mounts
   * with no stage rail (the board Code panel) pass neither.
   */
  onOpenPlanStage?: () => void;
  onOpenCanvasStage?: () => void;
}) {
  const { getToken } = useClerkAuth();
  const [entries, setEntries] = useState<Record<string, FileEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set(["."]));
  const [openTabs, setOpenTabs] = useState<{ path: string; content: string; original: string }[]>([]);
  const [activeTab, setActiveTab] = useState<string | null>(null);
  /**
   * Tabs whose file changed on disk (agent/canvas write) while the user
   * had unsaved edits. Saving is blocked until they reload — otherwise
   * the stale editor content would clobber the agent's newer change.
   */
  const [conflictPaths, setConflictPaths] = useState<Set<string>>(new Set());
  const openTabsRef = useRef(openTabs);
  useEffect(() => {
    openTabsRef.current = openTabs;
  });
  const [loading, setLoading] = useState(false);
  const [fileLoading, setFileLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  // Save-status line state (Kimi wiring item 15): the last successful
  // save's path + timestamp, recorded by saveFile itself — never
  // inferred. nowTick re-renders the relative phrasing every 10s.
  const [lastSaved, setLastSaved] = useState<{ path: string; at: number } | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!lastSaved) return;
    const id = window.setInterval(() => setNowTick(Date.now()), 10_000);
    return () => window.clearInterval(id);
  }, [lastSaved]);
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [readOnlyFallback, setReadOnlyFallback] = useState(false);
  const fileServiceSleepingRef = useRef(false);
  const [viewMode, setViewMode] = useState<ViewMode>("split");
  // Files panel hideable one tap, remembered (Larry 2026-12-13).
  const [filesHidden, setFilesHidden] = useState(() => {
    try { return window.localStorage.getItem("litt-code-files-hidden") !== "0"; } catch { return true; }
  });
  const toggleFiles = () => setFilesHidden((v) => {
    try { window.localStorage.setItem("litt-code-files-hidden", v ? "0" : "1"); } catch {}
    return !v;
  });
  const [copiedAll, setCopiedAll] = useState(false);
  const [splitPct, setSplitPct] = useState(() => { try { const v = Number(window.localStorage.getItem("litt-code-split-pct")); return v >= 25 && v <= 75 ? v : 45; } catch { return 45; } });
  const splitRowRef = useRef<HTMLDivElement | null>(null);
  const onDividerPointer = (e: React.PointerEvent) => {
    e.preventDefault();
    const row = splitRowRef.current; if (!row) return;
    const move = (ev: PointerEvent) => { const r = row.getBoundingClientRect(); const pct = Math.min(75, Math.max(25, ((ev.clientX - r.left) / r.width) * 100)); setSplitPct(pct); try { window.localStorage.setItem("litt-code-split-pct", String(Math.round(pct))); } catch {} };
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  };
  const [codeBoxView, setCodeBoxView] = useState<CodeBoxView>("code");
  // Rail consolidation: the run section's active tab (Plan first).
  const [runSection, setRunSection] = useState<CodeRunSection>("plan");
  const [selectedFileInfo, setSelectedFileInfo] = useState<{ path: string; size: number | null } | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const editorRef = useRef<unknown>(null);
  // Kimi wiring item 4: a pending line reveal from a studio:open-file
  // event that carried a line (the Checks file:line chip). The reveal
  // fires once the target tab is active AND the editor has mounted —
  // whichever completes last — then clears so later tab switches never
  // yank the scroll position.
  const pendingRevealRef = useRef<{ path: string; line: number } | null>(null);
  const activeTabRef = useRef<string | null>(null);
  const openFileRef = useRef<((path: string) => Promise<void>) | null>(null);
  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);
  const tryRevealPendingLine = useCallback(() => {
    const pending = pendingRevealRef.current;
    if (!pending) return;
    if (activeTabRef.current !== pending.path) return;
    const editor = editorRef.current as {
      revealLineInCenter?: (line: number) => void;
      setPosition?: (position: { lineNumber: number; column: number }) => void;
      focus?: () => void;
    } | null;
    if (!editor || typeof editor.revealLineInCenter !== "function") return;
    pendingRevealRef.current = null;
    editor.revealLineInCenter(pending.line);
    editor.setPosition?.({ lineNumber: pending.line, column: 1 });
    editor.focus?.();
  }, []);
  // Track the current project ID so we only reset state on actual project change,
  // not on callback identity changes or preparation status toggles.
  const projectIdRef = useRef<string | null>(null);

  const authHeaders = useCallback(async (json = false): Promise<HeadersInit> => {
    const token = await getToken?.();
    return {
      ...(json ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }, [getToken]);

  const requestJson = useCallback(async (url: string, init?: RequestInit) => {
    const response = await fetch(url, {
      credentials: "include",
      ...init,
      headers: { ...(await authHeaders(Boolean(init?.body))), ...(init?.headers ?? {}) },
    });
    const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!response.ok) {
      const raw = typeof payload?.error === "string" ? payload.error : "";
      const code = typeof payload?.code === "string" ? payload.code : "";
      if (
        code === "TERMINAL_UNAVAILABLE" ||
        code === PREVIEW_SERVICE_SLEEPING_CODE ||
        isSleptServiceText(raw)
      ) {
        throw new Error(FILE_SERVICE_SLEEPING_MESSAGE);
      }
      const trimmed = raw.trim();
      throw new Error(
        raw && !trimmed.startsWith("{") && !trimmed.includes('{"')
          ? raw
          : `Request failed (${response.status})`,
      );
    }
    return payload;
  }, [authHeaders]);

  // Load directory — does NOT attempt workspace recovery.
  // The server files endpoint is the single recovery authority.
  // Client only displays loading/recovering/failed states.
  const loadDirectory = useCallback(async (dir: string, silent = false, manual = false) => {
    if (!projectId) return;
    // Slept file service: one plain message, then silence until Retry.
    if (fileServiceSleepingRef.current && !manual) return;
    const safeDir = normalizePath(dir);
    if (!silent) setLoading(true);
    setError(null);
    try {
      const payload = await requestJson(`/api/studio-projects/${encodeURIComponent(projectId)}/files?path=${encodeURIComponent(safeDir)}`);
      if (!payload || !Array.isArray(payload.entries)) throw new Error("Malformed response");
      const items: FileEntry[] = payload.entries
        .filter((e: unknown) => e && typeof e === "object" && typeof (e as FileEntry).name === "string")
        .map((e: unknown) => {
          const raw = e as FileEntry;
          return {
            name: raw.name,
            type: raw.type,
            size: raw.size,
            gitStatus: raw.gitStatus,
            path: safeDir === "." ? raw.name : `${safeDir}/${raw.name}`,
          };
        })
        .sort((a, b) => a.type === b.type ? a.name.localeCompare(b.name) : a.type === "folder" ? -1 : 1);
      fileServiceSleepingRef.current = false;
      if (safeDir === ".") {
        setReadOnlyFallback(payload.readOnly === true || payload.source === "github-fallback");
      }
      setEntries((prev) => ({ ...prev, [safeDir]: items }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to load files";
      if (msg === FILE_SERVICE_SLEEPING_MESSAGE) {
        fileServiceSleepingRef.current = true;
      }
      // Display the server error honestly — do NOT attempt client-side recovery.
      // The server workspace/files layer handles recovery and returns meaningful errors.
      setError(msg);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [projectId, requestJson]);

  // Retry that actually recovers: ask the server to prepare the
  // workspace again (the same guarded helper the board banner uses),
  // then reload the directory. If preparation cannot succeed here,
  // the plain reason replaces the banner instead of a futile loop.
  const [reconnecting, setReconnecting] = useState(false);
  const retryWorkspace = useCallback(async () => {
    if (!projectId || reconnecting) return;
    if (readOnlyFallback || error === FILE_SERVICE_SLEEPING_MESSAGE) {
      // The file service is asleep and actual repository files are
      // already the fallback. Retry only re-checks the file list; it
      // must not prepare/wake the slept service.
      await loadDirectory(".", false, true);
      return;
    }
    setReconnecting(true);
    try {
      const outcome = await attemptWorkspacePrepare(projectId, async () =>
        fetch(`/api/studio-projects/${encodeURIComponent(projectId)}/workspace/prepare`, {
          method: "POST",
          credentials: "include",
          headers: await authHeaders(true),
          signal: AbortSignal.timeout(120000),
        }),
      );
      if (outcome.kind === "failed") {
        setError("Your project workspace still isn't connected. Chat still works — tap Retry to try reconnecting again.");
        return;
      }
      await loadDirectory(".");
    } finally {
      setReconnecting(false);
    }
  }, [projectId, reconnecting, readOnlyFallback, error, authHeaders, loadDirectory]);

  // Reset state ONLY when the actual project identity changes.
  // Uses a ref to compare — callback identity changes, preparation status
  // changes, or directory refreshes must NOT trigger a reset.
  useEffect(() => {
    const projectChanged = projectIdRef.current !== projectId;
    if (projectChanged) {
      projectIdRef.current = projectId;
      setEntries({});
      setExpanded(new Set(["."]));
      setOpenTabs([]);
      setActiveTab(null);
      setConflictPaths(new Set());
      setError(null);
      setReadOnlyFallback(false);
      fileServiceSleepingRef.current = false;
    }
    if (projectId) {
      void loadDirectory(".");
      // Restore last open file (Larry 2026-12-13: open file lost on return).
      try {
        const last = window.localStorage.getItem(`litt-code-open-file:${projectId}`);
        if (last) void openFileRef.current?.(last);
      } catch {}
    }
  }, [projectId, loadDirectory]);

  // Find a file entry by path to get metadata (size, etc.)
  const findFileEntry = useCallback((targetPath: string): FileEntry | null => {
    for (const dir of Object.values(entries)) {
      const found = dir.find((e) => e.path === targetPath);
      if (found) return found;
    }
    return null;
  }, [entries]);

  // Open file
  const openFile = useCallback(async (path: string) => {
    if (!projectId) return;
    // Update selection info immediately (for file preview)
    const fileEntry = findFileEntry(path);
    setSelectedFileInfo({ path, size: fileEntry?.size ?? null });
    // Binary files: don't open in editor, but update selection for file preview
    if (!isTextFile(path)) {
      setActiveTab(null);
      setFileLoading(false);
      setError(null);
      return;
    }
    // Check if already open
    const existing = openTabs.find((t) => t.path === path);
    if (existing) {
      setActiveTab(path);
      setFileLoading(false);
      return;
    }
    setFileLoading(true);
    setError(null);
    try {
      const payload = await requestJson(`/api/studio-projects/${encodeURIComponent(projectId)}/files`, {
        method: "POST",
        body: JSON.stringify({ action: "read", path }),
      });
      const content = typeof payload?.content === "string" ? payload.content : "";
      setOpenTabs((prev) => [...prev, { path, content, original: content }]);
      setActiveTab(path);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to read file");
    } finally {
      setFileLoading(false);
    }
  }, [projectId, requestJson, openTabs, findFileEntry]);

  useEffect(() => { openFileRef.current = openFile; }, [openFile]);
  // Auto-open main file (Larry 2026-12-13: never blank "No file open"
  // when the project has files): index.html first, else first text file.
  const autoOpenAttemptRef = useRef<{ projectId: string; at: number } | null>(null);
  // Bounded root-load retries: a settled EMPTY root (clean-start project,
  // entries["."] === []) is a real state, not a reason to poll the files
  // API every 3s forever, and a load error already surfaces its own
  // Retry. Only a not-yet-loaded root (undefined, no error) retries, at
  // most 3 times per project; files-changed/refresh reloads reset this
  // by repopulating entries, which re-runs this effect with real rows.
  const rootRetryRef = useRef<{ projectId: string; count: number } | null>(null);
  useEffect(() => {
    if (!projectId || activeTab || openTabs.length > 0) return;
    const root = entries["."];
    if (!root || root.length === 0) {
      if (fileServiceSleepingRef.current) return;
      if (root) return; // empty project: nothing to auto-open, no polling
      if (error) return;
      const retries = rootRetryRef.current?.projectId === projectId ? rootRetryRef.current.count : 0;
      if (retries >= 3) return;
      const timer = window.setTimeout(() => {
        rootRetryRef.current = { projectId, count: retries + 1 };
        void loadDirectory(".", true);
      }, 3000);
      return () => window.clearTimeout(timer);
    }
    const preferredNames = ["index.html", "README.md", "package.json"];
    let main = preferredNames
      .map((name) => root.find((e) => e.type === "file" && e.name === name))
      .find(Boolean);
    if (!main) {
      // Next.js-style repos have no root index.html. Load the real
      // src/app directory once and open its page instead of landing on
      // an arbitrary root text file such as .env.example.
      const srcFolder = root.find((e) => e.type === "folder" && e.name === "src");
      const appEntries = entries["src/app"];
      const page = appEntries?.find(
        (e) => e.type === "file" && ["page.tsx", "page.jsx", "page.ts", "page.js"].includes(e.name),
      );
      if (page) {
        main = page;
      } else if (srcFolder && !appEntries) {
        void loadDirectory("src/app", true);
        return;
      }
    }
    main ??= root.find(
      (e) =>
        e.type === "file" &&
        isTextFile(e.path) &&
        !e.name.startsWith(".env") &&
        e.name !== ".gitignore",
    );
    if (!main) return;
    const last = autoOpenAttemptRef.current;
    if (last?.projectId === projectId && Date.now() - last.at < 5000) {
      const timer = window.setTimeout(() => { autoOpenAttemptRef.current = null; void openFile(main.path); }, 5000);
      return () => window.clearTimeout(timer);
    }
    autoOpenAttemptRef.current = { projectId, at: Date.now() };
    void openFile(main.path);
  }, [projectId, entries, activeTab, openTabs.length, openFile, loadDirectory, error]);
  useEffect(() => {
    if (!projectId || !activeTab) return;
    try { window.localStorage.setItem(`litt-code-open-file:${projectId}`, activeTab); } catch {}
  }, [projectId, activeTab]);

  // Save file
  const saveFile = useCallback(async (path: string) => {
    if (!projectId || !writeAccess) return;
    const tab = openTabs.find((t) => t.path === path);
    if (!tab) return;
    setSaving(true);
    try {
      await requestJson(`/api/studio-projects/${encodeURIComponent(projectId)}/files`, {
        method: "POST",
        body: JSON.stringify({ action: "write", path, content: tab.content }),
      });
      setOpenTabs((prev) => prev.map((t) => t.path === path ? { ...t, original: t.content } : t));
      setLastSaved({ path, at: Date.now() });
      setNowTick(Date.now());
      void loadDirectory(parentPath(path), true);
      onPreviewRefreshRequest?.();
      // Mark the source so our own files-changed handler doesn't re-read
      // the tab we just saved (a reload racing the user's next keystroke
      // could discard it).
      window.dispatchEvent(new CustomEvent("studio:files-changed", { detail: { projectId, path, source: "code-save" } }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save file");
    } finally {
      setSaving(false);
    }
  }, [projectId, requestJson, writeAccess, openTabs, loadDirectory, onPreviewRefreshRequest]);

  // Reload a tab's content from disk (after an external change). Clears any
  // conflict flag for the path.
  const reloadTabContent = useCallback(async (path: string) => {
    if (!projectId) return;
    try {
      const payload = await requestJson(`/api/studio-projects/${encodeURIComponent(projectId)}/files`, {
        method: "POST",
        body: JSON.stringify({ action: "read", path }),
      });
      const content = typeof payload?.content === "string" ? payload.content : "";
      setOpenTabs((prev) => prev.map((t) => t.path === path ? { ...t, content, original: content } : t));
      setConflictPaths((prev) => {
        if (!prev.has(path)) return prev;
        const next = new Set(prev);
        next.delete(path);
        return next;
      });
    } catch {
      // Keep the stale content; the tree refresh already happened and the
      // user can retry via the conflict strip.
    }
  }, [projectId, requestJson]);

  // Generic mutation helper
  const mutate = useCallback(async (action: MutationAction, body: Record<string, unknown>) => {
    if (!projectId) throw new Error("No project selected");
    if (!writeAccess) throw new Error("Workspace writes are unavailable");
    setMutating(true);
    try {
      await requestJson(`/api/studio-projects/${encodeURIComponent(projectId)}/files`, {
        method: "POST",
        body: JSON.stringify({ action, ...body }),
      });
    } finally {
      setMutating(false);
    }
  }, [projectId, requestJson, writeAccess]);

  // Dialog submit (create file/folder, rename)
  const submitDialog = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dialog) return;
    setError(null);
    try {
      if (dialog.kind === "file") {
        const path = joinPath(dialog.directory, dialog.value);
        await mutate("write", { path, content: "" });
        await loadDirectory(dialog.directory, true);
        setDialog(null);
        window.dispatchEvent(new CustomEvent("studio:files-changed", { detail: { projectId, path } }));
      } else if (dialog.kind === "folder") {
        const path = joinPath(dialog.directory, dialog.value);
        await mutate("mkdir", { path });
        await loadDirectory(dialog.directory, true);
        setDialog(null);
        window.dispatchEvent(new CustomEvent("studio:files-changed", { detail: { projectId, path } }));
      } else if (dialog.kind === "rename") {
        const path = normalizePath(dialog.sourcePath);
        const newPath = joinPath(parentPath(path), dialog.value);
        await mutate("rename", { path, newPath });
        // Clear cached entries for old path and its children
        setEntries((prev) => {
          const next: Record<string, FileEntry[]> = {};
          for (const key of Object.keys(prev)) {
            if (key === path || key.startsWith(`${path}/`)) continue;
            next[key] = prev[key];
          }
          return next;
        });
        await loadDirectory(parentPath(path), true);
        // Update open tabs that match the renamed path or are inside it
        const prefix = `${path}/`;
        setOpenTabs((prev) => prev.map((t) => {
          if (t.path === path) return { ...t, path: newPath };
          if (t.path.startsWith(prefix)) return { ...t, path: `${newPath}/${t.path.slice(prefix.length)}` };
          return t;
        }));
        setActiveTab((current) => {
          if (current === path) return newPath;
          if (current?.startsWith(prefix)) return `${newPath}/${current.slice(prefix.length)}`;
          return current;
        });
        setDialog(null);
        window.dispatchEvent(new CustomEvent("studio:files-changed", { detail: { projectId, path: newPath } }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "File operation failed");
    }
  }, [dialog, mutate, loadDirectory, projectId]);

  // Close tab
  const closeTab = useCallback((path: string) => {
    setOpenTabs((prev) => {
      const idx = prev.findIndex((t) => t.path === path);
      if (idx === -1) return prev;
      const tab = prev[idx];
      if (tab.content !== tab.original) {
        if (!window.confirm(`Close ${path}? Unsaved changes will be lost.`)) return prev;
      }
      const remaining = prev.filter((t) => t.path !== path);
      setActiveTab((current) => {
        if (current !== path) return current;
        if (remaining.length === 0) return null;
        const newIdx = Math.min(idx, remaining.length - 1);
        return remaining[newIdx].path;
      });
      // A closed tab can't stay conflicted — it will re-read on next open.
      setConflictPaths((cprev) => {
        if (!cprev.has(path)) return cprev;
        const next = new Set(cprev);
        next.delete(path);
        return next;
      });
      return remaining;
    });
  }, []);

  // Delete entry
  const deleteEntry = useCallback(async (entry: FileEntry) => {
    if (!window.confirm(`Delete ${entry.path}? This cannot be undone.`)) return;
    setError(null);
    try {
      await mutate("delete", { path: normalizePath(entry.path) });
      await loadDirectory(parentPath(entry.path), true);
      // Close all open tabs for the deleted file, or all files inside a deleted folder
      const prefix = `${entry.path}/`;
      setOpenTabs((prev) => {
        const remaining = prev.filter((t) => t.path !== entry.path && !t.path.startsWith(prefix));
        setActiveTab((current) => {
          if (current === entry.path || current?.startsWith(prefix)) {
            return remaining.length > 0 ? remaining[remaining.length - 1].path : null;
          }
          return current;
        });
        return remaining;
      });
      // Deleted files can't stay conflicted either.
      setConflictPaths((cprev) => {
        const next = new Set(cprev);
        let changed = false;
        for (const p of cprev) {
          if (p === entry.path || p.startsWith(prefix)) { next.delete(p); changed = true; }
        }
        return changed ? next : cprev;
      });
      window.dispatchEvent(new CustomEvent("studio:files-changed", { detail: { projectId, path: entry.path } }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete");
    }
  }, [mutate, loadDirectory, projectId]);

  // Update tab content
  const updateTabContent = useCallback((path: string, content: string) => {
    setOpenTabs((prev) => prev.map((t) => t.path === path ? { ...t, content } : t));
  }, []);

  // Toggle folder
  const toggleFolder = useCallback((path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
    if (!entries[path]) void loadDirectory(path);
  }, [entries, loadDirectory]);

  // Keyboard: Ctrl+S to save, Ctrl+W to close tab
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Don't intercept when typing in inputs/textareas
      const target = e.target as HTMLElement | null;
      if (target?.tagName === "INPUT" || target?.tagName === "TEXTAREA" || target?.tagName === "SELECT" || target?.isContentEditable) {
        // Allow Ctrl+S/Ctrl+W even in inputs — but only for code editor,
        // not for regular text fields. Monaco sets contentEditable on its
        // textarea, so we check for the .xterm and .monaco-editor classes.
        if (!target.closest(".monaco-editor") && !target.closest(".xterm")) {
          return;
        }
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "s" && activeTab) {
        e.preventDefault();
        void saveFile(activeTab);
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "w" && activeTab) {
        e.preventDefault();
        closeTab(activeTab);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [activeTab, saveFile, closeTab]);

  // Listen for external file change events (e.g. from Canvas or chat)
  useEffect(() => {
    if (!projectId) return;
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.projectId === projectId) {
        const changedPath = typeof detail.path === "string" ? detail.path : ".";
        void loadDirectory(parentPath(changedPath), true);
        // Also reload root to catch top-level changes
        if (changedPath !== ".") void loadDirectory(".", true);
        onPreviewRefreshRequest?.();
        // Skip our own save echo — the tab already holds the saved content
        // and a re-read could race the user's next keystroke.
        if (detail?.source === "code-save") return;
        // Keep open tabs truthful: a file the agent just rewrote must not
        // stay stale in the editor, or Save would clobber the new content.
        // Tabs with unsaved user edits are flagged instead of silently
        // overwritten — the user reloads explicitly from the conflict strip.
        for (const tab of openTabsRef.current) {
          if (changedPath !== "." && tab.path !== changedPath) continue;
          if (tab.content !== tab.original) {
            setConflictPaths((prev) => new Set(prev).add(tab.path));
          } else {
            void reloadTabContent(tab.path);
          }
        }
      }
    };
    window.addEventListener("studio:files-changed", handler);
    return () => window.removeEventListener("studio:files-changed", handler);
  }, [projectId, loadDirectory, reloadTabContent, onPreviewRefreshRequest]);

  // Panel linking (board B3, also live in the stage layout): a file
  // opened in the Files panel — or via the studio.open_file action —
  // surfaces here as an editor tab through the existing openFile path.
  // Ignores events for other projects and malformed paths, exactly like
  // the Files panel's own listener.
  useEffect(() => {
    if (!projectId) return;
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.projectId !== projectId) return;
      const rawPath = typeof detail?.path === "string" ? detail.path : "";
      let normalized: string;
      try {
        normalized = normalizePath(rawPath);
      } catch {
        return;
      }
      if (normalized === ".") return;
      // A line rides along only from senders that parsed one out of
      // real output (the Checks chip). Anything else opens at the top,
      // exactly as before.
      const line =
        typeof detail?.line === "number" && Number.isInteger(detail.line) && detail.line > 0
          ? detail.line
          : null;
      pendingRevealRef.current = line ? { path: normalized, line } : null;
      void openFile(normalized).then(() => tryRevealPendingLine());
    };
    window.addEventListener(STUDIO_EVENT_OPEN_FILE, handler);
    return () => window.removeEventListener(STUDIO_EVENT_OPEN_FILE, handler);
  }, [projectId, openFile, tryRevealPendingLine]);

  // The editor mounts after the tab's content loads; if a reveal is
  // still pending for the now-active tab, fire it on mount and whenever
  // the active tab settles.
  useEffect(() => {
    if (pendingRevealRef.current && pendingRevealRef.current.path === activeTab) {
      tryRevealPendingLine();
    }
  }, [activeTab, openTabs, tryRevealPendingLine]);

  // Rail consolidation: external entry points (chat Jobs' Checks
  // summon, the Files panel open actions, the bottom drawer's Files
  // jump) ask this box to show the Files view or a run section —
  // either through the viewRequest prop (CommandStudio's route: no
  // timing race with a freshly mounted box) or the
  // STUDIO_EVENT_OPEN_CODE_VIEW window event. Views this mount was
  // not given content for are ignored — the board Code panel never
  // receives these, and if one arrives it stays on its own views.
  const applyCodeViewRequest = useCallback(
    (view?: string, section?: string) => {
      if (view === "files" && filesContent) {
        setCodeBoxView("files");
      } else if (view === "run" && runContent) {
        setCodeBoxView("run");
        if (section && CODE_RUN_SECTIONS.some((s) => s.id === section)) {
          setRunSection(section as CodeRunSection);
        }
      } else if (view === "plan") {
        if (runContent) {
          setCodeBoxView("run");
          setRunSection("plan");
        } else if (onOpenPlanStage) {
          // Tab consolidation: Plan is a top-level stage in this
          // mount — route the request to the stage rail instead of
          // opening a duplicate Plan view inside the box.
          onOpenPlanStage();
        } else {
          setCodeBoxView("plan");
        }
      }
    },
    [filesContent, runContent, onOpenPlanStage],
  );

  const appliedViewNonceRef = useRef(0);
  useEffect(() => {
    if (!viewRequest || viewRequest.nonce === appliedViewNonceRef.current) return;
    appliedViewNonceRef.current = viewRequest.nonce;
    applyCodeViewRequest(viewRequest.view, viewRequest.section);
  }, [viewRequest, applyCodeViewRequest]);

  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as
        | { view?: string; section?: string }
        | undefined;
      if (!detail) return;
      applyCodeViewRequest(detail.view, detail.section);
    };
    window.addEventListener(STUDIO_EVENT_OPEN_CODE_VIEW, handler);
    return () => window.removeEventListener(STUDIO_EVENT_OPEN_CODE_VIEW, handler);
  }, [applyCodeViewRequest]);

  const activeTabData = openTabs.find((t) => t.path === activeTab);
  const isDirty = activeTabData && activeTabData.content !== activeTabData.original;

  // Rail consolidation: the views this mount actually offers. Files
  // appears only when its content was threaded in; when the run
  // section was threaded in, the standalone Plan view folds into Run
  // (Plan is the run section's first tab). Tab consolidation
  // (2026-12-05): when the parent owns the stage rail, the Plan and
  // Canvas / Design views are not offered at all — they are top-level
  // stages, not Code-box views. The effective view guards against
  // state naming a view this mount does not offer.
  const visibleViews: { id: CodeBoxView; label: string }[] = [];
  for (const view of CODE_BOX_VIEWS) {
    if (view.id === "plan") {
      if (runContent) {
        visibleViews.push({ id: "run", label: "Run" });
        continue;
      }
      if (onOpenPlanStage) continue;
    }
    if (view.id === "canvas-design" && onOpenCanvasStage) continue;
    visibleViews.push(view);
    if (view.id === "code" && filesContent) {
      visibleViews.push({ id: "files", label: "Files" });
    }
  }
  const effectiveCodeBoxView: CodeBoxView =
    codeBoxView === "plan" && runContent
      ? "run"
      : codeBoxView === "run" && !runContent
        ? "code"
        : codeBoxView === "files" && !filesContent
          ? "code"
          : codeBoxView === "plan" && onOpenPlanStage
            ? "code"
            : codeBoxView === "canvas-design" && onOpenCanvasStage
              ? "code"
              : codeBoxView;

  // The Plan surface element — shared by the standalone Plan view and
  // the run section's Plan tab. Only one Code-box view renders at a
  // time, so the element is never mounted twice at once.
  const planElement = planCapabilities ? (
    <StudioPlanSurface
      capabilities={planCapabilities}
      modelLabel={planModelLabel ?? ""}
      onOpenCode={() => setCodeBoxView("code")}
      onOpenCanvas={() => {
        // Tab consolidation: in stage-owned mounts the Canvas &
        // Design stage lives on the top-level rail; only mounts with
        // no stage rail keep it as a view inside this box.
        if (onOpenCanvasStage) onOpenCanvasStage();
        else setCodeBoxView("canvas-design");
      }}
      onOpenPreview={() => setCodeBoxView("code")}
      onOpenTerminal={() => onSummonPanel?.("terminal")}
      onOpenActivity={() => onSummonPanel?.("activity")}
      onOpenFiles={() => setCodeBoxView(filesContent ? "files" : "code")}
      onRollback={() => onRollback?.()}
    />
  ) : (
    <div className="flex flex-1 items-center justify-center px-4 text-center">
      <p className="text-[11px] font-medium" style={{ color: "var(--text-muted)" }}>
        Plan is not available in this Code panel mount.
      </p>
    </div>
  );

  // ─── Render ─────────────────────────────────────────────────────

  return (
    <div className="flex h-full w-full flex-col overflow-hidden" style={{ backgroundColor: "var(--studio-surface)" }}>
      {/* Top bar: view toggle + repo info */}
      <div
        className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5 glass-toolbar"
        style={{ borderColor: "var(--glass-border)", borderRadius: 0 }}
      >
        {repositoryName && (
          <span className="text-[10px] font-bold" style={{ color: "var(--text-secondary)" }} title={repositoryName}>
            {repositoryName}
          </span>
        )}
        {branch && (
          <>
            <span style={{ color: "var(--studio-border-strong)" }}>·</span>
            <span className="text-[10px] font-medium" style={{ color: "var(--text-muted)" }}>{branch}</span>
          </>
        )}
        {/* Code-box views: the sections of the Code stage that live
            only inside this box (Code / Files / Run in stage-owned
            mounts; the original Plan / Canvas & Design views survive
            only on mounts with no top-level stage rail — see the
            CODE_BOX_VIEWS note). With a single view there is nothing
            to switch between, so no second tab bar renders at all. */}
        {visibleViews.length > 1 && (
        <div
          className="flex items-center gap-0.5 rounded-md p-0.5"
          style={{ backgroundColor: "rgba(0,0,0,0.04)" }}
          role="tablist"
          aria-label="Code panel views"
          data-testid="code-box-view-tabs"
        >
          {visibleViews.map((view) => {
            const isActive = effectiveCodeBoxView === view.id;
            return (
              <button
                key={view.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                data-testid={`code-box-view-${view.id}`}
                onClick={() => setCodeBoxView(view.id)}
                className="flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-bold transition"
                style={{
                  backgroundColor: isActive ? "rgba(155,77,255,0.15)" : "transparent",
                  color: isActive ? "#9b4dff" : "var(--text-muted)",
                }}
                title={view.label}
              >
                {view.label}
              </button>
            );
          })}
        </div>
        )}
        <button type="button" onClick={toggleFiles} className="shrink-0 rounded px-2 py-0.5 text-[10px] font-bold transition" style={{ color: "var(--text-muted)" }} aria-label={filesHidden ? "Show files" : "Hide files"} title={filesHidden ? "Show files" : "Hide files"} data-testid="code-files-toggle">{filesHidden ? "Show files" : "Hide files"}</button>
        <div className="flex-1" />
        {/* Editor-region toggle — only meaningful in the Code view */}
        {effectiveCodeBoxView === "code" && (
        <div className="flex items-center gap-0.5 rounded-md p-0.5" style={{ backgroundColor: "rgba(0,0,0,0.04)" }}>
          {CODE_VIEW_MODES.map((mode) => {
            const Icon = mode.icon;
            const isActive = viewMode === mode.id;
            return (
              <button
                key={mode.id}
                type="button"
                onClick={() => setViewMode(mode.id)}
                className="flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-bold transition"
                style={{
                  backgroundColor: isActive ? "rgba(155,77,255,0.15)" : "transparent",
                  color: isActive ? "#9b4dff" : "var(--text-muted)",
                }}
                title={mode.label}
              >
                <Icon size={11} />
                {mode.label}
              </button>
            );
          })}
        </div>
        )}
      </div>

      {/* Error banner */}
      {error && projectId && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-[11px]" style={{ borderColor: "rgba(227,179,65,0.25)", backgroundColor: "rgba(227,179,65,0.07)", color: "var(--text-secondary)" }} role="status" data-testid="code-workspace-notice">
          <span className="min-w-0 flex-1">
            {/workspace not ready|workspace.*(failed|unavailable|not connected)/i.test(error)
              ? "Your project workspace isn't connected yet — chat still works. Reconnect to load your files."
              : error}
          </span>
          <button type="button" onClick={() => void retryWorkspace()} disabled={reconnecting} className="rounded px-2 py-0.5 text-[10px] font-bold underline disabled:opacity-40">
            {reconnecting ? "Reconnecting…" : "Retry"}
          </button>
          <button type="button" onClick={() => setError(null)} className="text-[10px] underline">dismiss</button>
        </div>
      )}

      {readOnlyFallback && projectId && !error && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-[11px]" style={{ borderColor: "rgba(227,179,65,0.25)", backgroundColor: "rgba(227,179,65,0.07)", color: "var(--text-secondary)" }} role="status" data-testid="code-readonly-fallback-notice">
          <span className="min-w-0 flex-1">
            File service is asleep — showing your actual project files read-only. Tap Retry to check again.
          </span>
          <button type="button" onClick={() => void retryWorkspace()} disabled={reconnecting} className="rounded px-2 py-0.5 text-[10px] font-bold underline disabled:opacity-40">
            Retry
          </button>
        </div>
      )}

      {/* No project empty state — the Files and Run views carry
          their own no-project states (their compositions render
          without a project), so the empty state yields to them. */}
      {!projectId && effectiveCodeBoxView !== "files" && effectiveCodeBoxView !== "run" && (
        <div className="flex flex-1 items-center justify-center">
          <div className="flex flex-col items-center gap-2">
            <FileText size={32} opacity={0.2} style={{ color: "var(--text-muted)" }} />
            <p className="text-[12px] font-medium" style={{ color: "var(--text-muted)" }}>Select or create a project to start coding</p>
          </div>
        </div>
      )}

      {/* Main content area — the one-box three-region layout
          (Explorer + editor + app preview, simultaneously), shown in
          the Code view only. Plan and Canvas / Design are separate
          Code-box views below. */}
      {projectId && effectiveCodeBoxView === "code" && (
      <div className="flex min-h-0 flex-1" data-testid="code-box-code-view">
        {/* Left: File Explorer */}
        <div
          className="w-[220px] shrink-0 overflow-y-auto glass-panel max-[640px]:w-[132px]"
          style={{ display: filesHidden ? "none" : undefined, borderRight: "1px solid var(--glass-border)", borderRadius: 0 }}
        >
          <div className="sticky top-0 z-10 flex items-center justify-between px-2.5 py-2" style={{ backgroundColor: "var(--studio-surface)", borderBottom: "1px solid var(--studio-border)" }}>
            <span className="text-[10px] font-black uppercase tracking-[0.1em]" style={{ color: "var(--text-muted)" }}>Files</span>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => setDialog({ kind: "file", directory: ".", value: "" })}
                disabled={!writeAccess}
                className="rounded p-0.5 transition hover:bg-white/8 disabled:opacity-30"
                style={{ color: "var(--text-muted)" }}
                title="New file"
              >
                <Plus size={11} />
              </button>
              <button
                type="button"
                onClick={() => setDialog({ kind: "folder", directory: ".", value: "" })}
                disabled={!writeAccess}
                className="rounded p-0.5 transition hover:bg-white/8 disabled:opacity-30"
                style={{ color: "var(--text-muted)" }}
                title="New folder"
              >
                <FolderPlus size={11} />
              </button>
              <button
                type="button"
                onClick={() => projectId && void loadDirectory(".", false, true)}
                className="rounded p-0.5 transition hover:bg-white/8"
                style={{ color: "var(--text-muted)" }}
                title="Refresh"
              >
                <RefreshCw size={11} className={loading ? "animate-spin" : ""} />
              </button>
            </div>
          </div>
          {/* Dialog: create file/folder or rename */}
          {dialog && (
            <form onSubmit={submitDialog} className="flex shrink-0 items-center gap-1.5 border-b px-2 py-1.5" style={{ borderColor: "var(--studio-border)" }}>
              <span className="min-w-0 truncate text-[9px]" style={{ color: "var(--text-muted)" }}>
                {dialog.kind === "rename" ? `Rename ${baseName(dialog.sourcePath)}` : dialog.kind === "folder" ? "New folder" : "New file"}
              </span>
              <input
                autoFocus
                value={dialog.value}
                onChange={(e) => setDialog({ ...dialog, value: e.target.value })}
                className="min-w-0 flex-1 rounded border bg-transparent px-1.5 py-1 text-[10px] outline-none"
                style={{ borderColor: "var(--studio-border)", color: "var(--text-primary)" }}
                aria-label="Name"
              />
              <button type="submit" className="rounded p-1" style={{ backgroundColor: "var(--litt-primary)", color: "#fff" }} aria-label="Confirm">
                <Save size={10} />
              </button>
              <button type="button" onClick={() => setDialog(null)} className="rounded p-1 hover:bg-white/8" style={{ color: "var(--text-muted)" }} aria-label="Cancel">
                <X size={10} />
              </button>
            </form>
          )}
          {(workspaceStatus === "provisioning" || workspaceStatus === "preparing" || workspaceStatus === "not_prepared") && (
            <div className="flex items-center gap-1.5 border-b px-2.5 py-1.5 text-[10px]" style={{ borderColor: "rgba(227,179,65,0.2)", color: "#e3b341" }}>
              <Loader2 size={11} className="animate-spin" /> Preparing workspace…
            </div>
          )}
          {(workspaceStatus === "failed" || workspaceStatus === "error") && (
            <div className="flex flex-wrap items-center gap-1.5 border-b px-2.5 py-1.5 text-[10px]" style={{ borderColor: "rgba(227,179,65,0.25)", color: "var(--text-secondary)" }} role="status">
              <span>Workspace is not connected yet.</span>
              <button
                type="button"
                onClick={() => void retryWorkspace()}
                disabled={reconnecting}
                className="ml-1 rounded px-1.5 py-0.5 text-[9px] font-bold underline hover:bg-white/8 disabled:opacity-40"
              >
                {reconnecting ? "Reconnecting…" : "Retry"}
              </button>
            </div>
          )}
          {mutating && (
            <div className="flex items-center gap-1.5 border-b px-2.5 py-1.5 text-[10px]" style={{ borderColor: "rgba(155,77,255,0.2)", color: "#9b4dff" }}>
              <Loader2 size={11} className="animate-spin" /> Working…
            </div>
          )}
          <FileTree
            entries={entries}
            expanded={expanded}
            activePath={activeTab}
            onToggle={toggleFolder}
            onOpen={openFile}
            onRename={(path, name) => setDialog({ kind: "rename", sourcePath: path, value: name })}
            onDelete={deleteEntry}
            onCreateFile={(dir) => setDialog({ kind: "file", directory: dir, value: "" })}
            onCreateFolder={(dir) => setDialog({ kind: "folder", directory: dir, value: "" })}
            writeAccess={writeAccess}
            loading={loading}
          />
        </div>

        {/* Center: Editor + Preview */}
        <div ref={splitRowRef} className="flex min-w-0 flex-1 flex-row">
          {/* Editor — shown in code and split modes */}
          {(viewMode === "code" || viewMode === "split") && (
            <div className="flex min-w-[180px] flex-1 flex-col" style={viewMode === "split" ? { borderRight: "1px solid var(--studio-border)", flexBasis: `${splitPct}%`, flexGrow: 0, flexShrink: 1 } : {}} data-testid="code-editor-region">
              {/* Tabs */}
              <div className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b px-1" style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-surface)", minHeight: 32 }}>
                {openTabs.length === 0 && (
                  <span className="px-2 py-1.5 text-[10px]" style={{ color: "var(--text-muted)" }}>No file open</span>
                )}
                {openTabs.map((tab) => {
                  const dirty = tab.content !== tab.original;
                  const isActive = tab.path === activeTab;
                  const conflicted = conflictPaths.has(tab.path);
                  const name = tab.path.split("/").pop() ?? tab.path;
                  return (
                    <div
                      key={tab.path}
                      onClick={() => setActiveTab(tab.path)}
                      className="group flex shrink-0 cursor-pointer items-center gap-1.5 rounded-t px-2.5 py-1.5 text-[11px] font-medium transition"
                      style={{
                        backgroundColor: isActive ? "var(--studio-bg)" : "transparent",
                        color: isActive ? "var(--text-primary)" : "var(--text-muted)",
                        borderBottom: isActive ? "2px solid #9b4dff" : "2px solid transparent",
                      }}
                      title={conflicted ? "Changed by LiTT — reload to see the latest before saving" : undefined}
                    >
                      <span className="max-w-[140px] break-all text-left leading-tight" title={tab.path}>{name}</span>
                      {conflicted && <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: "#ef4444" }} aria-label="External change conflict" />}
                      {!conflicted && dirty && <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: "#e3b341" }} />}
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); closeTab(tab.path); }}
                        className="rounded p-0.5 opacity-0 transition group-hover:opacity-100 hover:bg-white/10"
                        style={{ color: "var(--text-muted)" }}
                      >
                        <X size={10} />
                      </button>
                    </div>
                  );
                })}
                <div className="flex-1" />
                {activeTabData && (
                  <button type="button" data-testid="code-copy-all" onClick={() => { void navigator.clipboard?.writeText(activeTabData.content ?? "").then(() => { setCopiedAll(true); window.setTimeout(() => setCopiedAll(false), 1600); }).catch(() => {}); }} className="flex shrink-0 items-center gap-1 rounded px-2 py-1 text-[10px] font-bold transition hover:bg-white/8" style={{ color: "var(--text-muted)" }} title="Copy all code in this file">{copiedAll ? "Copied" : "Copy all"}</button>
                )}
                {activeTab && isDirty && writeAccess && (
                  <button
                    type="button"
                    onClick={() => void saveFile(activeTab)}
                    disabled={saving || conflictPaths.has(activeTab)}
                    className="flex shrink-0 items-center gap-1 rounded px-2 py-1 text-[10px] font-bold text-accent transition hover:bg-white/8 disabled:cursor-not-allowed disabled:opacity-40"
                    title={conflictPaths.has(activeTab) ? "LiTT changed this file — reload first" : "Save (Ctrl+S)"}
                  >
                    {saving ? <Loader2 size={11} className="animate-spin" /> : <Save size={11} />}
                    Save
                  </button>
                )}
              </div>

              {/* Save-status line (Kimi wiring item 15): language,
                  line count, and the save state of the ACTIVE tab —
                  "Saved · just now / Ns ago" from the timestamp
                  saveFile recorded, "Unsaved changes" while dirty.
                  Monaco's native find (Ctrl+F) already covers the
                  find half of the Kimmy original; nothing ported. */}
              {activeTabData && (
                <div
                  className="flex shrink-0 items-center gap-1.5 border-b px-2.5 py-1 text-[9px]"
                  style={{ borderColor: "var(--studio-border)", color: "var(--text-muted)", backgroundColor: "var(--studio-surface)" }}
                  data-testid="code-save-status"
                >
                  <span className="font-mono">{getLanguage(activeTabData.path)}</span>
                  <span aria-hidden>·</span>
                  <span className="tabular-nums">
                    {activeTabData.content ? activeTabData.content.split("\n").length : 0} lines
                  </span>
                  {isDirty ? (
                    <>
                      <span aria-hidden>·</span>
                      <span style={{ color: "#e3b341" }}>Unsaved changes</span>
                    </>
                  ) : lastSaved && lastSaved.path === activeTabData.path ? (
                    <>
                      <span aria-hidden>·</span>
                      <span>Saved · {formatSavedAgo(lastSaved.at, nowTick)}</span>
                    </>
                  ) : null}
                </div>
              )}

              {/* External-change conflict strip — saving a stale tab must be explicit */}
              {activeTab && conflictPaths.has(activeTab) && (
                <div className="flex shrink-0 items-center gap-2 border-b px-2 py-1.5 text-[10px]" style={{ borderColor: "rgba(239,68,68,0.3)", backgroundColor: "rgba(239,68,68,0.08)", color: "#dc2626" }}>
                  <span className="min-w-0 flex-1">LiTT changed this file while you had unsaved edits. Saving now would overwrite those changes.</span>
                  <button
                    type="button"
                    onClick={() => void reloadTabContent(activeTab)}
                    className="shrink-0 rounded-md px-2 py-1 font-bold"
                    style={{ backgroundColor: "rgba(239,68,68,0.15)", color: "#b91d1c" }}
                  >
                    Reload latest
                  </button>
                  <button
                    type="button"
                    onClick={() => setConflictPaths((prev) => { const next = new Set(prev); next.delete(activeTab); return next; })}
                    className="shrink-0 rounded-md px-2 py-1 font-bold"
                    style={{ color: "var(--text-muted)" }}
                    title="Dismiss — your next save will overwrite LiTT's change"
                  >
                    Keep mine
                  </button>
                </div>
              )}

              {/* Breadcrumb + quick actions */}
              {activeTabData && (
                <div className="flex shrink-0 items-center gap-1 border-b px-2 py-1" style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-surface)" }}>
                  <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto text-[10px]" style={{ color: "var(--text-muted)" }}>
                    {activeTabData.path.split("/").map((seg, i, arr) => (
                      <span key={i} className="flex items-center gap-0.5 shrink-0">
                        {i > 0 && <span style={{ color: "var(--studio-border-strong)" }}>/</span>}
                        <span style={{ color: i === arr.length - 1 ? "var(--text-primary)" : "var(--text-muted)", fontWeight: i === arr.length - 1 ? 700 : 400 }}>{seg}</span>
                      </span>
                    ))}
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {[
                      { label: "Explain", prompt: `Explain what ${activeTabData.path} does` },
                      { label: "Fix", prompt: `Find and fix bugs in ${activeTabData.path}` },
                      { label: "Refactor", prompt: `Refactor ${activeTabData.path} for clarity` },
                    ].map((action) => (
                      <button
                        key={action.label}
                        type="button"
                        onClick={() => window.dispatchEvent(new CustomEvent("studio:quick-action", { detail: { prompt: action.prompt } }))}
                        className="min-h-8 rounded px-2 py-1 text-[10px] font-bold transition hover:bg-white/8 active:scale-95"
                        style={{ color: "var(--text-muted)" }}
                        title={action.prompt}
                      >
                        {action.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Monaco Editor */}
              <div className="min-h-0 flex-1">
                {fileLoading ? (
                  <div className="flex h-full items-center justify-center">
                    <Loader2 size={20} className="animate-spin" style={{ color: "var(--text-muted)" }} />
                  </div>
                ) : activeTabData ? (
                  <MonacoEditor
                    height="100%"
                    language={getLanguage(activeTabData.path)}
                    value={activeTabData.content}
                    theme="vs-dark"
                    onChange={(value) => updateTabContent(activeTabData.path, value ?? "")}
                    onMount={(editor) => { editorRef.current = editor; tryRevealPendingLine(); }}
                    options={{
                      fontSize: 13,
                      fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
                      fontLigatures: true,
                      minimap: { enabled: false },
                      scrollBeyondLastLine: false,
                      wordWrap: "on",
                      tabSize: 2,
                      automaticLayout: true,
                      padding: { top: 12 },
                      lineNumbers: "on",
                      folding: true,
                      renderWhitespace: "selection",
                      smoothScrolling: true,
                      cursorBlinking: "smooth",
                      cursorSmoothCaretAnimation: "on",
                    }}
                  />
                ) : (
                  <div className="flex h-full flex-col items-center justify-center gap-2">
                    <FileText size={32} opacity={0.2} style={{ color: "var(--text-muted)" }} />
                    <p className="text-[12px] font-medium" style={{ color: "var(--text-muted)" }}>Open a file from the sidebar</p>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* File Preview — shown in split and file-preview modes */}
          {(viewMode === "split" || viewMode === "file-preview") && (
            <div className="flex min-w-0 flex-1 flex-col max-[640px]:hidden" data-testid="code-file-preview-region">
              <StudioFilePreview
                projectId={projectId}
                selection={{
                  path: selectedFileInfo?.path ?? activeTab,
                  content: activeTabData?.content ?? (selectedFileInfo && !isTextFile(selectedFileInfo.path) ? null : null),
                  size: selectedFileInfo?.size ?? null,
                  loading: fileLoading,
                  error: null,
                  dirty: activeTabData ? activeTabData.content !== activeTabData.original : false,
                }}
              />
            </div>
          )}

          {/* App Preview region — the third region of the one-box
              layout, visible simultaneously with Explorer + editor.
              It renders the ONE shared preview element relocated from
              CommandStudio (previewContent), or the pointer card
              (previewPlaceholder) when the standalone Preview panel is
              the preview's current home. CodeWorkspace never mounts
              its own StudioPreviewPanel. Device toggles and preview
              logs travel with StudioPreviewPanel itself. */}
          {viewMode === "split" && (
            <div role="separator" aria-label="Drag to resize editor and preview" data-testid="code-split-divider" onPointerDown={onDividerPointer} className="w-2 shrink-0 cursor-col-resize touch-none" style={{ background: "var(--studio-border)" }} />
          )}
          {viewMode !== "code" && (
          <div
            className="flex min-w-0 flex-1 flex-col"
            data-testid="code-preview-region"
            // Remediation Batch A (2026-12-05): this region previously
            // took an equal flex-1 share alongside the editor and the
            // file preview, so in Split mode the live preview was
            // squeezed to roughly a third of the box (~390px) and
            // rendered sites wrapped like a phone inside a desktop
            // workspace. The preview is the widest consumer in the
            // row, so it now takes a double share (1/2 of the center
            // in Split mode, 2/3 in Code mode) while the editor and
            // file preview keep their full shares relative to each
            // other.
            style={{ borderLeft: "1px solid var(--studio-border)", flexGrow: 1, minWidth: 120 }}
          >
            {previewContent ?? previewPlaceholder ?? (
              <div
                className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center"
                data-testid="code-preview-unavailable"
              >
                <Monitor size={24} opacity={0.3} style={{ color: "var(--text-muted)" }} />
                <p className="text-[11px] font-medium" style={{ color: "var(--text-muted)" }}>
                  No preview is mounted in the Code panel.
                </p>
              </div>
            )}
          </div>
          )}
        </div>
        </div>
      )}

      {/* Plan view — StudioPlanSurface inside the Code box. This
          standalone view survives only on mounts with no top-level
          stage rail (the board Code panel): in stage-owned mounts
          Plan is a top-level stage and effectiveCodeBoxView never
          lands here, and when the run section is threaded in, Plan
          folds into Run as its first section. Its Open-* actions are
          rewired: targets that now live in Code switch this box's
          view; the rest summon their board panels. */}
      {projectId && effectiveCodeBoxView === "plan" && (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="code-box-plan-view">
          {planElement}
        </div>
      )}

      {/* Files view — rail consolidation (2026-11-25): the ONE
          project-files composition lives inside the Code box in the
          Regular layout. The element is threaded in by CommandStudio;
          this view is its only mount in that layout. Like the rail
          panes it replaces, the view stays MOUNTED and toggles
          visibility, so the file tree keeps its scroll and loaded
          state across view switches. */}
      {filesContent && (
        <div
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
          style={{ display: effectiveCodeBoxView === "files" ? undefined : "none" }}
          data-active={effectiveCodeBoxView === "files"}
          data-testid="code-box-files-view"
        >
          {filesContent}
        </div>
      )}

      {/* Run view — rail consolidation (2026-11-25): the run section
          inside Code — Plan · Checks · Approvals · Changes · Activity
          · Deploy in one place (Larry's 2026-11-20 ruling). The view
          stays mounted (visibility toggled) once the box is open, and
          its section panes do the same, so the Activity feed and the
          health panels keep their state across switches. */}
      {runContent && (
        <div
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
          style={{ display: effectiveCodeBoxView === "run" ? undefined : "none" }}
          data-active={effectiveCodeBoxView === "run"}
          data-testid="code-box-run-view"
        >
          <div
            className="no-scrollbar flex shrink-0 items-center gap-0.5 overflow-x-auto border-b px-2 py-1"
            style={{ borderColor: "var(--studio-border)" }}
            role="tablist"
            aria-label="Run section"
            data-testid="code-run-section-tabs"
          >
            {CODE_RUN_SECTIONS.map((section) => {
              const selected = runSection === section.id;
              return (
                <button
                  key={section.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-testid={`code-run-section-${section.id}`}
                  onClick={() => setRunSection(section.id)}
                  className="shrink-0 whitespace-nowrap rounded px-2 py-1 text-[11px] font-bold transition"
                  style={{
                    color: selected ? "var(--text-main)" : "var(--text-dim)",
                    backgroundColor: selected
                      ? "color-mix(in srgb, var(--color-accent) 12%, transparent)"
                      : "transparent",
                  }}
                >
                  {section.label}
                </button>
              );
            })}
          </div>
          <div className="relative min-h-0 flex-1 overflow-hidden">
            {CODE_RUN_SECTIONS.map((section) => {
              const content =
                section.id === "plan"
                  ? planElement
                  : runContent[section.id as keyof CodeRunContent];
              return (
                <div
                  key={section.id}
                  className="absolute inset-0 flex flex-col overflow-hidden"
                  style={{
                    visibility: runSection === section.id ? "visible" : "hidden",
                    pointerEvents: runSection === section.id ? "auto" : "none",
                  }}
                  data-active={runSection === section.id}
                  data-testid={`code-run-pane-${section.id}`}
                >
                  {content}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Canvas / Design view — the single inseparable Canvas &
          Design surface (its own Build/Design toggle), threaded in
          from CommandStudio like the preview element. Like the
          standalone Plan view above, it renders only on mounts with
          no top-level stage rail; stage-owned mounts reach Canvas &
          Design from the stage rail instead. */}
      {projectId && effectiveCodeBoxView === "canvas-design" && (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="code-box-canvas-design-view">
          {canvasContent ?? (
            <div className="flex flex-1 items-center justify-center px-4 text-center">
              <p className="text-[11px] font-medium" style={{ color: "var(--text-muted)" }}>
                Canvas / Design is not available in this Code panel mount.
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─── File Tree Component ──────────────────────────────────────────

function FileTree({
  entries,
  expanded,
  activePath,
  onToggle,
  onOpen,
  onRename,
  onDelete,
  onCreateFile,
  onCreateFolder,
  writeAccess,
  loading,
}: {
  entries: Record<string, FileEntry[]>;
  expanded: Set<string>;
  activePath: string | null;
  onToggle: (path: string) => void;
  onOpen: (path: string) => void;
  onRename: (path: string, name: string) => void;
  onDelete: (entry: FileEntry) => void;
  onCreateFile: (dir: string) => void;
  onCreateFolder: (dir: string) => void;
  writeAccess: boolean;
  loading: boolean;
}) {
  function renderDir(dir: string, depth: number): React.ReactNode {
    const items = entries[dir];
    if (!items) return null;
    return items.map((item) => {
      const isExpanded = expanded.has(item.path);
      const isActive = activePath === item.path;
      const indent = depth * 12 + 8;
      const name = item.name;

      if (item.type === "folder") {
        return (
          <div key={item.path}>
            <div className="group flex items-center" style={{ paddingLeft: indent }}>
              <button
                type="button"
                onClick={() => onToggle(item.path)}
                className="flex flex-1 items-center gap-1 py-1 pr-1 text-left transition hover:bg-white/4"
                style={{ color: "var(--text-secondary)" }}
              >
                {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                <Folder size={12} style={{ color: "var(--text-muted)" }} />
                <span className="min-w-0 break-all text-left text-[11px] font-medium leading-tight" title={item.path}>{name}</span>
                {item.gitStatus && <GitBadge status={item.gitStatus} />}
              </button>
              <div className="flex shrink-0 items-center opacity-0 transition group-hover:opacity-100">
                <button type="button" onClick={() => onCreateFile(item.path)} disabled={!writeAccess} className="rounded p-0.5 hover:bg-white/10 disabled:opacity-30" title={`New file in ${name}`}><Plus size={10} /></button>
                <button type="button" onClick={() => onCreateFolder(item.path)} disabled={!writeAccess} className="rounded p-0.5 hover:bg-white/10 disabled:opacity-30" title={`New folder in ${name}`}><FolderPlus size={10} /></button>
                <button type="button" onClick={() => onRename(item.path, name)} disabled={!writeAccess} className="rounded p-0.5 hover:bg-white/10 disabled:opacity-30" title="Rename"><Pencil size={10} /></button>
                <button type="button" onClick={() => onDelete(item)} disabled={!writeAccess} className="rounded p-0.5 hover:bg-red-500/10 disabled:opacity-30" title="Delete"><Trash2 size={10} /></button>
              </div>
            </div>
            {isExpanded && renderDir(item.path, depth + 1)}
          </div>
        );
      }

      return (
        <div key={item.path} className="group flex items-center" style={{ paddingLeft: indent + 16 }}>
          <button
            type="button"
            onClick={() => onOpen(item.path)}
            className="flex flex-1 items-center gap-1 py-1 pr-1 text-left transition hover:bg-white/4"
            style={{ color: isActive ? "#9b4dff" : "var(--text-secondary)" }}
          >
            <FileText size={11} style={{ color: isActive ? "#9b4dff" : "var(--text-muted)" }} />
            <span className="min-w-0 break-all text-left text-[11px] leading-tight" style={{ fontWeight: isActive ? 700 : 400 }} title={item.path}>{name}</span>
            {item.gitStatus && <GitBadge status={item.gitStatus} />}
          </button>
          <div className="flex shrink-0 items-center opacity-0 transition group-hover:opacity-100">
            <button type="button" onClick={() => onRename(item.path, name)} disabled={!writeAccess} className="rounded p-0.5 hover:bg-white/10 disabled:opacity-30" title="Rename"><Pencil size={10} /></button>
            <button type="button" onClick={() => onDelete(item)} disabled={!writeAccess} className="rounded p-0.5 hover:bg-red-500/10 disabled:opacity-30" title="Delete"><Trash2 size={10} /></button>
          </div>
        </div>
      );
    });
  }

  if (loading && Object.keys(entries).length === 0) {
    return (
      <div className="flex items-center justify-center py-8">
        <Loader2 size={16} className="animate-spin" style={{ color: "var(--text-muted)" }} />
      </div>
    );
  }

  return <div className="py-1">{renderDir(".", 0)}</div>;
}

function GitBadge({ status }: { status: NonNullable<FileEntry["gitStatus"]> }) {
  const colors = GIT_BADGE_COLORS[status];
  return (
    <span
      className="inline-flex h-3 w-3 shrink-0 items-center justify-center rounded text-[7px] font-black"
      style={{ backgroundColor: colors.bg, color: colors.color }}
      title={colors.label}
    >
      {status}
    </span>
  );
}
