"use client";

/**
 * BoardChatPanel — the LiTT Command Center as a movable board panel
 * (board-only rebuild, 2026-11-14, Larry's mockup).
 *
 * The panel owns the chat chrome only: Chat / Jobs tabs, a New Chat
 * button that lives inside this panel and nowhere else, and the
 * "Site ready!" result card with Preview / Review changes / Undo
 * actions and "Try next" suggestion rows. The transcript and composer
 * themselves are CommandStudio's real conversation pieces, passed in
 * unchanged — landing straight in the conversation, with no
 * create-type chips, no prompt-starter chips and no resume list (the
 * rejected elements do not carry over; the empty state keeps only its
 * honest status notice).
 *
 * Jobs tab (spec Amendments 1 + 3, Larry 2026-11-16): the Files tab is
 * GONE — Files keeps its own standalone board panel and its place
 * inside the Code box. The Jobs tab is the settlement home for the
 * run machinery that used to clutter the conversation: the plan
 * steps, the live task steps, the work log / execution details, the
 * approvals queue and the run's changes. Jobs is fed by REAL state
 * only (mapping §9.3): the execution store, the action-run
 * projection (ActionRunStatusPanel), StudioHealthPanel in approvals
 * mode, and RunChangesPanel. Where a feed has not been wired by the
 * parent yet (projectId / conversationId not passed), the section
 * shows an honest empty state instead of invented data. The Jobs body
 * itself is the shared ChatJobsView (../ChatJobsView) — the Regular
 * layout's LiTTPanel Jobs tab renders the same component, so the two
 * layouts can never drift apart.
 *
 * Single-home doctrine (mapping §9.4): Checks keeps ONE board home.
 * The Checks step inside Jobs is a SUMMARY of the check results the
 * current run recorded in the execution store, plus a summon of the
 * board Checks panel (onOpenChecks) — never a second mounted
 * StudioHealthPanel mode="checks" instance.
 *
 * Styling binds to the ThemeContext skin tokens; violet is the board
 * accent (mockup), green is reserved for status signals. No pink.
 */

import { useEffect, useMemo, useState, type ReactNode } from "react";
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
import ChatJobsView from "../ChatJobsView";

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
   * Project in scope, for the Jobs tab's real feeds (approvals queue
   * and run changes). Optional: until the parent wires it, those Jobs
   * sections render honest empty states rather than mounting panels
   * against a null project.
   */
  projectId?: string | null;
  /**
   * Conversation in scope, for the Jobs tab's live task steps
   * (ActionRunStatusPanel) and the run's approval gates. Optional —
   * same honest-empty rule as projectId.
   */
  conversationId?: string | null;
  /** Busy flag forwarded to RunChangesPanel; defaults to the execution store's isRunning. */
  jobsBusy?: boolean;
  /** Refresh key forwarded to RunChangesPanel / approvals (e.g. workspace revision). */
  jobsRefreshKey?: unknown;
  /**
   * Summon the ONE board Checks panel. The Jobs Checks section is a
   * summary + this summon only — it never mounts a second checks
   * instance (single-home doctrine, mapping §9.4).
   */
  onOpenChecks?: () => void;
  /**
   * Controlled Chat / Jobs tab (phone top-bar slimming, Larry
   * 2026-12-18): when provided, the tab is owned by the parent so
   * the phone hamburger drop-down can carry the switching
   * (Amendment 2 — the toggle row itself is gone). Omitted, the
   * panel keeps its own internal tab state, exactly as before.
   */
  tab?: "chat" | "jobs";
  /** Change notification paired with the controlled `tab` prop. */
  onTabChange?: (tab: "chat" | "jobs") => void;
  /**
   * Hide this panel's own top bar (Chat / Jobs tabs + New Chat).
   * On the phone the Chat / Jobs switching lives in the slim top
   * bar's hamburger drop-down and New Chat in the slim row itself
   * (Amendments 2 + 4), so the phone never stacks them as a second
   * full row. Desktop never sets it.
   */
  hideTopBar?: boolean;
}

export default function BoardChatPanel({
  projectName,
  entryState = false,
  transcript,
  composer,
  operatorBar,
  onOpenPreview,
  onUndo,
  onReviewChanges,
  projectId = null,
  conversationId = null,
  jobsBusy,
  jobsRefreshKey,
  onOpenChecks,
  tab: controlledTab,
  onTabChange,
  hideTopBar = false,
}: BoardChatPanelProps) {
  const { tokens } = useTheme();
  const [internalTab, setInternalTab] = useState<"chat" | "jobs">("chat");
  // Controlled when the parent passes `tab` (the phone slim row owns
  // the toggle there); internal state otherwise — same default, same
  // ask-litt behavior either way.
  const tab = controlledTab ?? internalTab;
  const setTab = (next: "chat" | "jobs") => {
    setInternalTab(next);
    onTabChange?.(next);
  };

  // ACC-01 F8b: an ask-litt request (the Deploy surface's deploy
  // request is the proven case) pre-fills this panel's composer — but
  // the composer only renders on the Chat tab. When a request arrives
  // while the user is on the Jobs tab, the pre-filled prompt was
  // invisible and the originating click read as a dead button. Any
  // ask-litt event lands the user on the Chat tab, where the request
  // actually is.
  useEffect(() => {
    const handler = () => setTab("chat");
    window.addEventListener("studio:ask-litt", handler);
    return () => window.removeEventListener("studio:ask-litt", handler);
  }, []);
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
  // work, checked off as it lands. The Chat tab reads it for the
  // welcome line, the live progress line and the result card; the full
  // list renders in the Jobs tab (ChatJobsView derives its own copy).
  const planSteps = events
    .filter((e) => !e.lowLevel && e.summary?.trim())
    .slice(-6);
  const runFinished = phase === "done" && !isRunning;
  const showResultCard = runFinished && (planSteps.length > 0 || checkpoint !== null);

  const tabButton = (active: boolean) =>
    active
      ? { backgroundColor: BOARD_ACCENT_VIOLET, color: "#FFFFFF" }
      : { color: tokens.textMuted };

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      data-testid="board-chat-panel"
      style={{ backgroundColor: tokens.surface, color: tokens.text }}
    >
      {/* Top bar of the fixed chat column (hybrid, 2026-12-17): the
          chat is no longer a draggable board panel, so this bar is
          plain chrome — no grab cursor, no drag handle. On the phone
          slim arrangement (hideTopBar) this whole row steps aside:
          the slim top bar's hamburger drop-down carries the Chat /
          Jobs switching and the slim row carries the one New Chat
          (Amendments 2 + 4), so the phone never stacks them twice. */}
      {!hideTopBar && (
      <div
        className="flex shrink-0 items-center gap-1 border-b px-2 py-1.5"
        style={{ borderColor: tokens.border }}
      >
        <div
          className="flex items-center gap-0.5 rounded-full border p-0.5"
          style={{ borderColor: tokens.border }}
          role="tablist"
          aria-label="Chat panel tabs"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === "chat"}
            data-testid="board-chat-tab-chat"
            className="rounded-full px-3 py-1 text-[11px] font-semibold"
            style={tabButton(tab === "chat")}
            onClick={() => setTab("chat")}
          >
            Chat
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "jobs"}
            data-testid="board-chat-tab-jobs"
            className="rounded-full px-3 py-1 text-[11px] font-semibold"
            style={tabButton(tab === "jobs")}
            onClick={() => setTab("jobs")}
          >
            Jobs
          </button>
        </div>
        <div className="flex-1" />
        {/* New Chat button REMOVED (Larry, 2026-12-18, Option A):
            New Chat now lives in the fixed utility bar above the
            composer (purple chat-plus, after Terminal) and in its
            three-dot menu — one home, not a button above the
            conversation as well. The phone slim row keeps its own
            New Chat (a different surface, PR #1322). */}
      </div>
      )}

      {tab === "jobs" ? (
        <ChatJobsView
          projectId={projectId}
          conversationId={conversationId}
          jobsBusy={jobsBusy}
          jobsRefreshKey={jobsRefreshKey}
          siteTitle={projectName}
          onOpenChecks={onOpenChecks}
        />
      ) : (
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
              list in the Jobs tab carries the completed steps. */}
          {isRunning && (
            <div
              data-testid="board-chat-progress"
              role="status"
              className="mx-2 mb-2 flex shrink-0 items-center gap-2 rounded-xl border px-3 py-2"
              style={{ borderColor: tokens.border, backgroundColor: tokens.surfaceElevated }}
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
              style={{ borderColor: tokens.border, backgroundColor: tokens.surfaceElevated }}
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
                    {projectName ? `${projectName} — Site ready!` : "Site ready!"}
                  </p>
                  <p className="truncate text-[11px]" style={{ color: tokens.textMuted }}>
                    {checkpoint?.label ?? "The latest run finished successfully."}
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
                  Preview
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
      )}
    </div>
  );
}
