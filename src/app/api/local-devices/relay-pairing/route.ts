import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { createRelayPairingCode, isBridgeRelayConfigured } from "@/lib/bridge-relay-client";

export const runtime = "nodejs";

/**
 * POST /api/local-devices/relay-pairing
 *
 * Cloud Bridge: create a short-lived pairing code the user enters into
 * the PC-side bridge agent (`bridge-agent --code …`). The code is not
 * itself a credential — the agent must still prove Ed25519 key
 * possession to the relay, and the claim is bound to the signed-in
 * user who polls GET /api/local-devices/relay-pairing?code=….
 */
export async function POST(request: NextRequest) {
  const { userId } = await auth(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isBridgeRelayConfigured()) {
    return NextResponse.json(
      { error: "Cloud bridge relay is not configured", code: "RELAY_NOT_CONFIGURED" },
      { status: 503 },
    );
  }
  try {
    const pairing = await createRelayPairingCode();
    return NextResponse.json(pairing, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to create pairing code" },
      { status: 502 },
    );
  }
}
