"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Download,
  FileText,
  Folder,
  FolderPlus,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { useClerkAuth } from "@/hooks/useClerkAuth";
import { useStudioContext } from "../context/StudioContext";
import { STUDIO_EVENT_OPEN_FILE } from "@/lib/canvas/panel-actions";
import { copyToClipboard } from "@/lib/studio/message-copy";
import { useBoardPanelStatusStore } from "../stores/useBoardPanelStatusStore";
import { attemptWorkspacePrepare, isHostExecSettled } from "@/lib/studio/host-exec-session";
import { HOST_EXECUTION_UNAVAILABLE_MESSAGE, HOST_EXECUTION_UNAVAILABLE_SHORT } from "@/lib/projects/runtime-state";
import { isSecretFileName } from "@/lib/studio/secret-files";
import { downloadProjectExport } from "../lib/export-project";

interface FileEntry {
  name: string;
  type: "file" | "folder";
  path: string;
  size?: number;
  gitStatus?: "M" | "A" | "D" | "U" | "C";
}

/** Git status badge colors: M=yellow, A=green, D=red, U=blue, C=cyan */
const GIT_BADGE_COLORS: Record<NonNullable<FileEntry["gitStatus"]>, { bg: string; color: string; label: string }> = {
  M: { bg: "rgba(227,179,65,0.15)", color: "#e3b341", label: "Modified" },
  A: { bg: "rgba(114,242,56,0.15)", color: "#72f238", label: "Added" },
  D: { bg: "rgba(239,68,68,0.15)", color: "#ef4444", label: "Deleted" },
  U: { bg: "rgba(96,165,250,0.15)", color: "#60a5fa", label: "Untracked" },
  C: { bg: "rgba(34,211,238,0.15)", color: "#22d3ee", label: "Conflict" },
};

const GIT_STATUS_VALUES = new Set(["M", "A", "D", "U", "C"]);

/** The files API returns a one-letter git status per entry (the Code
 *  workspace's parser already keeps it); validate before trusting it. */
function parseGitStatus(value: unknown): FileEntry["gitStatus"] {
  return typeof value === "string" && GIT_STATUS_VALUES.has(value)
    ? (value as FileEntry["gitStatus"])
    : undefined;
}

/**
 * Media file extensions (Kimi wiring item 7): image / video / audio
 * files belong to the Media panel, not the text editor. Extension-based
 * because the files API carries no media kind — the same extensions the
 * Asset Lake classifies by.
 */
const MEDIA_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "bmp", "ico",
  "mp4", "webm", "mov", "m4v",
  "mp3", "wav", "ogg", "m4a", "flac", "aac",
]);

export function isMediaPath(path: string): boolean {
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  return MEDIA_EXTENSIONS.has(extension);
}

/**
 * Parse one directory listing from the files API into FileEntry rows
 * (null when the payload is malformed). Shared by the user-facing
 * loader, its prepare-retry path, and the search expansion walk so all
 * three read gitStatus identically.
 */
function parseFileEntries(
  payload: Record<string, unknown> | null,
  directory: string,
): FileEntry[] | null {
  if (!payload || !Array.isArray(payload.entries)) return null;
  return payload.entries
    .flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const raw = entry as { name?: unknown; type?: unknown; size?: unknown; gitStatus?: unknown };
      if (typeof raw.name !== "string" || (raw.type !== "file" && raw.type !== "folder")) return [];
      // Secret-pattern files (.env, private keys, credentials) are
      // never rendered — the server filters its listings too, but no
      // listing source may surface them here (they carried Delete /
      // Rename buttons in the live defect, Larry 2026-12-19).
      if (raw.type === "file" && isSecretFileName(raw.name)) return [];
      return [{
        name: raw.name,
        type: raw.type,
        size: typeof raw.size === "number" ? raw.size : undefined,
        gitStatus: parseGitStatus(raw.gitStatus),
        path: directory === "." ? raw.name : `${directory}/${raw.name}`,
      } satisfies FileEntry];
    })
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "folder" ? -1 : 1));
}

function GitBadge({ status }: { status: NonNullable<FileEntry["gitStatus"]> }) {
  const colors = GIT_BADGE_COLORS[status];
  return (
    <span
      className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded text-[7px] font-black"
      style={{ backgroundColor: colors.bg, color: colors.color }}
      title={colors.label}
      aria-label={`Git: ${colors.label}`}
    >
      {status}
    </span>
  );
}

type DialogState =
  | { kind: "file" | "folder"; directory: string; value: string }
  | { kind: "rename"; sourcePath: string; value: string }
  | null;

type MutationAction = "write" | "delete" | "mkdir" | "rename";

const TEXT_EXTENSIONS = new Set([
  "astro",
  "css",
  "csv",
  "env",
  "html",
  "jsx",
  "json",
  "md",
  "mdx",
  "mjs",
  "scss",
  "sh",
  "sql",
  "svg",
  "toml",
  "ts",
  "tsx",
  "txt",
  "yaml",
  "yml",
]);

/**
 * fetch() with a hard timeout. A hung request must never leave the Files tab
 * spinning on "Loading files…" forever — the workspace-prepare retry path
 * previously had no timeout at all, so a stalled prepare POST wedged the
 * spinner with no error and no retry.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 30_000,
): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new Error("Request timed out — the workspace may be slow. Try refreshing.");
    }
    throw error;
  }
}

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

function joinPath(directory: string, name: string): string {
  const cleanName = name.trim();
  if (!cleanName || cleanName === "." || cleanName === ".." || /[\\/\0]/.test(cleanName)) {
    throw new Error("Use a single valid file or folder name");
  }
  const base = directory === "." ? "" : normalizePath(directory);
  return base ? `${base}/${cleanName}` : cleanName;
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

function isTextFile(path: string): boolean {
  const name = baseName(path);
  if (["Dockerfile", "LICENSE", "Makefile", "README"].includes(name) || name.startsWith(".env")) return true;
  const extension = name.split(".").pop()?.toLowerCase() ?? "";
  return TEXT_EXTENSIONS.has(extension);
}

function formatSize(size?: number): string {
  if (typeof size !== "number") return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export default function StudioProjectFiles({
  projectId,
  repositoryName,
  branch,
  workspaceStatus,
  writeAccess,
  executionGate,
  onSaved,
  onMutation,
  onWorkspacePrepared,
  onOpenMediaFile,
}: {
  projectId: string | null;
  repositoryName: string | null;
  branch: string | null;
  workspaceStatus: string | null;
  writeAccess: boolean;
  /**
   * The server's execution-gate verdict for this project (walk2 D5b,
   * 2026-12-19): a repo-backed project on the hosted service, whose
   * stored workspace status can read "ready" while execution is
   * unavailable by design. When the gate is present the header and
   * banner use the plain host-execution-unavailable treatment
   * regardless of the stored status — the panel previously learned
   * the verdict only after a failed Prepare attempt, so a fresh
   * open read "workspace ready" while the header chip already said
   * unavailable. Sourced by the host from the same project-runtime
   * state the header chip renders.
   */
  executionGate?: "host-execution-unavailable" | null;
  onSaved?: () => void;
  onMutation?: () => void;
  onWorkspacePrepared?: () => void;
  /**
   * Kimi wiring item 7: opening an image/video/audio file routes to
   * the Media surface instead of the text editor. The host decides how
   * (board: summon the Media panel; stage: open the Media dock tab).
   * When absent, media files keep the honest not-text-editable state.
   */
  onOpenMediaFile?: (path: string) => void;
}) {
  const { getToken } = useClerkAuth();
  const { setActiveFile } = useStudioContext();
  const [entries, setEntries] = useState<Record<string, FileEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [activePath, setActivePath] = useState<string | null>(null);
  const [content, setContent] = useState("");
  const [originalContent, setOriginalContent] = useState("");
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [fileLoading, setFileLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  // Specific save states (Studio Finish Spec): the button reads
  // Saving… while the write runs, then Saved until the next edit.
  const [justSaved, setJustSaved] = useState(false);
  const [preparing, setPreparing] = useState(false);
  // True once this project returned the HOST_EXECUTION_DISABLED prepare
  // verdict (this session): the panel settles into the honest unavailable
  // explanation and never auto-retries or offers Prepare again.
  const [hostExecUnavailable, setHostExecUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unsupportedPath, setUnsupportedPath] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  /**
   * Set when LiTT changed the open file while the user had unsaved edits.
   * Save is blocked until the user reloads or explicitly keeps their version.
   */
  const [conflictNotice, setConflictNotice] = useState<string | null>(null);
  // Kimi wiring item 7: filename search + row context menu. The tree
  // loads lazily per directory, so search first expands the tree —
  // walking folders it has not loaded yet (capped) — and only then
  // matches, so results are honest full-path matches, not just the
  // rows that happen to be on screen.
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<FileEntry[] | null>(null);
  const [contextMenu, setContextMenu] = useState<{ entry: FileEntry; x: number; y: number } | null>(null);
  const entriesRef = useRef(entries);
  useEffect(() => {
    entriesRef.current = entries;
  }, [entries]);

  // onWorkspacePrepared is invoked through a ref so loadDirectory never
  // depends on the prop's identity: a parent passing an inline arrow can
  // no longer recreate loadDirectory (and re-fire the panel-wiping load
  // effect) on every render.
  const onWorkspacePreparedRef = useRef(onWorkspacePrepared);
  useEffect(() => {
    onWorkspacePreparedRef.current = onWorkspacePrepared;
  }, [onWorkspacePrepared]);

  // Automatic prepare-recovery is bounded to ONE attempt per project
  // per mount. host-exec-session only caches the coded
  // HOST_EXECUTION_DISABLED verdict — any differently-shaped failure
  // (non-coded 503, non-JSON error body, prepare "ready" but files
  // still failing) previously cycled fetch → prepare → fetch forever,
  // because `preparing` toggling recreated loadDirectory and re-fired
  // the load effect. After the one attempt the load error stands and
  // the manual Prepare button (prepareWorkspace) is the retry path.
  // The budget bounds AUTOMATIC recovery only: an explicit user retry
  // (Refresh, or the load after Prepare) deletes the project's entry
  // first, so a manual retry is a real retry — before that, a failure
  // that consumed the budget during an outage left Refresh standing
  // on the same error and only a full remount ever retried.
  const autoPrepareAttemptedRef = useRef<Set<string>>(new Set());

  const dirty = activePath !== null && content !== originalContent;

  const authHeaders = useCallback(async (json = false): Promise<HeadersInit> => {
    const token = await getToken?.();
    return {
      ...(json ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }, [getToken]);

  const requestJson = useCallback(async (url: string, init?: RequestInit) => {
    // Bounded: every files-tab request goes through the timeout so a hung
    // workspace-prepare (or any other request) surfaces an error with retry
    // instead of an infinite "Loading files…" spinner.
    const response = await fetchWithTimeout(url, {
      credentials: "include",
      ...init,
      headers: {
        ...(await authHeaders(Boolean(init?.body))),
        ...(init?.headers ?? {}),
      },
    });
    const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!response.ok) {
      throw new Error(typeof payload?.error === "string" ? payload.error : `Request failed (${response.status})`);
    }
    return payload;
  }, [authHeaders]);

  // Prepare through the session guard: after a HOST_EXECUTION_DISABLED
  // verdict this resolves "unavailable" without any request, so the
  // files-recovery path below can never spin into a prepare loop.
  const runPrepare = useCallback(() => {
    if (!projectId) return Promise.resolve({ kind: "failed", message: "No project selected" } as const);
    return attemptWorkspacePrepare(projectId, async () =>
      fetchWithTimeout(`/api/studio-projects/${encodeURIComponent(projectId)}/workspace/prepare`, {
        method: "POST",
        credentials: "include",
        headers: await authHeaders(),
      }),
    );
  }, [authHeaders, projectId]);

  // ACC-01 F5: export goes through the canonical client path
  // (lib/export-project) — the same one Static View uses. The previous
  // local copy revoked the object URL synchronously in `finally`,
  // which can cancel the download before the browser commits it, and
  // the button was hard-disabled whenever the terminal workspace
  // status was not "ready", so for sandbox projects the click did
  // nothing at all — no download, no message. The export endpoint
  // verifies/recovers the workspace itself and returns an honest
  // error; surface that verdict instead of pre-judging it here.
  const exportZip = useCallback(async () => {
    if (!projectId || exporting) return;
    setExporting(true);
    setError(null);
    try {
      const result = await downloadProjectExport(projectId, getToken);
      if (!result.ok) setError(result.error);
    } catch (exportError) {
      // downloadProjectExport covers the initial request; a rejection
      // from reading the body (connection drop, timeout) lands here and
      // must still surface instead of failing silently (Greptile,
      // PR #1103).
      setError(exportError instanceof Error ? exportError.message : "Export failed");
    } finally {
      setExporting(false);
    }
  }, [projectId, exporting, getToken]);

  const loadDirectory = useCallback(async (directory: string, silent = false) => {
    if (!projectId) return;
    const safeDirectory = normalizePath(directory);
    if (!silent) setLoading(true);
    setError(null);
    let response: Response | undefined;
    try {
      response = await fetch(`/api/studio-projects/${encodeURIComponent(projectId)}/files?path=${encodeURIComponent(safeDirectory)}`, {
        credentials: "include",
        headers: await authHeaders(),
        signal: AbortSignal.timeout(20_000),
      });
      const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
      // parseFileEntries keeps the API's git status (Kimi wiring items
      // 7 + 11): the row badges and the board toolbar's changed-files
      // count both read it. The inline parser this replaces dropped it,
      // so the badges that already existed in this file never rendered.
      const nextEntries = parseFileEntries(payload, safeDirectory);
      if (!response.ok || !nextEntries) {
        throw new Error(typeof payload?.error === "string" ? payload.error : `Request failed (${response.status})`);
      }
      setEntries((current) => ({ ...current, [safeDirectory]: nextEntries }));
    } catch (loadError) {
      const msg = loadError instanceof Error ? loadError.message : "Failed to load project files";
      const recoverable =
        msg.includes("Workspace") ||
        msg.includes("reparation") ||
        response?.status === 500 ||
        response?.status === 503;
      if (recoverable && !preparing) {
        // Settled host-execution verdict: do not attempt prepare at all.
        // (This branch previously re-POSTed prepare on every load cycle:
        // `preparing` toggling recreated loadDirectory, which re-fired the
        // mount effect, which failed files again — an unbounded loop of
        // 503s for repo-backed projects.)
        if (isHostExecSettled(projectId)) {
          setHostExecUnavailable(true);
          setError(HOST_EXECUTION_UNAVAILABLE_MESSAGE);
          return;
        }
        // One automatic prepare attempt per project per mount (see
        // autoPrepareAttemptedRef above). Beyond it, surface the load
        // error and leave the manual Prepare button as the retry path.
        if (autoPrepareAttemptedRef.current.has(projectId)) {
          setError(msg);
          return;
        }
        autoPrepareAttemptedRef.current.add(projectId);
        setPreparing(true);
        try {
          const outcome = await runPrepare();
          if (outcome.kind === "unavailable") {
            setHostExecUnavailable(true);
            setError(HOST_EXECUTION_UNAVAILABLE_MESSAGE);
            return;
          }
          if (outcome.kind === "failed") {
            setError(outcome.message);
            return;
          }
          const prepPayload = outcome.payload;
          onWorkspacePreparedRef.current?.();
          window.dispatchEvent(new CustomEvent("studio:workspace-recovered", { detail: { projectId, workspaceId: prepPayload.workspaceId } }));
          await new Promise((resolve) => setTimeout(resolve, 600));
          const retryPayload = await requestJson(`/api/studio-projects/${encodeURIComponent(projectId)}/files?path=${encodeURIComponent(safeDirectory)}`);
          const retryEntries = parseFileEntries(retryPayload, safeDirectory);
          if (retryEntries) {
            setEntries((current) => ({ ...current, [safeDirectory]: retryEntries }));
            return;
          }
          setError("Workspace re-preparation did not restore file access. Click Prepare to retry.");
        } catch {
          setError("Workspace was lost and could not be re-prepared automatically. Click Prepare to retry.");
        } finally {
          setPreparing(false);
        }
      } else {
        setError(msg);
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [projectId, requestJson, runPrepare, preparing, authHeaders]);

  // Search expansion loader (Kimi wiring item 7): like loadDirectory
  // but with NO error/recovery side effects — a folder that fails to
  // load during a background search walk simply stays unexpanded, and
  // the match list is computed from whatever the tree actually holds.
  const expandDirectory = useCallback(async (directory: string) => {
    if (!projectId) return;
    const safeDirectory = normalizePath(directory);
    try {
      const response = await fetch(`/api/studio-projects/${encodeURIComponent(projectId)}/files?path=${encodeURIComponent(safeDirectory)}`, {
        credentials: "include",
        headers: await authHeaders(),
        signal: AbortSignal.timeout(20_000),
      });
      const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!response.ok) return;
      const parsed = parseFileEntries(payload, safeDirectory);
      if (parsed) setEntries((current) => ({ ...current, [safeDirectory]: parsed }));
    } catch {
      // Best-effort: expansion keeps what the tree already has.
    }
  }, [authHeaders, projectId]);
  const expandDirectoryRef = useRef(expandDirectory);
  useEffect(() => {
    expandDirectoryRef.current = expandDirectory;
  }, [expandDirectory]);

  // Filename search: expand the tree (bounded passes over unloaded
  // folders), then match file paths against the query. While expansion
  // runs the panel shows an honest "searching" state — results are
  // never just the rows that happened to be loaded.
  useEffect(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      setSearching(false);
      setSearchResults(null);
      return;
    }
    let cancelled = false;
    setSearching(true);
    void (async () => {
      for (let pass = 0; pass < 24 && !cancelled; pass += 1) {
        const snapshot = entriesRef.current;
        const unloaded = Object.values(snapshot)
          .flat()
          .filter((entry) => entry.type === "folder" && !(entry.path in snapshot))
          .map((entry) => entry.path);
        if (unloaded.length === 0) break;
        await Promise.all(
          unloaded.slice(0, 8).map((dir) => expandDirectoryRef.current(dir)),
        );
      }
      if (cancelled) return;
      const matches = Object.values(entriesRef.current)
        .flat()
        .filter((entry) => entry.type === "file" && entry.path.toLowerCase().includes(q))
        .sort((a, b) => a.path.localeCompare(b.path));
      setSearchResults(matches);
      setSearching(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [query]);

  // Kimi wiring item 11: publish the changed-files count (from the
  // gitStatus the API returns, over the directories loaded so far —
  // a full search expansion makes it tree-wide) as this panel's board
  // status badge. Zero changes publishes nothing: no badge, no dot.
  const setPanelStatus = useBoardPanelStatusStore((s) => s.setPanelStatus);
  useEffect(() => {
    const changed = Object.values(entries)
      .flat()
      .filter((entry) => entry.gitStatus).length;
    setPanelStatus(
      "files",
      changed > 0
        ? { tone: "working", label: `${changed} file${changed === 1 ? "" : "s"} changed`, badge: changed }
        : null,
    );
  }, [entries, setPanelStatus]);
  useEffect(() => () => setPanelStatus("files", null), [setPanelStatus]);

  useEffect(() => {
    setEntries({});
    setExpanded(new Set());
    setActivePath(null);
    setActiveFile(null); // Clear canonical activeFile on project change
    setContent("");
    setOriginalContent("");
    setUnsupportedPath(null);
    setConflictNotice(null);
    setError(null);
    setHostExecUnavailable(projectId ? isHostExecSettled(projectId) : false);
    if (projectId) {
      // Always try to load — the files route will auto-recover if the
      // workspace was lost on the terminal server.
      void loadDirectory(".");
    }
  }, [projectId, loadDirectory]);

  const prepareWorkspace = useCallback(async () => {
    if (!projectId || preparing) return;
    // Settled verdict: explain, never re-POST.
    if (isHostExecSettled(projectId)) {
      setHostExecUnavailable(true);
      setError(HOST_EXECUTION_UNAVAILABLE_MESSAGE);
      return;
    }
    setPreparing(true);
    setError(null);
    try {
      const outcome = await runPrepare();
      if (outcome.kind === "unavailable") {
        setHostExecUnavailable(true);
        setError(HOST_EXECUTION_UNAVAILABLE_MESSAGE);
        return;
      }
      if (outcome.kind === "failed") throw new Error(outcome.message);
      onWorkspacePreparedRef.current?.();
      // User-initiated retry: reset the automatic prepare budget so
      // the load below, if it still fails recoverably (registry still
      // settling), gets one genuine automatic attempt instead of
      // standing on a budget an earlier failure already consumed.
      autoPrepareAttemptedRef.current.delete(projectId);
      await loadDirectory(".");
    } catch (prepareError) {
      setError(prepareError instanceof Error ? prepareError.message : "Workspace preparation failed");
    } finally {
      setPreparing(false);
    }
  }, [loadDirectory, preparing, projectId, runPrepare]);

  const refresh = useCallback(async () => {
    // Explicit Refresh is a user retry: hand back this project's
    // one-shot automatic prepare budget before loading, so a load
    // that fails recoverably runs a real recovery attempt instead of
    // re-surfacing the error a previous attempt already consumed.
    // The attempt the budget enables re-consumes it, so automatic
    // loop protection is unchanged.
    if (projectId) autoPrepareAttemptedRef.current.delete(projectId);
    setEntries({});
    setExpanded(new Set());
    await loadDirectory(".");
  }, [loadDirectory, projectId]);

  // Re-read a file's content from disk without the dirty-confirm gate.
  // Used when an external change (agent/canvas) lands on the open file.
  const reloadFileContent = useCallback(async (path: string) => {
    if (!projectId) return;
    setFileLoading(true);
    try {
      const payload = await requestJson(`/api/studio-projects/${encodeURIComponent(projectId)}/files`, {
        method: "POST",
        body: JSON.stringify({ action: "read", path: normalizePath(path) }),
      });
      if (!payload || typeof payload.content !== "string") throw new Error("Malformed file response");
      setContent(payload.content);
      setOriginalContent(payload.content);
      setConflictNotice(null);
    } catch (readError) {
      setError(readError instanceof Error ? readError.message : "Failed to reload file");
    } finally {
      setFileLoading(false);
    }
  }, [projectId, requestJson]);

  // Listen for Canvas Accept events — refresh file tree when Canvas writes files
  useEffect(() => {
    if (!projectId) return;
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.projectId === projectId) {
        void refresh();
        // Keep the open editor truthful: if LiTT rewrote the file we're
        // editing, reload it — otherwise Save would clobber the new
        // content. Unsaved user edits are flagged instead of silently
        // overwritten.
        const changedPath = typeof detail.path === "string" ? detail.path : null;
        if (activePath && (!changedPath || changedPath === "." || changedPath === activePath)) {
          if (dirty) {
            setConflictNotice("LiTT changed this file while you had unsaved edits. Saving now would overwrite those changes.");
          } else {
            void reloadFileContent(activePath);
          }
        }
      }
    };
    window.addEventListener("studio:files-changed", handler);
    return () => window.removeEventListener("studio:files-changed", handler);
  }, [projectId, refresh, activePath, dirty, reloadFileContent]);

  const toggleFolder = useCallback(async (entry: FileEntry) => {
    if (entry.type !== "folder") return;
    if (expanded.has(entry.path)) {
      setExpanded((current) => {
        const next = new Set(current);
        next.delete(entry.path);
        return next;
      });
      return;
    }
    setExpanded((current) => new Set(current).add(entry.path));
    if (!entries[entry.path]) await loadDirectory(entry.path);
  }, [entries, expanded, loadDirectory]);

  const openFile = useCallback(async (entry: FileEntry) => {
    if (entry.type !== "file") return;
    // Type-aware routing (Kimi wiring item 7): image/video/audio files
    // open in the Media surface when the host provides one — they are
    // not text, and the Asset Lake is their home. Without a host
    // handler they fall through to the honest not-text-editable state.
    if (isMediaPath(entry.path) && onOpenMediaFile) {
      onOpenMediaFile(entry.path);
      return;
    }
    if (dirty && !window.confirm("Discard unsaved changes?")) return;
    setActivePath(entry.path);
    setActiveFile(entry.path); // Drive canonical StudioContext.activeFile
    // Panel linking (board B3, also live in the stage layout): opening a
    // file here surfaces it in the Code workspace as an editor tab, via
    // the same studio:open-file event the ActionPanel uses. Tagged with
    // this panel as the source so the listener below never re-enters
    // openFile from its own dispatch.
    if (projectId) {
      window.dispatchEvent(
        new CustomEvent(STUDIO_EVENT_OPEN_FILE, {
          detail: { projectId, path: entry.path, source: "files-panel" },
        }),
      );
    }
    setUnsupportedPath(null);
    setConflictNotice(null);
    setError(null);
    if (!isTextFile(entry.path)) {
      setContent("");
      setOriginalContent("");
      setUnsupportedPath(entry.path);
      return;
    }
    setFileLoading(true);
    try {
      const payload = await requestJson(`/api/studio-projects/${encodeURIComponent(projectId ?? "")}/files`, {
        method: "POST",
        body: JSON.stringify({ action: "read", path: normalizePath(entry.path) }),
      });
      if (!payload || typeof payload.content !== "string") throw new Error("Malformed file response");
      setContent(payload.content);
      setOriginalContent(payload.content);
    } catch (readError) {
      setContent("");
      setOriginalContent("");
      setError(readError instanceof Error ? readError.message : "Failed to open file");
    } finally {
      setFileLoading(false);
    }
  }, [dirty, onOpenMediaFile, projectId, requestJson]);

  // Listen for the ActionPanel file tree's "open this file" request
  // (studio.open_file action). Selects the file through the same openFile
  // path a tap uses — the real editor, not a separate viewer. Ignores
  // events for other projects and malformed paths.
  useEffect(() => {
    if (!projectId) return;
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.projectId !== projectId) return;
      // Own dispatch (panel linking from openFile above) — the file is
      // already selected here; re-entering openFile would loop.
      if (detail?.source === "files-panel") return;
      const rawPath = typeof detail?.path === "string" ? detail.path : "";
      let normalized: string;
      try {
        normalized = normalizePath(rawPath);
      } catch {
        return;
      }
      if (normalized === ".") return;
      const name = normalized.split("/").pop() ?? normalized;
      void openFile({ name, type: "file", path: normalized });
    };
    window.addEventListener(STUDIO_EVENT_OPEN_FILE, handler);
    return () => window.removeEventListener(STUDIO_EVENT_OPEN_FILE, handler);
  }, [projectId, openFile]);

  const mutate = useCallback(async (action: MutationAction, body: Record<string, unknown>) => {
    if (!projectId) throw new Error("No project selected");
    if (!writeAccess) throw new Error("Workspace writes are unavailable until the project workspace is ready");
    await requestJson(`/api/studio-projects/${encodeURIComponent(projectId)}/files`, {
      method: "POST",
      body: JSON.stringify({ action, ...body }),
    });
    onMutation?.();
  }, [onMutation, projectId, requestJson, writeAccess]);

  const saveFile = useCallback(async () => {
    if (!activePath || !dirty) return;
    setSaving(true);
    setError(null);
    try {
      await mutate("write", { path: normalizePath(activePath), content });
      setOriginalContent(content);
      setJustSaved(true);
      setConflictNotice(null);
      await loadDirectory(parentPath(activePath), true);
      onSaved?.();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Failed to save file");
    } finally {
      setSaving(false);
    }
  }, [activePath, content, dirty, loadDirectory, mutate, onSaved]);

  const submitDialog = useCallback(async (event: React.FormEvent) => {
    event.preventDefault();
    if (!dialog) return;
    setError(null);
    try {
      if (dialog.kind === "file") {
        const path = joinPath(dialog.directory, dialog.value);
        await mutate("write", { path, content: "" });
        await loadDirectory(dialog.directory, true);
        setDialog(null);
        onSaved?.();
      } else if (dialog.kind === "folder") {
        const path = joinPath(dialog.directory, dialog.value);
        await mutate("mkdir", { path });
        await loadDirectory(dialog.directory, true);
        setDialog(null);
      } else if (dialog.kind === "rename") {
        const path = normalizePath(dialog.sourcePath);
        const newPath = joinPath(parentPath(path), dialog.value);
        await mutate("rename", { path, newPath });
        await loadDirectory(parentPath(path), true);
        if (activePath === path) setActivePath(newPath);
        setDialog(null);
      }
    } catch (mutationError) {
      setError(mutationError instanceof Error ? mutationError.message : "File operation failed");
    }
  }, [activePath, dialog, loadDirectory, mutate, onSaved]);

  const deleteEntry = useCallback(async (entry: FileEntry) => {
    if (!window.confirm(`Delete ${entry.path}? This cannot be undone.`)) return;
    setError(null);
    try {
      await mutate("delete", { path: normalizePath(entry.path) });
      await loadDirectory(parentPath(entry.path), true);
      if (activePath === entry.path || activePath?.startsWith(`${entry.path}/`)) {
        setActivePath(null);
        setContent("");
        setOriginalContent("");
        setUnsupportedPath(null);
      }
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : "Failed to delete path");
    }
  }, [activePath, loadDirectory, mutate]);

  const renderEntries = (directory: string, depth = 0): React.ReactNode => {
    const list = entries[directory] ?? [];
    return list.map((entry) => {
      const isOpen = expanded.has(entry.path);
      return (
        <div key={entry.path}>
          <div
            className="group relative flex min-w-0 items-center gap-1 rounded-lg hover:bg-black/5"
            style={{ paddingLeft: `${Math.min(depth, 5) * 10 + 2}px` }}
            onContextMenu={(event) => {
              // Row context menu (Kimi wiring item 7): Open / Open in
              // Media / Copy path. Position is clamped at render time.
              event.preventDefault();
              setContextMenu({ entry, x: event.clientX, y: event.clientY });
            }}
          >
            <button
              type="button"
              onClick={() => entry.type === "folder" ? void toggleFolder(entry) : void openFile(entry)}
              className="flex min-h-10 min-w-0 flex-1 items-center gap-1.5 rounded-lg px-1.5 text-left text-[10px]"
              style={{ color: activePath === entry.path ? "var(--litt-primary)" : "var(--text-secondary)" }}
              title={entry.path}
            >
              {entry.type === "folder" ? (isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />) : <span className="w-3" />}
              {entry.type === "folder" ? <Folder size={13} /> : <FileText size={13} />}
              <span className="min-w-0 flex-1 truncate">{entry.name}</span>
              {entry.gitStatus && <GitBadge status={entry.gitStatus} />}
              {entry.type === "file" && <span className="hidden shrink-0 text-[8px] @min-[560px]:inline" style={{ color: "var(--text-muted)" }}>{formatSize(entry.size)}</span>}
            </button>
            {/* Row actions live OUT of the layout flow: as in-flow flex
                children they reserved 72px (file) to 148px (folder) of
                row width while invisible (opacity-0), which — in the
                narrow Files sidebar — compressed the name span to zero
                width and rendered the tree visually blank. As an
                absolute overlay they cost no layout width until shown. */}
            <div
              data-testid="file-row-actions"
              className="pointer-events-none absolute inset-y-0 right-0 flex items-center gap-1 rounded-lg pl-2 opacity-0 transition group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100"
              style={{ backgroundColor: "var(--studio-card)" }}
            >
              {entry.type === "folder" && <>
                <button type="button" onClick={() => setDialog({ kind: "file", directory: entry.path, value: "" })} disabled={!writeAccess} className="grid h-9 w-9 shrink-0 place-items-center rounded-md transition hover:bg-black/10 disabled:cursor-not-allowed disabled:opacity-30" aria-label={`Create file in ${entry.name}`} title={`Create file in ${entry.name}`}><Plus size={11} /></button>
                <button type="button" onClick={() => setDialog({ kind: "folder", directory: entry.path, value: "" })} disabled={!writeAccess} className="grid h-9 w-9 shrink-0 place-items-center rounded-md transition hover:bg-black/10 disabled:cursor-not-allowed disabled:opacity-30" aria-label={`Create folder in ${entry.name}`} title={`Create folder in ${entry.name}`}><FolderPlus size={11} /></button>
              </>}
              <button type="button" onClick={() => setDialog({ kind: "rename", sourcePath: entry.path, value: entry.name })} disabled={!writeAccess} className="grid h-9 w-9 shrink-0 place-items-center rounded-md transition hover:bg-black/10 disabled:cursor-not-allowed disabled:opacity-30" aria-label={`Rename ${entry.name}`} title="Rename">
                <Pencil size={11} />
              </button>
              <button type="button" onClick={() => void deleteEntry(entry)} disabled={!writeAccess} className="grid h-9 w-9 shrink-0 place-items-center rounded-md transition hover:bg-red-500/10 disabled:cursor-not-allowed disabled:opacity-30" aria-label={`Delete ${entry.name}`} title="Delete">
                <Trash2 size={11} />
              </button>
            </div>
          </div>
          {entry.type === "folder" && isOpen && renderEntries(entry.path, depth + 1)}
        </div>
      );
    });
  };

  if (!projectId) {
    return <div className="flex h-full min-h-40 items-center justify-center px-4 text-center text-[10px]" style={{ color: "var(--text-muted)" }}>Select a project to browse files.</div>;
  }

  // The gate banner below already explains a not-ready workspace. When
  // the load error carries the exact same text (the settled host-exec
  // verdict sets HOST_EXECUTION_UNAVAILABLE_MESSAGE as both), rendering
  // the red error banner too showed the same message twice in one panel
  // (gate notice + red error banner). Suppress only the exact
  // duplicate — distinct load errors still surface.
  // The server gate verdict outranks the stored status (walk2 D5b):
  // a gated project shows the unavailable treatment even when its
  // stored workspace status reads "ready".
  const gateUnavailable = executionGate === "host-execution-unavailable";
  const showGateUnavailable = gateUnavailable || hostExecUnavailable;
  const gateBannerText = gateUnavailable
    ? HOST_EXECUTION_UNAVAILABLE_MESSAGE
    : workspaceStatus !== "ready"
      ? hostExecUnavailable
        ? HOST_EXECUTION_UNAVAILABLE_MESSAGE
        : `Workspace is ${workspaceStatus ?? "not prepared"}. Prepare it before browsing project files.`
      : null;
  const errorDuplicatesGate = gateBannerText !== null && error === gateBannerText;

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 @container" data-testid="studio-project-files">
      <div className="flex shrink-0 items-start gap-2 rounded-xl border px-2.5 py-2" style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)" }}>
        <Folder size={14} className="mt-0.5 shrink-0" style={{ color: "var(--litt-primary)" }} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[10px] font-bold" style={{ color: "var(--text-primary)" }}>{repositoryName ?? "Project workspace"}</div>
          <div className="truncate text-[9px]" style={{ color: "var(--text-muted)" }}>{branch ?? "Branch unavailable"} · {gateUnavailable ? HOST_EXECUTION_UNAVAILABLE_SHORT : `workspace ${workspaceStatus ?? "unknown"}`}</div>
        </div>
        <button type="button" onClick={() => void refresh()} disabled={loading} className="grid h-9 w-9 shrink-0 place-items-center rounded-lg hover:bg-white/8 disabled:opacity-40" aria-label="Refresh project files" title="Refresh">
          <RefreshCw size={13} className={loading ? "animate-spin" : ""} />
        </button>
      </div>

      {/* Plain-words notice treatment (walk follow-up, Larry
          2026-12-18): these gate notices — the host-exec one carries
          the same sandbox message as the board WorkspaceBanner —
          wore the banned yellow (#e3b341) banner styling. They now
          use the neutral notice surface (studio card + border,
          normal text colors), same words, same Prepare action. */}
      {(workspaceStatus !== "ready" || gateUnavailable) && (showGateUnavailable ? <div className="flex items-center gap-2 rounded-lg border px-2.5 py-2 text-[9px] leading-4" style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)", color: "var(--text-secondary)" }}><span className="min-w-0 flex-1">{HOST_EXECUTION_UNAVAILABLE_MESSAGE}</span></div> : <div className="flex items-center gap-2 rounded-lg border px-2.5 py-2 text-[9px] leading-4" style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)", color: "var(--text-secondary)" }}><span className="min-w-0 flex-1">Workspace is {workspaceStatus ?? "not prepared"}. Prepare it before browsing project files.</span><button type="button" onClick={() => void prepareWorkspace()} disabled={preparing || workspaceStatus === "provisioning" || workspaceStatus === "preparing"} className="flex min-h-10 shrink-0 items-center gap-1 rounded-md px-2 font-bold disabled:opacity-40" style={{ backgroundColor: "var(--litt-primary)", color: "#000" }}>{preparing ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />} Prepare</button></div>)}
      {workspaceStatus === "ready" && !writeAccess && !gateUnavailable && <div className="rounded-lg border px-2.5 py-2 text-[9px] leading-4" style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)", color: "var(--text-secondary)" }}>Editing is unavailable because this workspace is read-only. The server will continue to enforce project ownership and mutation permissions.</div>}
      {error && !errorDuplicatesGate && <div className="flex items-start gap-2 rounded-lg border px-2.5 py-2 text-[9px] leading-4" style={{ borderColor: "rgba(239,68,68,0.3)", backgroundColor: "rgba(239,68,68,0.06)", color: "#fca5a5" }}><span className="min-w-0 flex-1">{error}</span><button type="button" onClick={() => setError(null)} aria-label="Dismiss file error"><X size={12} /></button></div>}

      {dialog && (
        <form onSubmit={submitDialog} className="flex shrink-0 items-center gap-1.5 rounded-lg border p-1.5" style={{ borderColor: "var(--studio-border)" }}>
          <span className="min-w-0 flex-1 truncate px-1 text-[9px]" style={{ color: "var(--text-muted)" }}>{dialog.kind === "rename" ? `Rename ${baseName(dialog.sourcePath)}` : dialog.kind === "folder" ? "New folder" : "New file"}</span>
          <input autoFocus value={dialog.value} onChange={(event) => setDialog({ ...dialog, value: event.target.value })} className="min-w-0 flex-[1.5] rounded-md border bg-transparent px-2 py-2 text-[10px] outline-none" style={{ borderColor: "var(--studio-border)", color: "var(--text-primary)" }} aria-label="File or folder name" />
          <button type="submit" className="grid h-9 w-9 place-items-center rounded-md" style={{ backgroundColor: "var(--litt-primary)", color: "#000" }} aria-label="Confirm file operation"><Save size={12} /></button>
          <button type="button" onClick={() => setDialog(null)} className="grid h-9 w-9 place-items-center rounded-md hover:bg-white/8" style={{ color: "var(--text-muted)" }} aria-label="Cancel file operation"><X size={12} /></button>
        </form>
      )}

      <div className="flex shrink-0 items-center gap-1 overflow-x-auto rounded-lg border p-1" style={{ borderColor: "var(--studio-border)" }}>
        <button type="button" onClick={() => setDialog({ kind: "file", directory: ".", value: "" })} disabled={!writeAccess} className="flex min-h-10 items-center gap-1.5 rounded-md px-2 text-[9px] font-bold hover:bg-white/8 disabled:cursor-not-allowed disabled:opacity-35" title="Create file"><Plus size={12} /> File</button>
        <button type="button" onClick={() => setDialog({ kind: "folder", directory: ".", value: "" })} disabled={!writeAccess} className="flex min-h-10 items-center gap-1.5 rounded-md px-2 text-[9px] font-bold hover:bg-white/8 disabled:cursor-not-allowed disabled:opacity-35" title="Create folder"><FolderPlus size={12} /> Folder</button>
        <button type="button" onClick={() => void exportZip()} disabled={exporting} className="flex min-h-10 items-center gap-1.5 rounded-md px-2 text-[9px] font-bold hover:bg-white/8 disabled:cursor-not-allowed disabled:opacity-35" title="Download project as ZIP" aria-label="Download project as ZIP" data-testid="studio-export-zip">{exporting ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />} ZIP</button>
        <span className="ml-auto shrink-0 px-1 text-[9px]" style={{ color: "var(--text-muted)" }}>{loading ? "Loading…" : `${Object.values(entries).flat().length} loaded`}</span>
      </div>

      {/* Filename search (Kimi wiring item 7) */}
      <div className="flex shrink-0 items-center gap-1.5 rounded-lg border px-2" style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)" }}>
        <Search size={12} className="shrink-0" style={{ color: "var(--text-muted)" }} />
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search files…"
          className="min-h-9 min-w-0 flex-1 bg-transparent text-[10px] outline-none"
          style={{ color: "var(--text-primary)" }}
          aria-label="Search files by name or path"
          data-testid="files-search-input"
        />
        {query && (
          <button type="button" onClick={() => setQuery("")} className="grid h-7 w-7 shrink-0 place-items-center rounded-md hover:bg-white/8" style={{ color: "var(--text-muted)" }} aria-label="Clear file search">
            <X size={11} />
          </button>
        )}
      </div>

      {/* Split by the component's OWN width, not the viewport's: this
          panel is mounted both as the wide Files stage and inside the
          ~286px Files sidebar, and the old viewport-xl split left the
          tree only ~130px in the sidebar (see the row-actions note in
          renderEntries). Below 560px of panel width the editor stacks
          under the tree instead of starving it. */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-2 @min-[560px]:grid-cols-[minmax(130px,0.8fr)_minmax(0,1.7fr)]" data-testid="studio-project-files-layout">
        <div className="min-h-28 overflow-y-auto rounded-xl border p-1.5 @min-[560px]:min-h-0" style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)" }}>
          {query.trim() ? (
            // Search mode: flat full-path matches across the expanded
            // tree (the search effect loads unloaded folders first).
            searching ? (
              <div className="flex items-center gap-2 px-2 py-3 text-[10px]" style={{ color: "var(--text-muted)" }}><Loader2 size={12} className="animate-spin" /> Searching files…</div>
            ) : searchResults && searchResults.length > 0 ? (
              <div data-testid="files-search-results">
                {searchResults.map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    onClick={() => void openFile(entry)}
                    className="flex min-h-10 w-full min-w-0 items-center gap-1.5 rounded-lg px-1.5 text-left text-[10px] hover:bg-black/5"
                    style={{ color: activePath === entry.path ? "var(--litt-primary)" : "var(--text-secondary)" }}
                    title={entry.path}
                  >
                    <FileText size={13} className="shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{entry.path}</span>
                    {entry.gitStatus && <GitBadge status={entry.gitStatus} />}
                  </button>
                ))}
              </div>
            ) : (
              <div className="px-2 py-3 text-[10px]" style={{ color: "var(--text-muted)" }}>No files match &ldquo;{query.trim()}&rdquo;.</div>
            )
          ) : loading && !entries["."] ? <div className="flex items-center gap-2 px-2 py-3 text-[10px]" style={{ color: "var(--text-muted)" }}><Loader2 size={12} className="animate-spin" /> Loading files…</div> : entries["."]?.length ? renderEntries(".") : <div className="px-2 py-3 text-[10px]" style={{ color: "var(--text-muted)" }}>No files found.</div>}
        </div>

        <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border" style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)" }}>
          {activePath ? (
            <>
              <div className="flex shrink-0 items-center gap-2 border-b px-2.5 py-2" style={{ borderColor: "var(--studio-border)" }}>
                <FileText size={12} style={{ color: "var(--litt-primary)" }} />
                <span className="min-w-0 flex-1 truncate text-[10px] font-bold" style={{ color: "var(--text-primary)" }}>{activePath}</span>
                {dirty && <span className="shrink-0 text-[9px] font-bold" style={{ color: "#e3b341" }}>Unsaved</span>}
                <button type="button" onClick={() => void saveFile()} disabled={!dirty || saving || !writeAccess || Boolean(unsupportedPath) || Boolean(conflictNotice)} className="flex min-h-10 items-center gap-1 rounded-md px-2 text-[9px] font-bold disabled:cursor-not-allowed disabled:opacity-35" style={{ backgroundColor: dirty && writeAccess && !conflictNotice ? "var(--litt-primary)" : "var(--studio-surface)", color: dirty && writeAccess && !conflictNotice ? "#000" : "var(--text-muted)" }} title={conflictNotice ? "LiTT changed this file — reload first" : undefined}><Save size={11} /> {saving ? "Saving…" : justSaved && !dirty ? "Saved" : "Save"}</button>
              </div>
              {conflictNotice && (
                <div className="flex shrink-0 items-center gap-2 border-b px-2.5 py-1.5 text-[9px]" style={{ borderColor: "rgba(239,68,68,0.3)", backgroundColor: "rgba(239,68,68,0.08)", color: "#fca5a5" }}>
                  <span className="min-w-0 flex-1">{conflictNotice}</span>
                  <button type="button" onClick={() => activePath && void reloadFileContent(activePath)} className="shrink-0 rounded-md px-2 py-1 font-bold" style={{ backgroundColor: "rgba(239,68,68,0.15)", color: "#fecaca" }}>Reload latest</button>
                  <button type="button" onClick={() => setConflictNotice(null)} className="shrink-0 rounded-md px-2 py-1 font-bold" style={{ color: "var(--text-muted)" }} title="Dismiss — your next save will overwrite LiTT's change">Keep mine</button>
                </div>
              )}
              {/* Contextual selection actions bar — Explain, Fix, Refactor, Add tests, Ask LiTT */}
              {!unsupportedPath && !fileLoading && (
                <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b px-2 py-1" style={{ borderColor: "var(--studio-border)" }}>
                  {[
                    { label: "Explain", prompt: `Explain what ${activePath} does` },
                    { label: "Fix", prompt: `Find and fix bugs in ${activePath}` },
                    { label: "Refactor", prompt: `Refactor ${activePath} for clarity` },
                    { label: "Add tests", prompt: `Add unit tests for ${activePath}` },
                    { label: "Ask LiTT", prompt: `Review ${activePath}` },
                  ].map((action) => (
                    <button
                      key={action.label}
                      type="button"
                      onClick={() => {
                        window.dispatchEvent(new CustomEvent("studio:quick-action", { detail: { prompt: action.prompt } }));
                      }}
                      className="flex min-h-8 shrink-0 items-center gap-1 rounded-md px-2 text-[9px] font-bold transition hover:bg-white/8"
                      style={{ color: "var(--text-muted)" }}
                      aria-label={action.label}
                      title={action.prompt}
                    >
                      {action.label}
                    </button>
                  ))}
                </div>
              )}
              {unsupportedPath ? <div className="flex flex-1 items-center justify-center px-5 text-center text-[10px] leading-5" style={{ color: "var(--text-muted)" }}>This file type is not text-editable in Studio. It remains safe to browse, but binary content is not loaded into the editor.</div> : fileLoading ? <div className="flex flex-1 items-center justify-center gap-2 text-[10px]" style={{ color: "var(--text-muted)" }}><Loader2 size={13} className="animate-spin" /> Opening file…</div> : <textarea value={content} onChange={(event) => setContent(event.target.value)} spellCheck={false} className="min-h-[220px] flex-1 resize-none bg-transparent p-3 font-mono text-[10px] leading-5 outline-none" style={{ color: "var(--text-primary)" }} aria-label={`Edit ${activePath}`} />}
            </>
          ) : <div className="flex flex-1 items-center justify-center px-5 text-center text-[10px] leading-5" style={{ color: "var(--text-muted)" }}>Select a text file to inspect and edit it. Changes stay local until you press Save.</div>}
        </div>
      </div>

      {/* Row context menu (Kimi wiring item 7) — clamped inside the
          viewport; a transparent backdrop closes it on any outside
          press. Only actions the row really supports: Open (editor or
          folder toggle), Open in Media for media files when the host
          routes them, Copy path. */}
      {contextMenu && (
        <>
          <button
            type="button"
            aria-label="Close file menu"
            className="fixed inset-0 z-40 cursor-default"
            style={{ background: "transparent" }}
            onClick={() => setContextMenu(null)}
            onContextMenu={(event) => { event.preventDefault(); setContextMenu(null); }}
          />
          <div
            role="menu"
            data-testid="files-context-menu"
            className="fixed z-50 w-44 overflow-hidden rounded-lg border py-1 shadow-xl"
            style={{
              left: Math.max(4, Math.min(contextMenu.x, (typeof window !== "undefined" ? window.innerWidth : 320) - 184)),
              top: Math.max(4, Math.min(contextMenu.y, (typeof window !== "undefined" ? window.innerHeight : 480) - 132)),
              backgroundColor: "var(--studio-card)",
              borderColor: "var(--studio-border)",
            }}
          >
            <button
              type="button"
              role="menuitem"
              className="flex min-h-9 w-full items-center px-3 text-left text-[10px] font-bold hover:bg-white/8"
              style={{ color: "var(--text-primary)" }}
              onClick={() => {
                const entry = contextMenu.entry;
                setContextMenu(null);
                if (entry.type === "folder") void toggleFolder(entry);
                else void openFile(entry);
              }}
            >
              Open
            </button>
            {contextMenu.entry.type === "file" && isMediaPath(contextMenu.entry.path) && onOpenMediaFile && (
              <button
                type="button"
                role="menuitem"
                className="flex min-h-9 w-full items-center px-3 text-left text-[10px] font-bold hover:bg-white/8"
                style={{ color: "var(--text-primary)" }}
                onClick={() => {
                  const path = contextMenu.entry.path;
                  setContextMenu(null);
                  onOpenMediaFile(path);
                }}
              >
                Open in Media
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="flex min-h-9 w-full items-center px-3 text-left text-[10px] font-bold hover:bg-white/8"
              style={{ color: "var(--text-primary)" }}
              onClick={() => {
                const path = contextMenu.entry.path;
                setContextMenu(null);
                void copyToClipboard(path);
              }}
            >
              Copy path
            </button>
          </div>
        </>
      )}
    </div>
  );
}
