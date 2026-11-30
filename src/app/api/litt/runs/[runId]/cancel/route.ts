import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabase";
import { settleRun } from "@/lib/agent-billing";

/**
 * POST /api/litt/runs/[runId]/cancel
 *
 * Cancels a running agent run through the canonical billing settlement
 * path: settleRun releases the run's credit reservation via release_bits
 * (idempotent per run) and marks the run cancelled — or
 * reconciliation_required when the release cannot be confirmed, which
 * is reported truthfully instead of claimed as refunded.
 * Long-running jobs continue outside the browser request but check the
 * run status periodically.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ runId: string }> },
) {
  const { userId } = await auth(request);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { runId } = await params;
  if (!runId) {
    return NextResponse.json({ error: "Missing runId" }, { status: 400 });
  }

  if (!supabaseAdmin) {
    return NextResponse.json({ error: "Database unavailable" }, { status: 503 });
  }

  // Resolve internal user ID
  const { data: user } = await supabaseAdmin
    .from("users")
    .select("id")
    .eq("clerk_id", userId)
    .maybeSingle();

  if (!user) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }

  // Verify ownership and check if the run is still active. `input`
  // carries the reservation coordinates written by reserveCredits
  // (reservation_id / estimated_credits / idempotency_key).
  const { data: run, error: fetchError } = await supabaseAdmin
    .from("agent_runs")
    .select("id, status, user_id, input")
    .eq("id", runId)
    .eq("user_id", user.id)
    .maybeSingle();

  if (fetchError) {
    return NextResponse.json({ error: "Failed to fetch run" }, { status: 500 });
  }

  if (!run) {
    return NextResponse.json({ error: "Run not found" }, { status: 404 });
  }

  if (run.status === "completed" || run.status === "cancelled" || run.status === "failed") {
    return NextResponse.json({
      error: `Run is already ${run.status}`,
      runId,
      status: run.status,
    }, { status: 409 });
  }

  const runInput = (run.input ?? {}) as {
    reservation_id?: unknown;
    estimated_credits?: unknown;
    idempotency_key?: unknown;
  };
  const reservationId = typeof runInput.reservation_id === "string" ? runInput.reservation_id : null;
  const reservedCredits =
    typeof runInput.estimated_credits === "number" && Number.isFinite(runInput.estimated_credits)
      ? runInput.estimated_credits
      : 0;

  // Canonical settlement: for a cancelled run settleRun calls
  // release_bits on the reservation and records the outcome on the
  // run row. A failed/unconfirmed release is surfaced as
  // reconciliation_required — never reported as a clean cancel.
  const settlement = await settleRun(
    runId,
    { inputTokens: 0, outputTokens: 0, actualCredits: 0, status: "cancelled" },
    reservedCredits,
    reservationId,
  );

  if (!settlement.ok) {
    return NextResponse.json(
      {
        runId,
        status: "reconciliation_required",
        billingStatus: settlement.billingStatus,
        error: "Run cancellation recorded but the credit reservation release could not be confirmed; it is queued for reconciliation.",
      },
      { status: 503 },
    );
  }

  // Cancel any pending steps
  await supabaseAdmin
    .from("agent_steps")
    .update({ status: "cancelled", completed_at: new Date().toISOString() })
    .eq("run_id", runId)
    .in("status", ["pending", "running"]);

  // Audit event
  await supabaseAdmin.from("audit_events").insert({
    user_id: user.id,
    event_type: "error",
    event_category: "info",
    description: `Run ${runId} cancelled by user`,
    metadata: { runId, refundedCredits: settlement.creditsRefunded, billingStatus: settlement.billingStatus },
    related_id: runId,
    related_type: "agent_run",
  });

  return NextResponse.json({
    runId,
    status: "cancelled",
    billingStatus: settlement.billingStatus,
    refundedCredits: settlement.creditsRefunded,
  });
}
