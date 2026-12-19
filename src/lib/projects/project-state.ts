/**
 * Honest project-state presentation for the /projects page.
 *
 * Pure helpers (no React) so the badge copy, staleness logic, and
 * recent-first ordering can be unit-tested independently of the page.
 *
 * Badge palette is intentionally limited: red (broken), amber (in
 * progress / stuck), green/lime (healthy), gray (not started). No
 * blue/purple/cyan/pink drift — lime is the brand accent.
 */

import {
  extractEmbeddedErrorCode,
  HOST_EXECUTION_DISABLED_CODE,
} from "@/lib/host-execution-guard";
import {
  HOST_EXECUTION_UNAVAILABLE_MESSAGE,
  HOST_EXECUTION_UNAVAILABLE_SHORT,
} from "./runtime-state";
import {
  isSleptServiceText,
  PREVIEW_SERVICE_SLEEPING_MESSAGE,
} from "@/lib/studio/slept-service-error";

export const STALE_PROVISIONING_MS = 30 * 60 * 1000; // 30 minutes

export const LAST_OPENED_PROJECT_KEY = "litt:last-opened-project";

export type ProjectStateInput = {
  workspaceStatus: string;
  runtimeStatus: string;
  updatedAt: string;
  workspaceError?: string | null;
  runtimeError?: string | null;
  /**
   * Whether the terminal reports sandboxed execution available for
   * this user (the same availability truth Studio's workspace-state
   * route probes — see isSandboxExecutionAvailable). Callers that
   * cannot probe leave it unset, which keeps the pre-sandbox
   * derivation: a stored HOST_EXECUTION_DISABLED refusal reads as a
   * permanent, non-retryable state. When true, that stored verdict is
   * stale — it records a prepare refused by the pre-sandbox host
   * policy — and the failure reads as an ordinary retryable setup
   * failure instead (stored-refusal fix, 2026-11-14).
   */
  sandboxAvailable?: boolean;
  /**
   * The project's served preview URL, when one exists (the same field
   * ProjectCard renders its "Preview live" link from). Static
   * previews are served straight from the workspace files and never
   * start the dev runtime, so runtimeStatus alone can never turn
   * "ready" for them — a project whose preview is visibly working in
   * Studio read as "preview has not started yet" on /projects while
   * its own card linked to the live preview (Remediation Batch A,
   * 2026-12-05). When a preview URL exists, the preview HAS started;
   * the derivation below says so.
   */
  previewUrl?: string | null;
};

export type ProjectStateDescription = {
  /** Badge text, e.g. "Setup failed". */
  label: string;
  /** Badge hex color (from the allowed palette). */
  color: string;
  /** One-line explanation of what needs attention, or null when nothing is wrong. */
  detail: string | null;
  /** Whether a "Retry setup" action is offered (POST workspace/prepare). */
  canRetry: boolean;
  /** True when the stored failure is Railway's slept-service edge 404. */
  previewAsleep?: boolean;
};

const RED = "#f87171";
const AMBER = "#fbbf24";
const GREEN = "#34d399";
const LIME = "#a3e635";
const GRAY = "#9ca3af";

/** Every badge color this module can return. Tests assert nothing else leaks in. */
export const BADGE_PALETTE = [RED, AMBER, GREEN, LIME, GRAY] as const;

function isStale(updatedAt: string, nowMs: number): boolean {
  const ts = Date.parse(updatedAt);
  if (Number.isNaN(ts)) return false;
  return nowMs - ts > STALE_PROVISIONING_MS;
}

/**
 * Internal provisioning diagnostics that are code, not copy. These
 * strings are thrown/stored by the provisioning layer
 * (verifyProjectWorkspace's "Workspace not provisioned", the
 * recovery layer's "Project has no valid source for workspace
 * provisioning", …) and used to reach the Projects card verbatim —
 * "Setup failed: Workspace not provisioned" (Studio journey QA,
 * 2026-12-18). They name an internal state, tell the user nothing
 * about what happened or what to do, so they are never user-facing
 * detail: the card falls back to the plain honest sentence and the
 * Retry setup action is the next step.
 */
const INTERNAL_ERROR_PATTERNS: RegExp[] = [
  // Unanchored on purpose (walk fix, 2026-12-18): these phrases are
  // internal state names wherever they appear in a stored error —
  // "Preview start failed: Workspace not provisioned" must fall back
  // to the plain sentence exactly like the bare phrase does.
  /workspace not provisioned/i,
  /workspace not ready/i,
  /workspace root missing/i,
  /workspace provisioning/i,
  /no valid source for workspace provisioning/i,
  /^project not found$/i,
  /^forbidden$/i,
];

function userFacingErrorDetail(error: string): string | null {
  const trimmed = error.trim();
  // Stored provider payloads are diagnostics, not card copy. In
  // particular, request ids must never reach the Projects page.
  if (trimmed.startsWith("{") || /"request_id"\s*:/.test(trimmed)) return null;
  // Walk fix (2026-12-18): the litlabs-website card printed
  // `Preview failed: Preview start failed (503): {"error":"Host
  // execution is disabled in production (preview.start); a verified
  // sandbox is required","code":"HOST_EXECUTION_DISABLED"}` verbatim.
  // The old check only rejected payloads that START with "{" — this
  // one embeds its JSON mid-string, behind a human-looking prefix, so
  // it sailed through. A stored error is card-safe only when it is
  // plain words end to end: no braces or JSON keys anywhere, no
  // embedded machine code (HOST_EXECUTION_DISABLED and friends), and
  // no HTTP status diagnostics ("(503)", "status 503", "HTTP 500").
  // Anything else falls back to the plain honest sentence.
  if (/[{}]/.test(trimmed)) return null;
  if (/"(?:error|code|request_id)"\s*:/.test(trimmed)) return null;
  if (extractEmbeddedErrorCode(trimmed) !== null) return null;
  if (/\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b/.test(trimmed)) return null;
  if (/\(\d{3}\)/.test(trimmed)) return null;
  if (/\b(?:status|HTTP)\s*\d{3}\b/i.test(trimmed)) return null;
  if (INTERNAL_ERROR_PATTERNS.some((pattern) => pattern.test(trimmed))) return null;
  return trimmed;
}

export function describeProjectState(
  project: ProjectStateInput,
  nowMs: number = Date.now(),
): ProjectStateDescription {
  const ws = project.workspaceStatus;
  const rt = project.runtimeStatus;

  // A slept Railway service is an availability state, not a broken
  // project. Never surface its raw edge JSON or request id on the card.
  if (isSleptServiceText(project.runtimeError) || isSleptServiceText(project.workspaceError)) {
    return {
      label: "Preview asleep",
      color: AMBER,
      detail: PREVIEW_SERVICE_SLEEPING_MESSAGE,
      canRetry: false,
      previewAsleep: true,
    };
  }

  if (["failed", "error"].includes(ws)) {
    // A failure carrying HOST_EXECUTION_DISABLED is the fail-closed
    // policy verdict for repo-backed workspaces, not a setup failure:
    // honest copy and NO retry — re-POSTing prepare can never succeed
    // until a verified sandbox exists.
    if (extractEmbeddedErrorCode(project.workspaceError) === HOST_EXECUTION_DISABLED_CODE) {
      // Stored-refusal fix (2026-11-14): when the sandbox IS
      // available for this user, the stored verdict is stale — it
      // records a prepare refused by the pre-sandbox host policy, and
      // the only event that clears it is a successful prepare, which
      // the unavailable badge's no-retry state would never attempt.
      // Read it as the ordinary retryable setup failure it now is.
      // The detail stays generic on purpose: workspaceError here is
      // the serialized refusal payload, not user-facing copy.
      if (project.sandboxAvailable === true) {
        return {
          label: "Setup failed",
          color: RED,
          detail: "Workspace setup failed before it finished. Your project is safe.",
          canRetry: true,
        };
      }
      return {
        label: HOST_EXECUTION_UNAVAILABLE_SHORT,
        color: AMBER,
        detail: HOST_EXECUTION_UNAVAILABLE_MESSAGE,
        canRetry: false,
      };
    }
    return {
      label: "Setup failed",
      color: RED,
      detail:
        project.workspaceError && userFacingErrorDetail(project.workspaceError)
          ? `Setup failed: ${userFacingErrorDetail(project.workspaceError)}`
          : "Workspace setup failed before it finished. Your project is safe.",
      canRetry: true,
    };
  }

  if (rt === "failed") {
    // The same HOST_EXECUTION_DISABLED refusal can land on the
    // runtime side (a preview start refused by the fail-closed host
    // policy) — the workspace branch above already reads it as the
    // honest unavailable state; the runtime side must too, instead of
    // printing the serialized refusal (walk fix, 2026-12-18). When
    // the sandbox IS available the stored verdict is stale, exactly
    // as in the workspace branch, and the plain preview-failed copy
    // applies.
    if (extractEmbeddedErrorCode(project.runtimeError) === HOST_EXECUTION_DISABLED_CODE) {
      if (project.sandboxAvailable === true) {
        return {
          label: "Preview failed",
          color: RED,
          detail: "The preview failed to start. Your files are safe — open the project to try again.",
          canRetry: false,
        };
      }
      return {
        label: HOST_EXECUTION_UNAVAILABLE_SHORT,
        color: AMBER,
        detail: HOST_EXECUTION_UNAVAILABLE_MESSAGE,
        canRetry: false,
      };
    }
    return {
      label: "Preview failed",
      color: RED,
      detail:
        project.runtimeError && userFacingErrorDetail(project.runtimeError)
          ? `Preview failed: ${userFacingErrorDetail(project.runtimeError)}`
          : "The preview failed to start. Your files are safe — open the project to try again.",
      canRetry: false,
    };
  }

  if (["provisioning", "preparing"].includes(ws) || rt === "starting") {
    if (isStale(project.updatedAt, nowMs)) {
      return {
        label: "Stalled",
        color: AMBER,
        detail:
          "Setup has been stuck for a while. Retry to pick it back up.",
        canRetry: true,
      };
    }
    return { label: "Preparing", color: AMBER, detail: null, canRetry: false };
  }

  if (ws === "ready" && (rt === "ready" || project.previewUrl)) {
    // A served preview URL is preview-started truth even when the
    // dev runtime never started (static previews serve from files).
    return { label: "Preview ready", color: GREEN, detail: null, canRetry: false };
  }

  if (ws === "ready") {
    // Specific state, not a vague "Ready" (Studio Finish Spec, Larry
    // 2026-11-14): the workspace files are saved; the preview runtime
    // has not started yet, and the label must not imply it has.
    return {
      label: "Saved",
      color: LIME,
      detail: "Workspace files are saved. The preview has not started yet.",
      canRetry: false,
    };
  }

  return { label: "Setup needed", color: GRAY, detail: null, canRetry: false };
}

/** Newest first by updatedAt; unparseable dates sink to the bottom. */
export function sortProjectsRecentFirst<
  T extends { updatedAt: string },
>(projects: T[]): T[] {
  return [...projects].sort((a, b) => {
    const ta = Date.parse(a.updatedAt);
    const tb = Date.parse(b.updatedAt);
    const va = Number.isNaN(ta) ? -Infinity : ta;
    const vb = Number.isNaN(tb) ? -Infinity : tb;
    return vb - va;
  });
}

export function readLastOpenedProject(): string | null {
  try {
    return window.localStorage.getItem(LAST_OPENED_PROJECT_KEY);
  } catch {
    return null;
  }
}

export function recordLastOpenedProject(id: string): void {
  try {
    window.localStorage.setItem(LAST_OPENED_PROJECT_KEY, id);
  } catch {
    // Private mode / blocked storage — the Resume affordance just won't stick.
  }
}
