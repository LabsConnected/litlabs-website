/**
 * Paused Run Store — server-side persistence for V2 agent loop runs that
 * paused for ACT-mode approval.
 *
 * Security properties:
 * - Never trusts client-supplied paused state. All state is server-verified.
 * - Approvals are single-use: once resolved, they cannot be replayed.
 * - Approvals expire after APPROVAL_TTL_MS.
 * - Tool arguments are frozen at pause time. The approve endpoint cannot
 *   replace them.
 * - On resume, user ownership and workspace state are re-verified.
 *
 * Async execution:
 * - After approval, the resumed agent loop runs detached from the HTTP
 *   request. The run's EXECUTION OUTCOME lives exclusively on the parent
 *   action_run (action_runs + ordered action_events) — this store never
 *   records it. run_status / execution_token / lease_expires_at on this
 *   table are the RESUME-CLAIM lifecycle (NULL → 'processing' → terminal),
 *   i.e. which executor currently owns the right to settle the run, not
 *   what the run's state is. Consumers asking "what is the run's state?"
 *   must read the canonical action_run (see getRunOutcomeForPausedRun).
 * - A claimed run is lease-owned: the executor renews lease_expires_at
 *   every RUN_HEARTBEAT_MS and carries its last observed progress on the
 *   same write. A dead process provably lapses in ≤ RUN_LEASE_MS; a live
 *   process working past the old age wall is never condemned.
 * - Claim release is fenced on execution_token, so a superseded or
 *   stale-marked executor cannot overwrite the truth — and a fenced
 *   executor learns it lost the claim on its next beat and aborts.
 * - Runs that provably died (lease expired) or genuinely stalled
 *   (RUN_STALL_MS without progress) are marked failed on read; only a
 *   run whose lease has lapsed may be reset and re-driven. The reaper
 *   settles the canonical action_run too, so a reaped run can never leave
 *   the run ledger non-terminal while the gate says failed.
 */

import "server-only";

import { studioLog } from "@/lib/studio/logger";
import { supabaseAdmin } from "@/lib/supabase";
import {
  createActionRun,
  getActionRun,
  isTerminalActionRunStatus,
  listActionEvents,
  patchActionRun,
  transitionActionRun,
} from "@/lib/action-runtime";
import type { LLMMessage, ModelTransitionRecord } from "./llm-tool-calling";
import type { DestructiveActionAssessment } from "./destructive-action";
import type { CompletedDeployment, DeferredToolCall } from "./agent-loop-v2";
import type { QualityFinale, QualityLoopSnapshot } from "./quality-loop-flow";
import type { RunFailureContributor } from "./run-settlement";

/**
 * How long a human has to decide on an approval gate.
 *
 * 30 minutes: generous on purpose. Approvals arrive on a phone — the user
 * may be mid-task, on a call, or away from the screen. A 5-minute TTL
 * expired gates before people could act, and every expiry dead-ended the
 * run ("send the request again"). The gate stays single-use and
 * server-authoritative; only the decision window is humane.
 */
const APPROVAL_TTL_MS = 30 * 60 * 1000; // 30 minutes
const TABLE = "agent_paused_runs";

/** A run that has been "processing" longer than this is considered stale
 *  (the process likely restarted). The GET endpoint marks it as failed.
 *  Only applies to rows with no lease — lease-bearing executors prove
 *  liveness continuously and are judged by lease expiry + progress, not age. */
export const RUN_STALE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Executor lease for a resumed run. The detached executor renews
 * lease_expires_at = now + RUN_LEASE_MS every RUN_HEARTBEAT_MS, so a live
 * process keeps its lease ~3 beats ahead. A dead process stops renewing and
 * the lease lapses in ≤90s — provable death, an order of magnitude faster
 * than the legacy 10-minute age guess.
 */
export const RUN_LEASE_MS = 90_000;
export const RUN_HEARTBEAT_MS = 30_000;

/**
 * Genuine-stall detector: the executor's lease can stay fresh (process
 * alive, event loop healthy) while the agent loop itself is wedged — a hung
 * provider call, a repair-loop livelock. Progress events update
 * last_progress_at on every heartbeat; if it stops advancing for this long
 * while the lease is fresh, the run is stalled, not working.
 *
 * Enforcement is layered. The approvals route's heartbeat watchdog acts on
 * this bound in-process (settling the run EXECUTION_STALLED) — that is the
 * primary path, because it needs no reader. The read-path recovery below
 * (recoverStaleRun) is the backstop for executors whose process died
 * before their watchdog could fire.
 *
 * History: this was originally sized ABOVE the loop's maxRuntimeMs
 * (10 min) so the graceful runtime budget always won. PR #455 raised
 * maxRuntimeMs to 30 min for long builds; a run that is MAKING progress
 * is never condemned by this bound at any size, so the stall bound now
 * intentionally fires first for a run that produces nothing — no-progress
 * is the defect this detector exists for, not elapsed time.
 */
export const RUN_STALL_MS = 12 * 60 * 1000;

export type RunStatus = "processing" | "completed" | "failed" | null;

export interface RunResult {
  finalText: string;
  stepsUsed: number;
  toolCalls: Array<{
    toolId: string;
    success: boolean;
    summary: string;
    mutating: boolean;
    /** Workspace paths the call declared it would affect, when declared. */
    paths?: string[];
    /** Read-back verification of a reported mutation — see ToolCallEvidence. */
    persisted?: boolean;
  }>;
  cancelled: boolean;
  cancelReason?: string;
  pendingApproval?: {
    toolId: string;
    pausedRunId?: string;
    reason: string;
    userConstraints?: string[];
  };
  /**
   * Round 11: every failure observed during the run (failed tool calls,
   * unknown workspace verification, honest failure, model/route
   * failure), recorded whether or not it decided the outcome — a
   * capacity failure must not mask a tool defect in the record.
   * Optional for backwards compatibility.
   */
  failureContributors?: RunFailureContributor[];
  /**
   * P0 R4 (audit D6): the run's model transitions — previous model,
   * current model, fallback reason, and the sanitized provider
   * failures behind each change. Persisted inside the result JSON
   * (additive, no migration). Optional for backwards compatibility.
   */
  modelTransitions?: ModelTransitionRecord[];
  /**
   * P0 R5: the run's stable logical identity, echoed on the result so
   * a nested pause can persist it on the next paused-run record and
   * the chain of segments keeps one identity. Additive (result JSON).
   */
  logicalRunId?: string;
  /**
   * P0 R8: the completed deployment's recorded outcome (deployment
   * id, URLs, status, URL verification, reuse) for the publish this
   * segment of the run completed — recorded beside logicalRunId so
   * the publishing operation correlates with its billing record on
   * the one run record. Null when the segment published nothing.
   * Additive (result JSON, no migration).
   */
  deployment?: CompletedDeployment | null;
  /**
   * Quality-loop finale for ACT-mode runs that opted into the gated loop.
   * Durably persists the machine-readable answer to "is this actually good
   * enough to ship?" (verdict + per-stage evidence state) on the run
   * record. Optional for backwards compatibility — runs recorded before
   * the quality loop existed simply lack it.
   */
  qualityLoop?: Pick<QualityFinale, "verdict" | "stages" | "designPasses">;
  /** Evidence ledger captured before a pause, including pending observations. */
  qualityLoopState?: QualityLoopSnapshot;
}

export interface PausedRunRecord {
  id: string;
  userId: string;
  conversationId: string;
  projectId: string;
  workspaceId: string;
  toolId: string;
  toolCallId: string;
  inputs: Record<string, unknown>;
  reason: string;
  pausedMessages: LLMMessage[];
  executionMode: "plan" | "act" | "auto";
  systemPrompt: string;
  checkpointId: string | null;
  /**
   * P0 R1: the workspace-checkpoint creation error recorded when this
   * run paused, when creation was attempted for the run's baseline and
   * failed. A resume MUST refuse a run carrying it — there is no
   * verified baseline to continue from. Absent means no failed attempt
   * was recorded (checkpoint created, never attempted, or not
   * applicable in a static/gitless workspace). Absent on legacy rows
   * and before the migration is applied.
   */
  checkpointFailure?: string;
  /**
   * P0 R6: the destructive-action card data for THIS gate, when the
   * gated tool is destructive (destructive-action.ts): exact target,
   * operation, affected dependencies, blocked status, consequences,
   * recovery availability, and available actions — the payload the
   * client renders the founder's approval-card standard from. Absent
   * for non-destructive gates, legacy rows, and before the migration
   * is applied.
   */
  destructiveAction?: DestructiveActionAssessment;
  /**
   * P0 R5: the run's ONE stable logical identity (audit D7). Minted by
   * the initial segment (its metering run id — in production the
   * billing agent run id the route threads through the metering
   * context) and carried across every pause/resume so billing,
   * action, paused, and metering records correlate to the same run
   * and resumed segments continue the same observability record.
   * Absent on legacy rows and before the migration is applied —
   * resumes then derive a segment-local identity exactly as before.
   */
  logicalRunId?: string;
  /** Durable parent ActionRun this approval gate belongs to. */
  actionRunId: string | null;
  status: "pending" | "approved" | "rejected" | "expired";
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
  // Async execution tracking (null when not yet started)
  runStatus: RunStatus;
  runResult: RunResult | null;
  runError: string | null;
  runStartedAt: string | null;
  runCompletedAt: string | null;
  /**
   * Fencing token minted at claim time. Renewals and terminal writes are
   * conditioned on it, so a superseded executor (or a stale-marked zombie)
   * can never overwrite the truth owned by the current claim.
   */
  executionToken: string | null;
  /** Executor-owned deadline — renewed while the process is alive. */
  leaseExpiresAt: string | null;
  /**
   * Last time the executor observed real progress (a step/tool event),
   * carried on each heartbeat. Fresh lease + frozen progress = wedged loop.
   */
  lastProgressAt: string | null;
  qualityLoopState?: QualityLoopSnapshot;
  /**
   * The unexecuted remainder of the tool batch that hit the approval gate,
   * captured at pause time and re-injected after the approved tool runs on
   * resume. Absent (legacy rows) means "no deferred calls recorded".
   */
  deferredToolCalls?: DeferredToolCall[];
  /** Steps used before the pause — resume continues the budget from here. */
  stepsUsed?: number;
  /** Whether any mutation had executed before the pause. */
  hadInterveningMutation?: boolean;
  /**
   * Tool calls that already executed BEFORE the pause, including their
   * declared paths and read-back persisted flags. Resume seeds this back
   * into the run's evidence log so completion verification sees the whole
   * mutation history — a contradicted pre-pause claim can never be masked
   * by a post-resume verified call. Absent on legacy rows (pre-dating the
   * column) and on rows created before the migration is applied.
   */
  priorToolCalls?: RunResult["toolCalls"];
  /**
   * ACC-07 build-scope state (build-scope.ts): `grants` — approving
   * this gate grants the run's build scope; `authorized` — the run
   * already held build scope when it paused. Absent on legacy rows
   * and before the migration is applied (treated as no scope).
   */
  buildScope?: { grants: boolean; authorized: boolean; approvalPauses?: number };
}

interface PausedRunRow {
  id: string;
  user_id: string;
  conversation_id: string;
  project_id: string;
  workspace_id: string;
  tool_id: string;
  tool_call_id: string;
  inputs: Record<string, unknown>;
  reason: string;
  paused_messages: LLMMessage[];
  execution_mode: string;
  system_prompt: string;
  checkpoint_id: string | null;
  checkpoint_failure?: string | null;
  destructive_action?: DestructiveActionAssessment | null;
  logical_run_id?: string | null;
  action_run_id?: string | null;
  status: string;
  created_at: string;
  expires_at: string;
  resolved_at: string | null;
  run_status: string | null;
  run_result: RunResult | null;
  run_error: string | null;
  run_started_at: string | null;
  run_completed_at: string | null;
  execution_token?: string | null;
  lease_expires_at?: string | null;
  last_progress_at?: string | null;
  quality_loop_state?: QualityLoopSnapshot | null;
  deferred_tool_calls?: DeferredToolCall[] | null;
  steps_used?: number | null;
  had_intervening_mutation?: boolean | null;
  prior_tool_calls?: RunResult["toolCalls"] | null;
  build_scope?: { grants: boolean; authorized: boolean } | null;
}

function rowToRecord(row: PausedRunRow): PausedRunRecord {
  return {
    id: row.id,
    userId: row.user_id,
    conversationId: row.conversation_id,
    projectId: row.project_id,
    workspaceId: row.workspace_id,
    toolId: row.tool_id,
    toolCallId: row.tool_call_id,
    inputs: row.inputs,
    reason: row.reason,
    pausedMessages: row.paused_messages,
    executionMode: row.execution_mode as "plan" | "act" | "auto",
    systemPrompt: row.system_prompt,
    checkpointId: row.checkpoint_id,
    checkpointFailure: row.checkpoint_failure ?? undefined,
    destructiveAction: row.destructive_action ?? undefined,
    logicalRunId: row.logical_run_id ?? undefined,
    actionRunId: row.action_run_id ?? null,
    status: row.status as PausedRunRecord["status"],
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    resolvedAt: row.resolved_at,
    runStatus: (row.run_status as RunStatus) ?? null,
    runResult: row.run_result ?? null,
    runError: row.run_error ?? null,
    runStartedAt: row.run_started_at ?? null,
    runCompletedAt: row.run_completed_at ?? null,
    executionToken: row.execution_token ?? null,
    leaseExpiresAt: row.lease_expires_at ?? null,
    lastProgressAt: row.last_progress_at ?? null,
    qualityLoopState: row.quality_loop_state ?? undefined,
    deferredToolCalls: row.deferred_tool_calls ?? undefined,
    stepsUsed: row.steps_used ?? undefined,
    hadInterveningMutation: row.had_intervening_mutation ?? undefined,
    priorToolCalls: row.prior_tool_calls ?? undefined,
    buildScope: row.build_scope ?? undefined,
  };
}

export async function createPausedRun(input: {
  userId: string;
  conversationId: string;
  projectId: string;
  workspaceId: string;
  toolId: string;
  toolCallId: string;
  inputs: Record<string, unknown>;
  reason: string;
  pausedMessages: LLMMessage[];
  executionMode: "plan" | "act" | "auto";
  systemPrompt: string;
  checkpointId: string | null;
  /** Durable parent ActionRun to resume under the same execution context. */
  actionRunId?: string | null;
  qualityLoopState?: QualityLoopSnapshot;
  deferredToolCalls?: DeferredToolCall[];
  stepsUsed?: number;
  hadInterveningMutation?: boolean;
  /** Pre-pause tool-call evidence — see PausedRunRecord.priorToolCalls. */
  priorToolCalls?: RunResult["toolCalls"];
  /** ACC-07 build-scope state — see PausedRunRecord.buildScope. */
  buildScope?: { grants: boolean; authorized: boolean; approvalPauses?: number };
  /** P0 R1 checkpoint creation failure — see PausedRunRecord.checkpointFailure. */
  checkpointFailure?: string | null;
  /** P0 R6 destructive-action card data — see PausedRunRecord.destructiveAction. */
  destructiveAction?: DestructiveActionAssessment | null;
  /** P0 R5 stable logical run identity — see PausedRunRecord.logicalRunId. */
  logicalRunId?: string | null;
}): Promise<PausedRunRecord> {
  if (!supabaseAdmin) throw new Error("Database not available");

  const now = new Date();
  const expiresAt = new Date(now.getTime() + APPROVAL_TTL_MS);

  const baseRow = {
      user_id: input.userId,
      conversation_id: input.conversationId,
      project_id: input.projectId,
      workspace_id: input.workspaceId,
      tool_id: input.toolId,
      tool_call_id: input.toolCallId,
      inputs: input.inputs,
      reason: input.reason,
      paused_messages: input.pausedMessages,
      execution_mode: input.executionMode,
      system_prompt: input.systemPrompt,
      checkpoint_id: input.checkpointId,
      action_run_id: input.actionRunId ?? null,
      status: "pending",
      created_at: now.toISOString(),
      expires_at: expiresAt.toISOString(),
      resolved_at: null,
      quality_loop_state: input.qualityLoopState ?? null,
      deferred_tool_calls: input.deferredToolCalls ?? null,
      steps_used: input.stepsUsed ?? null,
      had_intervening_mutation: input.hadInterveningMutation ?? null,
  };

  let { data, error } = await supabaseAdmin
    .from(TABLE)
    .insert({
      ...baseRow,
      prior_tool_calls: input.priorToolCalls ?? null,
      build_scope: input.buildScope ?? null,
      checkpoint_failure: input.checkpointFailure ?? null,
      destructive_action: input.destructiveAction ?? null,
      logical_run_id: input.logicalRunId ?? null,
    })
    .select()
    .single();

  if (error && /destructive_action/.test(error.message ?? "")) {
    // P0 R6 migration not applied yet — degrade to the pre-column
    // behavior (the card data is not persisted; the gate itself still
    // carries it in its reason text) rather than breaking pauses.
    ({ data, error } = await supabaseAdmin
      .from(TABLE)
      .insert({
        ...baseRow,
        prior_tool_calls: input.priorToolCalls ?? null,
        build_scope: input.buildScope ?? null,
        checkpoint_failure: input.checkpointFailure ?? null,
        logical_run_id: input.logicalRunId ?? null,
      })
      .select()
      .single());
  }

  if (error && /logical_run_id/.test(error.message ?? "")) {
    // P0 R5 migration not applied yet — degrade to the pre-column
    // behavior (the identity is not persisted; resumes derive a
    // segment-local one, as before) rather than breaking pauses.
    ({ data, error } = await supabaseAdmin
      .from(TABLE)
      .insert({
        ...baseRow,
        prior_tool_calls: input.priorToolCalls ?? null,
        build_scope: input.buildScope ?? null,
        checkpoint_failure: input.checkpointFailure ?? null,
      })
      .select()
      .single());
  }

  if (error && /checkpoint_failure/.test(error.message ?? "")) {
    // P0 R1 migration not applied yet — degrade to the pre-column
    // behavior (the failure is not persisted; resume falls back to
    // checkpointId validation) rather than breaking pauses.
    ({ data, error } = await supabaseAdmin
      .from(TABLE)
      .insert({
        ...baseRow,
        prior_tool_calls: input.priorToolCalls ?? null,
        build_scope: input.buildScope ?? null,
      })
      .select()
      .single());
  }

  if (error && /build_scope/.test(error.message ?? "")) {
    // ACC-07 migration not applied yet — degrade to the pre-column
    // behavior (approvals ask per step, as before) rather than
    // breaking pauses.
    ({ data, error } = await supabaseAdmin
      .from(TABLE)
      .insert({ ...baseRow, prior_tool_calls: input.priorToolCalls ?? null })
      .select()
      .single());
  }

  if (error && /prior_tool_calls/.test(error.message ?? "")) {
    // Migration not applied yet — degrade to the pre-column behavior
    // (resume sees only post-resume evidence) rather than breaking pauses.
    ({ data, error } = await supabaseAdmin
      .from(TABLE)
      .insert(baseRow)
      .select()
      .single());
  }

  if (error || !data) {
    throw new Error(`Failed to create paused run: ${error?.message ?? "unknown"}`);
  }

  return rowToRecord(data as PausedRunRow);
}

/**
 * A pending row past its TTL is dead — flip it to "expired" durably and
 * return the truthful status. Without this, a never-decided gate reports
 * "pending" forever (no sweep calls expireStaleRuns), so the GET poll
 * endpoint and the client watcher never converge and the approval card
 * stays mounted on a gate that can no longer be actioned.
 */
async function expireIfStale(record: PausedRunRecord): Promise<PausedRunRecord> {
  if (record.status !== "pending" || !supabaseAdmin) return record;
  if (new Date(record.expiresAt).getTime() >= Date.now()) return record;

  const now = new Date().toISOString();
  await supabaseAdmin
    .from(TABLE)
    .update({ status: "expired", resolved_at: now })
    .eq("id", record.id)
    .eq("status", "pending");
  return { ...record, status: "expired", resolvedAt: now };
}

/**
 * Expired-gate settlement: a pending gate that outlives its TTL without a
 * decision leaves its parent action_run parked in `waiting_for_user` —
 * and every live-surface projection (worktab badge, mission state, "Run
 * in progress") reads that as active work forever. When a read normalizes
 * a gate to "expired", settle the run it was parked on with the honest
 * reason, mirroring how a rejection settles the same wait.
 *
 * Strict ownership: only a run whose recorded approval_reference IS this
 * gate is touched. A run parked on a newer gate (a nested handoff) or
 * back at work is never cancelled by an old gate's TTL. Best-effort on
 * read paths — a racing settler's terminal truth stands.
 */
async function settleRunForExpiredGate(record: PausedRunRecord): Promise<void> {
  if (record.status !== "expired" || !record.actionRunId) return;
  try {
    const run = await getActionRun(record.actionRunId, record.userId);
    if (!run || isTerminalActionRunStatus(run.status)) return;
    if (run.approvalReference !== record.id) return;
    const message = "Approval expired before a decision was made";
    await transitionActionRun(record.actionRunId, record.userId, "cancelled", {
      currentActivity: message,
      approvalReference: null,
      failureCode: "APPROVAL_EXPIRED",
      failureMessage: message,
    });
  } catch {
    // Read path — a racing settler owns the truth; never break the read.
  }
}

/**
 * Stale-run recovery: an approved run whose detached execution was killed
 * mid-flight (deploy/restart) stays "processing" forever and never writes
 * back to the transcript. Any read past RUN_STALE_TIMEOUT_MS marks it
 * failed so the GET poll endpoint and the transcript reconciler converge
 * on the truth. Also covers the narrower window where the process died
 * after the atomic decision but before markRunProcessing (approved with
 * runStatus still null long after resolvedAt).
 */
async function recoverStaleRun(record: PausedRunRecord): Promise<PausedRunRecord> {
  if (!supabaseAdmin || record.status !== "approved") return record;

  let staleError: string | null = null;
  if (record.runStatus === "processing" && record.runStartedAt) {
    if (record.leaseExpiresAt) {
      // Lease-bearing executor: judge by liveness, not age. A run doing
      // legitimate work renews its lease ~3 heartbeats ahead — it can run
      // well past the old 10-minute wall without being condemned.
      const leaseAt = Date.parse(record.leaseExpiresAt);
      if (Number.isFinite(leaseAt) && leaseAt < Date.now()) {
        // Heartbeats stopped → the process is provably gone.
        staleError = "Execution lost (worker may have restarted)";
      } else if (record.lastProgressAt) {
        // Process alive but the loop produced nothing for RUN_STALL_MS —
        // wedged, not working. Deliberately longer than the loop's own
        // maxRuntimeMs so the graceful timeout always wins first.
        const progressAt = Date.parse(record.lastProgressAt);
        if (Number.isFinite(progressAt) && Date.now() - progressAt > RUN_STALL_MS) {
          staleError = "Execution stalled (no progress)";
        }
      }
    } else {
      // Row claimed before leases existed (e.g. mid-deploy): the legacy
      // age rule is the only signal available.
      const startedAt = Date.parse(record.runStartedAt);
      if (Number.isFinite(startedAt) && Date.now() - startedAt > RUN_STALE_TIMEOUT_MS) {
        staleError = "Execution timed out (process may have restarted)";
      }
    }
  } else if (record.runStatus === null && record.resolvedAt) {
    const resolvedAt = Date.parse(record.resolvedAt);
    if (Number.isFinite(resolvedAt) && Date.now() - resolvedAt > RUN_STALE_TIMEOUT_MS) {
      staleError = "Execution never started (process may have restarted)";
    }
  }
  if (!staleError) return record;

  // Guarded write: only flip the state this read actually saw. A racing
  // executor that just wrote a terminal state must never be clobbered.
  const failedAt = new Date().toISOString();
  const update = supabaseAdmin
    .from(TABLE)
    .update({
      run_status: "failed",
      run_error: staleError,
      run_completed_at: failedAt,
    })
    .eq("id", record.id)
    .eq("user_id", record.userId);
  if (record.runStatus === "processing") {
    update.eq("run_status", "processing");
  } else {
    update.is("run_status", null);
  }
  await update;

  // Settle the canonical action_run too: a reaped run must never leave the
  // run ledger non-terminal while the gate says failed ("terminal said
  // idle"). Best-effort — this runs on read paths. A terminal action_run
  // (a racing executor already settled it) throws ACTION_RUN_TERMINAL_*,
  // which is the honest outcome anyway, so all errors are swallowed.
  if (record.actionRunId) {
    try {
      await transitionActionRun(record.actionRunId, record.userId, "failed", {
        currentActivity: staleError,
        failureCode: staleError.includes("stalled") ? "EXECUTION_STALLED" : "EXECUTION_LOST",
        failureMessage: staleError,
      });
    } catch {
      // Intentionally swallowed: read path, and any failure here means the
      // action_run already holds its truth (or is gone).
    }
  }

  return {
    ...record,
    runStatus: "failed",
    runError: staleError,
    runCompletedAt: failedAt,
  };
}

export async function getPausedRun(
  pausedRunId: string,
  userId: string,
): Promise<PausedRunRecord | null> {
  if (!supabaseAdmin) return null;

  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .select("*")
    .eq("id", pausedRunId)
    .eq("user_id", userId)
    .maybeSingle();

  if (error || !data) return null;

  const record = await expireIfStale(rowToRecord(data as PausedRunRow));
  await settleRunForExpiredGate(record);
  return recoverStaleRun(record);
}

/**
 * Latest still-pending paused run for a conversation — used to rehydrate
 * the approval card after a page reload (the in-memory execution store is
 * gone, but the paused run row survives). Returns null when nothing is
 * resumable.
 */
export async function getPendingPausedRunForConversation(
  conversationId: string,
  userId: string,
): Promise<PausedRunRecord | null> {
  if (!supabaseAdmin) return null;

  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .select("*")
    .eq("conversation_id", conversationId)
    .eq("user_id", userId)
    .eq("status", "pending")
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error || !data) return null;
  return rowToRecord(data as PausedRunRow);
}

/** Approval gates owned by one durable parent ActionRun. */
export async function listPausedRunsForActionRun(
  actionRunId: string,
  userId: string,
): Promise<PausedRunRecord[]> {
  if (!supabaseAdmin) return [];

  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .select("*")
    .eq("action_run_id", actionRunId)
    .eq("user_id", userId)
    .order("created_at", { ascending: false });

  if (error || !data) return [];
  return Promise.all(
    (data as PausedRunRow[]).map(async (row) => {
      const record = await expireIfStale(rowToRecord(row));
      await settleRunForExpiredGate(record);
      return recoverStaleRun(record);
    }),
  );
}

/**
 * Newest paused run for a conversation regardless of status — used to
 * reconcile a transcript message whose gate died without a writeback
 * (expired TTL, a rejection writeback that missed). Pending-but-expired
 * rows are normalized to "expired" so callers never mistake a dead gate
 * for an actionable one.
 */
export async function getLatestPausedRunForConversation(
  conversationId: string,
  userId: string,
): Promise<PausedRunRecord | null> {
  if (!supabaseAdmin) return null;

  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .select("*")
    .eq("conversation_id", conversationId)
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error || !data) return null;
  const record = await expireIfStale(rowToRecord(data as PausedRunRow));
  await settleRunForExpiredGate(record);
  return recoverStaleRun(record);
}

/** FR-091: newest APPROVED paused run carrying a build-scope grant for
 *  this conversation + project. Used only to carry the grant into an
 *  explicit Retry of the failed turn it belonged to. */
export async function getApprovedBuildScopeGrant(
  conversationId: string,
  userId: string,
  projectId: string,
): Promise<PausedRunRecord | null> {
  if (!supabaseAdmin) return null;
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .select("*")
    .eq("conversation_id", conversationId)
    .eq("user_id", userId)
    .eq("project_id", projectId)
    .eq("status", "approved")
    .order("created_at", { ascending: false })
    .limit(5);
  if (error || !data) return null;
  for (const row of data as PausedRunRow[]) {
    const record = rowToRecord(row);
    if (record.buildScope?.grants || record.buildScope?.authorized) return record;
  }
  return null;
}

export async function resolvePausedRun(
  pausedRunId: string,
  userId: string,
  decision: "approved" | "rejected",
): Promise<PausedRunRecord | null> {
  if (!supabaseAdmin) throw new Error("Database not available");

  // Single-use: only update if still pending
  const now = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .update({
      status: decision,
      resolved_at: now,
    })
    .eq("id", pausedRunId)
    .eq("user_id", userId)
    .eq("status", "pending")
    .select()
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to resolve paused run: ${error.message}`);
  }

  if (!data) {
    // Either not found, wrong user, or already resolved
    return null;
  }

  const record = rowToRecord(data as PausedRunRow);

  // Check expiration
  if (new Date(record.expiresAt).getTime() < Date.now()) {
    // Mark as expired instead
    await supabaseAdmin
      .from(TABLE)
      .update({ status: "expired", resolved_at: now })
      .eq("id", pausedRunId)
      .eq("status", decision);
    // The decision landed past TTL — same dead gate as the lazy flip:
    // settle the run it was parked on so nothing waits on it forever.
    await settleRunForExpiredGate({ ...record, status: "expired", resolvedAt: now });
    return null;
  }

  return record;
}

/**
 * Mark a run as "processing" — the resumed execution has started.
 * Only transitions from null (not yet started) to "processing".
 * This is idempotent: if already processing, it's a no-op.
 *
 * The claim mints the fencing token and the first lease + progress mark.
 * From here the executor proves liveness by renewal; nothing else may
 * write terminal state without presenting this token.
 */
export async function markRunProcessing(
  pausedRunId: string,
  userId: string,
  executionToken: string,
): Promise<boolean> {
  if (!supabaseAdmin) return false;

  const now = new Date();
  const nowIso = now.toISOString();
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .update({
      run_status: "processing",
      run_started_at: nowIso,
      execution_token: executionToken,
      lease_expires_at: new Date(now.getTime() + RUN_LEASE_MS).toISOString(),
      last_progress_at: nowIso,
    })
    .eq("id", pausedRunId)
    .eq("user_id", userId)
    .is("run_status", null) // Only if not yet started (NULL check requires .is, not .eq)
    .select("id")
    .maybeSingle();

  if (error) return false;
  return !!data;
}

/**
 * Executor heartbeat. Renews the lease and carries the executor's latest
 * observed progress timestamp in one write.
 *
 * Returns true only when this token still owns a live claim. False means
 * fenced — the run was marked failed/completed by someone else (stale
 * detector, stall detector, or a newer claim) — and the executor must
 * abort. A thrown error (transient DB failure) is NOT a fence: the caller
 * should keep working and retry the next beat; if the DB stays down the
 * lease will lapse and a later successful beat will report the fence.
 */
export async function renewRunLease(
  pausedRunId: string,
  userId: string,
  executionToken: string,
  lastProgressAt: string,
): Promise<boolean> {
  if (!supabaseAdmin) return false;

  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .update({
      lease_expires_at: new Date(Date.now() + RUN_LEASE_MS).toISOString(),
      last_progress_at: lastProgressAt,
    })
    .eq("id", pausedRunId)
    .eq("user_id", userId)
    .eq("execution_token", executionToken)
    .eq("run_status", "processing")
    .select("id")
    .maybeSingle();

  if (error) {
    // Transient failure is not proof of fencing — surface it so the caller
    // can distinguish "you lost the claim" from "the DB hiccuped".
    throw new Error(`Failed to renew run lease: ${error.message}`);
  }
  return !!data;
}

/**
 * Fenced claim check: true iff the given token still owns a live
 * "processing" claim on this approval gate. A superseded executor (or a
 * reaped one) gets false and must not write the run's outcome anywhere.
 */
export async function verifyRunClaim(
  pausedRunId: string,
  userId: string,
  executionToken: string,
): Promise<boolean> {
  if (!supabaseAdmin) return false;
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .select("id")
    .eq("id", pausedRunId)
    .eq("user_id", userId)
    .eq("execution_token", executionToken)
    .eq("run_status", "processing")
    .maybeSingle();
  if (error) return false;
  return !!data;
}

/**
 * Release the resume claim after the executor recorded the terminal outcome
 * on the canonical action_run.
 *
 * run_status on agent_paused_runs is the RESUME-CLAIM lifecycle, NOT the
 * run's execution outcome: 'completed' here means "this claim recorded its
 * outcome on the action_run and retired", 'failed' means "this claim ended
 * in failure". The run's outcome lives exclusively on action_runs — never
 * read run_status as execution state (see getRunOutcomeForPausedRun).
 *
 * Fenced: only lands while the token still owns a live "processing" claim.
 * Returns false when another owner (reaper, retry) already released it.
 */
export async function releaseRunClaim(
  pausedRunId: string,
  userId: string,
  executionToken: string,
  claimOutcome: "completed" | "failed",
): Promise<boolean> {
  if (!supabaseAdmin) return false;
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .update({ run_status: claimOutcome })
    .eq("id", pausedRunId)
    .eq("user_id", userId)
    .eq("execution_token", executionToken)
    .eq("run_status", "processing")
    .select("id");
  if (error) return false;
  return (data?.length ?? 0) > 0;
}

/**
 * Repoint an approval gate at a new canonical action_run. Used by the
 * controlled retry path: a retry is a NEW execution attempt, so it gets a
 * fresh run identity while the failed attempt's terminal state stays as
 * honest history. One run = one execution attempt.
 */
export async function updatePausedRunActionRun(
  pausedRunId: string,
  userId: string,
  actionRunId: string,
): Promise<boolean> {
  if (!supabaseAdmin) return false;
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .update({ action_run_id: actionRunId })
    .eq("id", pausedRunId)
    .eq("user_id", userId)
    .select("id")
    .maybeSingle();
  if (error) return false;
  return !!data;
}

/** Execution outcome derived from the canonical action_run. */
export interface DerivedRunOutcome {
  runStatus: "processing" | "completed" | "failed" | null;
  runResult: RunResult | null;
  runError: string | null;
  runStartedAt: string | null;
  runCompletedAt: string | null;
}

const EMPTY_OUTCOME: DerivedRunOutcome = {
  runStatus: null,
  runResult: null,
  runError: null,
  runStartedAt: null,
  runCompletedAt: null,
};

/**
 * Derive the user-facing error for a failed run from every durable
 * source, in order: the action_run failure message, the event
 * result's failure contributors, the event result's final text,
 * then the gate row's recorded error.
 *
 * Regression (Golden attempt 9, 2027-01-01): getRunOutcomeForPausedRun
 * reads the run row BEFORE its events, so a poll straddling the
 * settle saw a stale run (failureMessage still null) beside the
 * fresh run.failed event — and returned failed with runError null,
 * ignoring the event's own final text/contributors. The client
 * rendered a bare "Execution failed" with no named cause. The event
 * result is written atomically with the terminal transition, so it
 * is never staler than the run row read that preceded it.
 */
function deriveFailedRunError(opts: {
  failureMessage?: string | null;
  result?: RunResult | null;
  recordError?: string | null;
}): string | null {
  const clean = (v: unknown): string | null =>
    typeof v === "string" && v.trim() ? v.trim() : null;
  const fromFailureMessage = clean(opts.failureMessage);
  if (fromFailureMessage) return fromFailureMessage;
  const contributors = opts.result?.failureContributors ?? [];
  for (let i = contributors.length - 1; i >= 0; i--) {
    const detail = clean(contributors[i]?.detail);
    if (detail) return detail;
  }
  const fromFinalText = clean(opts.result?.finalText);
  if (fromFinalText) return fromFinalText;
  return clean(opts.recordError);
}

/**
 * Outcome when the canonical run cannot be read (missing row or a
 * thrown read): never report terminal "failed" with a null error
 * from the claim alone — that is the bare "Execution failed" hole.
 * A recorded gate error is a truthful terminal failure; without
 * one, report processing (the next poll re-reads) and log it.
 */
function unreadableRunOutcome(
  record: PausedRunRecord,
  userId: string,
  reason: "missing_run" | "read_error",
): DerivedRunOutcome {
  if (record.runStatus === "failed" && record.runError?.trim()) {
    return {
      runStatus: "failed",
      runResult: record.runResult,
      runError: record.runError,
      runStartedAt: record.runStartedAt,
      runCompletedAt: record.runCompletedAt,
    };
  }
  if (record.runStatus === "failed") {
    studioLog("paused_run:outcome_unreadable_claim_failed", {
      userId,
      actionRunId: record.actionRunId ?? undefined,
      pausedRunId: record.id,
      gateId: record.id,
      status: reason,
    });
    return {
      ...EMPTY_OUTCOME,
      runStatus: "processing",
      runStartedAt: record.runStartedAt,
    };
  }
  return { ...EMPTY_OUTCOME, runStatus: record.runStatus };
}

/**
 * The single read path for "what is this approval gate's run doing?"
 *
 * The outcome is DERIVED from the canonical action_run (action_runs +
 * ordered action_events) — never from this table's claim fields. Two
 * writers can never present conflicting final states because there is
 * only one writer of outcome (the fenced executor settling the action_run)
 * and every consumer reads through here.
 *
 * Legacy gate rows with no parent action_run fall back to the row's own
 * claim fields so old polls keep working.
 */
export async function getRunOutcomeForPausedRun(
  record: PausedRunRecord,
  userId: string,
): Promise<DerivedRunOutcome> {
  if (!record.actionRunId) {
    return {
      runStatus: record.runStatus,
      runResult: record.runResult,
      runError: record.runError,
      runStartedAt: record.runStartedAt,
      runCompletedAt: record.runCompletedAt,
    };
  }
  let run: Awaited<ReturnType<typeof getActionRun>>;
  try {
    run = await getActionRun(record.actionRunId, userId);
    if (!run) {
      return unreadableRunOutcome(record, userId, "missing_run");
    }
    const events = await listActionEvents(record.actionRunId, userId, { limit: 200 });
    // Latest outcome-bearing event wins. Terminal transition events carry
    // the RunResult in payload.result (written atomically with the status
    // change by action_runtime_transition_event_activity).
    for (let i = events.length - 1; i >= 0; i--) {
      const payload = (events[i].payload ?? {}) as { result?: RunResult; pausedRunId?: string };
      // Gates share a parent run. An outcome for a later gate is never the
      // outcome of this one. Legacy terminal events without a gate ID still
      // describe the parent attempt and remain valid fallback evidence.
      if (payload.pausedRunId && payload.pausedRunId !== record.id) continue;
      const result = payload.result ?? null;
      if (events[i].type === "run.completed") {
        return {
          runStatus: "completed",
          runResult: result,
          runError: null,
          runStartedAt: run.startedAt,
          runCompletedAt: run.completedAt,
        };
      }
      if (events[i].type === "run.failed" || events[i].type === "run.cancelled") {
        return {
          runStatus: "failed",
          runResult: result,
          // The run row was read before the events: on a poll
          // straddling the settle its failureMessage is stale-null
          // while this event already carries the truth (attempt 9).
          runError: deriveFailedRunError({
            failureMessage: run.failureMessage,
            result,
            recordError: record.runError,
          }),
          runStartedAt: run.startedAt,
          runCompletedAt: run.completedAt,
        };
      }
      if (events[i].type === "approval.required" && result?.pendingApproval) {
        // Nested-gate handoff: this attempt finished by opening a new
        // gate. The handoff is only resumable when it carries the NEW
        // gate's persisted identity — a pendingApproval that reached the
        // event log without a pausedRunId is a dead card the client can
        // never action ("resumed run paused again but no pausedRunId was
        // persisted"). Report it as failed truthfully instead of
        // completing with an unresumable gate, matching the transcript
        // reconciler's treatment of the same state.
        const handoff = result.pendingApproval;
        const handoffValid = typeof handoff.pausedRunId === "string" && !!handoff.pausedRunId;
        // Structured forensic signal: which durable event produced this
        // handoff and whether it is resumable — never logs prompts,
        // inputs, or secrets, only identifiers and presence flags.
        studioLog("paused_run:approval_handoff_derived", {
          userId,
          actionRunId: record.actionRunId,
          pausedRunId: record.id,
          gateId: record.id,
          eventId: events[i].id,
          eventSequence: events[i].sequence,
          eventSource: "action_events",
          tool: typeof handoff.toolId === "string" ? handoff.toolId : "missing",
          nestedPausedRunId: handoffValid ? handoff.pausedRunId : undefined,
          hasPausedRunId: handoffValid,
          hasToolId: typeof handoff.toolId === "string" && !!handoff.toolId,
          status: handoffValid ? "resumable" : "malformed",
        });
        if (!handoffValid) {
          return {
            runStatus: "failed",
            runResult: null,
            runError:
              "The run paused for a follow-up approval, but the approval gate was not persisted — send the request again to retry.",
            runStartedAt: run.startedAt,
            runCompletedAt: run.completedAt,
          };
        }
        return {
          runStatus: "completed",
          runResult: result,
          runError: null,
          runStartedAt: run.startedAt,
          runCompletedAt: run.completedAt,
        };
      }
    }
    if (isTerminalActionRunStatus(run.status)) {
      return {
        runStatus: run.status === "completed" ? "completed" : "failed",
        runResult: null,
        runError:
          run.status === "completed"
            ? null
            : deriveFailedRunError({
                failureMessage: run.failureMessage,
                recordError: record.runError,
              }),
        runStartedAt: run.startedAt,
        runCompletedAt: run.completedAt,
      };
    }
    // Claim/outcome divergence: the gate row's claim lifecycle reached
    // terminal-failed (the executor released its claim as failed after
    // its canonical settle failed, or the stale-run reaper retired a
    // dead executor whose action_run settle attempt also failed), but
    // the action_run itself never reached a terminal status and carries
    // no outcome event for this gate. A failed claim is fenced —
    // verifyRunClaim requires run_status='processing', so no executor
    // can ever write this run's outcome again. Deriving "processing"
    // here wedged the gate permanently: pollers polled a dead run,
    // repeat approvals returned 202-processing forever, and the
    // controlled-retry path (which requires a failed outcome) was
    // unreachable (production hang, 2026-11-14: approvals recorded,
    // run never resumed, nothing errored). The row's recorded failure
    // is the only outcome this gate will ever have — report it.
    if (record.runStatus === "failed") {
      const divergenceError = deriveFailedRunError({
        failureMessage: run.failureMessage,
        recordError: record.runError,
      });
      studioLog("paused_run:outcome_claim_divergence", {
        userId,
        actionRunId: record.actionRunId,
        pausedRunId: record.id,
        gateId: record.id,
        actionRunStatus: run.status,
        claimError: record.runError ?? undefined,
      });
      if (!divergenceError) {
        // The claim is fenced and terminal-failed but no error was
        // recorded anywhere (releaseRunClaim sets run_status only).
        // Reporting "processing" here wedges the gate forever: no
        // executor or sweep can advance a failed claim, and the
        // controlled-retry path requires a failed outcome
        // (Greptile, PR #1408). Report failed with a named cause —
        // never a null error, never a bare "Execution failed".
        return {
          runStatus: "failed",
          runResult: null,
          runError:
            "The approved run failed before its outcome was recorded — send the request again to retry.",
          runStartedAt: run.startedAt,
          runCompletedAt: record.runCompletedAt ?? run.completedAt,
        };
      }
      return {
        runStatus: "failed",
        runResult: null,
        runError: divergenceError,
        runStartedAt: run.startedAt,
        runCompletedAt: record.runCompletedAt ?? run.completedAt,
      };
    }
    return { ...EMPTY_OUTCOME, runStatus: "processing", runStartedAt: run.startedAt };
  } catch {
    return unreadableRunOutcome(record, userId, "read_error");
  }
}

export async function expireStaleRuns(): Promise<number> {
  if (!supabaseAdmin) return 0;

  const now = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .update({ status: "expired", resolved_at: now })
    .eq("status", "pending")
    .lt("expires_at", now)
    .select("id");

  if (error) return 0;
  return data?.length ?? 0;
}

/**
 * Round 14 — give the reaper a clock.
 *
 * recoverStaleRun is precise (lease expiry = provable death; fresh
 * lease + frozen progress past RUN_STALL_MS = genuine stall; legacy
 * age rule for pre-lease rows), but until now it only ran when some
 * READ happened to touch the run. A fenced or dead executor whose
 * conversation nobody re-read stayed "processing" forever — the
 * 2026-11-17 lion proof's approval card sat on "Approved — running…"
 * with the run long finished-or-dead behind it. This sweep runs the
 * SAME recovery on a timer instead of on a lucky read.
 *
 * Conservative by construction:
 *  - The candidate queries are deliberately loose (lease lapsed OR
 *    started before the legacy stale wall OR approved-but-never-
 *    started past the wall); recoverStaleRun re-checks every row
 *    against the precise rules and leaves healthy rows untouched.
 *  - Bounded batches, oldest first; a row is recovered at most once
 *    (the guarded write inside recoverStaleRun only flips the state
 *    it read, so a racing live executor is never clobbered).
 *  - Pending-gate expiry rides the same pass (expireStaleRuns had
 *    no periodic caller either).
 */
export const STALE_RUN_SWEEP_INTERVAL_MS = 60_000;
const STALE_RUN_SWEEP_BATCH = 50;

export async function sweepStaleRuns(): Promise<{
  expiredGates: number;
  recoveredRuns: number;
}> {
  if (!supabaseAdmin) return { expiredGates: 0, recoveredRuns: 0 };

  const expiredGates = await expireStaleRuns().catch(() => 0);

  const nowIso = new Date().toISOString();
  const staleCutoff = new Date(Date.now() - RUN_STALE_TIMEOUT_MS).toISOString();
  const candidates = new Map<string, PausedRunRecord>();
  const collect = (rows: PausedRunRow[] | null): void => {
    for (const row of rows ?? []) {
      const record = rowToRecord(row);
      candidates.set(record.id, record);
    }
  };
  const baseQuery = () =>
    supabaseAdmin
      .from(TABLE)
      .select("*")
      .eq("status", "approved")
      .order("created_at", { ascending: true })
      .limit(STALE_RUN_SWEEP_BATCH);

  try {
    // Provably dead executors: lease lapsed while still "processing".
    const { data } = await baseQuery()
      .eq("run_status", "processing")
      .lt("lease_expires_at", nowIso);
    collect(data as PausedRunRow[] | null);
    // Legacy/stall candidates: processing since before the stale
    // wall (recoverStaleRun applies the precise stall rule — a run
    // with a fresh lease AND fresh progress passes through untouched).
    const { data: legacy } = await baseQuery()
      .eq("run_status", "processing")
      .lt("run_started_at", staleCutoff);
    collect(legacy as PausedRunRow[] | null);
    // Approved but execution never started (process died between
    // the decision and markRunProcessing).
    const { data: neverStarted } = await baseQuery()
      .is("run_status", null)
      .lt("resolved_at", staleCutoff);
    collect(neverStarted as PausedRunRow[] | null);
  } catch {
    // A failed candidate query skips this pass — the next interval
    // retries. Never throw into the timer.
  }

  let recoveredRuns = 0;
  for (const record of candidates.values()) {
    try {
      const after = await recoverStaleRun(record);
      if (after.runStatus === "failed" && record.runStatus !== "failed") {
        recoveredRuns++;
      }
    } catch {
      // One bad row never blocks the rest of the sweep.
    }
  }
  return { expiredGates, recoveredRuns };
}

const sweepGlobal = globalThis as unknown as {
  __littStaleRunSweeper?: ReturnType<typeof setInterval>;
};

/**
 * Start the periodic stale-run sweep (idempotent per process).
 * Started from instrumentation register() at server boot; the
 * interval is unref'd so it never keeps a process alive on its own.
 * Returns true when this call started the timer.
 */
export function startStaleRunSweeper(): boolean {
  if (sweepGlobal.__littStaleRunSweeper) return false;
  const timer = setInterval(() => {
    void sweepStaleRuns().catch(() => undefined);
  }, STALE_RUN_SWEEP_INTERVAL_MS);
  (timer as { unref?: () => void }).unref?.();
  sweepGlobal.__littStaleRunSweeper = timer;
  return true;
}

/** Stop the sweep (tests / graceful shutdown). */
export function stopStaleRunSweeper(): void {
  if (sweepGlobal.__littStaleRunSweeper) {
    clearInterval(sweepGlobal.__littStaleRunSweeper);
    sweepGlobal.__littStaleRunSweeper = undefined;
  }
}

export const APPROVAL_TTL = APPROVAL_TTL_MS;

/**
 * Recency rule for transcript reconciliation: a paused-run row can only be
 * the gate for a message that already existed when the row was created.
 *
 * The messages GET reconciler falls back to "the conversation's latest
 * paused run" when no pending run is found. Without a recency bound, a
 * STALE run (e.g. an approval that expired yesterday) is attributed to a
 * FRESH "awaiting_approval" message whenever the pending lookup misses —
 * row persist failure, replication lag, or any lookup mismatch — and the
 * user sees "this approval expired before a decision was made" within
 * seconds of the request. That is the 2026-09-18 production defect.
 *
 * The row is always created after the message it gates (the assistant
 * message is inserted when the stream starts; the pause happens later in
 * the same run), so a run that predates the message cannot be its gate.
 * `toleranceMs` absorbs clock skew between app servers and the DB.
 *
 * When the message timestamp is missing or unparseable we keep the old
 * behavior (attribute the run) rather than risk leaving an approval card
 * mounted forever.
 */
export function pausedRunBelongsToMessage(
  runCreatedAt: string | null | undefined,
  messageCreatedAt: string | null | undefined,
  toleranceMs = 60_000,
): boolean {
  if (!runCreatedAt) return false;
  if (!messageCreatedAt) return true;
  const runAt = Date.parse(runCreatedAt);
  const msgAt = Date.parse(messageCreatedAt);
  if (!Number.isFinite(runAt)) return false;
  if (!Number.isFinite(msgAt)) return true;
  return runAt >= msgAt - toleranceMs;
}

/**
 * Re-request a dead approval gate.
 *
 * An expired approval used to dead-end the run: the transcript said "send
 * the request again", which re-ran the whole agent loop from scratch and
 * lost the frozen tool call the user was asked to approve. Re-requesting
 * creates a FRESH pending run carrying the same frozen inputs/reason, so
 * the user decides on the identical gate with a new TTL — no new agent
 * loop, no duplicate side effects (the gate still needs approval before
 * anything executes).
 *
 * Only an `expired` run can be re-requested. Pending/approved/rejected
 * runs return null (409 to the caller).
 */
export async function reRequestExpiredRun(
  pausedRunId: string,
  userId: string,
): Promise<PausedRunRecord | null> {
  const existing = await getPausedRun(pausedRunId, userId);
  if (!existing || existing.status !== "expired") return null;

  // The fresh gate needs a live canonical parent or approving it can only
  // dead-end: the expired gate's run was settled when its TTL lapsed, and
  // a gate without a resolvable action_run approves into a settle that
  // cannot be recorded ("no parent action_run"). Reuse the recorded
  // parent only while it is still parked on THIS gate (a settle that
  // raced); anything else — terminal, missing, or parked on a newer gate
  // — gets a fresh run: a re-request IS a new execution attempt (one
  // run = one attempt, same as the controlled retry).
  let actionRunId: string | null = null;
  if (existing.actionRunId) {
    const parent = await getActionRun(existing.actionRunId, userId).catch(() => null);
    if (
      parent &&
      !isTerminalActionRunStatus(parent.status) &&
      parent.approvalReference === existing.id
    ) {
      actionRunId = existing.actionRunId;
    }
  }
  if (!actionRunId) {
    const freshRun = await createActionRun({
      userId,
      projectId: existing.projectId,
      conversationId: existing.conversationId,
      kind: "agent",
      currentActivity: `Re-requested approval for ${existing.toolId}`,
    });
    actionRunId = freshRun.id;
  }

  const gate = await createPausedRun({
    userId,
    conversationId: existing.conversationId,
    projectId: existing.projectId,
    workspaceId: existing.workspaceId,
    toolId: existing.toolId,
    toolCallId: existing.toolCallId,
    inputs: existing.inputs,
    reason: existing.reason,
    pausedMessages: existing.pausedMessages,
    executionMode: existing.executionMode,
    systemPrompt: existing.systemPrompt,
    checkpointId: existing.checkpointId,
    qualityLoopState: existing.qualityLoopState,
    actionRunId,
  });

  // Record which gate the run is parked on: the expiry settle uses it to
  // cancel this wait if the fresh TTL lapses too — never an orphan
  // "Run in progress". Best-effort; the gate itself is already durable.
  await patchActionRun(actionRunId, userId, {
    approvalReference: gate.id,
    currentActivity: `Approval required for ${gate.toolId}`,
  }).catch((error) =>
    studioLog("paused_run:re_request_parent_reference_failed", {
      userId,
      actionRunId,
      pausedRunId: gate.id,
      errorClass: error instanceof Error ? error.message : "unknown",
    }),
  );

  return gate;
}

/**
 * Reset a failed approved run for a controlled retry.
 *
 * Atomically transitions `status='approved' AND run_status='failed'` back
 * to the not-yet-started state (run_status NULL, errors cleared), so the
 * resume endpoint re-runs the SAME approval record — no new approval, no
 * new billing operation (the shared image service replays on the stable
 * requestId). Step 7's markRunProcessing then claims the execution exactly
 * as it does for a freshly approved run, so a retried run flows through
 * the identical downstream machinery.
 *
 * Returns true when a row was reset; false when the record is not in the
 * approved+failed state (already handled, still processing, or unknown) —
 * the caller must not retry then.
 */
export async function resetRunForRetry(
  pausedRunId: string,
  userId: string,
): Promise<boolean> {
  if (!supabaseAdmin) return false;

  // Lease gate: a failed run whose lease is still fresh may have a live
  // (but fenced, e.g. stall-marked) executor still tearing down — respawning
  // now would run two mutating executors concurrently. A lease can only
  // move toward expiry while failed (the dead executor's renewals are
  // rejected by the run_status guard), so an expired lease is stable proof
  // that nothing is running. Legacy rows have no lease — the old failed
  // state alone is the gate, exactly as before.
  const { data: row, error: readError } = await supabaseAdmin
    .from(TABLE)
    .select("lease_expires_at")
    .eq("id", pausedRunId)
    .eq("user_id", userId)
    .maybeSingle();
  if (readError || !row) return false;
  const lease = (row as { lease_expires_at?: string | null }).lease_expires_at;
  if (lease && Date.parse(lease) > Date.now()) return false;

  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .update({
      run_status: null,
      run_error: null,
      run_started_at: null,
      run_completed_at: null,
      execution_token: null,
      lease_expires_at: null,
      last_progress_at: null,
    })
    .eq("id", pausedRunId)
    .eq("user_id", userId)
    .eq("status", "approved")
    .eq("run_status", "failed")
    .select("id");

  if (error) return false;
  return (data?.length ?? 0) > 0;
}
