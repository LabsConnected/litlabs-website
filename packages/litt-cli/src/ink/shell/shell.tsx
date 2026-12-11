/**
 * LiTTShell — the minimal shell composition root.
 *
 *   ◈ LiTT                                        Ollama · local  ← identity bar (Header)
 *   project / branch
 *   ─────────────────────────────────────────────────────────────
 *   (Welcome | transcript viewport + inline tool events)         ← fixed region
 *   ─────────────────────────────────────────────────────────────
 *   › Ask LiTT anything…▌                                        ← composer
 *   Act · ask before changes                / commands  ? help   ← status line
 *
 * The content region has a FIXED height (viewport − chrome): the
 * welcome and the transcript swap inside the same reserved region, so
 * the composer and status bar never move. The LOGICAL transcript is
 * never mutated — scroll-model.ts computes a viewport slice (live =
 * newest content; scrolled = anchored history with PgUp/PgDn/Home/End).
 * Only when a single message is taller than the whole region does the
 * shell fall back to natural flow (terminal scrollback).
 *
 * One rule: everything powerful stays available; almost nothing is
 * visible until you need it. Overlays (/, @, Ctrl+K, /diff, /ship…)
 * live above this shell; the composer stays in place.
 */

import React, { useEffect, useMemo } from "react";
import { Box, useStdout } from "ink";
import { Welcome } from "./welcome.js";
import { TranscriptArea, layoutTranscript, SCROLL_INDICATOR_ROWS, estimateExtraContentHeight } from "./transcript.js";
import { computeRowWindow } from "../scroll-model.js";
import { activitiesByTurn, turnActivityRows } from "../timeline.js";
import { Composer } from "./composer.js";
import { StatusBar } from "../status-bar.js";
import { CONTENT_MEASURE } from "../chat-transcript.js";
import { deriveRuntimeState, type RuntimeState } from "../runtime-state.js";
import type { ActivityEntry, ApprovalPrompt, ChatMessage, HoloState, MissionState, CanonicalMissionProjection, PendingAttachment, TerminalFailure } from "../cockpit-store.js";
import { ApprovalUX } from "../approval-ux.js";
import type { ToolProgressSnapshot } from "../tool-progress-store.js";
import type { WorkstreamSnapshot } from "../workstream-store.js";
import type { ExecutionTarget } from "../../lib/execution-target.js";
import { WorkstreamDock, estimateWorkstreamDockRows } from "../workstream-dock.js";
import { ActivityStream, fitActivityFeed } from "../activity-stream.js";
import { SectionDivider } from "../ui-primitives.js";
import { COLORS } from "../colors.js";
import { surfaceBackground } from "../terminal-capability.js";
import { useTerminalSize } from "../use-terminal-size.js";
import { headerRowsForColumns } from "../header.js";
import { computeFrameBudget } from "./frame-budget.js";
import {
  sessionLabel, type ExecutionLocus, type StreamMetrics,
} from "../status-context.js";
/** Activity groups the WorkstreamDock shows — the estimator and the
 *  renderer MUST use the same cap or the height budget drifts. */
const DOCK_MAX_ACTIVITY_ROWS = 7;
/** Slack for the dock's inter-section marginTop rows that
 *  estimateWorkstreamDockRows does not count (feed/verification/next). */
const DOCK_MARGIN_SAFETY = 4;

export interface LiTTShellProps {
  messages: ChatMessage[];
  activityLog: ActivityEntry[];
  /** Per-activity expansion — entry ids toggled individually (Ctrl+G latest). */
  expandedActivityIds?: ReadonlySet<string>;
  holoState: HoloState;
  isProcessing: boolean;
  busySince: number | null;
  missionState: MissionState | null;
  /** Persisted terminal-failure record — keeps `v View` truthful after
   *  holoState returns to IDLE and for non-mission (chat/tool) failures. */
  lastFailure?: TerminalFailure | null;
  gitModified: number;
  gitUntracked: number;

  /** Structured per-tool progress — fills the main content area during
   *  mission execution with friendly per-tool blocks. */
  toolProgress: ToolProgressSnapshot | null;

  /** Where the MODEL provider executes — preserved as the LOCAL/REMOTE
   *  locus on every observability execution block. */
  executionTarget: ExecutionTarget;
  /** Canonical mission projection — real mission steps drive the
   *  MissionProgressBlock. null when no mission is active. */
  canonicalMission: CanonicalMissionProjection | null;
  /** Live workstream snapshot — the "watch LiTT work" dock (live mode). */
  workstream: WorkstreamSnapshot | null;

  // Composer wiring
  composerValue: string;
  onComposerChange: (value: string) => void;
  /** Files attached for the next submit — rendered in the hint row. */
  attachments?: readonly PendingAttachment[];
  onSubmit: (value: string) => void;
  onNavigateHistory: (direction: "up" | "down") => string | null;
  onOpenPalette: (query: string) => void;
  onClosePalette?: () => void;
  onOpenContext: (query: string) => void;
  onOpenFailureView?: () => void;
  composerDisabled: boolean;
  /** True while the transcript is scrolled into history (no fake caret). */
  composerScrolled: boolean;
  /** Focus epoch — caret restarts exactly once per restoration event. */
  composerFocusEpoch: number;
  /** Typing while scrolled returns to live + restores focus. */
  onComposerReturnToLive: () => void;
  /** Messages queued during the active run (shown in the composer hint). */
  composerQueuedCount?: number;

  // Transcript scroll wiring
  /** null = live (auto-follow); else index of the top visible message. */
  transcriptAnchor: number | null;
  /** Sync the PgUp/PgDn page size (message count) from the live viewport. */
  onTranscriptPageChange: (page: number) => void;
  /** Report the live viewport's top ROW — the wheel/drag scroll base so a
   *  notch reveals history gradually. */
  onLiveViewportStart?: (start: number) => void;
  /** Report the transcript's total rendered rows — the wheel's bottom
   *  clamp, so scrolling down returns to live exactly at the end. */
  onTranscriptRowTotalChange?: (rows: number) => void;
  /** Set the scroll anchor (null = live). Used for auto-return to live. */
  onTranscriptAnchorChange: (anchor: number | null) => void;

  // Status bar wiring
  project: string;
  branch: string;
  localRuntime: string;
  /** Remote transport state — forwarded so the footer matches the header. */
  remoteRuntime?: string;
  brain: string;
  activeModel: string | null;
  activeProvider: string | null;
  /** Human provider label of the served provider ("Ollama", "OpenAI"). */
  providerName?: string | null;
  /** Where the MODEL executes — LOCAL / PC-ASSISTED / REMOTE. */
  locus?: ExecutionLocus;
  /** Known context window of the active model (null = unknown → omitted). */
  contextWindow?: number | null;
  /** Live stream accounting for the status strip (chars received). */
  stream?: StreamMetrics | null;
  mode: "plan" | "act";
  /** Ctrl+O — expand execution details for collapsed successful runs. */
  toolDetails?: boolean;

  // Pinned approval wiring
  /** The pending approval — when set, the approval panel is PINNED
   *  directly above the composer (never buried in the transcript). */
  approvalPrompt: ApprovalPrompt | null;
  /** Approve once / approve similar (session) / deny. */
  onApprovalDecision: (approved: boolean, scope: "once" | "session") => void;
  /** Approval-wait clock (see cockpit-store pause/resumeBusyForApproval). */
  approvalSince: number | null;
  approvalAccumMs: number;
  /** Esc/Ctrl+C while an approval owns the keyboard — deny AND cancel
   *  the active mission. Matches app.tsx's own ApprovalUX instance;
   *  both must carry the same wiring since OverlayKeyboardProvider's
   *  registration map keys on the "approval" id, so whichever of the
   *  two mounted instances registers last decides which handler is
   *  actually live — they must behave identically either way. */
  onApprovalCancelMission?: () => void;
  /** Ctrl+O while an approval owns the keyboard — expand/collapse the
   *  content/diff preview. Same rationale as onApprovalCancelMission. */
  onApprovalToggleDetails?: () => void;
  /** Signed-in identity, when known — passed through to Welcome for its
   *  personalized greeting only; the Header is the single source of
   *  truth for project/branch/account display elsewhere in the shell. */
  authEmail?: string | null;
}

export function LiTTShell(props: LiTTShellProps): React.ReactElement {
  const {
    messages, activityLog, holoState, isProcessing, busySince, missionState, lastFailure = null,
    gitModified, gitUntracked, toolProgress, toolDetails = false,
    expandedActivityIds,
    executionTarget, canonicalMission, workstream,
    composerValue, onComposerChange, onSubmit, onNavigateHistory, composerQueuedCount = 0,
    attachments = [],
    onOpenPalette, onClosePalette, onOpenContext, onOpenFailureView, composerDisabled,
    composerScrolled, composerFocusEpoch, onComposerReturnToLive,
    transcriptAnchor, onTranscriptPageChange, onTranscriptAnchorChange, onLiveViewportStart,
    onTranscriptRowTotalChange,
    project, branch, localRuntime, remoteRuntime = "offline", brain, activeModel, activeProvider, mode,
    providerName = null, locus = "LOCAL", contextWindow = null, stream = null,
    approvalPrompt, onApprovalDecision, approvalSince, approvalAccumMs,
    onApprovalCancelMission, onApprovalToggleDetails, authEmail,
  } = props;

  const { stdout } = useStdout();
  // Reactive size — shell must re-render on resize even when mounted
  // without the app-level useTerminalSize subscription (tests, embeds).
  const { columns, rows } = useTerminalSize(stdout);

  // ── Workstream dock: when LiTT is actively working, the dock becomes
  //    the primary center view — with the detailed ActivityStream feed
  //    beneath it (commands, files, evidence, verification). The
  //    transcript still renders below it (conversation record).
  //    When idle, the Welcome or Transcript owns the center.
  //
  //    The dock must RELEASE when the turn settles: workstream activities
  //    are never cleared (workstreamClear is unwired) and agent runs never
  //    emit run.completed, so overallStatus stays "running" forever —
  //    gating on it alone stranded the dock over the transcript after the
  //    first tool-using turn. The live gate is the TURN, not the store:
  //    isProcessing/working holoState, plus "blocked" for approval waits.
  const turnActive = isProcessing
    || holoState === "UNDERSTANDING" || holoState === "PLANNING" || holoState === "READING"
    || holoState === "EDITING" || holoState === "RUNNING" || holoState === "TESTING"
    || holoState === "VERIFYING";
  const hasWorkstream = workstream != null
    && workstream.activities.length > 0
    && (turnActive || workstream.overallStatus === "blocked");

  // Guard for harnesses/surfaces that don't wire scroll yet.
  const anchor = transcriptAnchor ?? null;
  const onPageChange = onTranscriptPageChange ?? (() => {});
  const onLiveStart = onLiveViewportStart ?? (() => {});
  const onRowTotal = onTranscriptRowTotalChange ?? (() => {});
  const onAnchorChange = onTranscriptAnchorChange ?? (() => {});

  const hasConversation = messages.length > 0 || isProcessing
    || (missionState !== null && missionState.state !== "IDLE");

  // Welcome stays visible while the user types — the composer gains
  // focus WITHOUT the rest of the product vanishing. Only an actual
  // conversation/mission/workstream replaces the Welcome screen.

  // ── ONE authoritative runtime state (runtime-state.ts) ─────────────
  // Shared by the composer and threaded to surfaces below — the composer
  // copy can never contradict the footer, and a terminal mission
  // atomically unlocks the composer.
  const runtimeState = useMemo(() => deriveRuntimeState({
    holoState,
    isProcessing,
    missionState,
    // `!= null` (loose) on purpose: an UNWIRED approval prompt (undefined)
    // must not pin the shell into waiting_for_approval the way `!== null`
    // alone did — undefined !== null is true, which rendered a phantom
    // "⚠ APPROVAL" footer in every surface that doesn't wire approvals.
    hasApproval: approvalPrompt != null,
  }), [holoState, isProcessing, missionState, approvalPrompt]);

  // The persisted failure record maps onto the same runtime vocabulary so
  // the composer `v` shortcut and the footer hint stay available after
  // the terminal holo state decays back to IDLE.
  const failureRuntime = useMemo<RuntimeState | null>(() => {
    if (!lastFailure) return null;
    switch (lastFailure.state) {
      case "FAILED": return "failed";
      case "CANCELLED": return "cancelled";
      case "TIMEOUT": return "timeout";
    }
  }, [lastFailure]);

  // Content measure: readable width on wide terminals, natural on narrow.
  // The floor is 20 (not 32) so a 40-column phone terminal cannot be
  // forced into a column wider than the screen — that overflow is what
  // wrapped every panel edge and shifted the composer.
  const narrow = columns < 60;
  const gutter = narrow ? 2 : 4;
  const contentWidth = Math.max(20, Math.min(CONTENT_MEASURE, columns - gutter));
  const headerRows = headerRowsForColumns(columns);
  // Keyboard-driven resize: the keyboard takes rows away from the terminal,
  // so the content region must shrink instead of pushing the frame past the
  // bottom of the screen (which makes Ink scroll → jumping/duplicate rows).
  const frame = computeFrameBudget(rows, headerRows, { compactStatus: hasWorkstream, columns });
  const contentRows = frame.contentRows;

  // ── Workstream region budget: dock rows + live activity feed must fit
  //    the fixed content region or Ink collides lines. The feed takes
  //    whatever rows remain after the dock (and its uncounted margins).
  const dockRows = hasWorkstream ? estimateWorkstreamDockRows(workstream!, DOCK_MAX_ACTIVITY_ROWS) : 0;
  const feedRowBudget = hasWorkstream ? Math.max(0, contentRows - dockRows - DOCK_MARGIN_SAFETY) : 0;
  // ONE timeline: once a conversation exists the transcript owns the whole
  // center region, including the collapsed activity rows that belong to the
  // live turn. The workstream dock used to sit ABOVE that as a second feed,
  // which rendered the same tool events twice (once pinned, once inline)
  // and pushed the conversation down. It now appears only before the first
  // message, when there is no transcript to interleave with.
  const showDock = hasWorkstream && !hasConversation;
  const activityFeed = useMemo(
    () => showDock
      ? fitActivityFeed(activityLog, feedRowBudget, contentWidth, toolDetails, expandedActivityIds)
      : { entries: [] as ActivityEntry[], rows: 0 },
    [showDock, activityLog, feedRowBudget, contentWidth, toolDetails, expandedActivityIds],
  );
  const workstreamContentRows = showDock
    ? dockRows + (activityFeed.rows > 0 ? activityFeed.rows + 1 : 0)
    : 0;

  // ONE chronological timeline: each settled assistant turn owns the
  // activity that happened inside it (timeline.ts attributes entries by
  // the turn's real timestamps). The rows are counted in the layout so
  // the viewport budget, the row window and the frame agree.
  const turnActivities = useMemo(
    () => activitiesByTurn(messages, activityLog),
    [messages, activityLog],
  );
  const turnActivityRowMap = useMemo(() => {
    const rows = new Map<string, number>();
    for (const [id, entries] of turnActivities) {
      rows.set(id, turnActivityRows(entries, toolDetails));
    }
    return rows;
  }, [turnActivities, toolDetails]);

  const layout = useMemo(
    () => layoutTranscript(messages, contentWidth, { activityRows: turnActivityRowMap }),
    [messages, contentWidth, turnActivityRowMap],
  );

  // Status-strip inputs. The session name is the opening user turn (the
  // same anchor the resume list uses); the context estimate uses the
  // transcript's real character count. Both are cheap, memoized, and
  // never invent data when the window is unknown.
  const session = useMemo(() => sessionLabel(messages), [messages]);
  const contextChars = useMemo(
    () => messages.reduce((total, msg) => total + msg.content.length, 0),
    [messages],
  );

  // Extra content height in live mode: tool progress + result block +
  // activity feed. These render BELOW the messages inside the same
  // fixed-height Box, so the viewport budget must reserve rows for them.
  // Without this, the Box overflows and Ink collides lines (the 100×30 bug).
  //
  // In scrolled mode, the observability blocks are NOT rendered, so
  // extraHeight=0 — the scrolled viewport gets the full contentRows
  // budget (more messages visible). This is intentional: the user is
  // browsing history, not watching live execution.
  //
  // The auto-return-to-live effect (below) uses a SEPARATE live-mode
  // atBottom check to avoid the "scroll sticks" bug: previously, the
  // scrolled viewport's larger budget caused atBottom=true immediately
  // after PgUp, yanking the user back to live. Now the auto-return only
  // fires when the anchor truly reaches the bottom in the LIVE budget.
  const extraHeight = useMemo(() => {
    if (anchor !== null) return 0; // scrolled mode — extra content not rendered
    // When the workstream dock is the primary center, don't double-count
    // it as extra content below the transcript.
    const wsForExtra = showDock ? null : workstream;
    return estimateExtraContentHeight(
      toolProgress, missionState, activityLog, toolDetails,
      holoState, isProcessing, canonicalMission, executionTarget, columns,
      wsForExtra,
    );
  }, [anchor, toolProgress, missionState, activityLog, toolDetails,
      holoState, isProcessing, canonicalMission, executionTarget, columns, workstream, hasWorkstream]);

  // Live-mode extra height (for the auto-return atBottom check).
  // This is the extraHeight as it would be in live mode — used to compute
  // whether the anchored viewport would be at the bottom IF the user
  // returned to live mode. Prevents premature auto-return when the
  // scrolled viewport is larger than the live viewport.
  const liveExtraHeight = useMemo(() => {
    const wsForExtra = showDock ? null : workstream;
    return estimateExtraContentHeight(
      toolProgress, missionState, activityLog, toolDetails,
      holoState, isProcessing, canonicalMission, executionTarget, columns,
      wsForExtra,
    );
  }, [toolProgress, missionState, activityLog, toolDetails,
      holoState, isProcessing, canonicalMission, executionTarget, columns, workstream, hasWorkstream]);

  // At very short viewports the observability blocks (activity feed +
  // FAILED/COMPLETE proof) could claim almost the whole region, leaving the
  // answer itself one clipped row. Cap their claim so the conversation keeps
  // a readable window; the unconsumed blocks are cropped at the region edge
  // (the footer + `v View` overlay still carry the same evidence).
  const MIN_CONTENT_ROWS = 6;
  const extraBudget = Math.min(
    extraHeight,
    Math.max(0, contentRows - MIN_CONTENT_ROWS),
  );

  // Rows the scroll-position indicator claims in LIVE mode. It is shown
  // whenever older messages exist, so its height must be part of the
  // viewport budget BEFORE the viewport is computed — otherwise every long
  // conversation painted 2 rows past the fixed region and Ink scrolled the
  // frame, which is what clipped the first transcript line and shifted the
  // header. Scrolled mode already reserves SCROLL_INDICATOR_ROWS.
  const liveIndicatorRows = layout.total > Math.max(4, contentRows - extraBudget)
    ? SCROLL_INDICATOR_ROWS
    : 0;

  // ── ROW-GRANULAR VIEWPORT ────────────────────────────────────────
  // The unit of scrolling is a terminal ROW, not a message. A wheel
  // notch or finger drag moves a few lines; a 200-line inspection is
  // readable line by line instead of jumping in whole blocks, and no
  // part of a long answer is unreachable (the old message model could
  // only show the head OR the tail of a message taller than the
  // region). The logical transcript is still never mutated — the window
  // is a slice of the immutable layout.
  const window = useMemo(() => {
    // Reserve rows for extra content (activity feed + result block) and,
    // in live mode, the position indicator. Scrolled mode renders no
    // extra content, so it reserves only its own indicator.
    const reserve = anchor === null
      ? Math.min(extraBudget, Math.max(0, contentRows - MIN_CONTENT_ROWS)) + liveIndicatorRows
      : SCROLL_INDICATOR_ROWS;
    if (messages.length === 0 || reserve >= contentRows) {
      return computeRowWindow(messages, layout, Math.max(4, contentRows), anchor, reserve);
    }
    return computeRowWindow(messages, layout, contentRows, anchor, reserve);
  }, [messages, layout, contentRows, anchor, extraBudget, liveIndicatorRows]);

  // Position shape the transcript's indicator expects (row counts).
  const viewport = useMemo(() => ({
    start: window.topRow,
    end: window.topRow + window.shownRows,
    atBottom: window.atBottom,
    hasAbove: window.hasAbove,
    belowCount: window.belowRows,
    fits: true,
  }), [window]);

  const visibleMessages = useMemo(
    () => messages.slice(window.start, window.end),
    [messages, window.start, window.end],
  );

  // Page size for PgUp/PgDn = one screenful of ROWS, and the wheel's
  // scroll base = the live window's top row. Synced on every render.
  useEffect(() => {
    if (messages.length === 0) return;
    const live = computeRowWindow(
      messages,
      layout,
      contentRows,
      null,
      Math.min(extraBudget, Math.max(0, contentRows - MIN_CONTENT_ROWS)) + liveIndicatorRows,
    );
    onPageChange(Math.max(1, live.shownRows));
    onLiveStart(live.topRow);
    onRowTotal(layout.total);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, layout, contentRows, extraBudget, liveIndicatorRows]);

  // Auto-return to live: when the anchored viewport naturally reaches
  // the newest content, drop the anchor (auto-follow resumes). This
  // never yanks a scrolled view — it only fires once the user has
  // scrolled down to the bottom themselves (or the transcript shrank).
  //
  // CRITICAL FIX: The atBottom check uses the LIVE-MODE budget (with
  // extraHeight reserved), not the scrolled-mode budget (which is larger
  // because extraHeight=0 in scrolled mode). Without this, PgUp from live
  // sets an anchor near the bottom, the scrolled viewport (with its larger
  // budget) immediately reaches atBottom=true, and the auto-return yanks
  // the user back to live — the "scroll sticks" bug. Now the auto-return
  // only fires when the anchor would be at the bottom even in live mode.
  useEffect(() => {
    if (anchor === null) return;
    // Compute atBottom using the live-mode budget (with extraHeight).
    // If the anchored row is inside the live window, auto-return is safe —
    // the user won't see a visual jump (they scrolled to the newest rows).
    const liveReserve = Math.min(liveExtraHeight, Math.max(0, contentRows - MIN_CONTENT_ROWS)) + liveIndicatorRows;
    if (liveReserve >= contentRows) return;
    const liveTop = Math.max(0, layout.total - Math.max(4, contentRows - liveReserve));
    if (anchor >= liveTop) {
      onAnchorChange(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchor, messages, layout, contentRows, liveExtraHeight]);

  // ── Workstream dock is the primary center when active (declared above).
  return (
    <Box flexDirection="column" paddingX={narrow ? 1 : 2} backgroundColor={surfaceBackground(COLORS)}>
      {/* The swap-in-place region: Welcome until the first message, then transcript.
          When workstream is active, the dock + live activity feed take the
          primary slot; the fixed height follows whichever content is shown. */}
      <Box
        flexDirection="column"
        height={
          showDock
            ? (workstreamContentRows <= contentRows ? contentRows : undefined)
            // The fixed region is the contract on every width once a
            // conversation exists; oversized messages are clipped by
            // `rendered` above, never allowed to grow the frame and push
            // the composer off-screen. The idle Welcome state has nothing
            // to protect scroll position for, so it is excluded here —
            // fixing the excessive blank-space defect without reintroducing
            // the natural-flow/block-jumping behavior the fixed region
            // exists to eliminate.
            // The viewport is the FULL available height in every state —
            // including the idle Welcome — so LiTT opens using the whole
            // terminal instead of a short frame pinned to the top.
            : contentRows
        }
        overflowY={!hasWorkstream ? "hidden" : undefined}
      >
        {showDock ? (
          <Box flexDirection="column">
            <WorkstreamDock
              snapshot={workstream!}
              width={contentWidth}
              maxActivityRows={DOCK_MAX_ACTIVITY_ROWS}
              startedAt={busySince ?? missionState?.startedAt ?? null}
              approvalSince={approvalSince}
              approvalAccumMs={approvalAccumMs}
            />
            {activityFeed.entries.length > 0 && (
              <Box flexDirection="column" marginTop={1}>
                <ActivityStream
                  entries={activityFeed.entries}
                  maxEntries={activityFeed.entries.length}
                  width={contentWidth}
                  details={toolDetails}
                  expandedIds={expandedActivityIds}
                />
              </Box>
            )}
          </Box>
        ) : hasConversation ? (
          <TranscriptArea
            messages={visibleMessages}
            events={activityLog}
            turnActivities={turnActivities}
            viewport={viewport}
            clip={{ skipRows: window.skipRows, limitRows: window.limitRows }}
            totalRows={layout.total}
            contentWidth={contentWidth}
            mission={missionState}
            gitModified={gitModified}
            gitUntracked={gitUntracked}
            toolProgress={toolProgress}
            toolDetails={toolDetails}
            expandedIds={expandedActivityIds}
            holoState={holoState}
            isProcessing={isProcessing}
            executionTarget={executionTarget}
            canonicalMission={canonicalMission}
            workstream={workstream}
          />
        ) : (
          <Welcome authEmail={authEmail} />
        )}
      </Box>

      {/* Pinned approval panel — ALWAYS directly above the composer.
          It never scrolls away with the transcript, so a pending approval
          is actionable no matter where the user has scrolled. It owns
          ALL keyboard input while pending (a/⇧a/d/Esc). */}
      {approvalPrompt && (
        <ApprovalUX
          prompt={approvalPrompt}
          onDecision={onApprovalDecision}
          onCancelMission={onApprovalCancelMission}
          expanded={toolDetails}
          onToggleDetails={onApprovalToggleDetails}
        />
      )}

      {/* The composer zone — divider, input line, mode/hint bar. Every
          edge shares the content column with the header and transcript. */}
      <Box flexDirection="column" marginTop={1} width={contentWidth}>
        <SectionDivider width={contentWidth} />
        <Composer
          value={composerValue}
          onChange={onComposerChange}
          onSubmit={onSubmit}
          onNavigateHistory={onNavigateHistory}
          onOpenPalette={onOpenPalette}
          onClosePalette={onClosePalette}
          onOpenContext={onOpenContext}
          onOpenFailureView={onOpenFailureView}
          disabled={composerDisabled}
          busy={isProcessing}
          runtimeState={runtimeState}
          failureState={failureRuntime}
          scrolled={composerScrolled}
          focusEpoch={composerFocusEpoch}
          onReturnToLive={onComposerReturnToLive}
          queuedCount={composerQueuedCount}
          attachments={attachments}
          columns={columns}
        />
        {/* The single-line bottom bar — mode·permission + runtime/hints.
            Dropped on a short viewport (keyboard open) so the composer line
            always stays on screen. */}
        {frame.showStatusBar && <StatusBar
          project={project}
          branch={branch}
          localRuntime={localRuntime}
          remoteRuntime={remoteRuntime}
          providerLabel={providerName}
          locus={locus}
          session={session}
          contextChars={contextChars}
          contextWindow={contextWindow}
          stream={stream}
          // The composer's COMMAND/CONTEXT hint row and the context strip
          // share the same reserved chrome row on tall viewports — only one
          // of them may paint, or the frame grows past the terminal.
          showContextRow={frame.showContextRow
            && !composerValue.startsWith("/") && !composerValue.startsWith("@")}
          holoState={holoState}
          brain={brain}
          activeModel={activeModel}
          activeProvider={activeProvider}
          mode={mode}
          isProcessing={isProcessing}
          busySince={busySince}
          approvalSince={approvalSince}
          approvalAccumMs={approvalAccumMs}
          approvalCount={approvalPrompt ? approvalPrompt.depth : 0}
          missionState={missionState}
          failureState={failureRuntime}
          gitModified={gitModified}
          gitUntracked={gitUntracked}
        />}
      </Box>
    </Box>
  );
}
