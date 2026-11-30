import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";

/**
 * POST /api/litt/runs/[runId]/retry
 *
 * RETIRED (410 Gone). The previous implementation minted a new
 * agent_runs row with status "pending" without ever calling
 * reserveCredits/reserve_bits — a billable-looking run created
 * entirely outside the canonical reserve→settle machinery, and it
 * copied the always-zero top-level credits_charged column forward.
 * No caller exists in the product surface; retrying a run must go
 * through the normal run creation path so reservation, idempotency,
 * and settlement all apply.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ runId: string }> },
) {
  const { userId } = await auth(request);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  await params;
  return NextResponse.json(
    {
      error: "Run retry is not supported on this endpoint. Start a new run so credit reservation and settlement apply.",
      runId: "unknown",
    },
    { status: 410 },
  );
}
