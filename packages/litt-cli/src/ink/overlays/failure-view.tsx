/**
 * FailureView — the "v View" overlay.
 *
 * When a run fails, is cancelled, or times out, the status bar shows
 * `× Failed  v View`. Pressing `v` opens this panel so the operator can
 * see the actual task, reason, last successful step, and a recommended
 * next action.
 *
 * The report is built from the persisted TerminalFailure record first —
 * chat-lane and tool-lane failures never create a MissionState, so the
 * overlay cannot depend on one existing. A terminal MissionState is used
 * only when it belongs to THIS failure (endedAt >= failure.failedAt);
 * a stale mission from an earlier turn is never shown as the cause.
 */

import React, { useCallback, useMemo } from "react";
import { Box, Text, useStdout } from "ink";
import { useOverlayKeyboard } from "../overlay-manager.js";
import { isEnter, isEscape } from "../keyboard-utils.js";
import { COLORS } from "../colors.js";
import { wrapText } from "../text-wrap.js";
import { formatFailureReport, buildFailureReport, type FailureReport } from "../../lib/failure-report.js";
import type { MissionState, ActivityEntry, ChatMessage, TerminalFailure } from "../cockpit-store.js";

export interface FailureViewProps {
  /** Persisted terminal-failure record (cockpit-store lastFailure). */
  failure: TerminalFailure | null;
  mission: MissionState | null;
  lastMission: MissionState | null;
  /** Chat transcript — supplies the task for non-mission failures. */
  messages: ChatMessage[];
  activityLog: ActivityEntry[];
  onClose: () => void;
}

const TERMINAL_FAILURES = new Set(["FAILED", "CANCELLED", "TIMEOUT"]);

function isTerminalMission(m: MissionState | null): m is MissionState {
  return !!m && TERMINAL_FAILURES.has(m.state);
}

/**
 * Pick the mission that produced THIS failure. A terminal mission only
 * qualifies when it ended at/after the failure record was written —
 * otherwise it is a stale artifact from an earlier turn (chat failures
 * leave lastCompletedMission pointing at an old mission).
 */
function missionForFailureView(
  mission: MissionState | null,
  lastMission: MissionState | null,
  failure: TerminalFailure | null,
): MissionState | null {
  const fresh = (m: MissionState | null): m is MissionState =>
    isTerminalMission(m)
    && (failure === null || (m.endedAt ?? 0) >= failure.failedAt - 1000);
  if (fresh(mission)) return mission;
  if (fresh(lastMission)) return lastMission;
  return null;
}

function deriveFailureReason(
  source: { failureReason?: string | null; state: string },
  log: ActivityEntry[],
  noun: "Mission" | "Run" = "Run",
): string {
  // Prefer the explicit reason persisted on the mission state.
  if (source.failureReason) {
    return source.failureReason;
  }

  // Fall back to the most recent failure-looking activity entry.
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    if (e.type === "mission.failed") {
      const prefix = "Mission FAILED: ";
      return e.text.startsWith(prefix) ? e.text.slice(prefix.length) : e.text;
    }
    if (e.type === "run.failed" || e.type === "tool.failed" || e.tag === "FAIL" || e.type === "error") {
      return e.fullText || e.text;
    }
    if (e.type === "agent.stopped" || (e.type === "agent.complete" && /failed|error/i.test(e.text))) {
      return e.fullText || e.text;
    }
  }

  return source.state === "CANCELLED" ? `${noun} cancelled` : `${noun} failed`;
}

function deriveLastSuccessfulStep(log: ActivityEntry[], failureIndex: number): string | null {
  // Search the activity log before the failure for the most recent success.
  for (let i = failureIndex - 1; i >= 0; i--) {
    const e = log[i];
    if (e.type === "mission.step_passed") return e.text;
    if (e.type === "tool.completed" || e.type === "run.completed" || e.tag === "PASS" || e.type === "verification.passed") {
      const text = e.fullText || e.text;
      // Strip trailing " · 58ms" / ": passed" noise for display.
      return text.replace(/\s*·\s*\d+ms$/, "").replace(/:\s*passed\.?$/, "");
    }
  }
  return null;
}

function findFailureEntry(log: ActivityEntry[]): { entry: ActivityEntry | null; index: number } {
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    if (
      e.type === "mission.failed"
      || e.type === "run.failed"
      || e.type === "tool.failed"
      || e.type === "tool.timeout"
      || e.type === "tool.cancelled"
      || e.tag === "FAIL"
      || e.tag === "CANCEL"
      || e.tag === "WATCHDOG"
      || e.type === "error"
    ) {
      return { entry: e, index: i };
    }
  }
  return { entry: null, index: -1 };
}

function deriveFailedStep(failureEntry: ActivityEntry | null, terminalMission: MissionState | null): string | null {
  if (failureEntry?.type === "mission.step_failed") return failureEntry.text;
  if (failureEntry?.type === "tool.failed") {
    // Event text is formatted as "<tool label> — <error>".
    const [label] = failureEntry.text.split(" — ");
    if (label) return label.trim();
  }
  if (failureEntry?.type === "tool.timeout" || failureEntry?.type === "tool.cancelled") {
    // Event text is formatted as "<tool label> · <detail>".
    const [label] = failureEntry.text.split(" · ");
    if (label) return label.trim();
  }
  // Fall back to the last command the mission executed, if any.
  const lastCommand = terminalMission?.commandsExecuted?.[terminalMission.commandsExecuted.length - 1];
  if (lastCommand) return lastCommand;
  return null;
}

function deriveCommandExcerpt(_failureEntry: ActivityEntry | null, terminalMission: MissionState | null): string | null {
  return terminalMission?.commandsExecuted?.[terminalMission.commandsExecuted.length - 1] ?? null;
}

function deriveOutputExcerpt(failureEntry: ActivityEntry | null, reason: string): string | null {
  const candidate = failureEntry?.fullText ?? failureEntry?.text;
  if (candidate && candidate !== reason) {
    // Bounded but useful: a real compiler error needs more than 400 chars.
    // The full (bounded) excerpt still lives in the activity entry.
    return candidate.length > 2000 ? `${candidate.slice(0, 1997)}…` : candidate;
  }
  return null;
}

function lastUserTask(messages: ChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user" && m.content.trim()) return m.content.trim();
  }
  return null;
}

export function buildFailureViewReport(
  terminalMission: MissionState,
  log: ActivityEntry[],
): FailureReport {
  const task = terminalMission.text || "Mission";
  const scoped = scopeLogToFailure(log, terminalMission.runId);
  const reason = deriveFailureReason(terminalMission, scoped, "Mission");
  const { entry: failureEntry, index: failureEntryIndex } = findFailureEntry(scoped);

  const lastSuccessfulStep = failureEntryIndex >= 0
    ? deriveLastSuccessfulStep(scoped, failureEntryIndex)
    : deriveLastSuccessfulStep(scoped, scoped.length);

  const failedStep = deriveFailedStep(failureEntry, terminalMission);
  const commandExcerpt = deriveCommandExcerpt(failureEntry, terminalMission);
  const outputExcerpt = deriveOutputExcerpt(failureEntry, reason);

  return buildFailureReport(
    task,
    reason,
    lastSuccessfulStep,
    terminalMission.runId,
    failedStep,
    commandExcerpt,
    outputExcerpt,
  );
}

/**
 * Restrict a diagnostic log to the run that produced the failure record.
 * Entries without a run id are kept (controller-level notes from the same
 * turn); entries from a DIFFERENT run are dropped — the successful request
 * that followed a cancellation must never show up as its cause or as its
 * "last successful step" (Android U3 defect).
 */
export function scopeLogToFailure(
  log: ActivityEntry[],
  runId: string | null | undefined,
): ActivityEntry[] {
  if (!runId) return log;
  return log.filter((e) => e.runId == null || e.runId === "" || e.runId === runId);
}

/** Report for failures with no mission object (chat/provider/tool lanes). */
export function buildGenericFailureReport(
  failure: TerminalFailure,
  log: ActivityEntry[],
  task: string | null,
): FailureReport {
  const scoped = scopeLogToFailure(log, failure.runId);
  const reason = deriveFailureReason({ state: failure.state }, scoped);
  const { entry: failureEntry, index: failureEntryIndex } = findFailureEntry(scoped);
  // The failure record carries the request it belongs to; the caller's
  // `task` is only a fallback (newest user message) when absent.

  const lastSuccessfulStep = failureEntryIndex >= 0
    ? deriveLastSuccessfulStep(scoped, failureEntryIndex)
    : deriveLastSuccessfulStep(scoped, scoped.length);

  const failedStep = deriveFailedStep(failureEntry, null);
  const outputExcerpt = deriveOutputExcerpt(failureEntry, reason);

  return buildFailureReport(
    failure.task ?? task ?? "LiTT request",
    reason,
    lastSuccessfulStep,
    null,
    failedStep,
    null,
    outputExcerpt,
  );
}

export function FailureView({ failure, mission, lastMission, messages, activityLog, onClose }: FailureViewProps): React.ReactElement {
  const { stdout } = useStdout();
  const width = stdout?.columns ?? 80;
  const terminalMission = useMemo(
    () => missionForFailureView(mission, lastMission, failure),
    [mission, lastMission, failure],
  );
  const reportText = useMemo(() => {
    if (terminalMission) {
      return formatFailureReport(buildFailureViewReport(terminalMission, activityLog));
    }
    if (failure) {
      // failure.task names the request that failed; the newest transcript
      // message is only a fallback for legacy records without one.
      return formatFailureReport(buildGenericFailureReport(failure, activityLog, lastUserTask(messages)));
    }
    return "No failure details available.";
  }, [terminalMission, failure, activityLog, messages]);

  useOverlayKeyboard("failure-view", useCallback((input, key) => {
    if (isEnter(key, input) || isEscape(key, input) || input === "v" || input === "V" || input === "q") {
      onClose();
    }
  }, [onClose]));

  // Word-wrap every report line to the terminal width — the previous
  // slice-to-width clipping destroyed long error messages mid-word.
  const innerWidth = Math.max(20, width - 8);
  const lines = useMemo(() => {
    const out: { text: string; heading: boolean }[] = [];
    for (const raw of reportText.split("\n")) {
      const heading = raw === "FAILED" || raw.endsWith(":") || raw.startsWith("Run ID:");
      for (const wrapped of wrapText(raw, innerWidth)) {
        out.push({ text: wrapped, heading });
      }
    }
    return out;
  }, [reportText, innerWidth]);

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={COLORS.error} paddingX={2} paddingY={1}>
      <Text bold color={COLORS.error}>Failure details</Text>
      <Box marginTop={1} flexDirection="column">
        {lines.map((line, i) => (
          <Text key={i} color={line.heading ? COLORS.textBright : COLORS.text} bold={line.heading}>
            {line.text || " "}
          </Text>
        ))}
      </Box>
      <Box marginTop={1}>
        <Text dimColor>Esc / Enter / v close</Text>
      </Box>
    </Box>
  );
}
