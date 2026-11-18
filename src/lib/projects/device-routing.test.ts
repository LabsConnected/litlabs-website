/**
 * device-routing — resolves which terminal base URL a workspace's
 * device calls must use. LAN devices keep the configured terminal URL;
 * relay devices go through the cloud relay's /d/<fingerprint> proxy.
 * Revoked or missing devices resolve to null → direct fallback, and
 * the DB row (not the client) decides the transport.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const FP = "a".repeat(64);
const DEVICE_ID = "dev-1";
const PROJECT_ID = "11111111-2222-3333-4444-555555555555";
const WORKSPACE_ID = `local-${PROJECT_ID}`;

const deviceRow: Record<string, unknown> = {
  id: DEVICE_ID,
  fingerprint: FP,
  transport: "relay",
  revoked_at: null,
};
const projectRow: Record<string, unknown> = { local_device_id: DEVICE_ID };

vi.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      const row = table === "local_devices" ? deviceRow : projectRow;
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () => ({ data: row, error: null }),
      };
      return q;
    },
  },
}));

vi.mock("@/lib/bridge-relay-client", () => ({
  isBridgeRelayConfigured: () => true,
  devicePublicBaseUrl: (fp: string) => `https://relay.example.com/d/${fp}`,
}));

import {
  getDeviceRouteForWorkspaceId,
  terminalBaseForWorkspaceId,
  terminalBaseForProjectId,
  browserBaseUrlForWorkspaceId,
  clearDeviceRouteCache,
} from "./device-routing";

const ENV_KEYS = [
  "TERMINAL_SERVER_INTERNAL_URL",
  "TERMINAL_SERVER_URL",
  "TERMINAL_PUBLIC_URL",
  "NEXT_PUBLIC_TERMINAL_WS_URL",
  "NEXT_PUBLIC_TERMINAL_HTTP_URL",
  "BRIDGE_RELAY_URL",
  "BRIDGE_RELAY_PUBLIC_URL",
];
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  clearDeviceRouteCache();
  deviceRow.transport = "relay";
  deviceRow.revoked_at = null;
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  process.env.TERMINAL_SERVER_INTERNAL_URL = "http://terminal.internal:4001";
  process.env.BRIDGE_RELAY_URL = "http://relay.local:4300";
  process.env.BRIDGE_RELAY_PUBLIC_URL = "https://relay.example.com";
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe("getDeviceRouteForWorkspaceId", () => {
  it("resolves a relay device route for local-<projectId> workspaces", async () => {
    const route = await getDeviceRouteForWorkspaceId(WORKSPACE_ID);
    expect(route).toEqual({ deviceId: DEVICE_ID, fingerprint: FP, transport: "relay" });
  });

  it("returns null for non-local workspaces without touching the DB shape", async () => {
    expect(await getDeviceRouteForWorkspaceId("ws-github-123")).toBeNull();
  });

  it("returns null when the device row is revoked", async () => {
    deviceRow.revoked_at = new Date().toISOString();
    expect(await getDeviceRouteForWorkspaceId(WORKSPACE_ID)).toBeNull();
  });
});

describe("terminalBaseForWorkspaceId", () => {
  it("routes relay devices through the relay /d/<fp> proxy", async () => {
    expect(await terminalBaseForWorkspaceId(WORKSPACE_ID)).toBe(
      `http://relay.local:4300/d/${FP}`,
    );
  });

  it("routes LAN devices to the configured internal terminal URL", async () => {
    deviceRow.transport = "lan";
    expect(await terminalBaseForWorkspaceId(WORKSPACE_ID)).toBe(
      "http://terminal.internal:4001",
    );
  });

  it("falls back to direct when no relay URL env is present", async () => {
    delete process.env.BRIDGE_RELAY_URL;
    delete process.env.BRIDGE_RELAY_PUBLIC_URL;
    expect(await terminalBaseForWorkspaceId(WORKSPACE_ID)).toBe(
      "http://terminal.internal:4001",
    );
  });
});

describe("terminalBaseForProjectId", () => {
  it("resolves the same route for prepare-time calls", async () => {
    expect(await terminalBaseForProjectId(PROJECT_ID)).toBe(
      `http://relay.local:4300/d/${FP}`,
    );
  });
});

describe("browserBaseUrlForWorkspaceId", () => {
  it("returns the public relay /d/<fp> base for relay devices", async () => {
    expect(await browserBaseUrlForWorkspaceId(WORKSPACE_ID)).toBe(
      `https://relay.example.com/d/${FP}`,
    );
  });

  it("returns null for LAN devices so callers keep configured URLs", async () => {
    deviceRow.transport = "lan";
    expect(await browserBaseUrlForWorkspaceId(WORKSPACE_ID)).toBeNull();
  });
});
