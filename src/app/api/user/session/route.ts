import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/user/session — the server's own Clerk session verdict.
 *
 * Exists for the hybrid public paths (walk2 D5c, 2026-12-19): the
 * client auth hook can commit to a signed-out verdict that the
 * server session contradicts (Larry's Discover showed the
 * signed-out page while he was signed in). The client hook's
 * signed-out answer on those paths is verified against this
 * endpoint before any public chrome renders. Read-only: it reports
 * the session, it never creates or mutates one. (Deliberately NOT
 * under /api/auth/* — those are the removed legacy auth endpoints,
 * see tests/auth-consolidation.test.tsx.)
 */
export async function GET() {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ signedIn: false }, { status: 401 });
  }
  return NextResponse.json({ signedIn: true, userId });
}
