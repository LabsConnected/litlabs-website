import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { discoverLocalProjectsInternal } from "@/lib/terminal-internal-client";
import { getActivePairedDevice } from "@/lib/projects/local-devices";

/**
 * GET /api/local-projects/discover?deviceId=<id>
 * Local Project Bridge: list candidate project folders on a paired
 * device inside its authorized roots. Requires sign-in; the underlying
 * terminal-server call is service-key authenticated and routed through
 * the cloud relay for relay-paired devices. Without deviceId the
 * configured LAN device is used (legacy single-device behavior).
 * Returns { roots, projects, disabled? } — paths are canonical hints
 * that are re-validated again at registration.
 */
export async function GET(request: NextRequest) {
  const { userId } = await auth(request);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const deviceId = request.nextUrl.searchParams.get("deviceId");
    let fingerprint: string | undefined;
    if (deviceId) {
      const device = await getActivePairedDevice(userId, deviceId);
      if (!device) {
        return NextResponse.json({ error: "Device not found or revoked" }, { status: 404 });
      }
      // Only relay devices are addressed by fingerprint; LAN devices
      // keep using the configured direct terminal URL.
      fingerprint = device.transport === "relay" ? device.fingerprint : undefined;
    }
    const result = await discoverLocalProjectsInternal(fingerprint);
    return NextResponse.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Discovery failed";
    const status = message.includes("not configured") ? 503 : 502;
    return NextResponse.json({ error: message }, { status });
  }
}
