"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  FileText,
  FolderOpen,
  Loader2,
  X,
} from "lucide-react";
import { useAuthedFetch } from "@/lib/fetch-auth";
import { formatFileSize, SIZE_LIMITS } from "../lib/attachment-types";
import {
  PROJECT_FILES_ROOT,
  directorySegments,
  fileFromProjectReadPayload,
  parentDirectoryOf,
  parseProjectFileEntries,
  type ProjectFileEntry,
} from "../lib/project-file-picker";

/**
 * ProjectFilePicker — "Choose project file" in the chat attach menu.
 *
 * Lists the CURRENT project's own files through the workspace files
 * API (GET /api/studio-projects/[projectId]/files?path=…) — the same
 * endpoint, and the same server-side ownership verification
 * (auth + verifyProjectWorkspace), as the workspace Files panel.
 * The picker only ever requests the project it was given (the
 * conversation's bound project, named in the header), so another
 * project's or another account's files can neither list nor attach:
 * the server scopes every response to the verified owner.
 *
 * Picking a file reads its bytes through the same route (POST
 * action "read", base64) and hands a File to the composer's ordinary
 * attachment pipeline (onAttachFile → useStudioAttachments), so the
 * attachment uploads, renders inline, persists in the message and
 * reaches the vision/understanding wiring exactly like an upload.
 * A file the chat cannot take is refused in plain words here —
 * never silently attached or silently dropped.
 */

export interface ProjectFilePickerProps {
  open: boolean;
  /** The conversation's bound project — the only project listed. */
  projectId: string | null;
  /** Shown in the header so the user sees WHICH project's files these are. */
  projectName?: string | null;
  onClose: () => void;
  /** Receives the picked file, already materialized from workspace bytes. */
  onAttachFile: (file: File) => void;
  anchorRect: DOMRect | null;
}

export default function ProjectFilePicker({
  open,
  projectId,
  projectName,
  onClose,
  onAttachFile,
  anchorRect,
}: ProjectFilePickerProps) {
  const authedFetch = useAuthedFetch();
  // useAuthedFetch mints a new function per render; route it through a
  // ref so loadDirectory's identity (and the open effect below) stays
  // stable instead of refetching on every render. The ref is synced in
  // an effect (declared before the open effect, so it runs first) —
  // never during render.
  const authedFetchRef = useRef(authedFetch);
  useEffect(() => {
    authedFetchRef.current = authedFetch;
  }, [authedFetch]);
  const [directory, setDirectory] = useState<string>(PROJECT_FILES_ROOT);
  const [entries, setEntries] = useState<ProjectFileEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [attachingPath, setAttachingPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const loadDirectory = useCallback(
    async (dir: string) => {
      if (!projectId) return;
      setLoading(true);
      setError(null);
      try {
        const res = await authedFetchRef.current(
          `/api/studio-projects/${encodeURIComponent(projectId)}/files?path=${encodeURIComponent(dir)}`,
        );
        const payload = (await res.json().catch(() => null)) as
          | Record<string, unknown>
          | null;
        const parsed = parseProjectFileEntries(payload, dir);
        if (!res.ok || !parsed) {
          throw new Error(
            typeof payload?.error === "string"
              ? payload.error
              : `Couldn't load this project's files (${res.status})`,
          );
        }
        setEntries(parsed);
      } catch (loadError) {
        setEntries(null);
        setError(
          loadError instanceof Error
            ? loadError.message
            : "Couldn't load this project's files.",
        );
      } finally {
        setLoading(false);
      }
    },
    [projectId],
  );

  // Fresh listing from the root every time the picker opens — the
  // workspace may have changed since the last pick, and a stale
  // listing would offer files that no longer exist.
  useEffect(() => {
    if (!open) return;
    setDirectory(PROJECT_FILES_ROOT);
    setEntries(null);
    setError(null);
    setAttachingPath(null);
    if (projectId) void loadDirectory(PROJECT_FILES_ROOT);
  }, [open, projectId, loadDirectory]);

  // Close on outside click / Escape, mirroring AttachmentMenu. The
  // listener registration is delayed a tick so the click that opened
  // the picker (on the attach menu item) cannot close it again.
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (panelRef.current && !panelRef.current.contains(target)) onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const timer = setTimeout(() => {
      document.addEventListener("mousedown", onMouseDown);
    }, 0);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose]);

  const handlePick = useCallback(
    async (entry: ProjectFileEntry) => {
      if (!projectId || attachingPath) return;
      const limit = SIZE_LIMITS["project-file"];
      if (typeof entry.size === "number" && entry.size > limit) {
        setError(
          `${entry.name} is too large to attach — project files are limited to ${Math.floor(limit / (1024 * 1024))} MB.`,
        );
        return;
      }
      setAttachingPath(entry.path);
      setError(null);
      try {
        const res = await authedFetchRef.current(
          `/api/studio-projects/${encodeURIComponent(projectId)}/files`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "read",
              path: entry.path,
              encoding: "base64",
            }),
          },
        );
        const payload = (await res.json().catch(() => null)) as
          | (Record<string, unknown> & { content?: unknown; encoding?: unknown })
          | null;
        if (!res.ok) {
          throw new Error(
            typeof payload?.error === "string"
              ? payload.error
              : `Couldn't read ${entry.name} (${res.status})`,
          );
        }
        const file = fileFromProjectReadPayload(entry.name, payload);
        if (!file) throw new Error(`Couldn't read ${entry.name}.`);
        onAttachFile(file);
        onClose();
      } catch (pickError) {
        setError(
          pickError instanceof Error
            ? pickError.message
            : `Couldn't attach ${entry.name}.`,
        );
      } finally {
        setAttachingPath(null);
      }
    },
    [attachingPath, onAttachFile, onClose, projectId],
  );

  if (!open) return null;

  const style: React.CSSProperties = anchorRect
    ? {
        position: "fixed",
        bottom: window.innerHeight - anchorRect.top + 4,
        left: anchorRect.left,
        zIndex: 160,
      }
    : { position: "absolute", bottom: "100%", left: 0, zIndex: 160 };

  const segments = directorySegments(directory);
  const displayName = projectName?.trim() || "Current project";

  return (
    <div
      ref={panelRef}
      style={{
        ...style,
        width: 300,
        maxWidth: "calc(100vw - 24px)",
        maxHeight: "70vh",
        backgroundColor: "var(--studio-elevated)",
        borderColor: "var(--studio-border)",
        backdropFilter: "blur(16px)",
        boxShadow: "0 20px 50px rgba(14, 60, 26, 0.18)",
      }}
      className="flex flex-col rounded-xl border shadow-2xl"
      data-testid="project-file-picker"
      role="dialog"
      aria-label={`Choose a file from ${displayName}`}
    >
      {/* Header — names the project whose files are listed. */}
      <div
        className="flex items-start gap-2 border-b px-3 py-2.5"
        style={{ borderColor: "var(--studio-border)" }}
      >
        <FolderOpen
          size={14}
          className="mt-0.5 shrink-0"
          style={{ color: "#177a36" }}
        />
        <div className="min-w-0 flex-1">
          <div
            className="truncate text-[11px] font-bold"
            style={{ color: "var(--text-primary)" }}
            data-testid="project-file-picker-project"
          >
            {displayName}
          </div>
          <div
            className="truncate text-[9px]"
            style={{ color: "var(--text-muted)" }}
          >
            {segments.length === 0 ? "Project files" : `Project files / ${segments.join(" / ")}`}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close project file picker"
          className="grid h-6 w-6 shrink-0 place-items-center rounded-md transition hover:bg-black/5"
          style={{ color: "var(--text-muted)" }}
        >
          <X size={13} className="pointer-events-none" />
        </button>
      </div>

      {/* Back navigation when inside a folder. */}
      {segments.length > 0 && (
        <button
          type="button"
          onClick={() => {
            const parent = parentDirectoryOf(directory);
            setDirectory(parent);
            void loadDirectory(parent);
          }}
          className="flex items-center gap-1.5 px-3 py-1.5 text-left text-[10px] font-bold transition hover:bg-black/5"
          style={{ color: "var(--text-secondary)" }}
        >
          <ChevronLeft size={12} className="pointer-events-none shrink-0" />
          Back
        </button>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {!projectId ? (
          <p
            className="px-2 py-3 text-[11px] leading-snug"
            style={{ color: "var(--text-secondary)" }}
            data-testid="project-file-picker-no-project"
          >
            This chat isn&apos;t tied to a project yet, so there are no
            project files to choose from. Open a project first, then pick
            a file from it here.
          </p>
        ) : loading && entries === null ? (
          <div
            className="flex items-center gap-2 px-2 py-3 text-[11px] font-semibold"
            style={{ color: "var(--text-muted)" }}
            data-testid="project-file-picker-loading"
          >
            <Loader2 size={12} className="animate-spin" />
            Loading files…
          </div>
        ) : error && entries === null ? (
          <p
            className="px-2 py-3 text-[11px] leading-snug"
            style={{ color: "#b91c1c" }}
            data-testid="project-file-picker-error"
          >
            {error}
          </p>
        ) : entries !== null && entries.length === 0 ? (
          <p
            className="px-2 py-3 text-[11px] leading-snug"
            style={{ color: "var(--text-secondary)" }}
            data-testid="project-file-picker-empty"
          >
            {segments.length === 0
              ? "No files in this project yet. Files you or LiTT create in the workspace will show up here."
              : "This folder is empty."}
          </p>
        ) : (
          <div className="flex flex-col gap-0.5">
            {entries?.map((entry) =>
              entry.type === "folder" ? (
                <button
                  key={entry.path}
                  type="button"
                  onClick={() => {
                    setDirectory(entry.path);
                    void loadDirectory(entry.path);
                  }}
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-black/5"
                  style={{ color: "var(--text-secondary)" }}
                  data-testid="project-file-picker-folder"
                >
                  <FolderOpen size={14} className="pointer-events-none shrink-0" style={{ color: "#177a36" }} />
                  <span className="min-w-0 flex-1 truncate text-[11px] font-bold">
                    {entry.name}
                  </span>
                </button>
              ) : (
                <button
                  key={entry.path}
                  type="button"
                  disabled={attachingPath !== null}
                  onClick={() => void handlePick(entry)}
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-50"
                  style={{ color: "var(--text-secondary)" }}
                  data-testid="project-file-picker-file"
                >
                  {attachingPath === entry.path ? (
                    <Loader2 size={14} className="shrink-0 animate-spin" style={{ color: "#177a36" }} />
                  ) : (
                    <FileText size={14} className="pointer-events-none shrink-0" style={{ color: "var(--text-muted)" }} />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[11px] font-bold">{entry.name}</span>
                    {typeof entry.size === "number" && (
                      <span className="block text-[9px]" style={{ color: "var(--text-muted)" }}>
                        {formatFileSize(entry.size)}
                      </span>
                    )}
                  </span>
                </button>
              ),
            )}
          </div>
        )}

        {/* Inline error for a failed pick (listing still visible). */}
        {error && entries !== null && (
          <p
            className="px-2 py-2 text-[10px] font-semibold leading-snug"
            style={{ color: "#b91c1c" }}
            data-testid="project-file-picker-error"
          >
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
