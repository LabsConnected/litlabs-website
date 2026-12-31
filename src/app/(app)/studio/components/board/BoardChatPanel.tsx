"use client";

/**
 * BoardChatPanel — the LiTT Command Center as the hybrid shell's
 * fixed chat column (board-only rebuild, 2026-11-14, Larry's mockup;
 * hybrid column since 2026-12-17).
 *
 * The panel owns the chat chrome only: the first-action line, the
 * live progress line, and the "Site ready!" result card with Preview
 * / Review changes / Undo actions and "Try next" suggestion rows.
 * The transcript and composer themselves are CommandStudio's real
 * conversation pieces, passed in unchanged — landing straight in
 * the conversation, with no create-type chips, no prompt-starter
 * chips and no resume list (the rejected elements do not carry
 * over; the empty state keeps only its honest status notice).
 *
 * NO Chat / Jobs tab row (Larry, 2026-12-18 23:54): the row that
 * used to head this panel is gone at every width. It duplicated
 * navigation — Chat is the surface the user is already on, and
 * Jobs is its own Board window (#1325, BoardPanelBindings' "jobs"
 * binding), which renders the same shared ChatJobsView (plan steps,
 * live task steps, work log, approvals queue, run changes) with the
 * same project / conversation feeds. The panel is the conversation,
 * full stop; nothing here switches views anymore.
 *
 * Single-home doctrine (mapping §9.4): Checks keeps ONE board home.
 * The Checks step inside the Board Jobs window is a SUMMARY of the
 * check results the current run recorded in the execution store,
 * plus a summon of the board Checks panel — never a second mounted
 * StudioHealthPanel mode="checks" instance.
 *
 * Styling binds to the ThemeContext skin tokens; violet is the board
 * accent (mockup), green is reserved for status signals. No pink.
 */

import { useMemo, type ReactNode } from "react";
import {
  CheckCircle2,
  Eye,
  GitCompareArrows,
  LoaderCircle,
  Undo2,
} from "lucide-react";
import { useTheme } from "@/context/ThemeContext";
import { useExecutionStore } from "../../stores/useExecutionStore";
import { phaseHeadline } from "../StudioTranscript";
import { BOARD_ACCENT_VIOLET } from "./board-types";
import { LITT_WELCOME_LINE } from "../LiTEmptyState";

const TRY_NEXT_SUGGESTIONS = [
  "Refine the hero copy",
  "Add a pricing section",
  "Adjust the visual style",
] as const;

export interface BoardChatPanelProps {
  projectName: string | null;
  /**
   * Phone entry state (Larry, 2026-12-18 18:03): clean entry on the
   * narrow stack. The panel keeps the ordinary full-height layout —
   * an earlier same-day hug/bottom-anchor geometry packed the card
   * and composer into a bottom-anchored group and left a dead black
   * stretch above the card; Larry's proof retired it. The one
   * behavior this flag still carries: the panel's first-action line
   * is not rendered in the entry state, because the entry card
   * carries its own first line and showing both was a duplicate
   * intro (Larry, 2026-12-18 phone walk). CommandStudio computes
   * the gate (cleanEntry && boardNarrow).
   */
  entryState?: boolean;
  /** The real conversation transcript (CommandStudio's littTranscript). */
  transcript: ReactNode;
  /** The real composer (CommandStudio's littComposer). */
  composer: ReactNode;
  /** The run-state strip (StudioOperatorBar), when a run context exists. */
  operatorBar?: ReactNode;
  /**
   * Still accepted for parent compatibility (CommandStudio passes
   * it), but the panel no longer renders a New Chat button: New Chat
   * lives in the utility bar above the composer now (Larry,
   * 2026-12-18, Option A).
   */
  onNewChat?: () => void;
  onOpenPreview: () => void;
  /**
   * Still accepted for parent compatibility (CommandStudio passes it),
   * but NO Files UI is rendered from it anymore: the Files tab and its
   * pointer content were removed by spec Amendment 1/3 (2026-11-16),
   * and the result card's "View Files" button went with them. Files
   * lives in the board Files panel and inside the Code box.
   */
  onOpenFiles?: () => void;
  /** Real rollback of the last run (restore_checkpoint), when available. */
  onUndo?: () => void;
  /** Open the Changes view for the last run (what changed, with diffs). */
  onReviewChanges?: () => void;
  /**
   * Conversation in scope. Kept after the tab-row retirement for one
   * job: scoping this panel's run state (phase / events) to the
   * visible conversation's bound task, so a run that finished in
   * another conversation never surfaces its "Site ready!" card here
   * (Larry, 2026-12-19). Optional — parent-compat mounts without it
   * keep the store's global view.
   */
  conversationId?: string | null;
  /**
   * Retired with the tab row (Larry, 2026-12-18 23:54): the Jobs
   * feeds (projectId / jobsBusy / jobsRefreshKey), the Jobs Checks
   * summon (onOpenChecks) and the tab control props
   * (tab / onTabChange / hideTopBar) are gone from this panel — the
   * Board Jobs window takes the same feeds through
   * BoardPanelBindings. Nothing renders a Jobs body here anymore.
   */
}

export default function BoardChatPanel({
  projectName,
  entryState = false,
  transcript,
  composer,
  operatorBar,
  conversationId = null,
  onOpenPreview,
  onUndo,
  onReviewChanges,
}: BoardChatPanelProps) {
  const { tokens } = useTheme();
  // ACC-01 F8b note: an ask-litt request (the Deploy surface's deploy
  // request is the proven case) pre-fills this panel's composer. The
  // listener that used to force the Chat tab on such an event is
  // retired with the tab row — the composer is always in view now,
  // so a pre-filled prompt can never land on a hidden tab again.
  // Run state is scoped to THIS conversation's task (Larry, 2026-12-19
  // — stray "Site ready!" card): the panel used to read the store's
  // GLOBAL phase / events / checkpoint, so a run that finished in
  // another conversation or project left the global phase sitting at
  // "done", and this panel surfaced that run's result card here,
  // detached from any visible run. The store already records per-task
  // phases and tags events with their taskId — the visible
  // conversation's task is the only run this panel may report. A
  // conversation with no bound task has no run to report; only
  // parent-compat mounts without a conversationId keep the global
  // view.
  const scopedToConversation = conversationId != null;
  const conversationTaskId = useExecutionStore((s) =>
    conversationId ? s.taskConversationIndex[conversationId] : undefined,
  );
  const globalPhase = useExecutionStore((s) => s.phase);
  const taskPhases = useExecutionStore((s) => s.taskPhases);
  const globalIsRunning = useExecutionStore((s) => s.isRunning);
  const allEvents = useExecutionStore((s) => s.events);
  const checkpoint = useExecutionStore((s) => s.checkpoint);
  // Scoped view: only the bound task's phase and events. A conversation
  // with no bound task has no run to report — never the global one.
  // Unscoped (no conversationId, parent-compat mounts): the global
  // view, exactly as before.
  const phase = scopedToConversation
    ? conversationTaskId
      ? (taskPhases[conversationTaskId] ?? "idle")
      : "idle"
    : globalPhase;
  const events = useMemo(
    () =>
      scopedToConversation
        ? conversationTaskId
          ? allEvents.filter((e) => e.taskId === conversationTaskId)
          : []
        : allEvents,
    [allEvents, conversationTaskId, scopedToConversation],
  );
  const isRunning = scopedToConversation
    ? phase !== "idle" && phase !== "done" && phase !== "failed" && phase !== "cancelled"
    : globalIsRunning;

  // The plan as a green-check list: the run's own recorded steps (the
  // same execution events the transcript's live progress reads) — real
  // work, checked off as it lands. The panel reads it for the
  // welcome line, the live progress line and the result card; the full
  // list renders in the Board Jobs window (ChatJobsView derives its
  // own copy there).
  const planSteps = events
    .filter((e) => !e.lowLevel && e.summary?.trim())
    .slice(-6);
  // Runs 15/16: never "Site ready!" over failed checks, and a failed
  // run's verdict card persists (events rehydrate from the server, so
  // the card survives reload instead of vanishing with client state).
  const failedChecks = events
    .filter(
      (e) =>
        (e.type === "build_result" && e.success === false) ||
        /check failed|quality gate failed|thin image coverage|: failed\b/i.test(e.summary ?? ""),
    )
    .map((e) => e.summary ?? "Check failed");
  const runFinished = (phase === "done" || phase === "failed") && !isRunning;
  // Build evidence gate (phone test 2026-12-30): a casual chat turn
  // ("just chatting, don't build") surfaced a "Site ready" card —
  // the rehydrated terminal phase plus the GLOBAL checkpoint (not
  // scoped to this conversation) was enough. The card is a BUILD
  // verdict: it shows only when this conversation's scoped events
  // carry build evidence — a build_result check, a checkpoint
  // event, or a file-mutation tool result. Plain chat steps and a
  // stale global checkpoint never qualify.
  const MUTATION_TOOL_IDS = new Set([
    "files.create", "create_file", "files.delete", "delete_file",
    "files.rename", "rename_file", "edit_file", "files.write",
    "write_file", "workspace.write",
  ]);
  const hasBuildEvidence = events.some(
    (e) =>
      e.type === "build_result" ||
      e.type === "checkpoint" ||
      (e.type === "tool_result" && e.toolId != null && MUTATION_TOOL_IDS.has(e.toolId)),
  );
  const showResultCard = runFinished && hasBuildEvidence;
  const resultOk = phase === "done" && failedChecks.length === 0;

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      data-testid="board-chat-panel"
      style={{ backgroundColor: tokens.surface, color: tokens.text }}
    >
      {/* No top bar (Larry, 2026-12-18 23:54): the Chat / Jobs tab
          row that headed this panel is removed at every width —
          duplicate navigation that took a row of room over the
          conversation. Chat is this surface; Jobs is its own Board
          window. The conversation starts immediately. */}
      <>
          {/* First action, obvious (Studio Finish Spec): before the
              first run, one plain line over the composer says what to
              do. It disappears the moment a run exists. The wording is
              the single LITT_WELCOME_LINE constant in LiTEmptyState —
              Larry's final pick changes it in exactly one place.
              Suppressed in the phone entry state: the entry card
              directly under it opens with its own first line saying
              the same thing, and two intros stacked read as clutter
              (Larry, 2026-12-18 phone walk). */}
          {planSteps.length === 0 && !isRunning && !entryState && (
            <p
              data-testid="board-chat-first-action"
              className="shrink-0 px-3 pb-1 pt-2 text-[11px] font-medium"
              style={{ color: tokens.textMuted }}
            >
              {LITT_WELCOME_LINE}
            </p>
          )}

          <div className="flex min-h-0 flex-1 flex-col">
            {transcript}
          </div>

          {/* Useful progress during generation (Finish Spec): the
              current step, named, while the run is live — the plan
              list in the Board Jobs window carries the completed steps. */}
          {isRunning && (
            <div
              data-testid="board-chat-progress"
              role="status"
              className="mx-2 mb-2 flex shrink-0 items-center gap-2 rounded-xl border px-3 py-2"
              style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-elevated)" }}
            >
              <LoaderCircle
                size={14}
                className="shrink-0 animate-spin motion-reduce:animate-none"
                style={{ color: BOARD_ACCENT_VIOLET }}
                aria-hidden
              />
              <p className="min-w-0 flex-1 truncate text-[11px] font-semibold">
                {phaseHeadline(phase)} — {planSteps.length > 0 ? planSteps[planSteps.length - 1].summary : "LiTT is working on your request"}
              </p>
            </div>
          )}

          {showResultCard && (
            <div
              className="mx-2 mb-2 shrink-0 rounded-xl border p-3"
              style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-elevated)" }}
              data-testid="board-chat-result-card"
            >
              <div className="flex items-center gap-2">
                <CheckCircle2
                  size={18}
                  style={{ color: "var(--litt-primary, #2FBF5A)" }}
                  aria-hidden
                />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-bold">
                    {resultOk
                      ? projectName ? `${projectName} — Site ready!` : "Site ready!"
                      : projectName ? `${projectName} — built, checks need attention` : "Built — checks need attention"}
                  </p>
                  <p className="truncate text-[11px]" style={{ color: tokens.textMuted }}>
                    {resultOk
                      ? checkpoint?.label ?? "The latest run finished successfully."
                      : failedChecks[failedChecks.length - 1] ?? "The latest run did not pass its quality checks."}
                  </p>
                </div>
              </div>
              <div className="mt-2.5 flex items-center gap-1.5">
                <button
                  type="button"
                  data-testid="board-chat-result-preview"
                  className="flex items-center gap-1 rounded-full px-3 py-1.5 text-[11px] font-semibold text-white"
                  style={{ backgroundColor: BOARD_ACCENT_VIOLET }}
                  onClick={onOpenPreview}
                >
                  <Eye size={12} aria-hidden />
                  Open Preview
                </button>
                {onReviewChanges && (
                  <button
                    type="button"
                    data-testid="board-chat-result-review"
                    className="flex items-center gap-1 rounded-full border px-3 py-1.5 text-[11px] font-semibold"
                    style={{ borderColor: tokens.border, color: tokens.text }}
                    onClick={onReviewChanges}
                  >
                    <GitCompareArrows size={12} aria-hidden />
                    Review changes
                  </button>
                )}
                {onUndo && (
                  <button
                    type="button"
                    data-testid="board-chat-result-undo"
                    className="flex items-center gap-1 rounded-full border px-3 py-1.5 text-[11px] font-semibold"
                    style={{ borderColor: tokens.border, color: tokens.text }}
                    onClick={onUndo}
                  >
                    <Undo2 size={12} aria-hidden />
                    Undo
                  </button>
                )}
              </div>
              <div className="mt-2.5">
                <p
                  className="mb-1 text-[10px] font-bold uppercase tracking-wider"
                  style={{ color: tokens.textMuted }}
                >
                  Try next
                </p>
                <div className="flex flex-col">
                  {TRY_NEXT_SUGGESTIONS.map((suggestion) => (
                    <button
                      key={suggestion}
                      type="button"
                      data-testid={`board-chat-try-next-${suggestion}`}
                      className="rounded-md px-1.5 py-1 text-left text-[11px] hover:bg-black/5"
                      style={{ color: tokens.text }}
                      onClick={() =>
                        window.dispatchEvent(
                          new CustomEvent("studio:ask-litt", { detail: { prompt: suggestion } }),
                        )
                      }
                    >
                      {suggestion}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {operatorBar}
          {composer}
      </>
    </div>
  );
}
