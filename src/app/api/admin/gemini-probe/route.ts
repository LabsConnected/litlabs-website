// Admin-only Gemini live-availability probe.
//
// Purpose: answer "would a real Gemini call succeed right now" (billing
// restored? model reachable?) with actual runtime evidence, independent of
// GEMINI_DISABLED — this route never consults or changes that flag, so
// routing stays exactly as configured regardless of what this reports.
//
// Security: owner/admin only (Clerk session + isOwnerClerkId). The server
// reads GEMINI_API_KEY from its own environment; the key is never read from
// a request, logged, or included in the response. On failure, only the
// HTTP status class and a short, key-redacted message are returned.
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { GoogleGenerativeAI } from "@google/generative-ai";
import { auth } from "@/lib/auth";
import { isOwnerClerkId } from "@/lib/owner-identity";
import { withRateLimit } from "@/lib/rate-limiter";

export const runtime = "nodejs";

function redact(message: string, key: string): string {
  return key ? message.split(key).join("[redacted]") : message;
}

// Each call makes one real, billable-if-live Gemini request — rate limited
// even for the owner so a retry loop or scripting mistake can't turn a
// diagnostic into unbounded cost exposure.
async function handleGet(req: NextRequest) {
  const { userId } = await auth(req);
  if (!isOwnerClerkId(userId)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    return NextResponse.json({ ok: false, reason: "GEMINI_API_KEY not set" });
  }

  const modelName = process.env.GEMINI_PRIMARY_MODEL || "gemini-flash-latest";
  const genAI = new GoogleGenerativeAI(key);
  const model = genAI.getGenerativeModel({ model: modelName });

  const t0 = Date.now();
  try {
    const result = await model.generateContent("Reply with exactly the word: OK");
    const text = result.response.text();
    return NextResponse.json({
      ok: true,
      model: modelName,
      elapsedMs: Date.now() - t0,
      responseLooksValid: text.trim().length > 0,
      geminiDisabledFlagUnchanged: process.env.GEMINI_DISABLED === "true",
    });
  } catch (err) {
    const elapsedMs = Date.now() - t0;
    const status =
      (err as { status?: number })?.status ??
      (err as { response?: { status?: number } })?.response?.status ??
      null;
    const rawMessage = err instanceof Error ? err.message : String(err);
    return NextResponse.json({
      ok: false,
      model: modelName,
      elapsedMs,
      status,
      // 402 = billing/quota exhausted (the documented reason GEMINI_DISABLED
      // was set); 429 = rate limited but billing-live; anything else is a
      // different failure class entirely.
      billingLikelyStillDepleted: status === 402,
      message: redact(rawMessage.slice(0, 300), key),
    });
  }
}

export const GET = withRateLimit(handleGet, 5, 300);
