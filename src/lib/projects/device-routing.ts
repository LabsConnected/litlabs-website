/**
 * Local Project Bridge — device routing.
 *
 * A paired device is either:
 *   transport "lan"   — the terminal-server this deployment is
 *                       configured to reach directly (existing behavior).
 *   transport "relay" — a remote PC reached through the authenticated
 *                       cloud relay's transparent /d/<fingerprint> proxy.
 *
 * Every server-side terminal call for a local project must resolve its
 * base URL through here so relay devices are reached via the relay and
 * LAN devices keep using TERMINAL_SERVER_* unchanged. Resolution is
 * keyed off the project row's local_device_id — the browser never
 * supplies a device fingerprint or URL.
 */

import "server-only";

import { supabaseAdmin } from "@/lib/supabase";
import { resolveTerminalBaseUrl } from "@/lib/terminal-config";
import { devicePublicBaseUrl, isBridgeRelayConfigured } from "@/lib/bridge-relay-client";

export interface DeviceRoute {
  deviceId: string;
  fingerprint: string;
  transport: "lan" | "relay";
}

interface RouteCacheEntry {
  route: DeviceRoute | null;
  expiresAt: number;
}

const ROUTE_CACHE_TTL_MS = 30_000;
const routeCache = new Map<string, RouteCacheEntry>();

function cacheGet(key: string): DeviceRoute | null | undefined {
  const hit = routeCache.get(key);
  if (!hit) return undefined;
  if (hit.expiresAt <= Date.now()) {
    routeCache.delete(key);
    return undefined;
  }
  return hit.route;
}

function cacheSet(key: string, route: DeviceRoute | null): void {
  routeCache.set(key, { route, expiresAt: Date.now() + ROUTE_CACHE_TTL_MS });
}

/** Test hook — drop cached routes. */
export function clearDeviceRouteCache(): void {
  routeCache.clear();
}

async function routeForDeviceId(deviceId: string): Promise<DeviceRoute | null> {
  const cached = cacheGet(`device:${deviceId}`);
  if (cached !== undefined) return cached;

  const { data, error } = await supabaseAdmin
    .from("local_devices")
    .select("id, fingerprint, transport, revoked_at")
    .eq("id", deviceId)
    .maybeSingle();
  if (error) throw new Error(`Device route lookup failed: ${error.message}`);
  if (!data || data.revoked_at) {
    cacheSet(`device:${deviceId}`, null);
    return null;
  }
  const row = data as { id: string; fingerprint: string; transport: string | null };
  const route: DeviceRoute = {
    deviceId: row.id,
    fingerprint: row.fingerprint,
    transport: row.transport === "relay" ? "relay" : "lan",
  };
  cacheSet(`device:${deviceId}`, route);
  return route;
}

async function routeForProjectId(projectId: string): Promise<DeviceRoute | null> {
  const cached = cacheGet(`project:${projectId}`);
  if (cached !== undefined) return cached;

  const { data, error } = await supabaseAdmin
    .from("studio_projects")
    .select("local_device_id")
    .eq("id", projectId)
    .maybeSingle();
  if (error) throw new Error(`Project device lookup failed: ${error.message}`);
  const deviceId = (data as { local_device_id?: string | null } | null)?.local_device_id;
  if (!deviceId) {
    cacheSet(`project:${projectId}`, null);
    return null;
  }
  const route = await routeForDeviceId(deviceId);
  cacheSet(`project:${projectId}`, route);
  return route;
}

/**
 * Resolve the device route for a workspace. Local workspaces use the
 * deterministic `local-<projectId>` id; anything else is not a local
 * project and always routes direct.
 */
export async function getDeviceRouteForWorkspaceId(
  workspaceId: string,
): Promise<DeviceRoute | null> {
  if (!workspaceId.startsWith("local-")) return null;
  return routeForProjectId(workspaceId.slice("local-".length));
}

export async function getDeviceRouteForProjectId(
  projectId: string,
): Promise<DeviceRoute | null> {
  return routeForProjectId(projectId);
}

/**
 * Base URL for server-side terminal calls. Relay devices go through the
 * relay's transparent proxy (end-to-end terminal auth is unchanged —
 * the proxy forwards headers verbatim); everything else uses the
 * configured internal terminal URL. Falls back to direct when the relay
 * is not configured so a missing env never silently breaks LAN devices.
 */
export function terminalBaseForRoute(route: DeviceRoute | null): string {
  if (route?.transport === "relay" && isBridgeRelayConfigured()) {
    // Server-side calls use the relay's own base (BRIDGE_RELAY_URL) —
    // the public URL is the same service advertised to browsers.
    const relayBase = (
      process.env.BRIDGE_RELAY_URL ??
      process.env.BRIDGE_RELAY_PUBLIC_URL ??
      ""
    ).replace(/\/+$/, "");
    if (relayBase) return `${relayBase}/d/${route.fingerprint}`;
  }
  return resolveTerminalBaseUrl();
}

/** Resolve the terminal base URL for a workspace-scoped call. */
export async function terminalBaseForWorkspaceId(workspaceId: string): Promise<string> {
  try {
    const route = await getDeviceRouteForWorkspaceId(workspaceId);
    return terminalBaseForRoute(route);
  } catch {
    return resolveTerminalBaseUrl();
  }
}

/** Resolve the terminal base URL for a project-scoped call (prepare). */
export async function terminalBaseForProjectId(projectId: string): Promise<string> {
  try {
    const route = await getDeviceRouteForProjectId(projectId);
    return terminalBaseForRoute(route);
  } catch {
    return resolveTerminalBaseUrl();
  }
}

/**
 * Browser-facing base URL for a workspace (token route / preview proxy).
 * Returns null for non-relay routes so callers keep their existing
 * configured-URL behavior.
 */
export async function browserBaseUrlForWorkspaceId(
  workspaceId: string,
): Promise<string | null> {
  try {
    const route = await getDeviceRouteForWorkspaceId(workspaceId);
    if (route?.transport === "relay" && isBridgeRelayConfigured()) {
      return devicePublicBaseUrl(route.fingerprint);
    }
  } catch {
    // Fall through — direct URL behavior.
  }
  return null;
}
