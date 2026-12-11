/**
 * StatusBar — the LiTT shell's bottom bar: one runtime line, plus the
 * persistent context strip beneath it.
 *
 * ```
 *                                             / commands  ? help   Tab · mode
 *   Plan · read-only                          ◆ Running · 0:12
 *
 *   litt-coder:8k · Ollama · LOCAL · litlabs-website/main · Read package.json verbatim · ≈ 41 tok/s · 0:12
 * ```
 *
 * Row 1 — permission + the ONE authoritative runtime state
 * (runtime-state.ts). Left: permission context only when it differs from
 * the default (Act is the default and is never printed); approvals and
 * plan mode appear while they are true. Right: live/terminal runtime
 * state, or the quiet shortcuts when idle. Approval wait is gold and is
 * excluded from the working clock.
 *
 * Row 2 — the persistent context strip (status-context.ts): what is
 * serving, where it runs, where you are, and how the turn is going.
 * Every value comes from real runtime data — the model/provider that
 * actually served, the lane that actually answered the probe, real
 * streamed characters over the real streaming window. Missing data drops
 * the segment; nothing is fabricated. It repaints on this bar's own
 * clock (1 Hz while a run is live), never per token.
 *
 * On narrow terminals the strip keeps model · provider · locus, and row
 * 1's left slot repeats model · locus when the strip cannot be painted
 * (short viewport / soft keyboard open) so a phone always shows them.
 */

import React from "react";
import { clockIntervalMs } from "./motion.js";
import { Box, Text, useStdout } from "ink";
import { COLORS } from "./colors.js";
import type { HoloState, MissionState } from "./cockpit-store.js";
import {
  deriveRuntimeState, isBusyState, isTerminalState, isFailureState, runtimeGlyph, runtimeLabel,
  formatDuration, approvalWaitSeconds, busySecondsExcludingApproval,
  type RuntimeState,
} from "./runtime-state.js";
import { shortModelName } from "./text-wrap.js";
import {
  formatStatusContext, formatGenerationSpeed, formatContextUsage,
  type ExecutionLocus, type StatusRole, type StreamMetrics,
} from "./status-context.js";

export interface StatusBarProps {
  project: string;
  branch: string;
  localRuntime: string;
  /** Remote transport state — retained for call-site compatibility. */
  remoteRuntime?: string;
  holoState: HoloState;
  brain: string;
  activeModel: string | null;
  /** The provider that ACTUALLY served the most recent request. */
  activeProvider: string | null;
  mode: "plan" | "act";
  isProcessing: boolean;
  busySince: number | null;
  /** Epoch ms when the current approval window opened (null = none). */
  approvalSince: number | null;
  /** Total ms already spent waiting on RESOLVED approvals this run. */
  approvalAccumMs: number;
  /** Total approvals pending (1 = just this one). */
  approvalCount: number;
  missionState: MissionState | null;
  /** Persisted terminal-failure runtime state — keeps the `v View` hint
   *  visible after holoState decays to IDLE (chat/tool failures included). */
  failureState?: RuntimeState | null;
  gitModified: number;
  gitUntracked: number;

  // ── Persistent context strip (all optional; absent = not painted) ──
  /** Human provider label ("Ollama", "OpenAI") of the served provider. */
  providerLabel?: string | null;
  /** Where the model executes. */
  locus?: ExecutionLocus;
  /** Conversation label — the opening user turn. */
  session?: string;
  /** Transcript characters, for the context estimate. */
  contextChars?: number;
  /** Known context window of the active model, or null when unknown. */
  contextWindow?: number | null;
  /** Live stream accounting (sampled on this bar's clock). */
  stream?: StreamMetrics | null;
  /** Paint the context strip (false on short viewports). */
  showContextRow?: boolean;
}

const ROLE_COLOR: Record<StatusRole, string> = {
  text: COLORS.text,
  muted: COLORS.secondary,
  dim: COLORS.secondaryDim,
  brand: COLORS.brandBright,
  lime: COLORS.lime,
  remote: COLORS.remote,
  warn: COLORS.warning,
};

export function StatusBar({
  holoState, mode, isProcessing, busySince,
  approvalSince = null, approvalAccumMs = 0, approvalCount = 0, missionState, failureState = null,
  project = "", branch = "", brain = "", activeModel = null, activeProvider = null,
  providerLabel = null, locus = "LOCAL", session = "", contextChars = 0,
  contextWindow = null, stream = null, showContextRow = false,
}: StatusBarProps): React.ReactElement {
  const { stdout } = useStdout();
  const width = stdout?.columns ?? 80;

  // ── ONE authoritative runtime state — never a self-derived status ──
  const hasApproval = approvalSince !== null || holoState === "APPROVAL";
  const runtime: RuntimeState = deriveRuntimeState({
    holoState,
    isProcessing,
    missionState,
    hasApproval,
  });
  // The persisted failure record keeps `v View` reachable after the
  // terminal holo state decays to IDLE — but a live runtime state always
  // wins, so a new run never shows a stale failure hint.
  const failureRuntime: RuntimeState | null = isFailureState(runtime)
    ? runtime
    : failureState != null && isFailureState(failureState) ? failureState : null;

  // The clock ticks only while work is LIVE. A terminal state does not
  // change with time, so ticking there repainted the whole bar once a
  // second forever — pure idle CPU.
  const ticking = isBusyState(runtime);
  const [, setTick] = React.useState(0);
  React.useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => {
      setTick((t) => t + 1);
    }, clockIntervalMs(1000));
    return () => clearInterval(timer);
  }, [ticking]);

  // ── Clock math — approval wait is NOT work time ──
  const now = Date.now();
  const activeSeconds = busySecondsExcludingApproval(
    busySince ?? missionState?.startedAt ?? null,
    approvalSince,
    approvalAccumMs,
    now,
  );
  const waitSeconds = approvalWaitSeconds(approvalSince, now);

  // Right side: runtime truth while live/terminal, hints when idle.
  let right: React.ReactElement;
  if (runtime === "waiting_for_approval") {
    const countSuffix = approvalCount > 1 ? ` · ${approvalCount} pending` : "";
    right = (
      <Text color={COLORS.gold} bold>
        {`${runtimeGlyph(runtime)} ${runtimeLabel(runtime)} · waiting ${formatDuration(waitSeconds)}${countSuffix}`}
      </Text>
    );
  } else if (runtime === "planning" || runtime === "running" || runtime === "verifying") {
    right = (
      <Text color={COLORS.brand}>
        {`${runtimeGlyph(runtime)} ${runtimeLabel(runtime)} · ${formatDuration(activeSeconds)}`}
      </Text>
    );
  } else if (runtime === "completed") {
    right = (
      <Text color={COLORS.success}>{`${runtimeGlyph(runtime)} ${runtimeLabel(runtime)}`}</Text>
    );
  } else if (runtime === "failed" || runtime === "cancelled" || runtime === "timeout") {
    const tests = missionState?.testResults && missionState.testResults.failed > 0
      ? ` · ${missionState.testResults.failed} test${missionState.testResults.failed !== 1 ? "s" : ""} failing`
      : "";
    right = (
      <Text>
        <Text color={COLORS.error}>{`${runtimeGlyph(runtime)} ${runtimeLabel(runtime)}${tests}`}</Text>
        <Text color={COLORS.secondary}>  v View</Text>
      </Text>
    );
  } else if (failureRuntime !== null) {
    // Persisted failure after the terminal holo state decayed to IDLE.
    right = (
      <Text>
        <Text color={COLORS.error}>{`${runtimeGlyph(failureRuntime)} ${runtimeLabel(failureRuntime)}`}</Text>
        <Text color={COLORS.secondary}>  v View</Text>
      </Text>
    );
  } else if (width >= 72) {
    right = (
      <Text color={COLORS.secondary}>{"/ commands  ? help  Tab · mode"}</Text>
    );
  } else {
    right = (
      <Text color={COLORS.secondary}>{width >= 60 ? "/ commands  ? help" : "? help"}</Text>
    );
  }

  // Left: permission context ONLY when it differs from the default policy.
  // Act mode (execute, ask before changes) is the default, so a permanent
  // "Act" label added no information and dominated every frame — the
  // reported defect. Plan mode grants less, and a pending approval is a
  // live restriction, so both are shown while they are true.
  //
  // Otherwise, on a narrow terminal whose strip may be dropped (soft
  // keyboard / short viewport), the identity of what is serving takes the
  // slot — a phone must always be able to see model + execution location.
  const permissionLabel =
    mode === "plan"
      ? "Plan · read-only"
      : hasApproval
        ? "Approve · ask before changes"
        : null;
  // Only a fallback for the case where the consolidated strip is NOT
  // painted. When it is (phones included, since 2026-12-12), repeating
  // model · locus here printed the same facts twice on one screen.
  const narrowIdentity = permissionLabel === null && !showContextRow && width < 60
    ? `${shortModelName(activeModel ?? brain) || "model pending"} · ${locus}`
    : null;

  // ── The persistent context strip ──
  const context = showContextRow
    ? formatStatusContext({
      model: shortModelName(activeModel ?? brain) || null,
      provider: providerLabel ?? null,
      locus,
      project,
      branch,
      session,
      context: formatContextUsage(contextChars, contextWindow),
      // Speed and elapsed are inference facts: shown while the turn is
      // live, dropped the moment it settles.
      speed: ticking ? formatGenerationSpeed(stream, now) : null,
      elapsed: ticking ? formatDuration(activeSeconds) : null,
      width,
    })
    : [];

  return (
    <Box flexDirection="column">
      <Box justifyContent="space-between">
        {permissionLabel ? (
          <Text color={COLORS.secondary}>{permissionLabel}</Text>
        ) : narrowIdentity ? (
          <Text color={COLORS.secondary}>{narrowIdentity}</Text>
        ) : (
          <Text> </Text>
        )}
        {right}
      </Box>
      {context.length > 0 && (
        <Box>
          <Text wrap="truncate">
            {context.map((seg, i) => (
              <Text key={i} color={ROLE_COLOR[seg.role]}>{seg.text}</Text>
            ))}
          </Text>
        </Box>
      )}
    </Box>
  );
}

// Re-export for consumers that need the friendly label logic.
export { shortModelName } from "./text-wrap.js";
