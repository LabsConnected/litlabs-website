/**
 * LiTT Cloud Bridge — relay client (server-only).
 *
 * Studio reaches a user's PC through the authenticated cloud relay:
 *   - service endpoints (pairing codes, claims, device authz, status,
 *     /call envelopes) authenticate with BRIDGE_RELAY_SERVICE_KEY —
 *     a server-side secret the browser never sees.
 *   - browser-facing device traffic uses the transparent /d/<fp>/*
 *     reverse proxy, where end-to-end auth stays inside the
 *     terminal-server (terminal JWT + workspace binding). The relay
 *     adds no trust of its own there.
 *
 * Env:
 *   BRIDGE_RELAY_URL           http(s) base of the relay, e.g. http://127.0.0.1:4300
 *   BRIDGE_RELAY_SERVICE_KEY   shared secret (min 32 chars)
 *   BRIDGE_RELAY_PUBLIC_URL    browser-reachable base for /d/ links —
 *                              defaults to BRIDGE_RELAY_URL with ws→http
 *                              normalization NOT applied (must be http(s)).
 */

import "server-only";

const RELAY_URL = () => (process.env.BRIDGE_RELAY_URL ?? "").replace(/\/+$/, "");
const RELAY_PUBLIC_URL = () =>
  (process.env.BRIDGE_RELAY_PUBLIC_URL ?? process.env.BRIDGE_RELAY_URL ?? "").replace(/\/+$/, "");
const SERVICE_KEY = () => process.env.BRIDGE_RELAY_SERVICE_KEY ?? "";

export function isBridgeRelayConfigured(): boolean {
  return RELAY_URL().length > 0 && SERVICE_KEY().length >= 32;
}

/** Browser-facing base URL for a device's transparent proxy path. */
export function devicePublicBaseUrl(fingerprint: string): string {
  return `${RELAY_PUBLIC_URL()}/d/${fingerprint}`;
}

async function relayFetch(path: string, init: RequestInit, timeoutMs = 20_000): Promise<Response> {
  const base = RELAY_URL();
  const key = SERVICE_KEY();
  if (!base || key.length < 32) {
    throw new Error("Bridge relay is not configured (BRIDGE_RELAY_URL / BRIDGE_RELAY_SERVICE_KEY)");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(`${base}${path}`, {
      ...init,
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
        ...(init.headers ?? {}),
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

export interface PairingCode {
  code: string;
  expiresAt: string;
}

export async function createRelayPairingCode(): Promise<PairingCode> {
  const resp = await relayFetch("/pairing-codes", { method: "POST", body: "{}" });
  if (!resp.ok) throw new Error(`Relay pairing-code request failed (${resp.status})`);
  return (await resp.json()) as PairingCode;
}

export interface DeviceClaim {
  status: "claimed";
  fingerprint: string;
  publicKey: string;
  name: string;
  claimedAt: string;
}

/** Poll for a pairing claim. Returns null while pending/expired. */
export async function getRelayClaim(code: string): Promise<DeviceClaim | null> {
  const resp = await relayFetch(`/claims/${encodeURIComponent(code)}`, { method: "GET" });
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`Relay claim lookup failed (${resp.status})`);
  return (await resp.json()) as DeviceClaim;
}

export async function setRelayDeviceAuthz(fingerprint: string, revoked: boolean): Promise<void> {
  const resp = await relayFetch("/device-authz", {
    method: "POST",
    body: JSON.stringify({ fingerprint, revoked }),
  });
  if (!resp.ok) throw new Error(`Relay device-authz failed (${resp.status})`);
}

export interface RelayDeviceStatus {
  fingerprint: string;
  online: boolean;
  name: string | null;
  lastSeen: string | null;
  connectedAt: string | null;
}

export async function getRelayDeviceStatus(fingerprint: string): Promise<RelayDeviceStatus | null> {
  if (!isBridgeRelayConfigured()) return null;
  try {
    const resp = await relayFetch(`/devices/${fingerprint}/status`, { method: "GET" }, 10_000);
    if (!resp.ok) return null;
    return (await resp.json()) as RelayDeviceStatus;
  } catch {
    return null;
  }
}

export interface RelayCallResult {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

/**
 * Execute an HTTP request on the device through the relay envelope.
 * `path` is the terminal-server path (e.g. /internal/device-identity or
 * /ws-files/read) — the agent forwards it to the local terminal port.
 */
export async function callDeviceViaRelay(
  fingerprint: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  timeoutMs = 120_000,
): Promise<RelayCallResult> {
  const resp = await relayFetch(
    `/call/${fingerprint}`,
    {
      method: "POST",
      body: JSON.stringify({
        method,
        path,
        headers,
        body: body ? body.toString("base64") : undefined,
        timeoutMs,
      }),
    },
    timeoutMs + 15_000,
  );
  const data = (await resp.json().catch(() => null)) as
    | { status?: number; headers?: Record<string, string>; body?: string; code?: string; error?: string }
    | null;
  if (!resp.ok || !data || typeof data.status !== "number") {
    const code = data?.code ?? data?.error ?? `HTTP_${resp.status}`;
    throw Object.assign(new Error(`Relay call failed: ${code}`), { code });
  }
  return {
    status: data.status,
    headers: data.headers ?? {},
    body: Buffer.from(data.body ?? "", "base64"),
  };
}
