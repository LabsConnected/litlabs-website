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
import { TranscriptArea, layoutTranscript, computeViewport, SCROLL_INDICATOR_ROWS, estimateExtraContentHeight } from "./transcript.js";
import { clipTextToRows, clipTextToRowsHead } from "../scroll-model.js";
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
  /** Report the live viewport's top message index — the mouse-wheel
   *  scroll base so a notch reveals history gradually. */
  onLiveViewportStart?: (start: number) => void;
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
  const activityFeed = useMemo(
    () => hasWorkstream
      ? fitActivityFeed(activityLog, feedRowBudget, contentWidth, toolDetails, expandedActivityIds)
      : { entries: [] as ActivityEntry[], rows: 0 },
    [hasWorkstream, activityLog, feedRowBudget, contentWidth, toolDetails, expandedActivityIds],
  );
  const workstreamContentRows = hasWorkstream
    ? dockRows + (activityFeed.rows > 0 ? activityFeed.rows + 1 : 0)
    : 0;

  const layout = useMemo(() => layoutTranscript(messages, contentWidth), [messages, contentWidth]);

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
    const wsForExtra = hasWorkstream ? null : workstream;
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
    const wsForExtra = hasWorkstream ? null : workstream;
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

  const viewport = useMemo(() => {
    if (messages.length === 0) {
      return { start: 0, end: 0, atBottom: true, hasAbove: false, belowCount: 0, fits: extraHeight < contentRows };
    }
    // Reserve rows for extra content (tool progress + result block + feed)
    // and, in live mode, the position indicator. In scrolled mode, extra
    // content is not rendered, so reserve = 0.
    const reserve = anchor === null ? extraBudget + liveIndicatorRows : 0;
    // If the extra content (observability + workstream dock) alone exceeds
    // the region, fall back to natural flow (terminal scrollback) instead
    // of overflowing the fixed Box — never invent a scroll anchor jump.
    if (reserve >= contentRows) {
      const last = messages.length - 1;
      return { start: last, end: messages.length, atBottom: true, hasAbove: last > 0, belowCount: 0, fits: false };
    }
    return computeViewport(
      messages,
      layout,
      contentRows - reserve,
      anchor,
      anchor === null ? 0 : SCROLL_INDICATOR_ROWS,
    );
  }, [messages, layout, contentRows, anchor, extraBudget, liveIndicatorRows]);

  // A single message taller than the region used to switch the shell to
  // natural flow. That assumption breaks the pinned-composer contract: the
  // frame grows past the terminal, Ink/terminal scrolls it, and the input
  // line (and the first transcript rows) leave the screen — the reported
  // "systeminfo pushed my composer away" on Windows and "input vanished"
  // on the phone. Keep the frame ours on EVERY width:
  //   live      → tail of the message (newest output) + "earlier clipped"
  //   scrolled  → head of the same message + "later clipped"
  // so the whole logical message stays reachable via PgUp/PgDn while the
  // composer and header never move. The activity feed keeps the full tool
  // text for Ctrl+O.
  const rendered = useMemo(() => {
    if (viewport.fits) return { messages, viewport };
    const slice = messages.slice(viewport.start, viewport.end);
    if (slice.length === 0) return { messages, viewport };
    const last = slice[slice.length - 1];
    // Live mode also paints the activity feed / result blocks BELOW the
    // messages inside the same fixed region, so the clip must leave their
    // rows alone — clipping to the full region cut the newest lines of the
    // answer, which is the opposite of following the output.
    const maxRows = Math.max(1, contentRows - (anchor === null ? extraBudget : 0) - 2);
    const clipped = {
      ...last,
      content: anchor === null
        ? clipTextToRows(last.content, maxRows, contentWidth)
        : clipTextToRowsHead(last.content, maxRows, contentWidth),
    };
    const next = [...slice.slice(0, -1), clipped];
    return {
      messages: next,
      viewport: { ...viewport, start: 0, end: next.length },
    };
  }, [messages, viewport, contentRows, contentWidth, anchor, extraBudget]);

  // Page size for PgUp/PgDn = the number of messages the LIVE viewport
  // shows. Synced on every render.
  useEffect(() => {
    if (messages.length === 0) return;
    // Same budget the live viewport actually renders with, so a page-up
    // moves exactly one screenful of messages.
    const live = computeViewport(
      messages,
      layout,
      Math.max(4, contentRows - extraBudget - liveIndicatorRows),
      null,
      0,
    );
    onPageChange(Math.max(1, live.end - live.start));
    onLiveStart(live.start);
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
    // If the live-mode viewport from this anchor would be at the bottom,
    // auto-return is safe — the user won't see a visual jump.
    const liveReserve = Math.min(liveExtraHeight, Math.max(0, contentRows - MIN_CONTENT_ROWS)) + liveIndicatorRows;
    if (liveReserve >= contentRows) return; // natural flow — no auto-return
    const liveViewport = computeViewport(
      messages,
      layout,
      contentRows - liveReserve,
      anchor,
      SCROLL_INDICATOR_ROWS,
    );
    if (liveViewport.atBottom) {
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
          hasWorkstream
            ? (workstreamContentRows <= contentRows ? contentRows : undefined)
            // The fixed region is the contract on every width once a
            // conversation exists; oversized messages are clipped by
            // `rendered` above, never allowed to grow the frame and push
            // the composer off-screen. The idle Welcome state has nothing
            // to protect scroll position for, so it is excluded here —
            // fixing the excessive blank-space defect without reintroducing
            // the natural-flow/block-jumping behavior the fixed region
            // exists to eliminate.
            : (hasConversation ? contentRows : undefined)
        }
        overflowY={!hasWorkstream ? "hidden" : undefined}
      >
        {hasWorkstream ? (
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
            messages={rendered.messages}
            events={activityLog}
            viewport={rendered.viewport}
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
