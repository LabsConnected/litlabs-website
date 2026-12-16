"use client";

/**
 * Restore-as-context line for the conversational starting state
 * (Larry, 2026-12-16). Shows where the user left off without
 * opening or executing anything: tapping restores that project
 * explicitly; describing something new below mints clean instead.
 * Renders nothing when there is no validated last-active context.
 */

import { useEffect, useState } from "react";

interface RestoreContext {
  projectId: string;
  projectName: string;
  conversationId: string | null;
  workspaceTool: string | null;
}

export default function RestoreContextLine() {
  const [restore, setRestore] = useState<RestoreContext | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve()
      .then(() => fetch("/api/project/resolve", { credentials: "same-origin" }))
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data?.restore?.projectId) setRestore(data.restore);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  if (!restore) return null;

  const params = new URLSearchParams({ project: restore.projectId });
  if (restore.conversationId) params.set("conversation", restore.conversationId);
  if (restore.workspaceTool) params.set("tool", restore.workspaceTool);

  return (
    <p
      data-testid="restore-context-line"
      className="mb-2 text-[12px] leading-5"
      style={{ color: "var(--text-secondary)" }}
    >
      Back in{" "}
      <a
        href={`/studio?${params.toString()}`}
        className="font-bold underline-offset-2 hover:underline"
        style={{ color: "var(--litt-primary)" }}
      >
        {restore.projectName}
      </a>{" "}
      — pick up where you left off, or describe something new below.
      Nothing ran while you were away.
    </p>
  );
}
