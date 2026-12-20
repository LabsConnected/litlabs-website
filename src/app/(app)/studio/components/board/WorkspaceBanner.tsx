"use client";

/**
 * WorkspaceBanner (Kimi wiring item 6) — the in-panel workspace state
 * banner, ported from Kimmy's WorkspaceBanner and wired to the REAL
 * workspace status.
 *
 * Rendered ONLY inside the board panels that depend on the workspace
 * (Preview, Checks, Files, Code, Browser — via BoardPanelBindings),
 * never as a global overlay. It appears when the workspace is not
 * ready and offers the real recovery paths:
 *
 *   Reconnect → POST /api/studio-projects/{id}/workspace/prepare via
 *               attemptWorkspacePrepare (the same guarded helper the
 *               terminal drawer uses — a settled HOST_EXECUTION_DISABLED
 *               verdict resolves without a request and renders as the
 *               honest unavailable state, with no futile retry).
 *   View logs → summons the board's Terminal / Logs panel.
 *
 * Dismissal hides the banner for that status only; it does NOT fake
 * recovery — the panel content underneath stays exactly as gated as
 * the real systems keep it, and a status change re-arms the banner.
 * The one exception is the sandbox ("unavailable") notice, whose
 * dismissal is remembered per project — see the show-once note
 * below; its quiet indicator fakes nothing either.
 *
 * Presentation (walk follow-up, Larry 2026-12-18): this strip is
 * the "yellow sandbox bar" of the QA walk — a full-width yellow
 * (#e3b341) status banner sitting at the top of the Preview /
 * Files / Code / Browser / Checks panels whenever the workspace
 * was not ready, its "unavailable" state carrying the sandbox
 * message. Larry's clean-chat ruling bans colored status banners;
 * the information (the workspace is not ready here, and why) is
 * real and user-needed, so the strip now wears the approved
 * plain-words notice treatment — the same neutral card surface
 * the Preview panel's host-exec notice uses (studio-card
 * background, studio border, normal text colors, no yellow, no
 * red) — with the same words, the same Reconnect / View logs
 * actions, and the same dismissal.
 *
 * Show-once for the sandbox notice (Larry, 2026-12-19): the
 * "unavailable" presentation is a standing policy fact, not a
 * transient failure, and its old dismissal lived in per-mount
 * state — so the full explanation re-nagged on every open,
 * reload, and panel switch, reading like something newly broken.
 * Now: a repo-gated project (hostExecGated) always presents the
 * "unavailable" state directly (the server gate verdict outranks
 * the stored workspace status — the walk2 D5b ruling the Files
 * panel already follows), the full notice shows ONCE per project,
 * dismissing it is remembered per project
 * (lib/studio/host-exec-notice), and afterward only a quiet
 * indicator strip remains — the short label plus a Why? affordance
 * that re-opens the explanation on tap. A real run / preview /
 * workspace-open attempt in the project (noteHostExecAttempt)
 * resurfaces the full notice once more. The gate itself is
 * unchanged: workspaces stay fail-closed, and the transient kinds
 * (provisioning / error / disconnected) keep the behavior above,
 * including their real Reconnect.
 */
import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Info, Loader2, X } from "lucide-react";
import { attemptWorkspacePrepare } from "@/lib/studio/host-exec-session";
import {
  HOST_EXEC_ATTEMPT_EVENT,
  dismissHostExecNotice,
  isHostExecNoticeDismissed,
} from "@/lib/studio/host-exec-notice";
import {
  HOST_EXECUTION_UNAVAILABLE_MESSAGE,
  HOST_EXECUTION_UNAVAILABLE_SHORT,
} from "@/lib/projects/runtime-state";

type BannerKind = "provisioning" | "error" | "disconnected" | "unavailable";

const IN_PROGRESS = new Set(["provisioning", "preparing"]);
const ERRORED = new Set(["error", "failed", "unavailable"]);

function bannerKindFor(workspaceStatus: string | null): BannerKind | null {
  if (!workspaceStatus || workspaceStatus === "ready") return null;
  if (IN_PROGRESS.has(workspaceStatus)) return "provisioning";
  if (ERRORED.has(workspaceStatus)) return "error";
  return "disconnected";
}

const KIND_COPY: Record<BannerKind, { title: string; detail: string }> = {
  provisioning: {
    title: "Workspace is provisioning",
    detail: "The project workspace is being prepared. Panels that need it will light up as soon as it is ready.",
  },
  error: {
    title: "Workspace hit an error",
    detail: "The project workspace is not connected. Reconnect to prepare it again, or open the terminal logs to see what happened.",
  },
  disconnected: {
    title: "Workspace isn't connected",
    detail: "This panel needs the project workspace. Reconnect to prepare it, or open the terminal logs for details.",
  },
  unavailable: {
    title: "Workspace unavailable here",
    detail: HOST_EXECUTION_UNAVAILABLE_MESSAGE,
  },
};

export default function WorkspaceBanner({
  projectId,
  workspaceStatus,
  onViewLogs,
  hostExecGated = false,
}: {
  projectId: string | null;
  workspaceStatus: string | null;
  onViewLogs?: () => void;
  /**
   * The server's repo-gate verdict for this project (GitHub source,
   * live workspace unavailable on the hosted service). A gated
   * project presents the "unavailable" sandbox notice directly —
   * the gate outranks the stored workspace status, which otherwise
   * churns through "failed"/"error" presentations whose Reconnect
   * can only re-earn the same refusal.
   */
  hostExecGated?: boolean;
}) {
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [settledUnavailable, setSettledUnavailable] = useState(false);
  const [reconnectError, setReconnectError] = useState<string | null>(null);
  // Sandbox-notice show-once state: the persisted per-project
  // dismissal, plus two mount-local ways the full notice re-opens —
  // the quiet indicator's Why? tap, and a real attempt resurfacing it.
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  const [noticeExpanded, setNoticeExpanded] = useState(false);
  const [noticeResurfaced, setNoticeResurfaced] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // A different project or a new status re-arms everything.
  useEffect(() => {
    setDismissedFor(null);
    setSettledUnavailable(false);
    setReconnectError(null);
  }, [projectId, workspaceStatus]);
  // The persisted dismissal is per project: re-read it whenever the
  // banner's project changes, and reset the mount-local re-opens.
  useEffect(() => {
    setNoticeDismissed(projectId ? isHostExecNoticeDismissed(projectId) : false);
    setNoticeExpanded(false);
    setNoticeResurfaced(false);
  }, [projectId]);
  // A run / preview / workspace-open attempt in this project
  // resurfaces the full notice once, dismissal notwithstanding.
  useEffect(() => {
    if (!projectId) return;
    const onAttempt = (event: Event) => {
      const attempted = (event as CustomEvent<{ projectId?: unknown }>).detail
        ?.projectId;
      if (attempted === projectId) setNoticeResurfaced(true);
    };
    window.addEventListener(HOST_EXEC_ATTEMPT_EVENT, onAttempt);
    return () => window.removeEventListener(HOST_EXEC_ATTEMPT_EVENT, onAttempt);
  }, [projectId]);

  const derivedKind = bannerKindFor(workspaceStatus);
  const kind: BannerKind | null = settledUnavailable
    ? "unavailable"
    : hostExecGated && workspaceStatus !== "ready"
      ? "unavailable"
      : derivedKind;
  if (!projectId || !kind) return null;
  const dismissKey = `${projectId}:${workspaceStatus ?? ""}:${kind}`;
  const isSandboxNotice = kind === "unavailable";
  if (!isSandboxNotice && dismissedFor === dismissKey) return null;
  const showFullNotice =
    !isSandboxNotice || !noticeDismissed || noticeExpanded || noticeResurfaced;

  if (isSandboxNotice && !showFullNotice) {
    // Quiet indicator: the acknowledgment is on record, so the
    // standing strip shrinks to the short label and a way back to
    // the explanation. No alarm icon, no full message.
    return (
      <div
        className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5"
        style={{
          borderColor: "var(--studio-border)",
          backgroundColor: "var(--studio-card)",
        }}
        data-testid="workspace-banner-quiet"
        data-banner-kind={kind}
        role="status"
      >
        <Info size={12} className="shrink-0" style={{ color: "var(--text-muted)" }} />
        <span
          className="min-w-0 flex-1 truncate text-[10px]"
          style={{ color: "var(--text-muted)" }}
        >
          {HOST_EXECUTION_UNAVAILABLE_SHORT}
        </span>
        <button
          type="button"
          onClick={() => setNoticeExpanded(true)}
          className="shrink-0 rounded-md border px-2 py-1 text-[10px] font-bold transition hover:bg-white/8"
          style={{ borderColor: "var(--studio-border)", color: "var(--text-secondary)" }}
          data-testid="workspace-banner-why"
        >
          Why?
        </button>
      </div>
    );
  }

  const copy = KIND_COPY[kind];
  const canReconnect = kind === "error" || kind === "disconnected";

  const handleReconnect = () => {
    if (!projectId || reconnecting) return;
    setReconnecting(true);
    setReconnectError(null);
    void attemptWorkspacePrepare(projectId, () =>
      fetch(`/api/studio-projects/${encodeURIComponent(projectId)}/workspace/prepare`, {
        method: "POST",
        signal: AbortSignal.timeout(120000),
      }),
    ).then((outcome) => {
      if (!mountedRef.current) return;
      setReconnecting(false);
      if (outcome.kind === "unavailable") {
        setSettledUnavailable(true);
      } else if (outcome.kind === "failed") {
        setReconnectError(outcome.message);
      }
      // On "ready" the capabilities poll flips workspaceStatus to
      // "ready" and this banner unmounts on its own — nothing to fake.
    });
  };

  return (
    <div
      className="flex shrink-0 items-start gap-2 border-b px-3 py-2"
      style={{
        borderColor: "var(--studio-border)",
        backgroundColor: "var(--studio-card)",
      }}
      data-testid="workspace-banner"
      data-banner-kind={kind}
      role="status"
    >
      {reconnecting ? (
        <Loader2 size={13} className="mt-0.5 shrink-0 animate-spin" style={{ color: "var(--text-muted)" }} />
      ) : (
        <AlertTriangle size={13} className="mt-0.5 shrink-0" style={{ color: "var(--text-muted)" }} />
      )}
      <div className="min-w-0 flex-1">
        <p className="text-[11px] font-bold" style={{ color: "var(--text-main)" }}>
          {reconnecting ? "Reconnecting workspace…" : copy.title}
        </p>
        <p className="mt-0.5 text-[10px] leading-4" style={{ color: "var(--text-muted)" }}>
          {reconnectError ?? copy.detail}
        </p>
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {canReconnect && (
            <button
              type="button"
              onClick={handleReconnect}
              disabled={reconnecting}
              className="rounded-md border px-2 py-1 text-[10px] font-bold transition hover:bg-white/8 disabled:opacity-40"
              style={{ borderColor: "var(--studio-border)", color: "var(--text-main)" }}
              data-testid="workspace-banner-reconnect"
            >
              {reconnecting ? "Reconnecting…" : "Reconnect"}
            </button>
          )}
          {onViewLogs && kind !== "unavailable" && (
            <button
              type="button"
              onClick={onViewLogs}
              className="rounded-md border px-2 py-1 text-[10px] font-bold transition hover:bg-white/8"
              style={{ borderColor: "var(--studio-border)", color: "var(--text-secondary)" }}
              data-testid="workspace-banner-view-logs"
            >
              View logs
            </button>
          )}
        </div>
      </div>
      <button
        type="button"
        onClick={() => {
          if (isSandboxNotice) {
            // Remembered per project: later opens, reloads, and
            // panel switches render the quiet indicator instead.
            dismissHostExecNotice(projectId);
            setNoticeDismissed(true);
            setNoticeExpanded(false);
            setNoticeResurfaced(false);
          } else {
            setDismissedFor(dismissKey);
          }
        }}
        className="grid h-6 w-6 shrink-0 place-items-center rounded transition hover:bg-white/8"
        style={{ color: "var(--text-muted)" }}
        aria-label="Dismiss workspace notice"
        data-testid="workspace-banner-dismiss"
      >
        <X size={12} />
      </button>
    </div>
  );
}
