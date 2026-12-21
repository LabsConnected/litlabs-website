import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/voice/health
 *
 * Voice health for the CURRENT voice architecture (Larry, 2026-12-20):
 * Studio chat voice is the browser's built-in speech (Web Speech API
 * recognition + speechSynthesis) — it has no server-side provider, no
 * token service, and no configuration to check. The old cloud voice
 * provider and its token service were removed from the codebase.
 *
 * The only server-side voice transport that still exists is LiveKit,
 * used by the separate LiTT Live feature; its configuration is reported
 * under `details.livekit` for the surfaces that care about it.
 *
 * Response contract (unchanged shape — Studio's connection summary and
 * the runtime-context pipeline consume these fields):
 * {
 *   "provider": "browser",
 *   "configured": true,        // browser voice needs no server config
 *   "tokenService": "healthy", // no token service exists to fail
 *   "transport": "disconnected", // always — transport is client-side state
 *   "available": true,
 *   "checkedAt": "ISO_TIMESTAMP",
 *   "details": { livekit: { configured, url, apiKey, apiSecret } }
 * }
 */
export async function GET(req: NextRequest) {
  const { userId } = await auth(req);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const checkedAt = new Date().toISOString();

  // LiveKit configuration (the LiTT Live realtime transport — a separate
  // feature from Studio chat voice, which is browser speech).
  const livekitUrl = process.env.LIVEKIT_URL;
  const livekitApiKey = process.env.LIVEKIT_API_KEY;
  const livekitApiSecret = process.env.LIVEKIT_API_SECRET;
  const livekitConfigured = !!(livekitUrl && livekitApiKey && livekitApiSecret);

  const details = {
    livekit: {
      configured: livekitConfigured,
      url: !!livekitUrl,
      apiKey: !!livekitApiKey,
      apiSecret: !!livekitApiSecret,
    },
  };

  return NextResponse.json({
    provider: "browser",
    configured: true,
    tokenService: "healthy",
    transport: "disconnected", // transport is client-side state, not server-side
    available: true,
    details,
    checkedAt,
  }, { headers: { "Cache-Control": "no-store, max-age=0" } });
}
