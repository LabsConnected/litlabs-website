import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { discoverLocalProjectsInternal } from "@/lib/terminal-internal-client";

/**
 * GET /api/local-projects/discover
 * Local Project Bridge: list candidate project folders on the paired
 * device inside its authorized roots. Requires sign-in; the underlying
 * terminal-server call is service-key authenticated. Returns
 * { roots, projects, disabled? } — paths are canonical hints that are
 * re-validated again at registration.
 */
export async function GET(request: NextRequest) {
  const { userId } = await auth(request);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const result = await discoverLocalProjectsInternal();
    return NextResponse.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Discovery failed";
    const status = message.includes("not configured") ? 503 : 502;
    return NextResponse.json({ error: message }, { status });
  }
}
