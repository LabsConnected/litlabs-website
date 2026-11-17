import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { revokeLocalDevice } from "@/lib/projects/local-devices";

/**
 * DELETE /api/local-devices/[deviceId]
 * Revoke a paired device for the authenticated user. Projects bound
 * to a revoked device keep their rows but can no longer be exercised:
 * registration and workspace binding require an active pairing.
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ deviceId: string }> },
) {
  const { userId } = await auth(request);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { deviceId } = await params;
  try {
    const revoked = await revokeLocalDevice(userId, deviceId);
    if (!revoked) {
      return NextResponse.json({ error: "Device not found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
