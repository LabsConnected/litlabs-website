"use client";

/**
 * Small, dismissible remembered-project indicator for the
 * conversational starting state (Larry, 2026-12-16). Project
 * selection is optional: this only labels where the user left
 * off. Tapping the name restores that project explicitly;
 * dismissing hides the indicator for this session only (the
 * project and last-active context are untouched); describing
 * something new below starts clean — no files, images, chat, or
 * instructions carry over from the remembered project.
 * Renders nothing when there is no validated last-active context.
 *
 * Chip only (Larry, 2026-12-18 phone walk): the explainer line
 * that used to sit under the chip ("Resume it, or just describe
 * something new below…") is gone — the entry card already says
 * describing works, and the stacked line cost real card height.
 */

import { useEffect, useState } from "react";
import {
  restoreIndicatorDismissalKey,
  shouldShowRestoreIndicator,
} from "@/lib/projects/project-resolution";

interface RestoreContext {
  projectId: string;
  projectName: string;
  conversationId: string | null;
  workspaceTool: string | null;
}

export default function RestoreContextLine() {
  const [restore, setRestore] = useState<RestoreContext | null>(null);
  const [dismissedProjectId, setDismissedProjectId] = useState<string | null>(
    null,
  );

  useEffect(() => {
    let cancelled = false;
    Promise.resolve()
      .then(() => fetch("/api/project/resolve", { credentials: "same-origin" }))
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data?.restore?.projectId) return;
        const next = data.restore as RestoreContext;
        try {
          if (
            window.sessionStorage.getItem(
              restoreIndicatorDismissalKey(next.projectId),
            )
          ) {
            setDismissedProjectId(next.projectId);
          }
        } catch {
          // Storage unavailable: indicator simply stays visible.
        }
        setRestore(next);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  if (!restore || !shouldShowRestoreIndicator(restore, dismissedProjectId)) {
    return null;
  }

  const params = new URLSearchParams({ project: restore.projectId });
  if (restore.conversationId) params.set("conversation", restore.conversationId);
  if (restore.workspaceTool) params.set("tool", restore.workspaceTool);

  const dismiss = () => {
    setDismissedProjectId(restore.projectId);
    try {
      window.sessionStorage.setItem(
        restoreIndicatorDismissalKey(restore.projectId),
        "1",
      );
    } catch {
      // Session-only nicety; hiding now is what matters.
    }
  };

  return (
    <div
      data-testid="restore-context-line"
      className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] leading-5"
      style={{ color: "var(--text-secondary)" }}
    >
      <span
        className="inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-0.5"
        style={{ borderColor: "var(--border-subtle, rgba(255,255,255,0.14))" }}
      >
        <span aria-hidden="true">↩</span>
        <span className="truncate">
          Remembered:{" "}
          <a
            href={`/studio?${params.toString()}`}
            className="font-bold underline-offset-2 hover:underline"
            style={{ color: "var(--litt-primary)" }}
          >
            {restore.projectName}
          </a>
        </span>
        <button
          type="button"
          onClick={dismiss}
          aria-label={`Dismiss remembered project ${restore.projectName}`}
          data-testid="restore-context-dismiss"
          className="ml-0.5 shrink-0 rounded-full px-1 leading-none opacity-70 hover:opacity-100"
        >
          ×
        </button>
      </span>
    </div>
  );
}
