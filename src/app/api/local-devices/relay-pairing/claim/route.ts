import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { getRelayClaim, isBridgeRelayConfigured } from "@/lib/bridge-relay-client";
import { pairLocalDeviceFromRelayClaim } from "@/lib/projects/local-devices";

export const runtime = "nodejs";

/**
 * GET /api/local-devices/relay-pairing?code=XXXX
 *
 * Poll for the relay pairing claim created by POST on this route. While
 * the agent has not connected yet the relay has no claim → 404
 * {status:"pending"}. Once claimed, the device is registered for THIS
 * user (transport="relay") and the claim is consumed.
 */
export async function GET(request: NextRequest) {
  const { userId } = await auth(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isBridgeRelayConfigured()) {
    return NextResponse.json(
      { error: "Cloud bridge relay is not configured", code: "RELAY_NOT_CONFIGURED" },
      { status: 503 },
    );
  }
  const code = request.nextUrl.searchParams.get("code") ?? "";
  if (!/^[A-Za-z0-9]{4,64}$/.test(code)) {
    return NextResponse.json({ error: "Invalid pairing code" }, { status: 400 });
  }
  try {
    const claim = await getRelayClaim(code);
    if (!claim) {
      return NextResponse.json({ status: "pending" }, { status: 404 });
    }
    const device = await pairLocalDeviceFromRelayClaim(userId, claim);
    return NextResponse.json({ status: "paired", device });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Pairing claim failed" },
      { status: 502 },
    );
  }
}
