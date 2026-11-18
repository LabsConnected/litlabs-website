/**
 * Local Project Bridge — device pairing.
 *
 * A "device" is the local terminal-server installation this deployment
 * is configured to reach. Identity is cryptographic: the terminal
 * server holds a persistent Ed25519 keypair and the pairing fingerprint
 * is sha256("litt-local-device:" + publicKeyPem). It is unique per
 * install, cannot be derived from the service URL, and survives URL or
 * port changes.
 *
 * Pairing is an explicit, per-user, revocable act. The server fetches
 * the device identity over the internal service channel, then proves
 * possession by asking the device to sign a random nonce and verifying
 * the signature against the advertised public key — a client can never
 * pair an arbitrary fingerprint. Revocation is pushed to every bound
 * workspace descriptor so direct /ws-files calls fail closed
 * immediately, not just future registrations.
 */

import { createHash, verify as cryptoVerify } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase";
import { resolveTerminalInternalUrl } from "@/lib/terminal-url";
import {
  getLocalDeviceIdentityInternal,
  requestDeviceEnrollmentChallengeInternal,
  setLocalWorkspaceDeviceAccessInternal,
  signLocalDeviceNonceInternal,
} from "@/lib/terminal-internal-client";
import {
  getRelayDeviceStatus,
  isBridgeRelayConfigured,
  setRelayDeviceAuthz,
} from "@/lib/bridge-relay-client";

const TABLE = "local_devices";
const PROJECTS_TABLE = "studio_projects";

export type LocalDeviceTransport = "lan" | "relay";

export interface LocalDevice {
  id: string;
  userId: string;
  name: string;
  fingerprint: string;
  publicKey: string | null;
  transport: LocalDeviceTransport;
  pairedAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
  /** Live relay presence for transport='relay' devices (best-effort). */
  online?: boolean | null;
}

interface LocalDeviceRow {
  id: string;
  user_id: string;
  name: string;
  fingerprint: string;
  public_key?: string | null;
  transport?: string | null;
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
    publicKey: row.public_key ?? null,
    transport: row.transport === "relay" ? "relay" : "lan",
    pairedAt: row.paired_at,
    lastSeenAt: row.last_seen_at,
    revokedAt: row.revoked_at,
  };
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

/**
 * Resolve the configured device's cryptographic identity and prove
 * possession: fetch {fingerprint, publicKey}, ask the device to sign a
 * fresh nonce, and verify the signature against that public key. The
 * fingerprint is sha256 over the public key — a MITM or a different
 * terminal-server install produces a different keypair and fails here.
 */
async function resolveDeviceIdentity(): Promise<{ fingerprint: string; publicKey: string }> {
  const identity = await getLocalDeviceIdentityInternal();
  // The device only signs nonces it issued itself (single-use,
  // 2-minute TTL), so the challenge must come from the device — a
  // caller-chosen nonce would be rejected with 403.
  const nonce = await requestDeviceEnrollmentChallengeInternal();
  const signature = await signLocalDeviceNonceInternal(nonce);
  const ok = cryptoVerify(
    null,
    Buffer.from(nonce, "utf-8"),
    identity.publicKey,
    Buffer.from(signature, "base64"),
  );
  if (!ok) {
    throw new Error("Device identity proof failed — the terminal server could not prove possession of its keypair");
  }
  // Belt-and-braces: the advertised fingerprint must be the hash of the
  // advertised public key, not an arbitrary string.
  const expected = createHash("sha256")
    .update(`litt-local-device:${identity.publicKey}`)
    .digest("hex");
  if (identity.fingerprint !== expected) {
    throw new Error("Device identity fingerprint does not match its public key");
  }
  return { fingerprint: identity.fingerprint, publicKey: identity.publicKey };
}

/**
 * Push device-access state onto every local workspace bound to a device
 * row. Best-effort per project: the DB row is the source of truth and
 * the next verifyProjectWorkspace call re-checks it; this push is what
 * closes the gap for direct /ws-files calls that bypass Next.js.
 */
async function pushDeviceAccessToBoundWorkspaces(
  deviceId: string,
  userId: string,
  revoked: boolean,
): Promise<void> {
  const { data, error } = await supabaseAdmin
    .from(PROJECTS_TABLE)
    .select("id, workspace_id")
    .eq("local_device_id", deviceId)
    .eq("source_type", "local")
    .not("workspace_id", "is", null);
  if (error || !data) return;
  for (const row of data as Array<{ id: string; workspace_id: string }>) {
    try {
      await setLocalWorkspaceDeviceAccessInternal(row.workspace_id, userId, revoked);
    } catch (pushErr) {
      console.warn(
        `[local-devices] device-access push failed for workspace ${row.workspace_id}:`,
        pushErr instanceof Error ? pushErr.message : pushErr,
      );
    }
  }
}

/** Pair (or re-pair) the configured terminal device for a user. */
export async function pairLocalDevice(
  userId: string,
  name?: string,
): Promise<LocalDevice> {
  const { fingerprint, publicKey } = await resolveDeviceIdentity();
  const deviceName = (name ?? "").trim() || localDeviceDefaultName();

  const { data: existing } = await supabaseAdmin
    .from(TABLE)
    .select("*")
    .eq("user_id", userId)
    .eq("fingerprint", fingerprint)
    .maybeSingle();

  if (existing) {
    // Re-pairing a revoked device restores it; a live pairing just
    // refreshes the display name, key, and last_seen.
    const { data, error } = await supabaseAdmin
      .from(TABLE)
      .update({
        name: deviceName,
        public_key: publicKey,
        transport: "lan",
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
    const device = rowToDevice(data as LocalDeviceRow);
    // Restore access on any workspaces still flagged revoked.
    await pushDeviceAccessToBoundWorkspaces(device.id, userId, false);
    // A re-pair also lifts any relay-side revocation for this fingerprint.
    await pushRelayAuthz(device.fingerprint, false);
    return device;
  }

  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .insert({
      user_id: userId,
      name: deviceName,
      fingerprint,
      public_key: publicKey,
      transport: "lan",
      last_seen_at: new Date().toISOString(),
    })
    .select()
    .single();

  if (error || !data) {
    throw new Error(`Failed to pair device: ${error?.message ?? "unknown"}`);
  }
  return rowToDevice(data as LocalDeviceRow);
}

/**
 * Best-effort relay-side authorization push. The relay refuses new agent
 * connections for revoked fingerprints and drops live ones; the DB row
 * remains the source of truth for project-level access.
 */
async function pushRelayAuthz(fingerprint: string, revoked: boolean): Promise<void> {
  if (!isBridgeRelayConfigured()) return;
  try {
    await setRelayDeviceAuthz(fingerprint, revoked);
  } catch (err) {
    console.warn(
      `[local-devices] relay authz push failed for ${fingerprint.slice(0, 12)}…:`,
      err instanceof Error ? err.message : err,
    );
  }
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
  const devices = ((data ?? []) as LocalDeviceRow[]).map(rowToDevice);
  // Live presence for relay devices — one status call each, bounded by
  // the relay client's own timeout; failures degrade to online:null.
  await Promise.all(
    devices.map(async (d) => {
      if (d.transport !== "relay" || d.revokedAt) {
        d.online = d.transport === "relay" ? false : null;
        return;
      }
      const status = await getRelayDeviceStatus(d.fingerprint);
      d.online = status ? status.online : false;
    }),
  );
  return devices;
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
    .select("id, fingerprint")
    .maybeSingle();
  if (error) {
    throw new Error(`Failed to revoke device: ${error.message}`);
  }
  if (!data) return false;
  // Immediate enforcement: flag every bound workspace descriptor so
  // direct /ws-files calls fail closed now, not at next registration.
  await pushDeviceAccessToBoundWorkspaces(deviceId, userId, true);
  // And cut the relay path: the relay drops the live agent connection
  // and refuses reconnects for this fingerprint.
  const fingerprint = (data as { fingerprint?: string }).fingerprint;
  if (fingerprint) await pushRelayAuthz(fingerprint, true);
  return true;
}

/**
 * Verify a device id belongs to this user and is not revoked.
 * Returns the device row or null. This is the pairing check used by
 * local project registration and workspace verification —
 * X-Internal-Service-Key alone is never sufficient because it
 * authenticates the service, not the user/device relationship.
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

export interface RelayPairingClaim {
  fingerprint: string;
  publicKey: string;
  name: string;
  claimedAt: string;
}

/**
 * Cloud Bridge: register a device that paired through the relay
 * pairing-code flow. The relay already proved Ed25519 key possession
 * (it verified the agent's signature over its own nonce); here we only
 * need internal consistency — fingerprint must be the SHA-256 of the
 * "litt-local-device:"-prefixed public key — before writing the row.
 * Ownership is the signed-in user who created the pairing code.
 */
export async function pairLocalDeviceFromRelayClaim(
  userId: string,
  claim: RelayPairingClaim,
): Promise<LocalDevice> {
  const expected = createHash("sha256")
    .update(`litt-local-device:${claim.publicKey}`)
    .digest("hex");
  if (claim.fingerprint !== expected) {
    throw new Error("Relay claim fingerprint does not match its public key");
  }
  const deviceName = (claim.name ?? "").trim() || "remote-device";

  const { data: existing } = await supabaseAdmin
    .from(TABLE)
    .select("*")
    .eq("user_id", userId)
    .eq("fingerprint", claim.fingerprint)
    .maybeSingle();

  if (existing) {
    const { data, error } = await supabaseAdmin
      .from(TABLE)
      .update({
        name: deviceName,
        public_key: claim.publicKey,
        transport: "relay",
        revoked_at: null,
        last_seen_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", (existing as LocalDeviceRow).id)
      .select()
      .single();
    if (error || !data) {
      throw new Error(`Failed to re-pair relay device: ${error?.message ?? "unknown"}`);
    }
    const device = rowToDevice(data as LocalDeviceRow);
    await pushDeviceAccessToBoundWorkspaces(device.id, userId, false);
    await pushRelayAuthz(device.fingerprint, false);
    return device;
  }

  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .insert({
      user_id: userId,
      name: deviceName,
      fingerprint: claim.fingerprint,
      public_key: claim.publicKey,
      transport: "relay",
      last_seen_at: new Date().toISOString(),
    })
    .select()
    .single();
  if (error || !data) {
    throw new Error(`Failed to pair relay device: ${error?.message ?? "unknown"}`);
  }
  await pushRelayAuthz(claim.fingerprint, false);
  return rowToDevice(data as LocalDeviceRow);
}
