import { NextRequest, NextResponse } from "next/server";
import { withRateLimit } from "@/lib/rate-limiter";
import {
  claimPairing,
  deviceHeartbeat,
  pollRelayJob,
  submitRelayResult,
  supabaseOllamaPairingStore,
} from "@/lib/litt-intelligence/ollama-pairing";

// BYOK Stage 3 — device side. The user's local LiTT agent dials OUT to
// this endpoint; Ollama on that machine is never exposed inbound.
//   POST { action: "claim", code, models }        -> device token (once)
//   POST { action: "heartbeat", models }          Bearer device token
//   POST { action: "poll" }                       Bearer device token
//   POST { action: "result", jobId, result|error } Bearer device token
// Any ollamaUrl/host field is rejected by validateDeviceReport.

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

function bearer(req: NextRequest): string {
  const header = req.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

async function postHandler(req: NextRequest): Promise<NextResponse> {
  const store = supabaseOllamaPairingStore();
  if (!store) return json({ error: "Ollama pairing is not configured" }, 503);
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return json({ error: "Request body must be JSON" }, 400);
  }
  try {
    switch (body.action) {
      case "claim": {
        const result = await claimPairing(store, typeof body.code === "string" ? body.code : "", body);
        if (!result.ok) return json({ error: result.error }, 401);
        return json({ deviceId: result.deviceId, deviceToken: result.deviceToken }, 201);
      }
      case "heartbeat": {
        const result = await deviceHeartbeat(store, bearer(req), body);
        if (!result.ok) return json({ error: result.error }, 401);
        return json({ device: result.device });
      }
      case "poll": {
        const result = await pollRelayJob(store, bearer(req));
        if (!result.ok) return json({ error: result.error }, 401);
        return json({ job: result.job });
      }
      case "result": {
        const result = await submitRelayResult(
          store,
          bearer(req),
          typeof body.jobId === "string" ? body.jobId : "",
          {
            result: typeof body.result === "string" ? body.result : undefined,
            error: typeof body.error === "string" ? body.error : undefined,
          },
        );
        if (!result.ok) return json({ error: result.error }, 401);
        return json({ ok: true });
      }
      default:
        return json({ error: "action must be claim, heartbeat, poll or result" }, 400);
    }
  } catch {
    return json({ error: "Device request failed" }, 500);
  }
}

export const POST = withRateLimit(postHandler);
