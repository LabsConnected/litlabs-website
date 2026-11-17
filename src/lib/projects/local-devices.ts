/**
 * Local Project Bridge — device pairing.
 *
 * A "device" is the local terminal-server instance this deployment is
 * configured to reach (resolveTerminalInternalUrl). Pairing is an
 * explicit, per-user, revocable act: the server derives the device
 * fingerprint itself from the configured terminal URL — a client can
 * never pair an arbitrary fingerprint — and stores it in
 * local_devices. Project registration and workspace binding require a
 * paired, non-revoked device owned by the same user.
 */

import { createHash } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase";
import { resolveTerminalInternalUrl } from "@/lib/terminal-url";

const TABLE = "local_devices";

export interface LocalDevice {
  id: string;
  userId: string;
  name: string;
  fingerprint: string;
  pairedAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
}

interface LocalDeviceRow {
  id: string;
  user_id: string;
  name: string;
  fingerprint: string;
  paired_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
}

function rowToDevice(row: LocalDeviceRow): LocalDevice {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    fingerprint: row.fingerprint,
    pairedAt: row.paired_at,
    lastSeenAt: row.last_seen_at,
    revokedAt: row.revoked_at,
  };
}

/**
 * Fingerprint of the configured terminal-server instance. Derived
 * server-side from the internal URL — never accepted from a client.
 */
export function localDeviceFingerprint(): string {
  const { url } = resolveTerminalInternalUrl();
  return createHash("sha256").update(`litt-local-device:${url}`).digest("hex");
}

/** Human-friendly label for the configured terminal instance. */
export function localDeviceDefaultName(): string {
  try {
    const { url } = resolveTerminalInternalUrl();
    return new URL(url).host || url;
  } catch {
    return "local-terminal";
  }
}

/** Pair (or re-pair) the configured terminal instance for a user. */
export async function pairLocalDevice(
  userId: string,
  name?: string,
): Promise<LocalDevice> {
  const fingerprint = localDeviceFingerprint();
  const deviceName = (name ?? "").trim() || localDeviceDefaultName();

  const { data: existing } = await supabaseAdmin
    .from(TABLE)
    .select("*")
    .eq("user_id", userId)
    .eq("fingerprint", fingerprint)
    .maybeSingle();

  if (existing) {
    // Re-pairing a revoked device restores it; a live pairing just
    // refreshes the display name and last_seen.
    const { data, error } = await supabaseAdmin
      .from(TABLE)
      .update({
        name: deviceName,
        revoked_at: null,
        last_seen_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", (existing as LocalDeviceRow).id)
      .select()
      .single();
    if (error || !data) {
      throw new Error(`Failed to re-pair device: ${error?.message ?? "unknown"}`);
    }
    return rowToDevice(data as LocalDeviceRow);
  }

  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .insert({
      user_id: userId,
      name: deviceName,
      fingerprint,
      last_seen_at: new Date().toISOString(),
    })
    .select()
    .single();

  if (error || !data) {
    throw new Error(`Failed to pair device: ${error?.message ?? "unknown"}`);
  }
  return rowToDevice(data as LocalDeviceRow);
}

export async function listLocalDevices(userId: string): Promise<LocalDevice[]> {
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .select("*")
    .eq("user_id", userId)
    .order("paired_at", { ascending: false });
  if (error) {
    throw new Error(`Failed to list devices: ${error.message}`);
  }
  return ((data ?? []) as LocalDeviceRow[]).map(rowToDevice);
}

export async function revokeLocalDevice(
  userId: string,
  deviceId: string,
): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .update({ revoked_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq("id", deviceId)
    .eq("user_id", userId)
    .is("revoked_at", null)
    .select("id")
    .maybeSingle();
  if (error) {
    throw new Error(`Failed to revoke device: ${error.message}`);
  }
  return !!data;
}

/**
 * Verify a device id belongs to this user and is not revoked.
 * Returns the device row or null. This is the pairing check used by
 * local project registration — X-Internal-Service-Key alone is never
 * sufficient because it authenticates the service, not the user/device
 * relationship.
 */
export async function getActivePairedDevice(
  userId: string,
  deviceId: string,
): Promise<LocalDevice | null> {
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .select("*")
    .eq("id", deviceId)
    .eq("user_id", userId)
    .is("revoked_at", null)
    .maybeSingle();
  if (error) {
    throw new Error(`Failed to verify device pairing: ${error.message}`);
  }
  return data ? rowToDevice(data as LocalDeviceRow) : null;
}
