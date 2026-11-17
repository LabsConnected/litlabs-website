import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import {
  listLocalDevices,
  pairLocalDevice,
} from "@/lib/projects/local-devices";

/**
 * GET /api/local-devices
 * List devices paired to the authenticated user.
 */
export async function GET(request: NextRequest) {
  const { userId } = await auth(request);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const devices = await listLocalDevices(userId);
    return NextResponse.json({ devices });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/**
 * POST /api/local-devices
 * Pair the configured local terminal-server instance to this user.
 *
 * The device fingerprint is derived server-side from the terminal
 * URL this deployment is configured to reach — the client supplies
 * only an optional display name and can never pair an arbitrary
 * fingerprint. Re-pairing restores a previously revoked pairing.
 *
 * Body: { name?: string }
 */
export async function POST(request: NextRequest) {
  const { userId } = await auth(request);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) ?? {};
  } catch {
    // Empty body is fine — the device identity is server-derived.
  }
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name.length > 80) {
    return NextResponse.json({ error: "Device name too long" }, { status: 400 });
  }

  try {
    const device = await pairLocalDevice(userId, name || undefined);
    return NextResponse.json({ device }, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
