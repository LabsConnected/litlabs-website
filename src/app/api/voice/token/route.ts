import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@/lib/auth";
import {
  getVoiceAuthSecret,
  mintVoiceToken,
  voiceSecretFingerprint,
} from "@/lib/voice/voice-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const { userId } = await auth(request);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const apiKey = process.env.INWORLD_API_KEY;
  // Read VOICE_WS_URL at runtime (server-side). NEXT_PUBLIC_ vars are inlined
  // at build time by webpack, so process.env.NEXT_PUBLIC_VOICE_WS_URL returns
  // the build-time value, not the current Railway variable. Use a plain
  // server-side var with a fallback to the NEXT_PUBLIC_ one for local dev.
  const voiceWsUrl = process.env.VOICE_WS_URL || process.env.NEXT_PUBLIC_VOICE_WS_URL;
  if (!apiKey) {
    return NextResponse.json(
      {
        error: "Voice service is not configured. Set INWORLD_API_KEY, INWORLD_LITT_VOICE, and INWORLD_SPARK_VOICE.",
        configured: false,
        details: {
          apiKey: false,
          littVoice: false,
          sparkVoice: false,
          wsUrl: !!voiceWsUrl,
        },
      },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  try {
    const secret = getVoiceAuthSecret();

    // The token payload carries ONLY sub/iat/exp (see voice-token.ts).
    // The Inworld API key is never placed in the token — the payload is
    // merely encoded, and the voice server uses its own env credential.
    const { token, payload } = mintVoiceToken(userId, secret);

    const littVoice = process.env.INWORLD_LITT_VOICE || "";
    const sparkVoice = process.env.INWORLD_SPARK_VOICE || "";

    if (!littVoice || !voiceWsUrl) {
      const missing = [
        !littVoice && "INWORLD_LITT_VOICE",
        !voiceWsUrl && "VOICE_WS_URL",
      ].filter(Boolean);
      return NextResponse.json(
        {
          error: `Voice service is not configured. Set ${missing.join(" and ")}.`,
          configured: false,
          details: {
            apiKey: true,
            littVoice: !!littVoice,
            sparkVoice: !!sparkVoice,
            wsUrl: !!voiceWsUrl,
          },
        },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    }

    return NextResponse.json(
      {
        token,
        expiresAt: payload.exp * 1000,
        endpoint: voiceWsUrl,
        littVoice,
        sparkVoice: sparkVoice || littVoice,
        configured: true,
        secretFp: voiceSecretFingerprint(secret),
        details: {
          apiKey: true,
          littVoice: true,
          sparkVoice: !!sparkVoice,
          wsUrl: !!voiceWsUrl,
        },
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (_error) {
    return NextResponse.json(
      { error: "Voice authentication is unavailable" },
      { status: 503 },
    );
  }
}
