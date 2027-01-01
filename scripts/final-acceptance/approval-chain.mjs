/**
 * Approval-chain driving for the golden acceptance vehicle.
 *
 * A build run pauses on a gated tool (site.compose for a fresh build)
 * and only writes files / serves a preview after the user approves.
 * The vehicle must drive that chain exactly like a user clicking
 * Approve on each card — whether or not the deploy leg is requested.
 *
 * Regression (2026-12-31 golden 0/10 on staging, deploy leg off):
 * the chain was gated on LITT_ACCEPTANCE_DEPLOY, so with deploy off
 * the build approval was never resolved and every downstream check
 * (preview, file, export, refresh, stale card, desktop) failed on a
 * product that was correctly waiting for approval. The customer
 * pilot on the same build approved the same gate and passed.
 *
 * Safety rules are unchanged:
 * - Infrastructure self-deploy tools (deploy.execute /
 *   deploy.production) are never approved (2026-12-01 incident:
 *   approving deploy.execute redeployed LiTT's own production).
 * - Customer deploy tools (project.deploy / deploy.preview) are
 *   approved only when the deploy leg was explicitly requested;
 *   with deploy off the vehicle must not publish anything.
 */

// project.deploy is the canonical sensitive action; deploy.preview is
// its only registered station delegate.
export const DEPLOY_TOOL_IDS = new Set(["project.deploy", "deploy.preview"]);

// Infrastructure self-deploy tools: never a legitimate outcome of this
// customer-facing journey.
export const INFRA_DEPLOY_TOOL_IDS = new Set([
  "deploy.execute",
  "deploy.production",
]);

/**
 * Returns a refusal reason when the vehicle must not approve a pause
 * on `toolId`, or null when approving is the intended user action.
 */
export function approvalRefusal(toolId, { deployRequested }) {
  if (INFRA_DEPLOY_TOOL_IDS.has(toolId)) {
    return `refusing to approve infrastructure self-deploy tool "${toolId}" — this harness must never authorize it (2026-12-01 incident)`;
  }
  if (!deployRequested && DEPLOY_TOOL_IDS.has(toolId)) {
    return `refusing to approve deploy tool "${toolId}" — deploy leg not requested (LITT_ACCEPTANCE_DEPLOY=0), the vehicle must not publish`;
  }
  return null;
}

/**
 * Drive a paused run's approval chain to completion.
 *
 * postApproval(pausedRunId) -> { status, body } | null
 * getApprovalStatus(pausedRunId) -> { ok, body } | null
 * wait(ms) -> Promise<void>
 * onHop({ pause, approvalStatus, approvalBody, runResult, runError })
 * onNote(message)
 *
 * Async approval contract: POST returns 202 immediately, then poll
 * GET for the resumed execution result. Each resumed run can pause
 * again (runResult.pendingApproval.pausedRunId); the chain follows
 * those hops up to maxHops / deadlineMs.
 */
export async function driveApprovalChain({
  firstPause,
  deployRequested,
  postApproval,
  getApprovalStatus,
  wait,
  maxHops = 8,
  deadlineMs = Date.now() + 15 * 60 * 1000,
  now = Date.now,
  onHop = null,
  onNote = null,
  abortReason = /** @type {(() => string | null) | null} */ (null),
}) {
  const pauseChain = firstPause ? [firstPause.toolId] : [];
  let currentPause = firstPause ?? null;
  let deployApprovalMeta = null;
  let chainError = null;
  let hops = 0;

  while (currentPause?.pausedRunId && hops < maxHops && now() < deadlineMs) {
    hops++;
    const refusal = approvalRefusal(currentPause.toolId, { deployRequested });
    if (refusal) {
      chainError = refusal;
      onNote?.(refusal);
      break;
    }

    const approval = await postApproval(currentPause.pausedRunId).catch(
      () => null,
    );
    const approvalBody = approval?.body ?? null;
    if (DEPLOY_TOOL_IDS.has(currentPause.toolId)) {
      deployApprovalMeta = {
        status: approval?.status ?? null,
        body: approvalBody,
      };
    }

    let runResult = approvalBody?.runResult ?? null;
    let runError = approvalBody?.runError ?? null;
    const seedStatus =
      approvalBody?.runStatus ?? approvalBody?.status ?? "processing";
    if (!runResult && !runError && seedStatus === "processing") {
      while (now() < deadlineMs) {
        // A crashed renderer fails the attempt: stop polling and
        // report the crash instead of waiting out the deadline or
        // continuing a dead customer session toward a PASS.
        const abort = abortReason?.() ?? null;
        if (abort) {
          runError = `approval wait aborted: ${abort}`;
          break;
        }
        await wait(3000);
        const statusResp = await getApprovalStatus(
          currentPause.pausedRunId,
        ).catch(() => null);
        if (!statusResp?.ok) continue;
        const statusBody = statusResp.body ?? null;
        if (!statusBody) continue;
        if (statusBody.runStatus === "completed" && statusBody.runResult) {
          runResult = statusBody.runResult;
          break;
        }
        if (statusBody.runStatus === "failed") {
          runError = statusBody.runError ?? "Execution failed";
          break;
        }
        // Still processing — keep polling.
      }
      if (!runResult && !runError) {
        runError = `approval resume for ${currentPause.toolId} did not settle before the chain deadline`;
      }
    }

    onHop?.({
      pause: currentPause,
      approvalStatus: approval?.status ?? null,
      approvalBody,
      runResult,
      runError,
    });

    const nested = runResult?.pendingApproval ?? null;
    if (nested?.pausedRunId) {
      currentPause = {
        toolId: nested.toolId,
        pausedRunId: nested.pausedRunId,
        reason: nested.reason,
      };
      pauseChain.push(nested.toolId);
      continue;
    }
    if (nested && !nested.pausedRunId) {
      chainError = `resumed run paused again on ${nested.toolId} but no pausedRunId was persisted — the gate is unresumable`;
      onNote?.(chainError);
    }
    if (runError) chainError = runError;
    break;
  }

  if (
    !chainError &&
    currentPause?.pausedRunId &&
    hops >= maxHops &&
    approvalRefusal(currentPause.toolId, { deployRequested }) === null
  ) {
    chainError = `approval chain exceeded ${maxHops} hops (last pause ${currentPause.toolId})`;
  }

  return { pauseChain, hops, chainError, deployApprovalMeta };
}
