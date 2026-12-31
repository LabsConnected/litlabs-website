import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { auth } from "@/lib/auth";
import {
  getPausedRun,
  resolvePausedRun,
  resetRunForRetry,
  markRunProcessing,
  verifyRunClaim,
  releaseRunClaim,
  updatePausedRunActionRun,
  getRunOutcomeForPausedRun,
  createPausedRun,
  renewRunLease,
  RUN_HEARTBEAT_MS,
  RUN_STALL_MS,
  type PausedRunRecord,
  type RunResult,
} from "@/lib/litt-intelligence/paused-run-store";
import { ProgressEmitter, isSubstantiveProgressEvent } from "@/lib/litt-intelligence/progress-events";
import { createWorkspaceTransport } from "@/lib/litt-intelligence/workspace-transport";
import { resumeAgentLoopV2, isFileWritingTool, diagLocalLog, type AgentLoopConfig } from "@/lib/litt-intelligence/agent-loop-v2";
import { primaryFailureReason } from "@/lib/litt-intelligence/run-settlement";
import { resolveAvailableCapabilities } from "@/lib/litt-intelligence/capabilities";
import { ensureProjectPreviewReady, isRunnableEntryPath } from "@/lib/litt-intelligence/launch-flow";
import { buildPreviewProxyUrl } from "@/lib/terminal-internal-client";
import {
  finalizeQualityLoop,
  noteBuildArtifacts,
  noteDeployment,
  notePreviewReady,
  noteStaticArtifactCheck,
  verifyLiveUrl,
  restoreQualityLoopSession,
  shouldEnableQualityLoop,
  snapshotQualityLoopSession,
  stripQualityVerdictSuffix,
} from "@/lib/litt-intelligence/quality-loop-flow";
import type { QualityTaskScope } from "@/lib/litt-intelligence/quality-loop";
import { getProject, verifyProjectWorkspace } from "@/lib/projects/project-repository";
import { getCheckpoint } from "@/lib/missions/mission-repository";
import {
  getAwaitingApprovalAssistantMessage,
  insertMessage,
  updateMessageStatus,
} from "@/lib/studio/conversation-service";
import { studioLog } from "@/lib/studio/logger";
import {
  createActionRun,
  getActionRun,
  appendActionEvent,
  transitionActionRunEventActivity,
  type ActionRunPatch,
  type ActionRunStatus,
} from "@/lib/action-runtime";
// Item 5a — deep import on purpose: the barrel is mocked in route tests,
// and the persistence hook must stay the real one.
import { makePersistProgressEvent } from "@/lib/action-runtime/progress-event-persistence";
import { isTerminalActionRunStatus } from "@/lib/action-runtime/state-machine";
import type { MessageStatus } from "@/lib/studio/types";
import { attachActionRunToConversationTask, settleConversationTask } from "@/lib/studio/task-service";
import {
  reserveResumeCredits,
  settleResumeCredits,
  type ResumeBillingHandle,
} from "@/lib/agent-billing";

/**
 * Gated tools whose approval resume is a POST-BUILD continuation, not a
 * build-write segment. A run can only reach a deploy gate after the site
 * files already landed, so the resumed loop's job is deploy + verify —
 * reads and deploy/verify calls, never file writes. Arming the build
 * capability guard on these resumes misreads that honest work as build
 * incapacity and fails the run AFTER the deploy executed, losing the
 * deploy evidence (staging acceptance 44226153887, journey 7). Includes
 * the station aliases a model may gate on (deploy.preview delegates to
 * project.deploy; deploy.status to deploy.verify).
 */
const DEPLOY_GATE_TOOL_IDS: ReadonlySet<string> = new Set([
  "project.deploy",
  "deploy.execute",
  "deploy.preview",
  "deploy.production",
  "deploy.verify",
  "deploy.status",
]);

/**
 * Write a resumed run's outcome back onto the conversation transcript.
 * The assistant message that paused stays "awaiting_approval" until the
 * resumed execution finishes — without this writeback a page refresh would
 * show a run that never resolved. If the original message can't be found
 * (deleted conversation etc.), the result is appended as a new message so
 * the work isn't invisible.
 *
 * Round 14 — durability split, stated plainly: the settlement OUTCOME
 * is durable independent of this write. settleResumedRunOutcome
 * persists the full RunResult (final text included) on the canonical
 * action_run's terminal event, and the paused-run row carries its own
 * run_result — both land regardless of the transcript. This write is
 * the transcript RENDERING of that outcome. It used to fail silently
 * (one attempt, log-only), which is how the lion proof's chat showed
 * nothing after a completed run. It now retries once and RETURNS
 * whether the transcript reflects the outcome, so callers can log
 * the lag explicitly instead of the failure disappearing.
 */
async function writeResumedResultToTranscript(opts: {
  conversationId: string;
  userId: string;
  projectId: string;
  pausedRunId: string;
  status: MessageStatus;
  content?: string;
}): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const awaiting = await getAwaitingApprovalAssistantMessage(opts.conversationId, opts.userId);
      if (awaiting) {
        // Honor the write result: a false here means the update
        // matched no row. Returning true anyway was the false
        // success this function's contract exists to prevent — the
        // retry below re-reads, and if the stub is gone the insert
        // fallback carries the outcome instead.
        const updated = await updateMessageStatus(awaiting.id, opts.userId, opts.status, opts.content);
        if (updated) return true;
        throw new Error("transcript update matched no message row");
      }
      if (opts.content?.trim()) {
        const inserted = await insertMessage({
          conversationId: opts.conversationId,
          ownerId: opts.userId,
          projectId: opts.projectId,
          role: "assistant",
          content: opts.content,
          status: opts.status,
          clientRequestId: `resume:${opts.pausedRunId}`,
        });
        // duplicate=true is success: a racing settler already wrote
        // this exact resume outcome.
        if (!inserted.message) {
          throw new Error(inserted.error || "transcript insert returned no message");
        }
      }
      return true;
    } catch (err) {
      if (attempt === 1) {
        studioLog("approval:transcript_writeback_failed", {
          conversationId: opts.conversationId,
          userId: opts.userId,
          pausedRunId: opts.pausedRunId,
          errorClass: err instanceof Error ? err.message : "unknown",
        });
      }
    }
  }
  return false;
}

/**
 * Record a resumed run's outcome on the canonical action_run — THE
 * authority for execution state (action_runs + ordered action_events).
 *
 * One fenced executor → one atomic RPC
 * (action_runtime_transition_event_activity: row lock + terminal guard +
 * transition validation + status update + event insert + optional activity
 * insert) → one terminal status + one outcome event carrying the RunResult
 * payload. The RunResult rides the event payload, so no new event type and
 * no migration are needed.
 *
 * Errors PROPAGATE to the caller. The previous settle helper swallowed
 * them, which is exactly how a run could end up "failed" on the gate while
 * the run ledger stayed non-terminal — the stall that motivated this work.
 *
 * When an execution token is presented, the claim is verified first: a
 * superseded or reaped executor must not write the outcome. After the
 * authoritative write lands, the claim is released as bookkeeping — the
 * paused run's run_status is claim lifecycle, never execution truth
 * (consumers read through getRunOutcomeForPausedRun).
 *
 * Returns true when the outcome was recorded, or when it was already
 * recorded (ACTION_RUN_TERMINAL_IMMUTABLE means a racing settler — reaper
 * or earlier attempt — won, which is the honest outcome). Throws when the
 * authoritative write genuinely fails.
 */
async function settleResumedRunOutcome(opts: {
  record: PausedRunRecord;
  userId: string;
  status: ActionRunStatus;
  eventType:
    | "run.completed"
    | "run.failed"
    | "run.cancelled"
    | "approval.required"
    | "approval.rejected";
  patch: ActionRunPatch;
  /** Terminal outcome payload — carried on the outcome event. */
  runResult?: RunResult;
  /** Fenced executor claim. Omit for pre-claim failures. */
  executionToken?: string;
  logEvent: string;
}): Promise<boolean> {
  const {
    record, userId, status, eventType, patch, runResult, executionToken, logEvent,
  } = opts;
  if (!record.actionRunId) {
    throw new Error("settleResumedRunOutcome: no parent action_run");
  }
  const ids = {
    conversationId: record.conversationId,
    userId,
    pausedRunId: record.id,
    actionRunId: record.actionRunId,
    status,
    eventType,
  };
  if (executionToken) {
    const owns = await verifyRunClaim(record.id, userId, executionToken);
    if (!owns) {
      // Another owner settled this run (stale/stall reaper, or a
      // superseding claim). Whatever this executor produced is not the
      // record of truth — do not write.
      studioLog(logEvent, { ...ids, claimLost: true });
      return false;
    }
  }
  const written = await transitionActionRunEventActivity({
    runId: record.actionRunId,
    userId,
    status,
    eventType,
    payload: {
      pausedRunId: record.id,
      toolId: record.toolId,
      ...(runResult ? { result: runResult } : {}),
    },
    message: patch.currentActivity ?? `Run ${status}`,
    patch,
  }).catch((error) => {
    const msg = error instanceof Error ? error.message : "";
    if (/ACTION_RUN_TERMINAL_IMMUTABLE/.test(msg)) {
      // A racing settler already recorded the terminal truth. That IS the
      // outcome — not a failure.
      studioLog(logEvent, { ...ids, alreadyTerminal: true });
      return null;
    }
    studioLog(logEvent, {
      ...ids,
      errorClass: error instanceof Error ? error.message : "unknown",
    });
    throw error;
  });
  if (executionToken && written) {
    // Claim release is bookkeeping: the outcome is durable on the
    // action_run as of the write above. A lost race here just means the
    // reaper already retired the claim.
    await releaseRunClaim(
      record.id,
      userId,
      executionToken,
      status === "failed" ? "failed" : "completed",
    );
  }
  if (written) {
    await settleConversationTask(
      userId, record.conversationId,
      status === "waiting_for_user" ? "waiting_approval" : status === "completed" ? "completed" : status === "cancelled" ? "cancelled" : "failed",
      status === "completed" && runResult?.qualityLoop?.verdict.ok === true,
      record.actionRunId,
    ).catch((error) => studioLog("approval:task_settle_failed", {
      ...ids, errorClass: error instanceof Error ? error.message : "unknown",
    }));
  }
  return true;
}

/**
 * Run 11 fix (2026-12-21) — what a rejection settles AS, and the
 * closing message it leaves behind.
 *
 * The defect: EVERY rejection settled the whole run "cancelled",
 * even when the denied step was a late, optional extra and the
 * run's approved work had already landed. Run 11's headline edit
 * is the case: the apply_patch was approved, executed, and verified
 * in the visible page — then the model proposed an unrequested
 * project.insert_asset, the denial of THAT step cancelled the
 * entire run, and no closing message was ever produced.
 *
 * The paused-run record carries the run's own evidence: the calls
 * that executed before the pause (priorToolCalls, with success and
 * mutating flags) and the hadInterveningMutation flag the loop set
 * when a mutation succeeded. When that evidence shows completed
 * work, a rejection settles the run COMPLETED — the denial is
 * recorded (eventType stays approval.rejected) and the closing
 * message names both what was done and what was declined. When no
 * work landed, the rejection is the run's whole story and the
 * historical cancelled settle stands — still with a closing
 * message, so no denial-terminated run ends in silence.
 */
export function rejectionCompletedWork(record: PausedRunRecord): boolean {
  if (record.hadInterveningMutation === true) return true;
  return (record.priorToolCalls ?? []).some((c) => c.mutating && c.success);
}

/** Short human labels for the work that landed before the denied
 *  step — the calls' own summaries, deduplicated and bounded. */
export function rejectionCompletedWorkLabels(record: PausedRunRecord): string[] {
  const labels: string[] = [];
  for (const c of record.priorToolCalls ?? []) {
    if (!c.mutating || !c.success) continue;
    const label =
      (typeof c.summary === "string" && c.summary.trim()) ||
      (c.paths && c.paths.length > 0 ? `${c.toolId} (${c.paths.join(", ")})` : c.toolId);
    if (label && !labels.includes(label)) labels.push(label);
    if (labels.length >= 3) break;
  }
  return labels;
}

/** The run's closing message after a rejection: what was done (if
 *  anything) and what was declined, on every denial path. */
export function rejectionClosingMessage(record: PausedRunRecord): string {
  if (rejectionCompletedWork(record)) {
    const labels = rejectionCompletedWorkLabels(record);
    const done = labels.length > 0 ? `: ${labels.join("; ")}` : "";
    return (
      `Done — the work approved earlier in this run was completed and is kept${done}. ` +
      `A later step (${record.toolId}) was Declined — it was not performed, and it changed nothing.`
    );
  }
  return (
    `Declined — the gated action (${record.toolId}) was not performed. ` +
    `Nothing was changed in this run.`
  );
}

/**
 * POST /api/studio/conversations/[conversationId]/approvals/[pausedRunId]
 *
 * Resolve a V2 agent loop paused approval. Server-authoritative.
 *
 * Body: { decision: "approved" | "rejected", reason?: string }
 *
 * On APPROVE:
 *   - Revalidate user ownership and workspace
 *   - Re-run permission validation
 *   - Persist the approval decision (single-use, atomic)
 *   - Start the resumed execution DETACHED from this HTTP request
 *   - Return 202 Accepted with { resolved: true, status: "processing" }
 *
 * The client polls GET /approvals/[pausedRunId] for run_status until
 * "completed" or "failed".
 *
 * Security:
 * - Never accepts replacement tool arguments
 * - Never trusts client-supplied paused state
 * - Approvals are single-use and expiring (30 min TTL)
 * - Re-verifies workspace ownership on resume
 * - Idempotent: repeated approval requests return 202 without
 *   launching duplicate executions
 */

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ conversationId: string; pausedRunId: string }> },
) {
  const { userId } = await auth(req);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { conversationId, pausedRunId } = await params;

  let body: { decision?: string; reason?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if (body.decision !== "approved" && body.decision !== "rejected") {
    return NextResponse.json(
      { error: "decision must be 'approved' or 'rejected'" },
      { status: 400 },
    );
  }

  // 1. Get the paused run — server-side state only
  const pausedRun = await getPausedRun(pausedRunId, userId);
  if (!pausedRun) {
    return NextResponse.json({ error: "Approval not found or expired" }, { status: 404 });
  }

  // The gate belongs to the conversation it was paused in. Check this
  // BEFORE any idempotent/early-return path below — a resolved gate must
  // not leak its status under a different conversation URL.
  if (pausedRun.conversationId !== conversationId) {
    return NextResponse.json({ error: "Conversation mismatch" }, { status: 403 });
  }

  // The approval is subordinate to its durable parent task. If Stop already
  // settled that task, this gate is historical evidence — not a button that
  // can resurrect a cancelled run. The one exception is the controlled
  // retry: a FAILED parent is exactly what a retry is for (it mints a fresh
  // run below), while a cancelled parent stays historical — Stop's decision
  // is final.
  if (pausedRun.actionRunId) {
    const parentRun = await getActionRun(pausedRun.actionRunId, userId);
    if (!parentRun) {
      return NextResponse.json(
        { error: "The parent task for this approval is no longer available", code: "ACTION_RUN_NOT_FOUND" },
        { status: 409 },
      );
    }
    const isFailedRetry =
      body.decision === "approved" &&
      pausedRun.status === "approved" &&
      parentRun.status === "failed";
    if (isTerminalActionRunStatus(parentRun.status) && !isFailedRetry) {
      return NextResponse.json(
        {
          error: `The parent task is already ${parentRun.status}`,
          code: "ACTION_RUN_TERMINAL",
          status: parentRun.status,
        },
        { status: 409 },
      );
    }
  }

  // Set when this POST is a controlled retry of an approved run whose
  // execution failed: the existing record is reused as the resolved
  // approval instead of calling resolvePausedRun (single-use).
  let retriedApproval: PausedRunRecord | null = null;

  if (pausedRun.status !== "pending") {
    // Already resolved — check if the execution is still running
    // This is the idempotent path: a repeated approval request returns 202
    // with the current run status instead of launching a duplicate.
    //
    // Controlled retry: an approved run whose execution FAILED can be
    // re-run from THIS record (no new approval, no new billing operation —
    // the shared image service replays on the stable requestId). Only a
    // repeat "approved" decision on an approved+failed run retries; every
    // other already-resolved state returns the current status idempotently.
    // Retry eligibility is read from the DERIVED outcome (the canonical
    // action_run), not the claim field: a retry is a new execution attempt
    // and it is allowed exactly when the last attempt's outcome is failed.
    const outcome = await getRunOutcomeForPausedRun(pausedRun, userId);
    if (
      body.decision === "approved" &&
      pausedRun.status === "approved" &&
      outcome.runStatus === "failed"
    ) {
      const retried = await resetRunForRetry(pausedRunId, userId);
      if (retried) {
        retriedApproval = pausedRun;
      } else {
        // Lost a race with another retry request — report current state.
        const current = await getPausedRun(pausedRunId, userId);
        const currentOutcome = current
          ? await getRunOutcomeForPausedRun(current, userId)
          : null;
        return NextResponse.json({
          resolved: true,
          decision: "approved",
          status: currentOutcome?.runStatus ?? "processing",
          pausedRunId,
          runStatus: currentOutcome?.runStatus,
          runError: currentOutcome?.runError,
        }, { status: 202 });
      }
    } else if (pausedRun.status === "approved" || pausedRun.status === "rejected") {
      return NextResponse.json({
        resolved: true,
        decision: pausedRun.status,
        status: outcome.runStatus ?? "processing",
        pausedRunId,
        runStatus: outcome.runStatus,
        runError: outcome.runError,
      }, { status: 202 });
    } else {
      return NextResponse.json(
        { error: `Approval already ${pausedRun.status}` },
        { status: 409 },
      );
    }
  }

  // 2. Resolve the approval (single-use, atomic). A controlled retry
  // reuses the existing record — the approval was already granted.
  let resolved =
    retriedApproval ?? (await resolvePausedRun(pausedRunId, userId, body.decision));
  if (!resolved) {
    return NextResponse.json(
      { error: "Approval could not be resolved (expired or already resolved)" },
      { status: 409 },
    );
  }

  // 3. For REJECTED: no resumed execution needed — return immediately.
  // Close out the awaiting transcript message so a refresh doesn't show a
  // gate that was already decided. Run 11 fix: the settle is no longer
  // unconditionally "cancelled" — when the run's own record shows work
  // approved earlier already landed (rejectionCompletedWork), denying
  // this late step settles the run COMPLETED with the denial recorded,
  // and the transcript gets a real closing message naming what was
  // done and what was declined (rejectionClosingMessage). A rejection
  // with no completed work keeps the cancelled settle, with the same
  // closing-message guarantee.
  if (body.decision === "rejected") {
    const completedWork = rejectionCompletedWork(resolved);
    await writeResumedResultToTranscript({
      conversationId,
      userId,
      projectId: resolved.projectId,
      pausedRunId,
      status: "completed",
      content: rejectionClosingMessage(resolved),
    });
    await settleResumedRunOutcome({
      record: resolved,
      userId,
      status: completedWork ? "completed" : "cancelled",
      eventType: "approval.rejected",
      patch: {
        currentActivity: completedWork
          ? "Approval declined — completed work kept"
          : "Approval declined — task cancelled",
        approvalReference: null,
      },
      logEvent: "approval:action_run_reject_settle_failed",
    });
    return NextResponse.json({
      resolved: true,
      decision: "rejected",
      status: "completed",
      pausedRunId,
    });
  }

  // 4. For APPROVED: validate workspace, then start detached execution.
  // The approved operation's identity rides the transport so tools with
  // idempotent side effects (image.generate billing) derive a stable
  // operation key from it — a retried approval replays, never double-debits.
  let transport;
  try {
    transport = await createWorkspaceTransport(resolved.projectId, userId, {
      operationId: pausedRunId,
    });
  } catch {
    // Pre-claim failure: no executor owns this run yet. Record the outcome
    // directly on the canonical action_run — there is no claim to release.
    await settleResumedRunOutcome({
      record: resolved,
      userId,
      status: "failed",
      eventType: "run.failed",
      patch: { currentActivity: "Workspace is no longer available", failureCode: "WORKSPACE_UNAVAILABLE", failureMessage: "Workspace is no longer available" },
      logEvent: "approval:action_run_workspace_settle_failed",
    });
    return NextResponse.json(
      {
        error:
          "Workspace is no longer available or you no longer have access. The approval has been recorded but the operation cannot proceed.",
        resolved: true,
        status: "failed",
        pausedRunId,
      },
      { status: 409 },
    );
  }

  // 5. Verify workspace hasn't changed in a way that invalidates the approval
  try {
    const verified = await verifyProjectWorkspace(resolved.projectId, userId);
    if (verified.workspaceId !== resolved.workspaceId) {
      await settleResumedRunOutcome({
        record: resolved,
        userId,
        status: "failed",
        eventType: "run.failed",
        patch: { currentActivity: "Workspace changed since approval", failureCode: "WORKSPACE_CHANGED", failureMessage: "Workspace changed since approval" },
        logEvent: "approval:action_run_workspace_change_settle_failed",
      });
      return NextResponse.json(
        {
          error:
            "Workspace has changed since the approval was requested. Please retry the operation.",
          resolved: true,
          status: "failed",
          pausedRunId,
        },
        { status: 409 },
      );
    }
  } catch {
    await settleResumedRunOutcome({
      record: resolved,
      userId,
      status: "failed",
      eventType: "run.failed",
      patch: { currentActivity: "Workspace verification failed on resume", failureCode: "WORKSPACE_VERIFICATION_FAILED", failureMessage: "Workspace verification failed on resume" },
      logEvent: "approval:action_run_workspace_verify_settle_failed",
    });
    return NextResponse.json(
      { error: "Workspace verification failed on resume", resolved: true, status: "failed" },
      { status: 500 },
    );
  }

  // 5b. P0 R1 — validate the run's workspace checkpoint BEFORE the
  // claim. The paused record persists only the checkpointId; the
  // checkpoint row is the durable baseline the resumed run diffs
  // against. Two states that used to degrade silently are explicit,
  // recoverable failures now:
  //   - the record carries a checkpointFailure: creation was attempted
  //     at pause time and failed, so no baseline was ever created —
  //     the run reported itself non-resumable when it paused;
  //   - a checkpointId is recorded but its row no longer exists in a
  //     non-static workspace: the baseline is gone, and continuing on
  //     a fabricated empty SHA would settle the run on unverified
  //     evidence (the pre-R1 behavior at this site).
  // The remedy in both cases is the same: settle the run failed with
  // the reason and let the user restart the request, which creates a
  // fresh checkpoint. Static (gitless) workspaces never require a
  // checkpoint — creation is not applicable there and the gitless
  // read-back path verifies the run — so a stray recorded id keeps
  // the previous empty-SHA threading rather than blocking the resume.
  let resumeCheckpoint: { checkpointId: string; label: string; gitSha: string } | undefined;
  const checkpointRecord = resolved;
  const checkpointRefusal = async (failureCode: string, message: string) => {
    await settleResumedRunOutcome({
      record: checkpointRecord,
      userId,
      status: "failed",
      eventType: "run.failed",
      patch: { currentActivity: "Workspace checkpoint unavailable on resume", failureCode, failureMessage: message },
      logEvent: "approval:action_run_checkpoint_settle_failed",
    });
    return NextResponse.json(
      { error: message, resolved: true, status: "failed", pausedRunId },
      { status: 409 },
    );
  };
  if (resolved.checkpointFailure) {
    return checkpointRefusal(
      "CHECKPOINT_CREATION_FAILED",
      `This run cannot be resumed safely: its workspace checkpoint could not be created when it paused (${resolved.checkpointFailure}). Send the request again so the work restarts from a fresh checkpoint.`,
    );
  }
  if (resolved.checkpointId) {
    const checkpointRow = await getCheckpoint(resolved.checkpointId, userId).catch(() => null);
    if (checkpointRow) {
      resumeCheckpoint = {
        checkpointId: resolved.checkpointId,
        label: "pre-approval",
        gitSha: checkpointRow.gitSha,
      };
    } else if (transport.isStaticWorkspace === true) {
      resumeCheckpoint = {
        checkpointId: resolved.checkpointId,
        label: "pre-approval",
        gitSha: "",
      };
    } else {
      return checkpointRefusal(
        "CHECKPOINT_MISSING",
        "This run cannot be resumed safely: the workspace checkpoint recorded when it paused no longer exists, so there is no verified baseline to continue from. Send the request again so the work restarts from a fresh checkpoint.",
      );
    }
  }

  // 6. Mark the run as "processing" (atomic — prevents duplicate executions)
  // The claim mints this executor's fencing token: renewals and terminal
  // writes below are conditioned on it, so a superseded or stale-marked
  // executor can never overwrite the truth this claim owns.
  const executionToken = randomUUID();
  const started = await markRunProcessing(pausedRunId, userId, executionToken);
  if (!started) {
    // Another request already started the execution — return current status
    const current = await getPausedRun(pausedRunId, userId);
    return NextResponse.json({
      resolved: true,
      decision: "approved",
      status: current?.runStatus ?? "processing",
      pausedRunId,
      runStatus: current?.runStatus ?? "processing",
    }, { status: 202 });
  }

  // ── Approval-resume billing (ACC-01 F6) ──────────────────────────
  // The original turn's reservation was released in full when the run
  // paused, and this route historically performed no billing at all —
  // so approved work (in ACC-01: the approved edit and the approved
  // deploy) completed and charged nothing. The reserve itself happens
  // further below, after every pre-flight failure return; this handle +
  // settle closure are declared here so every terminal path of the
  // detached resume (including the stall watchdog) can settle it.
  // settleResumeBilling is idempotent: the first terminal path wins.
  let resumeBilling: ResumeBillingHandle | null = null;
  const settleResumeBilling = async (
    status: "completed" | "failed" | "cancelled",
    outputText: string,
  ): Promise<void> => {
    if (!resumeBilling) return;
    const handle = resumeBilling;
    resumeBilling = null;
    await settleResumeCredits(handle, {
      outputTokens: Math.ceil(outputText.length / 4),
      status,
    }).catch(() => undefined);
  };

  // Controlled retry, continued: the previous attempt's action_run is
  // terminal, and a terminal run cannot run again
  // (ACTION_RUN_TERMINAL_IMMUTABLE — this used to be a hard 503). Mint a
  // FRESH canonical run for this attempt and repoint the gate at it: one
  // run = one execution attempt, and the failed attempt stays as honest
  // history. This runs after the claim so a crash before the claim leaves
  // no orphan; a crash after the claim is reaped by the stale-run
  // detector, which settles whatever action_run_id the gate points at.
  if (retriedApproval) {
    // INV-010 lineage: the causal link (failed attempt -> retry attempt) is
    // recorded as a durable event on the new run — no schema change, no new
    // run model; the ordered action_events log is the lineage record. Null
    // for legacy rows that never had a canonical run: there is no causal
    // predecessor in the ledger to point at.
    const previousActionRunId = resolved.actionRunId ?? null;
    try {
      const retryRun = await createActionRun({
        userId,
        projectId: resolved.projectId,
        conversationId,
        kind: "agent",
        currentActivity: `Retrying approved ${resolved.toolId}`,
      });
      if (previousActionRunId) {
        await appendActionEvent({
          runId: retryRun.id,
          userId,
          type: "run.retry_of",
          payload: { causation_action_run_id: previousActionRunId },
        });
      }
      const repointed = await updatePausedRunActionRun(pausedRunId, userId, retryRun.id);
      if (!repointed) throw new Error("repoint failed");
      resolved = { ...resolved, actionRunId: retryRun.id };
    } catch (error) {
      studioLog("approval:retry_action_run_mint_failed", {
        conversationId,
        userId,
        pausedRunId,
        errorClass: error instanceof Error ? error.message : "unknown",
      });
      // The attempt never started: release the claim as failed so the gate
      // stays retry-eligible. The stale-run detector will settle the
      // orphaned fresh run when its (never-renewed) claim lapses.
      await releaseRunClaim(pausedRunId, userId, executionToken, "failed").catch(
        () => undefined,
      );
      return NextResponse.json(
        { error: "Retry could not start", code: "ACTION_RUNTIME_UNAVAILABLE" },
        { status: 503 },
      );
    }
  }

  if (resolved.actionRunId) {
    await attachActionRunToConversationTask(userId, conversationId, resolved.actionRunId)
      .catch((error) => studioLog("approval:task_attach_failed", {
        conversationId, actionRunId: resolved.actionRunId ?? undefined,
        errorClass: error instanceof Error ? error.message : "unknown",
      }));
  }

  // 7. Start the resumed execution DETACHED from this HTTP request.
  // Railway's long-running Node process keeps this promise alive after
  // the response is sent. The result is persisted to the DB so the client
  // can poll GET for completion.
  //
  // Lease + fence: the executor renews its lease every RUN_HEARTBEAT_MS,
  // carrying its last observed progress on the same write. If the renewal
  // reports the claim lost (stale/stall detector marked it, or a retry
  // claimed it), this executor is fenced — it aborts the loop at the next
  // step boundary and leaves the outcome to whoever owns the truth. A
  // thrown renewal is a transient DB error, not a fence: keep working.
  const abortController = new AbortController();
  let fenced = false;
  let lastProgressAt = new Date().toISOString();
  let lastProgressAtMs = Date.now();
  // Executor-side stall watchdog (2026-11-10): the read-path recovery in
  // paused-run-store only marks a no-progress run failed when someone
  // happens to READ the gate past RUN_STALL_MS — staging acceptance run
  // 42761179141 iteration 3 sat "processing" with zero progress events
  // for its whole observation window because nothing in the process ever
  // acted on the stall. The heartbeat is already running in-process, so
  // it enforces the same bound actively: on a stall trip this executor
  // fences itself, aborts the loop, and settles the run FAILED with the
  // reaper's own vocabulary (EXECUTION_STALLED / "Execution stalled (no
  // progress)"). The settle is claim-verified, and `fenced` makes the
  // loop's own .then/.catch write nothing if it ever returns.
  const STALL_MESSAGE = "Execution stalled (no progress)";
  let stallWatchdogFired = false;
  const settleStalledRun = async () => {
    studioLog("approval:resume_stall_watchdog_fired", {
      conversationId,
      userId,
      pausedRunId,
      actionRunId: resolved.actionRunId ?? undefined,
    });
    await writeResumedResultToTranscript({
      conversationId,
      userId,
      projectId: resolved.projectId,
      pausedRunId,
      status: "failed",
      content: STALL_MESSAGE,
    });
    try {
      await settleResumedRunOutcome({
        record: resolved,
        userId,
        status: "failed",
        eventType: "run.failed",
        patch: { currentActivity: STALL_MESSAGE, failureCode: "EXECUTION_STALLED", failureMessage: STALL_MESSAGE },
        executionToken,
        logEvent: "approval:action_run_stall_settle_failed",
      });
    } catch {
      await releaseRunClaim(pausedRunId, userId, executionToken, "failed").catch(
        () => undefined,
      );
    }
    // A stalled resume never completed its work — release the resume
    // reservation in full (ACC-01 F6).
    await settleResumeBilling("failed", "");
  };
  const heartbeat = setInterval(() => {
    void renewRunLease(pausedRunId, userId, executionToken, lastProgressAt)
      .then((alive) => {
        if (!alive) {
          fenced = true;
          abortController.abort();
          return;
        }
        if (!stallWatchdogFired && Date.now() - lastProgressAtMs > RUN_STALL_MS) {
          stallWatchdogFired = true;
          fenced = true;
          abortController.abort();
          clearInterval(heartbeat);
          void settleStalledRun();
        }
      })
      .catch(() => undefined);
  }, RUN_HEARTBEAT_MS);
  (heartbeat as NodeJS.Timeout).unref?.();
  // Zero-cost progress signal: SUBSTANTIVE loop events refresh the
  // timestamp the next heartbeat persists. Round 14: this used to
  // refresh on every event, so a wrap-up route-retry storm
  // (route_plan / model_routing / model_failed on repeat) refreshed
  // the stall clock forever while the loop went nowhere — the
  // watchdog above could never fire on exactly the runs it exists
  // for. Only events that prove the loop's state advanced count now
  // (isSubstantiveProgressEvent); a wedged loop stops producing
  // those — that is what separates "slow but working" from "alive
  // but stalled".
  const runProgress = new ProgressEmitter((event) => {
    if (!isSubstantiveProgressEvent(event)) return;
    lastProgressAt = new Date().toISOString();
    lastProgressAtMs = Date.now();
  });

  const actionContext = resolved.actionRunId
    ? {
        actionRunId: resolved.actionRunId,
        userId,
        conversationId,
        projectId: resolved.projectId,
      }
    : undefined;

  if (actionContext) {
    try {
      await transitionActionRunEventActivity({
        runId: actionContext.actionRunId,
        userId,
        status: "working",
        eventType: "approval.approved",
        payload: { pausedRunId, toolId: resolved.toolId },
        message: `Approval granted for ${resolved.toolId}`,
        patch: {
          approvalReference: pausedRunId,
          currentActivity: `Approval granted for ${resolved.toolId}`,
        },
      });
    } catch (error) {
      const message = "Durable task state could not be updated for the approved run";
      studioLog("approval:action_run_resume_transition_failed", {
        conversationId,
        userId,
        pausedRunId,
        actionRunId: actionContext.actionRunId,
        errorClass: error instanceof Error ? error.message : "unknown",
      });
      clearInterval(heartbeat);
      // The attempt never started: settle the canonical run as failed
      // best-effort so the ledger never sits non-terminal, then release
      // the claim so the gate stays retry-eligible.
      try {
        await settleResumedRunOutcome({
          record: resolved,
          userId,
          status: "failed",
          eventType: "run.failed",
          patch: { currentActivity: message, failureCode: "ACTION_RUNTIME_UNAVAILABLE", failureMessage: message },
          executionToken,
          logEvent: "approval:action_run_resume_transition_settle_failed",
        });
      } catch {
        await releaseRunClaim(pausedRunId, userId, executionToken, "failed").catch(
          () => undefined,
        );
      }
      return NextResponse.json({ error: message, code: "ACTION_RUNTIME_UNAVAILABLE" }, { status: 503 });
    }
  }

  // Re-reserve for the resumed segment (ACC-01 F6) — placed here, after
  // every pre-flight failure return, so a failed reserve never strands a
  // run that was never going to execute. Engages only when the original
  // turn billed (the helper looks up its billing run and no-ops for
  // legacy uncharged conversations). An insufficient balance fails the
  // resume honestly BEFORE any work runs: the user approved the action,
  // not free execution.
  const resumeInputTokens = Math.ceil(
    (resolved.systemPrompt.length +
      resolved.pausedMessages.reduce((sum, m) => {
        const content: unknown = (m as { content?: unknown }).content;
        return sum + (typeof content === "string" ? content.length : JSON.stringify(content ?? "").length);
      }, 0)) /
      4,
  );
  const resumeReserve = await reserveResumeCredits({
    clerkId: userId,
    conversationId,
    pausedRunId,
    estimatedInputTokens: resumeInputTokens,
  });
  if (resumeReserve.engaged && !resumeReserve.ok) {
    clearInterval(heartbeat);
    await writeResumedResultToTranscript({
      conversationId,
      userId,
      projectId: resolved.projectId,
      pausedRunId,
      status: "failed",
      content: resumeReserve.error,
    });
    try {
      await settleResumedRunOutcome({
        record: resolved,
        userId,
        status: "failed",
        eventType: "run.failed",
        patch: { currentActivity: "Task failed", failureCode: "BILLING_RESERVE_FAILED", failureMessage: resumeReserve.error },
        executionToken,
        logEvent: "approval:action_run_billing_reserve_settle_failed",
      });
    } catch {
      await releaseRunClaim(pausedRunId, userId, executionToken, "failed").catch(() => undefined);
    }
    return NextResponse.json(
      { error: resumeReserve.error, resolved: true, status: "failed", pausedRunId },
      { status: resumeReserve.status },
    );
  }
  if (resumeReserve.engaged) {
    resumeBilling = resumeReserve.handle;
  }

  // Static-workspace truth for the resumed run's tool-health filtering.
  // The initial run gets this from its canonical context; the resume must
  // re-derive it or the resumed loop re-advertises tools that cannot
  // execute in a static workspace (terminal, preview dev server). A
  // failed lookup falls back to undefined (pre-fix behavior), never to a
  // guessed value.
  const resumeProject = resolved.projectId
    ? await getProject(resolved.projectId, userId).catch(() => null)
    : null;

  // The resumed run's task scope, passed EXPLICITLY (round-8
  // diagnosis Q1, defense in depth): the persisted quality snapshot
  // is the run's own record of the kernel-classified scope. A
  // restored snapshot carries its scope by design, so this
  // pass-through is the backstop for the fresh-session branch (a
  // snapshot whose identity no longer matches is not restored) —
  // without it that branch re-derives the scope from prose via
  // classifyTaskScope, which has no media case, and a media run is
  // gated as a "standard" build. Deliberately NOT derived from the
  // gated tool: a build turn can pause on image.generate mid-build,
  // and only the kernel signal (recorded in the snapshot) may set
  // the scope — the tool that happened to gate proves nothing about
  // the turn.
  const resumeTaskScope: QualityTaskScope | undefined =
    resolved.qualityLoopState?.taskScope;

  // Media-only resume (round-8 diagnosis Q2): phase 1 disarms the
  // build-capability guard for a media turn (launch-flow: mediaOnly)
  // because the generation's persisted asset IS the deliverable —
  // image.generate is not a file-writing tool, so the guard's
  // "no successful file-writing operation" verdict is unreachable
  // truth for such a run and fired even when generation succeeded.
  // The resume mirrors that disarm when the run's recorded scope
  // is media AND no file-writing call succeeded before the pause.
  // An image-first BUILD keeps its guard twice over: its recorded
  // scope is the build scope the kernel classified (not media),
  // and any site writes it already landed show in priorToolCalls.
  const resumeMediaOnly =
    resumeTaskScope === "media" &&
    !(resolved.priorToolCalls ?? []).some(
      (call) => call.success && isFileWritingTool(call.toolId),
    );

  const resumeConfig: Partial<AgentLoopConfig> = {
    systemPrompt: resolved.systemPrompt,
    // Web browsing switch (Larry, 2026-12-11): the original send
    // persisted its browsing-off note into this prompt; derive the
    // hard tool gate from that record so a resumed run cannot gain
    // web tools the turn started without.
    webBrowsingEnabled: !resolved.systemPrompt.includes(
      "Web browsing is OFF for this turn",
    ),
    executionMode: resolved.executionMode,
    enableBuildFix: true,
    // Carry execution intent through the resume — kept separate from
    // requireToolCallOnFirstStep because that requirement is inert on
    // resume (the gated call that caused the pause already satisfied it).
    // Every paused run was dispatched on a V2 execution-required turn —
    // the useV2 gate only runs when routing.requiresExecution is true —
    // so a post-approval reply asking for approval in prose with no tool
    // call is a stall: nudge the model to emit the gated call (which
    // surfaces a real approval card), never accept it as a final answer.
    // The plan-mode exclusion still applies in the loop's derivation.
    executionRequested: true,
    signal: abortController.signal,
    userId,
    // The resumed run's target project name — its approval reasons
    // carry the same project-target prefix as the original run's
    // (approval-target.ts). Resolved from the paused run's own project,
    // never from client input.
    projectName: resumeProject?.name ?? undefined,
    isStaticWorkspace: resumeProject?.framework === "static" ? true : undefined,
    // Item 5a — persist the resumed loop's ProgressEvents to the parent
    // run's action_events log, the same Activity truth as the initial run.
    // resumeAgentLoopV2Inner spreads resume.config into cfg, so the hook
    // reaches the loop's persistence chain unchanged.
    persistEvent: actionContext
      ? makePersistProgressEvent({ runId: actionContext.actionRunId, userId })
      : undefined,
    // Conversation scope — injected into browser.start_session so the
    // resumed run reuses the live browser session from before the pause.
    conversationId,
    actionContext,
    // Build capability guard: a run that paused on a file-write approval is
    // a BUILD run. Resume with the guard enabled so a model that stops
    // writing files gets ruled out within 3 steps instead of burning the
    // run budget — the same protection the main loop gets via launch-flow.
    // A build run's first gate is routinely a NON-writing tool, though —
    // the golden journey pauses on image.stock before any file exists —
    // so tool type alone misses exactly those builds. Use the route's
    // existing build-intent test (the same one that enables the quality
    // loop below: act/auto mode with a project) as the second arming
    // condition, so an image-first build keeps its zero-write protection
    // across the resume. A media-only resume is the one exclusion
    // (resumeMediaOnly above): its deliverable is the persisted
    // generation, never a file write, so the guard could only ever
    // misread it — phase 1 disarms it for media turns the same way.
    // Deploy-gate resumes are the second exclusion (DEPLOY_GATE_TOOL_IDS):
    // their segment is deploy + verify, not file writes.
    buildCapabilityGuard:
      !resumeMediaOnly &&
      !DEPLOY_GATE_TOOL_IDS.has(resolved.toolId) &&
      (isFileWritingTool(resolved.toolId) ||
        shouldEnableQualityLoop(resolved.executionMode, resolved.projectId))
        ? { maxStepsWithoutFileWrite: 3 }
        : undefined,
    // Quality loop: resume with a fresh evidence session so the resumed
    // run is gated the same way (agent markers re-harvest from history).
    // AUTO resumes opt in too — an AUTO run pauses for deploy approval,
    // and the resumed run must stay gated through DEPLOY/VERIFY.
    qualityLoop: shouldEnableQualityLoop(resolved.executionMode, resolved.projectId)
      ? {
          enabled: true,
          runId: `resume:${pausedRunId}:${randomUUID()}`,
          projectId: resolved.projectId,
          userId,
          userRequest: String(
            resolved.pausedMessages.find(
              (m) => m.role === "user" && m.origin === undefined,
            )?.content ?? "",
          ).slice(0, 2000),
          state: resolved.qualityLoopState,
          // Explicit scope (see resumeTaskScope above): a restored
          // snapshot ignores it by design; a missing snapshot must
          // not fall back to prose classification.
          taskScope: resumeTaskScope,
        }
      : undefined,
  };

  // resumeCheckpoint was recovered and VALIDATED pre-claim (step 5b,
  // P0 R1): the checkpoint row's real pre-mutation git SHA, threaded
  // into the resume so computeWorkspaceChange diffs the whole run
  // instead of short-circuiting on an empty SHA (#551). A missing or
  // failed checkpoint in a non-static workspace already refused the
  // resume there — it never reaches this point.

  // Fire-and-forget with proper error handling — NOT a floating promise.
  // The .then/.catch chain persists the result/error to the DB.
  void resumeAgentLoopV2(
    {
      pausedMessages: resolved.pausedMessages,
      toolId: resolved.toolId,
      toolCallId: resolved.toolCallId,
      inputs: resolved.inputs, // Frozen from pause time — never from client
      decision: body.decision as "approved" | "rejected",
      rejectionReason: body.reason,
      config: resumeConfig,
      // Real pause-time counters — restarting these at 0 would hand the
      // resumed run a fresh budget/loop-detection state and let it repeat
      // work (or miss the "already mutated" signal) after approval.
      stepsUsedBeforePause: resolved.stepsUsed ?? 0,
      hadInterveningMutation: resolved.hadInterveningMutation ?? false,
      // The unexecuted remainder of the batch that hit the approval gate —
      // re-injected after the approved tool runs so approving one tool
      // cannot silently drop the rest of the batch.
      deferredToolCalls: resolved.deferredToolCalls,
      // Calls that already executed before the pause — including their
      // read-back evidence — seeded into the resumed run's log so the
      // verdict covers the whole mutation history.
      priorToolCalls: resolved.priorToolCalls,
      existingCheckpoint: resumeCheckpoint,
      // P0 R5: the paused run's stable logical identity — the resumed
      // segment adopts it as its metering identity and continues the
      // same observability record. Absent on legacy records.
      logicalRunId: resolved.logicalRunId,
      // Capability set for the resume execution gate. Resolved fresh here
      // from the same source of truth the initial loop used
      // (resolveAvailableCapabilities), so the approved tool cannot fail
      // closed as "incapable" after the user approved it.
      availableCapabilities: resolveAvailableCapabilities({ transport }),
      // ACC-07 build scope: the resumed run holds the authorization
      // when the run already held it at pause time, or when THIS
      // decision approves a scope-granting gate. A rejection grants
      // nothing.
      buildScopeApproved:
        resolved.buildScope?.authorized === true ||
        (body.decision === "approved" && resolved.buildScope?.grants === true),
      // Approval-pause cap: count carries across segments inside the
      // build_scope JSON (no migration).
      approvalPausesBeforePause: resolved.buildScope?.approvalPauses ?? 0,
    },
    transport,
    runProgress,
  )
    .then(async (result) => {
      if (fenced) {
        // Another owner marked the truth (stale/stall detector, or a
        // superseding claim). Whatever this loop produced is not the
        // record — write nothing, let the recorded outcome stand.
        return;
      }
      // The loop produced a result — that is progress. Reset the stall
      // window for the settlement tail (preview verify, transcript write,
      // nested-gate persist); the heartbeat keeps the lease alive through it.
      lastProgressAt = new Date().toISOString();
      lastProgressAtMs = Date.now();
      // Approval resume is a separate execution path from the initial
      // launch. Prove that an approved mutation really landed in the bound
      // workspace and restart/verify preview before marking the resumed run
      // complete. This closes the empty-project false-success gap where the
      // model's continuation text was persisted even though no runnable site
      // existed on disk.
      const successfulMutation = result.toolCalls.some((call) => call.mutating && call.success);
      const failedMutation = result.toolCalls.some((call) => call.mutating && !call.success);
      // The welcome-screen marker escape hatch exists for an edit to real
      // project files (the agent changed the starter or added real site
      // files while keeping the entry marker). A mutation that only drops
      // downloaded assets — e.g. an approved image.stock fetch into
      // assets/ — is not a site edit and must not waive the marker check:
      // the placeholder would then pass the artifact gate and the run
      // would report "completed" on an unbuilt site.
      const successfulSiteFileMutation = result.toolCalls.some((call) =>
        call.mutating &&
        call.success &&
        // site.compose/site.patch write index.html through files.write
        // internally — the log records the outer tool id, so they are not
        // covered by isFileWritingTool but are site-file mutations.
        (isFileWritingTool(call.toolId) ||
          call.toolId === "site.compose" ||
          call.toolId === "site.patch") &&
        (call.paths?.some((path) =>
          !/^assets?\//i.test(path.replace(/\\/g, "/").replace(/^(\.\/)+/, "")),
        ) ?? (call.toolId === "site.compose" || call.toolId === "site.patch")),
      );
      // Entry-file precision for the artifact gate: site.compose/site.patch
      // write the site entry by construction; file tools must declare an
      // entry path. Asset-only mutations (image.generate auto-insert into
      // assets/) never qualify — they must not waive the starter check.
      const successfulEntryFileMutation = result.toolCalls.some((call) =>
        call.mutating &&
        call.success &&
        (call.toolId === "site.compose" ||
          call.toolId === "site.patch" ||
          (call.paths ?? []).some(isRunnableEntryPath)),
      );
      let resumeFailure: string | undefined;
      let resumePreview: Awaited<ReturnType<typeof ensureProjectPreviewReady>> | null = null;
      if (!result.pendingApproval && !result.cancelled) {
        if (result.modelFailed && !result.completedWithWarning) {
          // The resumed loop stopped because the model itself failed
          // (provider routes exhausted, budget spent, upstream error).
          // Surface that real reason — letting the artifact gate run here
          // would mask it behind a misleading "no runnable entry file"
          // error even though the approved mutation may have succeeded.
          // Round 11 exception: when the loop settled
          // completedWithWarning, the deliverable had already landed and
          // passed the gate — the model failure hit only the closing
          // summary, so it is recorded as a contributor on the run
          // record (below), not promoted to the run's verdict.
          resumeFailure =
            result.modelFailureText ??
            `The resumed run could not complete: ${result.modelFailed}`;
        } else if (failedMutation && !successfulMutation) {
          // Name the failed call and its recorded error so the transcript
          // and run record carry the real reason (provider error, schema
          // rejection, transport) instead of only the generic sentence —
          // the 2026-11-08 staging acceptance died on an approved
          // image.generate whose Cloudflare payload rejection was
          // invisible in this message.
          const failedCall = [...result.toolCalls]
            .reverse()
            .find((call) => call.mutating && !call.success);
          const detail = failedCall
            ? ` (${failedCall.toolId}: ${failedCall.summary || "failed"})`
            : "";
          resumeFailure = `The approved workspace operation failed${detail}, so the project was not completed.`;
        } else if (successfulSiteFileMutation) {
          // The artifact/preview gate runs only for a SITE-FILE
          // mutation. The broader successfulMutation also fires for
          // asset-only mutations (an approved image.generate, an
          // image.stock fetch): those deliver a media file, not a
          // site, and subjecting them to the website artifact gate
          // failed a successful generation deterministically and
          // replaced its reply with the gate's error
          // (LION-RUN-DIAGNOSIS-2026-11-16 Q1/F1b). An asset-only
          // resumed run settles on its own tool result below.
          // Scope the artifact gate with the resumed run's own workspace
          // evidence: a "changed" diff proves the approved mutation landed,
          // so the welcome-screen marker check (which only detects stalled
          // *launches*) must not fail the run with "no real project files
          // were created". The run's own successful-mutation record is
          // passed as defense in depth for when the diff could not run
          // ("unknown") — it is NOT enough on its own: an affirmative
          // "unchanged" diff keeps the strict gate so a tool that lied
          // (or wrote to the wrong workspace) still fails honestly.
          resumePreview = await ensureProjectPreviewReady(
            transport,
            { workspaceChange: successfulSiteFileMutation ? result.workspaceChange ?? null : null, hadSuccessfulMutation: successfulSiteFileMutation, entryFileMutated: successfulEntryFileMutation, isStaticWorkspace: resumeConfig.isStaticWorkspace },
            undefined,
            actionContext,
          );
          if (!resumePreview.ok) {
            resumeFailure = resumePreview.error ?? "The project files were not runnable after approval.";
          }
        }
      } else if (result.pendingApproval && successfulSiteFileMutation) {
        // A nested approval is allowed to continue, but preview can already
        // be useful once the first file mutation has landed. Do not fail the
        // nested gate merely because a later file has not been written yet.
        // Site-file mutations only, for the same reason as the settled
        // branch above: an asset-only mutation has no site to preview.
        resumePreview = await ensureProjectPreviewReady(
          transport,
          { hadSuccessfulMutation: successfulSiteFileMutation, entryFileMutated: successfulEntryFileMutation, isStaticWorkspace: resumeConfig.isStaticWorkspace },
          undefined,
          actionContext,
        ).catch(() => null);
      }

      if (resumeFailure) {
        // The resumed segment failed — release its reservation (ACC-01 F6).
        await settleResumeBilling("failed", "");
        await writeResumedResultToTranscript({
          conversationId,
          userId,
          projectId: resolved.projectId,
          pausedRunId,
          status: "failed",
          content: resumeFailure,
        });
        // Canonical settle FIRST — the outcome is recorded on the action_run
        // (errors propagate; a silent divergence is worse than a loud
        // failure). The claim is verified and released inside. The
        // runResult carries EVERY failure contributor (round 11): the
        // headline reason above is the display choice, not the whole
        // record — a route failure must not erase a tool defect.
        await settleResumedRunOutcome({
          record: resolved,
          userId,
          status: "failed",
          eventType: "run.failed",
          patch: { currentActivity: "Task failed", failureCode: "TASK_FAILED", failureMessage: resumeFailure },
          runResult: {
            finalText: resumeFailure,
            stepsUsed: result.stepsUsed,
            toolCalls: result.toolCalls,
            cancelled: false,
            failureContributors: result.failureContributors,
            // P0 R4: the segment's model transitions ride the record.
            modelTransitions: result.modelTransitions,
            // P0 R5: …and so does the run's stable logical identity.
            logicalRunId: result.logicalRunId,
            // P0 R8: …and the publish it completed, correlated on
            // the same record by that identity.
            deployment: result.deployment ?? null,
          },
          executionToken,
          logEvent: "approval:action_run_failure_settle_failed",
        });
        return;
      }

      // The resumed run can hit a NEW approval gate. That handoff is
      // recorded below, AFTER the runResult is built, so the outer
      // attempt's outcome and the waiting_for_user transition land in ONE
      // atomic RPC (settleResumedRunOutcome) — never two writers.

      let qualityLoop = result.qualityLoop;
      let qualityLoopState = result.qualityLoopState;
      let finalText = result.finalText;
      // The boundary finale's verdict payload, captured here and
      // appended AFTER settlement below (Runs 13/14: appended before
      // settle, the terminal run.completed/run.failed event landed
      // after it, so Activity's last word was the raw terminal type
      // instead of the final verdict).
      let boundaryVerdictPayload: Record<string, unknown> | null = null;
      const appendBoundaryVerdict = async () => {
        if (!boundaryVerdictPayload || !resolved.actionRunId) return;
        const payload = boundaryVerdictPayload;
        boundaryVerdictPayload = null;
        try {
          await appendActionEvent({
            runId: resolved.actionRunId,
            userId,
            type: "agent.status",
            payload,
          });
        } catch (error) {
          studioLog("approval:quality_verdict_event_failed", {
            conversationId,
            userId,
            actionRunId: resolved.actionRunId,
            pausedRunId,
            errorClass: error instanceof Error ? error.message : "unknown",
          });
        }
      };

      // Preview startup is owned by the approval boundary, not by the agent
      // loop. Feed its real artifact/runtime result back into the same
      // canonical ledger before persisting the terminal run result. This is
      // what prevents a successful resumed run from reporting all stages as
      // pending merely because those events happened outside the LLM loop.
      if (qualityLoopState && successfulMutation) {
        const qualitySession = restoreQualityLoopSession(qualityLoopState);
        const previewUrl = resumeConfig.isStaticWorkspace
          ? `/api/preview/${encodeURIComponent(resolved.projectId)}/`
          : buildPreviewProxyUrl(transport.workspaceId, { userId, projectId: resolved.projectId });
        if (resumePreview?.ok) {
          noteBuildArtifacts(qualitySession, resumePreview.files);
          notePreviewReady(qualitySession, previewUrl);
          if (resumeConfig.isStaticWorkspace && resolved.actionRunId) {
            // The quality session is not the only ledger: the projection's
            // Preview facet reads the action-event log, and the static
            // branch of ensureProjectPreviewReady records no event there
            // (the non-static path emits via startAndWaitForPreview), so a
            // resumed static run kept whatever stale preview.failed an
            // earlier probe wrote. Persist the ready fact into the event
            // log so the facet can agree with the run's verdict.
            // Best-effort: the settle below must not fail over an event
            // write — the projection also reconciles facets against the
            // run's terminal status.
            try {
              await appendActionEvent({
                runId: resolved.actionRunId,
                userId,
                type: "preview.ready",
                payload: { success: true, previewUrl, label: "Preview ready" },
              });
            } catch (error) {
              studioLog("approval:preview_ready_event_failed", {
                conversationId,
                userId,
                actionRunId: resolved.actionRunId,
                pausedRunId,
                errorClass: error instanceof Error ? error.message : "unknown",
              });
            }
          }
        }
        // File the deployment the resumed run actually completed. The
        // approved project.deploy executed deployUserProject, which
        // persisted the snapshot and HTTP-verified the URL before
        // returning it — the ledger must see that machine evidence or
        // every approval-resumed deploy refuses as "missing deploy/
        // verify evidence" while the site is already live.
        // Prefer the run's recorded deployment outcome: it is extracted
        // from the deploy tool's structured result (status/urlVerified
        // already gated by readDeploymentOutcome), not from the
        // 200-char-truncated tool-call summary the regex fallback parses.
        const resumedDeployUrl =
          (typeof result.deployment?.publicUrl === "string" && result.deployment.publicUrl) ||
          resumedDeployPublicUrl(result.toolCalls);
        if (resumedDeployUrl) {
          noteDeployment(qualitySession, resumedDeployUrl);
          await verifyLiveUrl(qualitySession, resumedDeployUrl);
        }
        // The artifact read-back proof for TEST: the file the run wrote
        // is read back from the workspace and carries real content —
        // never filed on a failed or empty read.
        await fileResumedArtifactCheck(qualitySession, transport, resumePreview);
        const finale = finalizeQualityLoop(qualitySession, {
          deployRequested:
            resolved.toolId === "project.deploy" ||
            result.toolCalls.some((call) => call.toolId === "project.deploy") ||
            !!resumedDeployUrl,
        });
        qualityLoop = {
          verdict: finale.verdict,
          stages: finale.stages,
          designPasses: finale.designPasses,
        };
        qualityLoopState = snapshotQualityLoopSession(qualitySession);
        if (finale.verdict.ok) {
          // The resumed agent may have finalized before the approval-boundary
          // preview check completed. Remove only that stale machine-gate
          // suffix; never suppress ordinary model output or a failed gate.
          finalText = stripQualityVerdictSuffix(finalText);
        }
        // Run 13 follow-up (2026-12-22): persist THIS verdict — the
        // final one, computed after the boundary filed the preview
        // and read-back evidence — into the action-event log. Both
        // loop segments emitted their own quality_verdict events
        // BEFORE the boundary evidence existed, so they failed with
        // run/test "pending" and those stale failures were the
        // Activity log's last word on the gate while the closing
        // and banner (correctly, from this finale) said success —
        // Run 13's log read "Quality gate failed: … run (pending),
        // test (pending)" directly above a "Site ready!" banner.
        // The log must end with the verdict the run actually
        // settled on, in the same payload shape the loop's own
        // verdict events persist with. Best-effort, like the
        // preview.ready write above: a failed event write must not
        // fail the settlement.
        boundaryVerdictPayload = {
          kind: "quality_verdict",
          passed: finale.verdict.ok,
          missing: finale.verdict.missing,
          reason: finale.verdict.reason,
          label: finale.verdict.ok
            ? "Quality gate passed"
            : `Quality gate failed: ${finale.verdict.reason}`,
        };
      }

      if (!result.pendingApproval && qualityLoop && !qualityLoop.verdict.ok) {
        await diagLocalLog(
          `quality verdict failed: missing=${JSON.stringify(qualityLoop.verdict.missing)} reason=${qualityLoop.verdict.reason}`,
        );
      }
      const terminalFailure = result.failedHonestly ||
        (!result.pendingApproval && qualityLoop && !qualityLoop.verdict.ok
          ? `The build did not pass its quality checks; it is not complete. ${qualityLoop.verdict.reason}`
          : undefined);

      // Reflect the final outcome on the transcript BEFORE marking the run
      // completed — a poller that sees "completed" can then loadMessages
      // and get the real persisted result. An honest loop failure is
      // reported as failed, never completed. Round 14: if the writeback
      // still fails after its retry, say so in the log — the outcome
      // itself stays durable via settleResumedRunOutcome's RunResult
      // below; only the transcript rendering lags.
      const transcriptWritten = await writeResumedResultToTranscript({
        conversationId,
        userId,
        projectId: resolved.projectId,
        pausedRunId,
        status: result.cancelled
          ? "cancelled"
          : result.pendingApproval
            ? "awaiting_approval"
            : terminalFailure
              ? "failed"
              : "completed",
        content: (terminalFailure || finalText) || undefined,
      });
      if (!transcriptWritten) {
        studioLog("approval:settled_outcome_transcript_lagging", {
          conversationId,
          userId,
          pausedRunId,
        });
      }

      const runResult: RunResult = {
        finalText,
        stepsUsed: result.stepsUsed,
        toolCalls: result.toolCalls,
        // Round 11: all failure contributors ride the run record, on
        // completed runs too — the warning state must stay diagnosable.
        failureContributors: result.failureContributors,
        // P0 R4: the segment's model transitions (previous/current
        // model + fallback reasons) ride the run record too.
        modelTransitions: result.modelTransitions,
        // P0 R5: …and so does the run's stable logical identity.
        logicalRunId: result.logicalRunId,
        // P0 R8: …and the publish it completed — the deployment's
        // recorded outcome, correlated with billing by that identity.
        deployment: result.deployment ?? null,
        cancelled: result.cancelled,
        cancelReason: result.cancelReason,
        pendingApproval: result.pendingApproval
          ? {
              toolId: result.pendingApproval.toolId,
              // pausedRunId is attached below once the nested gate is
              // persisted — never write the key as undefined (the event
              // sanitizer must not turn it into the string "undefined").
              reason: result.pendingApproval.reason,
              userConstraints: result.pendingApproval.userConstraints,
            }
          : undefined,
        // Persist the quality-loop finale on the run record: the durable,
        // machine-readable answer to "was this good enough to ship?"
        qualityLoop: qualityLoop
          ? {
              verdict: qualityLoop.verdict,
              stages: qualityLoop.stages,
              designPasses: qualityLoop.designPasses,
            }
          : undefined,
        qualityLoopState,
      };

      // Nested-gate handoff: persist the new gate, then record the outer
      // attempt's outcome and the waiting_for_user transition in ONE atomic
      // RPC. The derived outcome (getRunOutcomeForPausedRun) reads the
      // approval.required event's payload.result and reports this gate as
      // completed with the nested gate's pausedRunId.
      if (result.pendingApproval) {
        let nestedPausedRunId: string | null = null;
        // A follow-up gate is only resumable when the pause carried its
        // full identity: tool id, the frozen call id, and the paused
        // conversation. A malformed pause cannot produce a working
        // Approve button — a pause without a tool identity produces an
        // approval card that names nothing and a gate that approves
        // nothing (golden 41962554092 observed runResult.pendingApproval
        // with no tool identity). Fail loudly instead of persisting a
        // gate the user could never resolve.
        const gate = result.pendingApproval;
        if (!gate.toolId || !gate.toolCallId || !gate.pausedMessages?.length) {
          const malformedError =
            `The follow-up approval could not be saved — send the request again to retry.`;
          studioLog("approval:nested_paused_run_malformed", {
            conversationId,
            userId,
            actionRunId: resolved.actionRunId ?? undefined,
            pausedRunId,
            gateId: pausedRunId,
            tool: gate.toolId ?? "missing",
            eventSource: "settle",
            hasPausedRunId: false,
            hasToolId: !!gate.toolId,
          });
          await settleResumeBilling("failed", "");
          await writeResumedResultToTranscript({
            conversationId,
            userId,
            projectId: resolved.projectId,
            pausedRunId,
            status: "failed",
            content: malformedError,
          });
          await settleResumedRunOutcome({
            record: resolved,
            userId,
            status: "failed",
            eventType: "run.failed",
            patch: { currentActivity: malformedError, failureCode: "APPROVAL_STATE_UNAVAILABLE", failureMessage: malformedError },
            executionToken,
            logEvent: "approval:action_run_nested_malformed_settle_failed",
          });
          return;
        }
        // Persist failures funnel through the same fail-loud path below.
        let nestedGateFailure: string | null = null;
        try {
          const nested = nestedGateFailure ? null : await createPausedRun({
            userId,
            conversationId,
            projectId: resolved.projectId,
            workspaceId: resolved.workspaceId,
            toolId: result.pendingApproval.toolId,
            toolCallId: result.pendingApproval.toolCallId,
            inputs: result.pendingApproval.inputs,
            reason: result.pendingApproval.reason,
            pausedMessages: result.pendingApproval.pausedMessages,
            executionMode: resolved.executionMode,
            systemPrompt: resolved.systemPrompt,
            // Persist the run baseline (the original run's first
            // pre-mutation checkpoint), not null: the next resume diffs
            // the whole run's work instead of reporting "unknown".
            checkpointId: result.baselineCheckpoint?.checkpointId ?? result.checkpoint?.checkpointId ?? null,
            // P0 R1: carry a checkpoint creation failure across the
            // nested gate the same way (see the messages route).
            checkpointFailure: result.checkpointFailure ?? null,
            // P0 R5: carry the run's stable logical identity across
            // the nested gate the same way.
            logicalRunId: result.logicalRunId ?? null,
            // P0 R6: carry the destructive-action card data across
            // the nested gate the same way.
            destructiveAction: result.pendingApproval.destructiveAction ?? null,
            actionRunId: resolved.actionRunId ?? null,
            qualityLoopState: result.pendingApproval.qualityLoopState,
            deferredToolCalls: result.pendingApproval.deferredToolCalls,
            stepsUsed: result.pendingApproval.stepsUsedAtPause,
            hadInterveningMutation: result.pendingApproval.hadInterveningMutationAtPause,
            // Carry the first gate's verified/contradicted call history —
            // omitting it writes prior_tool_calls: null, so the next
            // resume would lose every mutation proven across THIS gate.
            priorToolCalls: result.pendingApproval.priorToolCalls,
            // ACC-07 build scope, carried across the nested gate the
            // same way — omitting it would silently drop the scope.
            buildScope: {
              grants: result.pendingApproval.grantsBuildScope === true,
              authorized: result.pendingApproval.buildScopeApproved === true,
              approvalPauses: result.pendingApproval.approvalPausesAtPause ?? 0,
            },
          });
          nestedPausedRunId = nested?.id ?? null;
        } catch (nestedErr) {
          studioLog("approval:nested_paused_run_persist_failed", {
            conversationId,
            userId,
            tool: result.pendingApproval.toolId,
            errorClass: nestedErr instanceof Error ? nestedErr.message : "unknown",
          });
          nestedGateFailure ??=
            `The follow-up approval for \`${result.pendingApproval.toolId}\` could not be saved — send the request again to retry.`;
        }
        if (nestedGateFailure || !nestedPausedRunId) {
          // A nested gate that cannot be persisted is unresumable — the
          // client's Approve button would be a dead card (pausedRunId:
          // undefined). Fail the run loudly instead of completing it with
          // a broken gate.
          const nestedPersistError =
            nestedGateFailure ??
            `The follow-up approval for \`${result.pendingApproval.toolId}\` could not be saved — send the request again to retry.`;
          await settleResumeBilling("failed", "");
          await writeResumedResultToTranscript({
            conversationId,
            userId,
            projectId: resolved.projectId,
            pausedRunId,
            status: "failed",
            content: nestedPersistError,
          });
          await settleResumedRunOutcome({
            record: resolved,
            userId,
            status: "failed",
            eventType: "run.failed",
            patch: { currentActivity: nestedPersistError, failureCode: "APPROVAL_STATE_UNAVAILABLE", failureMessage: nestedPersistError },
            executionToken,
            logEvent: "approval:action_run_nested_settle_failed",
          });
          return;
        }
        runResult.pendingApproval = {
          toolId: result.pendingApproval.toolId,
          pausedRunId: nestedPausedRunId,
          reason: result.pendingApproval.reason,
          userConstraints: result.pendingApproval.userConstraints,
        };
        await settleResumedRunOutcome({
          record: resolved,
          userId,
          status: "waiting_for_user",
          eventType: "approval.required",
          patch: {
            approvalReference: nestedPausedRunId,
            currentActivity: `Approval required for ${result.pendingApproval.toolId}`,
          },
          runResult,
          executionToken,
          logEvent: "approval:action_run_nested_handoff_settle_failed",
        });
        await appendBoundaryVerdict();
        // Forensic signal: proves the persisted handoff carried the new
        // gate's id at settle time — paired with the derivation log, it
        // separates a malformed write from a malformed read.
        studioLog("approval:nested_handoff_settled", {
          conversationId,
          userId,
          actionRunId: resolved.actionRunId ?? undefined,
          pausedRunId,
          gateId: pausedRunId,
          nestedPausedRunId,
          tool: result.pendingApproval.toolId,
          eventSource: "settle",
          hasPausedRunId: true,
          hasToolId: true,
        });
        // This segment ends paused again, not completed — release its
        // reservation in full; the NEXT resume re-reserves for its own
        // segment (ACC-01 F6). A segment is only charged when it reaches
        // a completed terminal state.
        await settleResumeBilling("failed", "");
        return true;
      }

      // Terminal outcome: one atomic write of status + outcome event
      // carrying the RunResult. An honest loop failure is reported as
      // failed, never completed.
      const honestFailure = terminalFailure;
      // Settle the resume reservation at the same truth (ACC-01 F6):
      // completed segments charge, failed/cancelled segments release.
      await settleResumeBilling(
        result.cancelled ? "cancelled" : honestFailure ? "failed" : "completed",
        finalText,
      );
      await settleResumedRunOutcome({
        record: resolved,
        userId,
        status: result.cancelled ? "cancelled" : honestFailure ? "failed" : "completed",
        eventType: result.cancelled ? "run.cancelled" : honestFailure ? "run.failed" : "run.completed",
        patch: {
          currentActivity: result.cancelled
            ? "Task cancelled by user"
            : honestFailure
              ? "Task failed"
              : "Task completed",
          approvalReference: null,
          failureCode: honestFailure ? "TASK_FAILED" : null,
          // PR #1114 Greptile thread 2: record the PRIMARY failure
          // reason (contributors first) as the durable failureMessage —
          // the messages GET re-attaches it to the failed message on
          // reload, so a resume-path failure keeps its reason. Falls
          // back to the honest-failure text when no contributor was
          // recorded.
          failureMessage: honestFailure
            ? primaryFailureReason(result) ?? honestFailure.slice(0, 500)
            : null,
        },
        runResult,
        executionToken,
        logEvent: result.cancelled
          ? "approval:action_run_cancel_settle_failed"
          : "approval:action_run_complete_settle_failed",
      });
      // Final verdict persisted last in Activity, after the terminal
      // run.* event (Runs 13/14 ordering defect).
      await appendBoundaryVerdict();
      return true;
    })
    .catch(async (err) => {
      if (fenced) return;
      // The resumed segment errored — release its reservation (ACC-01 F6).
      await settleResumeBilling("failed", "");
      const message = err instanceof Error ? err.message : "Resume failed";
      await writeResumedResultToTranscript({
        conversationId,
        userId,
        projectId: resolved.projectId,
        pausedRunId,
        status: "failed",
        content: `The resumed run failed: ${message}`,
      });
      // Last-resort settle. Best-effort because we are already handling a
      // failure: if the canonical write fails too, the claim is released
      // so the gate stays retry-eligible, and the stale-run detector
      // settles the ledger when the lease lapses.
      try {
        await settleResumedRunOutcome({
          record: resolved,
          userId,
          status: "failed",
          eventType: "run.failed",
          patch: { currentActivity: "Task failed", failureCode: "TASK_FAILED", failureMessage: message },
          executionToken,
          logEvent: "approval:action_run_exception_settle_failed",
        });
      } catch {
        await releaseRunClaim(pausedRunId, userId, executionToken, "failed").catch(
          () => undefined,
        );
      }
    })
    .finally(() => {
      // The executor's work — loop and settlement tail — is done either
      // way; stop proving liveness. A fenced executor dies here too.
      clearInterval(heartbeat);
    });

  // 8. Return 202 Accepted immediately — the execution continues in the background
  return NextResponse.json({
    resolved: true,
    decision: "approved",
    status: "processing",
    pausedRunId,
    runStatus: "processing",
  }, { status: 202 });
}

/**
 * GET /api/studio/conversations/[conversationId]/approvals/[pausedRunId]
 * Get the status of a paused run, including async execution state.
 *
 * Returns:
 *   - status: "pending" | "approved" | "rejected" | "expired"
 *   - runStatus: null | "processing" | "completed" | "failed"
 *   - runResult: the resumed execution result (when completed)
 *   - runError: error message (when failed)
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ conversationId: string; pausedRunId: string }> },
) {
  const { userId } = await auth(req);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { conversationId, pausedRunId } = await params;
  const pausedRun = await getPausedRun(pausedRunId, userId);
  if (!pausedRun) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  if (pausedRun.conversationId !== conversationId) {
    return NextResponse.json({ error: "Conversation mismatch" }, { status: 403 });
  }

  // Execution outcome is derived from the canonical action_run — the
  // paused run's own run_* fields are claim bookkeeping, never the truth.
  const outcome = await getRunOutcomeForPausedRun(pausedRun, userId);

  return NextResponse.json({
    id: pausedRun.id,
    toolId: pausedRun.toolId,
    inputs: pausedRun.inputs,
    reason: pausedRun.reason,
    status: pausedRun.status,
    expiresAt: pausedRun.expiresAt,
    createdAt: pausedRun.createdAt,
    runStatus: outcome.runStatus,
    runResult: outcome.runResult,
    runError: outcome.runError,
    runStartedAt: outcome.runStartedAt,
    runCompletedAt: outcome.runCompletedAt,
  });
}

/**
 * Extract the verified live URL from a completed project.deploy call in a
 * resumed run's tool log. The log carries the JSON-encoded tool result in
 * `summary`; only a successful call with a real http(s) URL counts.
 */
function resumedDeployPublicUrl(
  toolCalls: Array<{ toolId: string; success: boolean; summary?: string }> | undefined,
): string | null {
  for (const call of toolCalls ?? []) {
    if (call.toolId !== "project.deploy" || call.success !== true) continue;
    const summary = String(call.summary ?? "");
    const url = summary.match(/"(?:liveUrl|publicUrl)"\s*:\s*"(https?:\/\/[^"]+)"/)?.[1];
    if (url) return url;
  }
  return null;
}

/**
 * File TEST evidence only on a real read-back: the artifact the run wrote
 * is read from the workspace and must contain non-trivial content. An
 * unreadable or empty file files nothing — the gate keeps its honesty.
 */
/** Round 14: a sandbox read in the settle path gets a hard bound. */
const RESUMED_ARTIFACT_READ_TIMEOUT_MS = 10_000;

async function fileResumedArtifactCheck(
  qualitySession: Parameters<typeof noteStaticArtifactCheck>[0],
  transport: { readFile(path: string): Promise<{ content: string } | string> },
  resumePreview: { files?: string[] } | null,
): Promise<void> {
  try {
    const candidate = (resumePreview?.files ?? []).find((f) => /\.(html?|css|js)$/i.test(f)) ?? "index.html";
    // Round 14: this read sits between the loop's return and the
    // settlement writes. It used to be unbounded, so a hung sandbox
    // read blocked settlement exactly like a hung checkpoint did.
    // A timeout lands in the same honest bucket as a failed read:
    // contentMatches null — the gate files nothing it could not see.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      transport.readFile(candidate),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("artifact read timed out")),
          RESUMED_ARTIFACT_READ_TIMEOUT_MS,
        );
        (timer as { unref?: () => void }).unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    // Run 13 (2026-12-21): this check used to file contentMatches from
    // `content.length > 200` — a length guess recorded in the ledger as
    // "content matches the written file", which let the boundary's
    // re-finalized verdict pass TEST on evidence that verified nothing.
    // This route holds no written-bytes hash to compare against, so it
    // files NO match claim: TEST evidence now comes only from the
    // loop's own verified read-backs (noteReadBackToSession, which
    // covers site.compose / site.patch anchor verification as well as
    // file edits). The bounded read stays — it proves the artifact is
    // readable at the boundary and keeps the timeout behavior — but a
    // readable file is not a verified match, and the gate files
    // nothing it could not see.
    noteStaticArtifactCheck(qualitySession, {
      path: candidate,
      contentMatches: null,
    });
  } catch {
    noteStaticArtifactCheck(qualitySession, { path: "index.html", contentMatches: null });
  }
}
