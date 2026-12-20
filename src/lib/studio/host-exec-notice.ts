"use client";

/**
 * Show-once memory for the hosted-sandbox notice (Larry, 2026-12-19).
 *
 * The HOST_EXECUTION_DISABLED explanation ("Opening a GitHub repo as a
 * live workspace needs a secure sandbox…") is a standing policy fact,
 * not a transient failure. The board's WorkspaceBanner rendered it at
 * the top of every workspace-dependent panel on every open, and its
 * dismissal lived in per-mount component state — so it re-nagged on
 * every reload, panel switch, and project return, reading like
 * something was newly broken each time.
 *
 * Larry's spec: the full notice shows ONCE per project, is dismissible,
 * the dismissal is remembered per project, afterward only a quiet
 * indicator remains, and the full notice resurfaces only when the user
 * actually attempts a run / preview / workspace open in that project.
 * The gate itself is untouched: repo-backed workspaces stay
 * fail-closed, and the attempt surfaces keep showing the same plain
 * explanation at the moment of the attempt.
 *
 * Persistence: localStorage, one key per project — the same client
 * store the Studio's other durable per-project / UI prefs use (the
 * per-project canvas cache in htmlProjectSyncPolicy, the voice and
 * TTS prefs). The server-side remembered-project record
 * (user_active_project) stores conversation context, not UI
 * acknowledgments, and carries no per-project pref store; adding a
 * column + route for a notice dismissal would be disproportionate.
 * The remembered-project INDICATOR's dismissal (project-resolution.ts)
 * is deliberately sessionStorage because that label is supposed to
 * return next session; this notice is the opposite case — Larry's
 * complaint is precisely that it comes back. Per-device memory is
 * the honest scope: each device he uses shows it once.
 */

export function hostExecNoticeDismissalKey(projectId: string): string {
  return `litt:host-exec-notice-dismissed:${projectId}`;
}

export function isHostExecNoticeDismissed(projectId: string): boolean {
  try {
    return (
      window.localStorage.getItem(hostExecNoticeDismissalKey(projectId)) ===
      "1"
    );
  } catch {
    // Storage unavailable (private mode, disabled): the notice simply
    // stays visible — never pretend an acknowledgment was recorded.
    return false;
  }
}

export function dismissHostExecNotice(projectId: string): void {
  try {
    window.localStorage.setItem(hostExecNoticeDismissalKey(projectId), "1");
  } catch {
    // Best-effort: hiding for this mount still happens in the caller.
  }
}

/** Test/reset hook — parity with clearHostExecSettled. */
export function clearHostExecNoticeDismissal(projectId?: string): void {
  try {
    if (projectId) {
      window.localStorage.removeItem(hostExecNoticeDismissalKey(projectId));
    } else {
      const prefix = "litt:host-exec-notice-dismissed:";
      const keys: string[] = [];
      for (let i = 0; i < window.localStorage.length; i++) {
        const key = window.localStorage.key(i);
        if (key?.startsWith(prefix)) keys.push(key);
      }
      keys.forEach((key) => window.localStorage.removeItem(key));
    }
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}

/**
 * Attempt signal: fired when the user actually attempts a run /
 * preview / workspace open in a project. The banner listens and
 * resurfaces the full notice once for that project, even when its
 * dismissal is on record — the attempt is the moment the explanation
 * is relevant again. Surfaces dispatch through here instead of
 * reaching into the banner.
 */
export const HOST_EXEC_ATTEMPT_EVENT = "studio:host-exec-attempt";

export function noteHostExecAttempt(projectId: string): void {
  try {
    window.dispatchEvent(
      new CustomEvent(HOST_EXEC_ATTEMPT_EVENT, { detail: { projectId } }),
    );
  } catch {
    // No window (SSR / tests without jsdom): no surface is listening.
  }
}
