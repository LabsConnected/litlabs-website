import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { withRateLimit } from "@/lib/rate-limiter";
import {
  EDGE_TTS_MAX_CHARS,
  isEdgePresetId,
  synthesizeEdgeNeural,
} from "@/features/voice/lib/edge-tts-server";

export const runtime = "nodejs";

/**
 * POST /api/voice/edge-tts { text, preset }
 * Free Microsoft Edge neural voices for named Studio presets
 * (Aria/Jenny/Guy/Sonia/Natasha). Woman stays browser Google US
 * English and is rejected here. No paid provider, no slept service.
 */
async function handler(req: NextRequest) {
  const { userId } = await auth(req);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = (await req.json().catch(() => null)) as
    | { text?: unknown; preset?: unknown }
    | null;
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text) return NextResponse.json({ error: "Text required" }, { status: 400 });
  const preset = body?.preset;
  if (!isEdgePresetId(preset)) {
    return NextResponse.json({ error: "Unknown neural voice preset" }, { status: 400 });
  }
  try {
    const audio = await synthesizeEdgeNeural(text.slice(0, EDGE_TTS_MAX_CHARS), preset);
    return new NextResponse(new Uint8Array(audio) as unknown as BodyInit, {
      headers: {
        "Content-Type": "audio/mpeg",
        "Cache-Control": "private, no-store",
        "X-LiTT-Voice-Preset": preset,
      },
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Neural voice failed" },
      { status: 502 },
    );
  }
}

export const POST = withRateLimit(handler, 30, 60);
