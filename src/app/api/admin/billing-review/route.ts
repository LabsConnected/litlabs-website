// Owner-only billing review surface.
//
// Larry's decision (2026-12-30): a run is charged up to its approved hold,
// LiTT absorbs any measured cost above the hold, and the difference is
// recorded for review — never collected later. Failed or uncertain charges
// are likewise recorded (billing_reconciliations rows plus agent_runs in
// 'reconciliation_required'), but until now nothing could read them back.
//
// GET  /api/admin/billing-review?limit=50&status=pending
//   - reconciliations: failed/uncertain settlement records (default pending)
//   - reconciliationRequiredRuns: agent_runs whose charge is unconfirmed
//   - absorbedOverageRuns: completed runs where credits_uncollected > 0,
//     i.e. cost above the hold that LiTT absorbed
// PATCH /api/admin/billing-review  { id, status: "resolved" | "failed" }
//   Marks a pending reconciliation reviewed. This moves no money and never
//   re-charges anyone; it only closes the review item.

import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { isOwnerClerkId } from "@/lib/owner-identity";
import { getAdminSupabase, isAdminSupabaseConfigured } from "@/lib/supabase-admin";

const RECONCILIATION_STATUSES = ["pending", "resolved", "failed", "all"] as const;

function parseLimit(raw: string | null): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 50;
  return Math.min(Math.floor(n), 200);
}

type RunRow = {
  id: string;
  status: string;
  agent_name?: string | null;
  task?: string | null;
  output?: Record<string, unknown> | null;
  updated_at?: string | null;
};

function absorbedCredits(run: RunRow): number {
  const value = run.output?.credits_uncollected;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

async function requireOwner(req: NextRequest): Promise<NextResponse | null> {
  const { userId } = await auth(req);
  if (!isOwnerClerkId(userId)) {
    return NextResponse.json({ error: "Owner only" }, { status: 401 });
  }
  if (!isAdminSupabaseConfigured()) {
    return NextResponse.json({ error: "Billing database not configured" }, { status: 503 });
  }
  return null;
}

export async function GET(req: NextRequest) {
  const denied = await requireOwner(req);
  if (denied) return denied;

  const limit = parseLimit(req.nextUrl.searchParams.get("limit"));
  const statusParam = req.nextUrl.searchParams.get("status") ?? "pending";
  if (!(RECONCILIATION_STATUSES as readonly string[]).includes(statusParam)) {
    return NextResponse.json(
      { error: `status must be one of ${RECONCILIATION_STATUSES.join(", ")}` },
      { status: 400 },
    );
  }

  const sb = getAdminSupabase();
  // Absorbed overage lives inside agent_runs.output, so scan a bounded window
  // of recent completed runs and filter in code rather than relying on a
  // JSON-path filter. The window size is reported so a truncated scan is
  // never mistaken for "nothing was absorbed".
  const absorbedScanWindow = Math.min(limit * 10, 500);

  let reconciliationsQuery = sb
    .from("billing_reconciliations")
    .select("id, idempotency_key, agent_instance_id, credits_expected, reason, error_message, status, created_at, resolved_at")
    .order("created_at", { ascending: false })
    .limit(limit);
  if (statusParam !== "all") {
    reconciliationsQuery = reconciliationsQuery.eq("status", statusParam);
  }

  const [reconciliations, requiredRuns, completedRuns] = await Promise.all([
    reconciliationsQuery,
    sb
      .from("agent_runs")
      .select("id, status, agent_name, task, output, updated_at")
      .eq("status", "reconciliation_required")
      .order("updated_at", { ascending: false })
      .limit(limit),
    sb
      .from("agent_runs")
      .select("id, status, agent_name, task, output, updated_at")
      .eq("status", "completed")
      .order("updated_at", { ascending: false })
      .limit(absorbedScanWindow),
  ]);

  const firstError = reconciliations.error ?? requiredRuns.error ?? completedRuns.error;
  if (firstError) {
    return NextResponse.json({ error: `Billing review query failed: ${firstError.message}` }, { status: 500 });
  }

  const absorbedOverageRuns = ((completedRuns.data ?? []) as RunRow[])
    .filter((run) => absorbedCredits(run) > 0)
    .slice(0, limit)
    .map((run) => ({ ...run, credits_uncollected: absorbedCredits(run) }));

  return NextResponse.json({
    reconciliations: reconciliations.data ?? [],
    reconciliationRequiredRuns: requiredRuns.data ?? [],
    absorbedOverageRuns,
    summary: {
      reconciliationsReturned: (reconciliations.data ?? []).length,
      reconciliationRequiredRunsReturned: (requiredRuns.data ?? []).length,
      absorbedOverageRunsReturned: absorbedOverageRuns.length,
      absorbedCreditsTotal: absorbedOverageRuns.reduce((sum, run) => sum + run.credits_uncollected, 0),
      absorbedScanWindow,
      limit,
      status: statusParam,
    },
  });
}

export async function PATCH(req: NextRequest) {
  const denied = await requireOwner(req);
  if (denied) return denied;

  let body: { id?: unknown; status?: unknown };
  try {
    body = (await req.json()) as { id?: unknown; status?: unknown };
  } catch {
    return NextResponse.json({ error: "JSON body required" }, { status: 400 });
  }
  if (typeof body.id !== "string" || !body.id) {
    return NextResponse.json({ error: "id is required" }, { status: 400 });
  }
  if (body.status !== "resolved" && body.status !== "failed") {
    return NextResponse.json({ error: 'status must be "resolved" or "failed"' }, { status: 400 });
  }

  // Only a pending item can be closed; reviewed history is never rewritten.
  const { data, error } = await getAdminSupabase()
    .from("billing_reconciliations")
    .update({ status: body.status, resolved_at: new Date().toISOString() })
    .eq("id", body.id)
    .eq("status", "pending")
    .select("id, idempotency_key, credits_expected, reason, status, created_at, resolved_at")
    .maybeSingle();

  if (error) {
    return NextResponse.json({ error: `Billing review update failed: ${error.message}` }, { status: 500 });
  }
  if (!data) {
    return NextResponse.json({ error: "No pending reconciliation with that id" }, { status: 404 });
  }
  return NextResponse.json({ reconciliation: data });
}
