"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Folder, Pencil, Plus, Trash2 } from "lucide-react";
import { useClerkAuth } from "@/hooks/useClerkAuth";
import { isManagedSourceType } from "@/lib/projects/project-source";
import {
  isProtectedHomeProject,
  PROTECTED_HOME_PROJECT_LABEL,
} from "@/lib/projects/protected-project";
import ProjectNameDialog from "./ProjectNameDialog";
import { displayProjectName } from "./project-name-display";

interface ProjectOption {
  id: string;
  name: string;
  sourceType?: string;
  githubBranch?: string | null;
  /** Stored GitHub identity — identifies the protected home project. */
  githubFullName?: string | null;
  /**
   * Legacy-table projects merge into the same list, but the DELETE endpoint
   * only removes canonical studio_projects rows — the trash affordance is
   * hidden for legacy entries rather than offering a button that 404s.
   */
  legacy?: boolean;
  /**
   * System workspace (e.g. Global LiTT): shown for complete owner
   * history, never selectable as a normal Studio project.
   */
  system?: boolean;
}

export default function StudioProjectPicker({
  projectId,
  projectName,
  onSelect,
  onCreateProject,
  onDeleteProject,
  onProjectRenamed,
}: {
  projectId: string | null;
  projectName: string | null;
  onSelect: (projectId: string) => void;
  onCreateProject?: () => void;
  /**
   * Fired only after the server confirms the deletion. The parent clears
   * the active project when it matches the deleted id.
   */
  onDeleteProject?: (projectId: string) => void;
  onProjectRenamed?: (projectId: string, name: string) => void;
}) {
  const { getToken } = useClerkAuth();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [renameProject, setRenameProject] = useState<ProjectOption | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [triggerRect, setTriggerRect] = useState<DOMRect | null>(null);

  const toggleOpen = () => {
    if (!open) {
      // Capture the trigger rect on open so the portaled menu can anchor
      // to the button. The menu is rendered via portal (below) because the
      // studio header scrolls horizontally on mobile (overflow-x: auto),
      // which clips any absolutely-positioned dropdown inside it.
      setTriggerRect(triggerRef.current?.getBoundingClientRect() ?? null);
    }
    setOpen((value) => !value);
  };

  // Dismiss the open menu on Escape, outside scroll, or resize — the
  // anchored rect goes stale otherwise, and mobile users must never be
  // trapped. Scroll does not bubble, but a capture-phase listener still
  // sees scrolls inside every element — including the menu's own
  // overflow-y list. Scrolling INSIDE the menu must not dismiss it: with
  // more projects than the max height fits, the "New project" action at
  // the bottom is unreachable when every scroll snaps the menu shut.
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Element && target.closest('[data-testid="project-picker-menu"]')) {
        return;
      }
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [open ]);

  useEffect(() => {
    // Refetch on every open: the list is session-stale otherwise, and a
    // project created mid-session would never appear until a full reload.
    // The fetch below is already cache: "no-store".
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const token = await getToken?.();
        const response = await fetch("/api/studio-projects", {
          cache: "no-store",
          credentials: "include",
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          // A hung project list must not wedge the picker in "Loading" forever.
          signal: AbortSignal.timeout(15000),
        });
        const payload = await response.json().catch(() => null) as { projects?: ProjectOption[]; systemProjects?: ProjectOption[]; legacyOnly?: ProjectOption[]; error?: string } | null;
        if (!response.ok) throw new Error(payload?.error ?? `Failed to load projects (${response.status})`);
        if (!cancelled) setProjects([
          ...(payload?.projects ?? []).map((p) => ({ ...p, legacy: false })),
          ...(payload?.legacyOnly ?? []).map((p) => ({ ...p, legacy: true })),
          // Complete history: system rows listed last, labeled and
          // non-selectable — never auto-opened, never hidden.
          ...(payload?.systemProjects ?? []).map((p) => ({ ...p, legacy: false, system: true })),
        ]);
      } catch (loadError) {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : "Failed to load projects");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [getToken, open]);

  /**
   * Delete a project through the canonical endpoint. The row is removed
   * from the list only after the server confirms success — the UI never
   * reports a deletion that did not happen.
   */
  const handleDeleteProject = async (project: ProjectOption) => {
    setDeletingId(project.id);
    setDeleteError(null);
    try {
      const token = await getToken?.();
      const response = await fetch(
        `/api/studio-projects/${encodeURIComponent(project.id)}`,
        {
          method: "DELETE",
          credentials: "include",
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: AbortSignal.timeout(15000),
        },
      );
      const payload = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) {
        throw new Error(payload?.error ?? `Delete failed (${response.status})`);
      }
      setProjects((prev) => prev.filter((p) => p.id !== project.id));
      setConfirmDeleteId(null);
      onDeleteProject?.(project.id);
    } catch (deleteErr) {
      setDeleteError(deleteErr instanceof Error ? deleteErr.message : "Delete failed.");
    } finally {
      setDeletingId(null);
    }
  };

  /** The one rename path: PATCH /api/studio-projects/[id]. Throws on
   *  failure; callers decide how to surface it. */
  const performRename = async (id: string, name: string) => {
    const token = await getToken?.();
    const response = await fetch(`/api/studio-projects/${encodeURIComponent(id)}`, {
      method: "PATCH",
      credentials: "include",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ name }),
      signal: AbortSignal.timeout(15000),
    });
    const payload = await response.json().catch(() => null) as { project?: ProjectOption; error?: string } | null;
    if (!response.ok) throw new Error(payload?.error ?? `Rename failed (${response.status})`);
    setProjects((prev) => prev.map((project) => (project.id === id ? { ...project, name } : project)));
    onProjectRenamed?.(id, name);
  };

  const handleRenameProject = async (name: string) => {
    if (!renameProject) return;
    setRenaming(true);
    setRenameError(null);
    try {
      await performRename(renameProject.id, name);
      setRenameProject(null);
    } catch (renameErr) {
      setRenameError(renameErr instanceof Error ? renameErr.message : "Rename failed.");
    } finally {
      setRenaming(false);
    }
  };

  // Inline rename (Kimi wiring item 16): double-clicking the current
  // project name edits it in place — Enter (or blur) commits through
  // the same PATCH, Esc cancels. A failed commit falls back to the
  // rename dialog with the error shown, so the failure is never silent.
  const [inlineName, setInlineName] = useState<string | null>(null);
  const inlineCancelRef = useRef(false);
  const commitInlineRename = async () => {
    if (inlineName === null || !projectId) return;
    const name = inlineName.trim();
    setInlineName(null);
    if (!name || name === projectName) return;
    try {
      await performRename(projectId, name);
    } catch (renameErr) {
      setRenameError(renameErr instanceof Error ? renameErr.message : "Rename failed.");
      setRenameProject({ id: projectId, name: projectName ?? name });
    }
  };

  return (
    <div className="min-w-0 shrink-0">
      {inlineName !== null && projectId ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void commitInlineRename();
          }}
          className="flex w-full min-w-0 max-w-[200px] items-center gap-1.5 rounded-md border px-2 py-1 sm:max-w-[240px]"
          style={{ borderColor: "var(--litt-primary)", backgroundColor: "var(--studio-surface)" }}
        >
          <Folder size={13} className="shrink-0" style={{ color: "var(--litt-primary)" }} />
          <input
            autoFocus
            value={inlineName}
            onChange={(event) => setInlineName(event.target.value)}
            onFocus={(event) => event.target.select()}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                inlineCancelRef.current = true;
                setInlineName(null);
              }
            }}
            onBlur={() => {
              if (!inlineCancelRef.current) void commitInlineRename();
              inlineCancelRef.current = false;
            }}
            className="min-w-0 flex-1 bg-transparent text-[12px] font-bold outline-none"
            style={{ color: "var(--text-secondary)" }}
            aria-label="Rename project"
            data-testid="project-inline-rename"
          />
        </form>
      ) : (
        <button
          ref={triggerRef}
          type="button"
          onClick={toggleOpen}
          onDoubleClick={() => {
            // Inline rename (item 16): double-click the name to edit
            // it in place. Also closes the dropdown the first click
            // opened.
            if (projectId && projectName) {
              setOpen(false);
              setInlineName(projectName);
            }
          }}
          className="flex min-h-10 w-full min-w-0 max-w-[220px] items-center gap-1.5 whitespace-nowrap rounded-xl border px-2.5 py-1 text-left text-[12px] font-bold transition hover:bg-black/5 sm:max-w-[260px]"
          style={{ borderColor: "var(--studio-border)", color: "var(--text-secondary)", backgroundColor: "var(--studio-surface)" }}
          aria-expanded={open}
          aria-haspopup="listbox"
          title="Switch active project"
        >
          <Folder size={13} className="shrink-0" style={{ color: "var(--litt-primary)" }} />
          {/* No project reads as a labeled empty state, never a bare
              box (Duet, 2026-12-17): the display name arrives as an
              EMPTY STRING (not null) when nothing is selected — the
              name resolver returns "" for the no-project state — so
              a ?? fallback never fired and the trigger showed only
              the folder icon. Blank names get the label too. */}
          <span className="min-w-0 flex-1 truncate">
            {projectName?.trim() ? displayProjectName(projectName) : "Select project"}
          </span>
          <ChevronDown size={11} className="shrink-0" style={{ color: "var(--text-muted)" }} />
        </button>
      )}
      {open && (
        <>
          {/* Outside-click dismiss — the dropdown must not trap mobile users.
              Stacking (FR-062): this layer and the portaled menu below
              must stack above the mobile LiTT chat sheet (z-[10021]) —
              at z-40 / z-[200] they rendered UNDER the sheet, so even a
              keyboard-opened list stayed invisible on phones. */}
          <button
            type="button"
            aria-label="Close project list"
            className="fixed inset-0 z-[10025] cursor-default"
            style={{ background: "transparent" }}
            onClick={() => setOpen(false)}
          />
          {createPortal(
            <ProjectPickerMenu
              rect={triggerRect}
              loading={loading}
              error={error}
              projects={projects}
              projectId={projectId}
              confirmDeleteId={confirmDeleteId}
              deletingId={deletingId}
              deleteError={deleteError}
              onSelect={(id) => { onSelect(id); setOpen(false); }}
              onRequestDelete={(project) => { setConfirmDeleteId(project.id); setDeleteError(null); }}
              onCancelDelete={() => { setConfirmDeleteId(null); setDeleteError(null); }}
              onConfirmDelete={(project) => { void handleDeleteProject(project); }}
              onCreateProject={onCreateProject ? () => { setOpen(false); onCreateProject(); } : undefined}
              onRequestRename={(project) => { setOpen(false); setRenameError(null); setRenameProject(project); }}
            />,
            document.body,
          )}
        </>
      )}
      <ProjectNameDialog
        open={Boolean(renameProject)}
        defaultName={renameProject?.name}
        title="Rename project"
        description="Update this project’s display name without changing its files or workspace."
        submitLabel="Save name"
        busy={renaming}
        error={renameError}
        onCancel={() => { if (!renaming) setRenameProject(null); }}
        onSubmit={handleRenameProject}
      />
    </div>
  );
}

/**
 * The project list menu, rendered via portal with fixed positioning.
 *
 * It must NOT be an absolutely-positioned child of the trigger: the studio
 * header scrolls horizontally on mobile (overflow-x: auto), and any overflow
 * other than visible on an ancestor clips absolute descendants — which is
 * why the dropdown was invisible on phones. Anchored to the trigger rect and
 * clamped to the viewport; dismissed on Escape/scroll/resize by the parent.
 */
function ProjectPickerMenu({
  rect,
  loading,
  error,
  projects,
  projectId,
  confirmDeleteId,
  deletingId,
  deleteError,
  onSelect,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
  onCreateProject,
  onRequestRename,
}: {
  rect: DOMRect | null;
  loading: boolean;
  error: string | null;
  projects: ProjectOption[];
  projectId: string | null;
  confirmDeleteId: string | null;
  deletingId: string | null;
  deleteError: string | null;
  onSelect: (projectId: string) => void;
  onRequestDelete: (project: ProjectOption) => void;
  onCancelDelete: () => void;
  onConfirmDelete: (project: ProjectOption) => void;
  onCreateProject?: () => void;
  onRequestRename: (project: ProjectOption) => void;
}) {
  // Search filter (audit ART-20261111-082: with many projects and
  // truncated names, finding one was scroll-and-squint). Local to the
  // menu — the menu unmounts on close, so the query resets naturally.
  const [query, setQuery] = useState("");
  const normalizedQuery = query.trim().toLowerCase();
  const visibleProjects = normalizedQuery
    ? projects.filter((p) => p.name.toLowerCase().includes(normalizedQuery))
    : projects;
  const menuWidth = 256;
  const left = rect
    ? Math.max(8, Math.min(rect.left, window.innerWidth - menuWidth - 8))
    : 8;
  const top = rect
    ? Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - 348))
    : 8;
  return (
    <div
      className="fixed z-[10030] max-h-[min(60vh,320px)] w-[min(90vw,256px)] overflow-y-auto rounded-xl border p-1.5 shadow-2xl"
      style={{
        left,
        top,
        // Portaled to <body> — outside .studio-shell, so the palette
        // is carried explicitly from the theme's published root
        // variables (ThemeProvider sets them from the resolved skin),
        // which follow the effective mode: the light Signature whites
        // in Light, Larry's charcoal in Dark.
        borderColor: "var(--border-color)",
        backgroundColor: "var(--box-bg)",
        color: "var(--text-color)",
        ["--text-primary" as string]: "var(--text-color)",
        ["--text-secondary" as string]: "color-mix(in srgb, var(--text-color) 76%, var(--bg-color))",
        ["--text-muted" as string]: "color-mix(in srgb, var(--text-color) 58%, var(--bg-color))",
        ["--studio-elevated" as string]: "var(--box-bg)",
        ["--studio-border" as string]: "var(--border-color)",
        ["--studio-border-strong" as string]: "color-mix(in srgb, var(--border-color) 55%, var(--text-color) 45%)",
        ["--litt-primary" as string]: "var(--accent-color)",
      }}
      role="listbox"
      aria-label="Projects"
      data-testid="project-picker-menu"
    >
      <div className="px-1 pb-1.5 pt-0.5">
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search projects…"
          aria-label="Search projects"
          className="h-8 w-full rounded-md border px-2 text-[12px] outline-none"
          style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--box-bg)", color: "var(--text-primary)" }}
        />
      </div>
      {loading ? (
        <div className="px-2.5 py-3 text-[12px]" style={{ color: "var(--text-muted)" }}>Loading projects…</div>
      ) : error ? (
        <div className="px-2.5 py-3 text-[12px]" style={{ color: "#b91c1c" }}>{error}</div>
      ) : projects.length === 0 ? (
        <div className="px-2.5 py-3 text-[12px]" style={{ color: "var(--text-muted)" }}>No projects available.</div>
      ) : visibleProjects.length === 0 ? (
        <div className="px-2.5 py-3 text-[12px]" style={{ color: "var(--text-muted)" }}>
          {`No projects match "${query.trim()}".`}
        </div>
      ) : (
        visibleProjects.map((project) => (
          project.system ? (
            <div
              key={project.id}
              role="option"
              aria-selected={false}
              aria-disabled="true"
              title="System workspace — not a Studio project"
              className="flex min-h-11 min-w-0 items-center gap-2 rounded-lg px-2.5 opacity-60"
              style={{ color: "var(--text-muted)" }}
            >
              <Folder size={13} className="shrink-0" />
              <span className="min-w-0 flex-1 truncate text-[12px] font-bold">{displayProjectName(project.name)}</span>
              <span className="shrink-0 text-[11px]">System</span>
            </div>
          ) : confirmDeleteId === project.id ? (
            <div
              key={project.id}
              className="rounded-lg border p-2.5"
              style={{ borderColor: "#ef444440", backgroundColor: "#ef444408" }}
              role="alertdialog"
              aria-label={`Confirm deletion of ${project.name}`}
            >
              <div className="text-[12px] font-black" style={{ color: "var(--text-primary)" }}>
                Delete &ldquo;{displayProjectName(project.name)}&rdquo;?
              </div>
              <div className="mt-0.5 text-[11px] leading-relaxed" style={{ color: "var(--text-muted)" }}>
                This permanently deletes the project and its files. This can&rsquo;t be undone.
              </div>
              {deleteError && deletingId === null && (
                <div className="mt-1.5 text-[11px] font-bold" style={{ color: "#b91c1c" }}>
                  {deleteError}
                </div>
              )}
              <div className="mt-2 flex items-center gap-2">
                <button
                  type="button"
                  onClick={onCancelDelete}
                  disabled={deletingId === project.id}
                  className="rounded-lg border px-2.5 py-1 text-[11px] font-bold transition hover:bg-black/5 disabled:opacity-50"
                  style={{ borderColor: "var(--studio-border)", color: "var(--text-secondary)" }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => onConfirmDelete(project)}
                  disabled={deletingId === project.id}
                  className="rounded-lg px-2.5 py-1 text-[11px] font-black text-white transition hover:opacity-90 disabled:opacity-50"
                  style={{ backgroundColor: "#dc2626" }}
                >
                  {deletingId === project.id ? "Deleting…" : "Delete project"}
                </button>
              </div>
            </div>
          ) : (
            <div
              key={project.id}
              role="option"
              aria-selected={project.id === projectId}
              className="group flex w-full items-center gap-1 rounded-lg transition hover:bg-black/5"
            >
              <button
                type="button"
                onClick={() => onSelect(project.id)}
                className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 text-left"
                style={{ color: project.id === projectId ? "var(--litt-primary)" : "var(--text-secondary)" }}
              >
                <Folder size={13} className="shrink-0" />
                <span className="min-w-0 flex-1 truncate text-[12px] font-bold">{displayProjectName(project.name)}</span>
                <span className="shrink-0 text-[11px]" style={{ color: "var(--text-muted)" }}>{isManagedSourceType(project.sourceType ?? null) ? "LiTT Managed" : "GitHub"}</span>
              </button>
              {project.id === projectId && !project.legacy && (
                <button type="button" onClick={() => onRequestRename(project)} aria-label={`Rename project ${project.name}`} title={`Rename project ${project.name}`} className="mr-0.5 shrink-0 rounded-md p-1.5 opacity-60 transition hover:bg-black/5 hover:opacity-100 focus-visible:opacity-100" style={{ color: "var(--text-muted)" }}>
                  <Pencil size={13} />
                </button>
              )}
              {!project.legacy &&
                (isProtectedHomeProject(project) ? (
                  // The protected home project has no delete affordance —
                  // the server refuses its deletion for every account.
                  <span
                    className="mr-1 shrink-0 px-1.5 text-[11px] font-bold"
                    style={{ color: "var(--text-muted)" }}
                    title={PROTECTED_HOME_PROJECT_LABEL}
                  >
                    {PROTECTED_HOME_PROJECT_LABEL}
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => onRequestDelete(project)}
                    aria-label={`Delete project ${project.name}`}
                    title={`Delete project ${project.name}`}
                    className="mr-1 shrink-0 rounded-md p-1.5 opacity-60 transition hover:bg-black/5 hover:opacity-100 focus-visible:opacity-100"
                    style={{ color: "#fca5a5" }}
                  >
                    <Trash2 size={13} />
                  </button>
                ))}
            </div>
          )
        ))
      )}
      {/* Creation is the one action that must always be reachable — even
          while the list is still loading or after it failed to load. */}
      {onCreateProject && (
        <>
          <div className="mx-1 my-1 h-px" style={{ backgroundColor: "var(--studio-border)" }} />
          <button
            type="button"
            onClick={onCreateProject}
            className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 text-left transition hover:bg-black/5"
            style={{ color: "var(--litt-primary)" }}
          >
            <Plus size={13} className="shrink-0" />
            <span className="text-[12px] font-bold">New project</span>
          </button>
        </>
      )}
    </div>
  );
}
