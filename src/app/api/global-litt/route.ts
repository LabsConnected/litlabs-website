import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { getOrCreateGlobalLittProject } from "@/lib/studio/global-litt-project";

/**
 * GET /api/global-litt
 *
 * Get or create the authenticated user's Global LiTT system project.
 *
 * The Global LiTT project is a server-owned system project (is_system=true,
 * system_type='global_litt') that serves as the canonical home for Global
 * LiTT conversations. It is hidden from normal project lists.
 *
 * Returns: { project: { id, name, ... } }
 */

export async function GET(request: NextRequest) {
  const { userId } = await auth(request);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { project, error } = await getOrCreateGlobalLittProject(userId);
    if (error || !project) {
      return NextResponse.json({ error: error ?? "Unknown error" }, { status: 500 });
    }
    return NextResponse.json({ project });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Unknown error" },
      { status: 500 }
    );
  }
}
