import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  brainBridgeDispatchCapability,
  buildBrainBridgeContextLine,
  readBrainBridgeSnapshot,
} from "./brain-bridge-capability";

const dirs: string[] = [];

function healthFile(content: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "brain-bridge-cap-"));
  dirs.push(dir);
  const file = join(dir, "health.json");
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("readBrainBridgeSnapshot", () => {
  it("is unconfigured when no heartbeat exists", () => {
    const snapshot = readBrainBridgeSnapshot({ healthFile: join(tmpdir(), "does-not-exist.json") });
    expect(snapshot.status).toBe("unconfigured");
    expect(buildBrainBridgeContextLine(snapshot)).toContain("not configured");
  });

  it("is offline when the heartbeat is stale", () => {
    const file = healthFile({
      status: "operational",
      checked_at: new Date(Date.now() - 10 * 60_000).toISOString(),
    });
    const snapshot = readBrainBridgeSnapshot({ healthFile: file });
    expect(snapshot.status).toBe("offline");
    expect(buildBrainBridgeContextLine(snapshot)).toContain("OFFLINE");
  });

  it("reports operational only from a fresh heartbeat", () => {
    const file = healthFile({
      status: "operational",
      checked_at: new Date().toISOString(),
      models: ["litt-builder:8k"],
      max_concurrent_inference: 1,
    });
    const snapshot = readBrainBridgeSnapshot({ healthFile: file });
    expect(snapshot.status).toBe("operational");
    const line = buildBrainBridgeContextLine(snapshot);
    expect(line).toContain("operational");
    expect(line).toContain("litt-builder:8k");
    expect(line).toContain("CHAT");
    expect(line).toContain("gated lanes");
  });

  it("reports degraded when the circuit is open", () => {
    const file = healthFile({
      status: "operational",
      circuit: { state: "open" },
      checked_at: new Date().toISOString(),
    });
    const snapshot = readBrainBridgeSnapshot({ healthFile: file });
    expect(snapshot.status).toBe("degraded");
    expect(buildBrainBridgeContextLine(snapshot)).toContain("DEGRADED");
  });

  it("reports offline for an unreadable heartbeat", () => {
    const file = healthFile("{not json");
    expect(readBrainBridgeSnapshot({ healthFile: file }).status).toBe("offline");
  });

  it("dispatch capability carries lane enablement without secrets", () => {
    const file = healthFile({ status: "operational", checked_at: new Date().toISOString() });
    const capability = brainBridgeDispatchCapability(readBrainBridgeSnapshot({ healthFile: file }));
    expect(capability.brain_bridge.enabled_lanes).toEqual(["CHAT", "BUILD"]);
    expect(capability.brain_bridge.gated_lanes).toContain("CODE");
    expect(JSON.stringify(capability)).not.toContain("secret");
  });
});
