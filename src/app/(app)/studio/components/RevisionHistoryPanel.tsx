"use client";

/**
 * RevisionHistoryPanel — full revision history, distinct from
 * RunChangesPanel (which only ever shows the latest run's before/after
 * pair). Lists every saved checkpoint, lets the user preview exactly
 * what restoring to one would change before confirming, and surfaces
 * a one-click Undo immediately after a successful restore (pointing at
 * the automatic pre-restore safety snapshot the backend always creates).
 */
import { useCallback, useEffect, useState } from "react";
import { Clock, History, Loader2, RotateCcw, Undo2 } from "lucide-react";

interface Checkpoint {
  id: string;
  gitSha: string;
  label: string;
  description: string | null;
  createdAt: string;
}

interface DiffFile {
  path: string;
  additions: number | null;
  deletions: number | null;
}

type PanelState =
  | { phase: "list" }
  | { phase: "previewing"; checkpoint: Checkpoint }
  | { phase: "confirming"; checkpoint: Checkpoint }
  | { phase: "restoring"; checkpoint: Checkpoint }
  | { phase: "restored"; checkpoint: Checkpoint; preRestoreCheckpoint: { id: string; gitSha: string } }
  | { phase: "error"; message: string; preRestoreCheckpoint?: { id: string; gitSha: string } | null };

function formatWhen(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

export default function RevisionHistoryPanel({ projectId }: { projectId: string | null }) {
  const [checkpoints, setCheckpoints] = useState<Checkpoint[] | null>(null);
  const [versionControl, setVersionControl] = useState<"git" | "none" | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [state, setState] = useState<PanelState>({ phase: "list" });
  const [diffFiles, setDiffFiles] = useState<DiffFile[] | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);

  const loadCheckpoints = useCallback(async () => {
    if (!projectId) return;
    try {
      const res = await fetch(`/api/studio-projects/${encodeURIComponent(projectId)}/checkpoints`, {
        cache: "no-store",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `Failed to load revisions (${res.status})`);
      setCheckpoints(data.checkpoints ?? []);
      setVersionControl(data.versionControl === "none" ? "none" : "git");
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Failed to load revisions.");
    }
  }, [projectId]);

  useEffect(() => {
    void loadCheckpoints();
  }, [loadCheckpoints]);

  const preview = useCallback(
    async (checkpoint: Checkpoint) => {
      if (!projectId) return;
      setState({ phase: "previewing", checkpoint });
      setDiffFiles(null);
      setDiffError(null);
      // "What would change" = diff from the most recent saved state to the
      // target. Checkpoints are listed newest-first, so checkpoints[0] is
      // the closest available proxy for "current" (an in-flight unsaved
      // edit isn't captured here — the restore itself still snapshots the
      // true current state right before touching anything).
      const mostRecent = checkpoints?.[0];
      if (!mostRecent || mostRecent.gitSha === checkpoint.gitSha) {
        setDiffFiles([]);
        return;
      }
      try {
        const q = new URLSearchParams({ from: mostRecent.gitSha, to: checkpoint.gitSha });
        const res = await fetch(`/api/studio-projects/${encodeURIComponent(projectId)}/checkpoints/diff?${q}`, {
          cache: "no-store",
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error ?? `Preview unavailable (${res.status})`);
        setDiffFiles(data.files ?? []);
      } catch (err) {
        setDiffError(err instanceof Error ? err.message : "Preview unavailable.");
      }
    },
    [projectId, checkpoints],
  );

  const runRestore = useCallback(
    async (target: Checkpoint, body: { checkpointId: string } | { gitSha: string }) => {
      if (!projectId) return;
      setState({ phase: "restoring", checkpoint: target });
      try {
        const res = await fetch(`/api/studio-projects/${encodeURIComponent(projectId)}/checkpoints/restore`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setState({ phase: "error", message: data.error ?? `Restore failed (${res.status})`, preRestoreCheckpoint: data.preRestoreCheckpoint ?? null });
          return;
        }
        setState({ phase: "restored", checkpoint: target, preRestoreCheckpoint: data.preRestoreCheckpoint });
        window.dispatchEvent(new CustomEvent("studio:files-changed", { detail: { projectId, source: "restore" } }));
        void loadCheckpoints();
      } catch (err) {
        setState({ phase: "error", message: err instanceof Error ? err.message : "Restore failed." });
      }
    },
    [projectId, loadCheckpoints],
  );

  if (!projectId) return null;

  return (
    <div className="space-y-3" data-testid="revision-history-panel">
      <div className="flex items-center gap-2">
        <History size={14} style={{ color: "var(--color-accent)" }} />
        <h3 className="text-[12px] font-bold" style={{ color: "var(--text-main)" }}>
          Revision history
        </h3>
      </div>

      {loadError && <p className="text-[11px]" style={{ color: "#fca5a5" }}>{loadError}</p>}

      {state.phase === "restored" && (
        <div
          className="flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-[11px]"
          style={{ backgroundColor: "rgba(72,238,56,0.1)", color: "var(--color-accent)" }}
          data-testid="restore-success"
        >
          <span>Restored to &ldquo;{state.checkpoint.label}&rdquo;.</span>
          <button
            type="button"
            onClick={() => void runRestore(state.checkpoint, { gitSha: state.preRestoreCheckpoint.gitSha })}
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 font-bold transition hover:bg-white/8"
            style={{ color: "var(--text-main)" }}
            data-testid="undo-restore"
          >
            <Undo2 size={11} /> Undo
          </button>
        </div>
      )}

      {state.phase === "error" && (
        <div
          className="rounded-lg px-3 py-2 text-[11px]"
          style={{ backgroundColor: "rgba(239,68,68,0.1)", color: "#EF4444" }}
          role="alert"
          data-testid="restore-error"
        >
          {state.message}
          {state.preRestoreCheckpoint && (
            <div className="mt-1" style={{ color: "var(--text-muted)" }}>
              Your prior state was preserved as a checkpoint ({state.preRestoreCheckpoint.gitSha.slice(0, 8)}).
            </div>
          )}
        </div>
      )}

      {!checkpoints && !loadError && <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>Loading revisions…</p>}
      {checkpoints && checkpoints.length === 0 && versionControl === "none" && (
        <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>
          This static-site project has no version control — file changes save directly to the workspace, so there is no revision history to restore.
        </p>
      )}
      {checkpoints && checkpoints.length === 0 && versionControl !== "none" && (
        <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>No saved revisions yet.</p>
      )}

      {checkpoints && checkpoints.length > 0 && (
        <ul className="space-y-1" data-testid="revision-list">
          {checkpoints.map((cp) => {
            const isPreviewing = state.phase === "previewing" && state.checkpoint.id === cp.id;
            const isConfirming = state.phase === "confirming" && state.checkpoint.id === cp.id;
            const isRestoring = state.phase === "restoring" && state.checkpoint.id === cp.id;
            return (
              <li key={cp.id} className="rounded-lg" style={{ backgroundColor: isPreviewing || isConfirming ? "rgba(255,255,255,0.04)" : undefined }}>
                <button
                  type="button"
                  onClick={() => void preview(cp)}
                  className="flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition hover:bg-white/5"
                  data-testid="revision-item"
                >
                  <Clock size={12} className="mt-0.5 shrink-0" style={{ color: "var(--text-muted)" }} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12px] font-bold" style={{ color: "var(--text-main)" }}>{cp.label}</div>
                    <div className="font-mono text-[10px]" style={{ color: "var(--text-muted)" }}>
                      {cp.gitSha.slice(0, 8)} · {formatWhen(cp.createdAt)}
                    </div>
                  </div>
                </button>

                {isPreviewing && (
                  <div className="space-y-2 px-2 pb-2">
                    {diffError && <p className="text-[11px]" style={{ color: "#fca5a5" }}>{diffError}</p>}
                    {diffFiles === null && !diffError && (
                      <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>Loading preview…</p>
                    )}
                    {diffFiles && diffFiles.length === 0 && (
                      <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>No file differences from the current state.</p>
                    )}
                    {diffFiles && diffFiles.length > 0 && (
                      <ul className="space-y-0.5" data-testid="revision-preview-files">
                        {diffFiles.map((f) => (
                          <li key={f.path} className="flex items-center gap-1.5 text-[11px]">
                            <span className="min-w-0 flex-1 truncate font-mono" style={{ color: "var(--text-secondary)" }}>{f.path}</span>
                            <span className="shrink-0 font-mono" style={{ color: "#86efac" }}>{f.additions === null ? "bin" : `+${f.additions}`}</span>
                            <span className="shrink-0 font-mono" style={{ color: "#fca5a5" }}>{f.deletions === null ? "" : `-${f.deletions}`}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                    <button
                      type="button"
                      onClick={() => setState({ phase: "confirming", checkpoint: cp })}
                      className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-bold transition"
                      style={{ backgroundColor: "rgba(255,255,255,0.06)", color: "var(--text-main)" }}
                      data-testid="restore-button"
                    >
                      <RotateCcw size={12} /> Restore this revision
                    </button>
                  </div>
                )}

                {isConfirming && (
                  <div className="space-y-2 px-2 pb-2" data-testid="restore-confirm">
                    <p className="text-[11px]" style={{ color: "#e3b341" }}>
                      Restore to &ldquo;{cp.label}&rdquo;? Your current state will be saved as a new revision first, so this can be undone.
                    </p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => void runRestore(cp, { checkpointId: cp.id })}
                        disabled={isRestoring}
                        className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-bold transition disabled:opacity-40"
                        style={{ backgroundColor: "rgba(239,68,68,0.15)", color: "#EF4444" }}
                        data-testid="restore-confirm-yes"
                      >
                        {isRestoring ? <Loader2 size={12} className="animate-spin" /> : <RotateCcw size={12} />}
                        {isRestoring ? "Restoring…" : "Confirm restore"}
                      </button>
                      <button
                        type="button"
                        onClick={() => setState({ phase: "list" })}
                        disabled={isRestoring}
                        className="rounded-lg px-3 py-1.5 text-[11px] transition hover:bg-white/8 disabled:opacity-40"
                        style={{ color: "var(--text-muted)" }}
                        data-testid="restore-confirm-no"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
