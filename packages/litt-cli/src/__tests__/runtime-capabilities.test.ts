import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  checkWorkspaceAccess,
  collectRuntimeCapabilities,
  describeBridgeCapability,
  describeN8nCapability,
} from "../lib/runtime-capabilities.js";

describe("workspace access truth", () => {
  it("reports read+write for a real writable directory", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-cap-"));
    try {
      const access = checkWorkspaceAccess(dir);
      expect(access).toMatchObject({ readable: true, writable: true, error: null, path: dir });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports NOT writable instead of assuming write access", () => {
    const access = checkWorkspaceAccess("/some/project", (_p, mode) => {
      if (mode === fs.constants.W_OK) throw new Error("EACCES: permission denied");
    });
    expect(access.readable).toBe(true);
    expect(access.writable).toBe(false);
    expect(access.error).toContain("EACCES");
  });

  it("reports NOT readable when access fails entirely", () => {
    const access = checkWorkspaceAccess("/some/project", () => {
      throw new Error("ENOENT: no such file or directory");
    });
    expect(access.readable).toBe(false);
    expect(access.writable).toBe(false);
  });
});

describe("bridge capability is platform-aware", () => {
  it("is manageable on the Windows host and explicitly remote elsewhere", () => {
    expect(describeBridgeCapability("win32")).toMatchObject({ manageableHere: true });
    const android = describeBridgeCapability("linux");
    expect(android.manageableHere).toBe(false);
    expect(android.note).toContain("Windows host");
    expect(android.note).toContain("linux");
    // Must not claim the bridge is unavailable — it is out of this device's scope.
    expect(android.note).not.toMatch(/unavailable/i);
  });
});

describe("n8n capability", () => {
  it("requires both the bridge URL and the signing secret", () => {
    expect(describeN8nCapability({})).toEqual({
      bridgeUrlConfigured: false,
      bridgeSecretConfigured: false,
      configured: false,
    });
    expect(describeN8nCapability({ N8N_WEBHOOK_URL: "https://n8n.example" })).toMatchObject({
      bridgeUrlConfigured: true,
      configured: false,
    });
    expect(
      describeN8nCapability({
        N8N_WEBHOOK_URL: "https://n8n.example",
        LITT_N8N_BRIDGE_SECRET: "secret-value",
      }),
    ).toMatchObject({ configured: true });
  });

  it("does not expose secret values, only presence", () => {
    const described = describeN8nCapability({ LITT_N8N_BRIDGE_SECRET: "very-secret" });
    expect(JSON.stringify(described)).not.toContain("very-secret");
  });
});

describe("collectRuntimeCapabilities", () => {
  it("reports MCP config from the provided report without spawning anything", async () => {
    const caps = await collectRuntimeCapabilities({
      mcp: {
        servers: [{ name: "fixture", connected: true, command: "node", tools: ["echo"] }],
        configErrors: ["LITT_MCP_SERVERS: not valid JSON"],
      },
      authCheck: async () => false,
      env: {},
    });
    expect(caps.mcp.configured).toBe(true);
    expect(caps.mcp.servers).toEqual(["fixture"]);
    expect(caps.mcp.errors).toHaveLength(1);
    expect(caps.auth.signedIn).toBe(false);
  });

  it("keeps auth unknown when the credential store cannot be read", async () => {
    const caps = await collectRuntimeCapabilities({
      mcp: { servers: [], configErrors: [] },
      env: {},
      authCheck: async () => {
        throw new Error("keychain unavailable");
      },
      platform: "linux",
    });
    expect(caps.auth.signedIn).toBeNull();
    expect(caps.mcp.configured).toBe(false);
    expect(caps.bridge.manageableHere).toBe(false);
  });

  it("reports no MCP servers when nothing is configured", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-cap-"));
    try {
      const caps = await collectRuntimeCapabilities({
        workspace: dir,
        env: {},
        authCheck: async () => true,
        mcp: { servers: [], configErrors: [] },
      });
      expect(caps.mcp).toEqual({ configured: false, servers: [], errors: [] });
      expect(caps.workspace.writable).toBe(true);
      expect(caps.auth.signedIn).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
