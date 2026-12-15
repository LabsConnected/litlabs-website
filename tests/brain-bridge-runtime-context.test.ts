import { describe, expect, it } from "vitest";
import { buildRuntimeContextBlock, type RuntimeContextSnapshot } from "@/lib/litt-intelligence/runtime-context-injector";
import { BRAIN_BRIDGE_LANES } from "@/lib/litt-intelligence/brain-bridge-lanes";

const BASE: RuntimeContextSnapshot = {
  projectId: null,
  projectName: null,
  repositoryConnected: false,
  repositoryName: null,
  activeBranch: null,
  workspaceStatus: null,
  workspaceReady: false,
  terminalConnected: false,
  terminalStatus: "disconnected",
  terminalSessionId: null,
  deploymentStatus: null,
  deploymentUrl: null,
  writeAccess: false,
  approvalRequired: true,
  selectedModelLabel: null,
  selectedModelId: null,
  activeAgentMode: "standard",
  activeAgentSlug: "litt",
  recentHealthResults: [],
};

describe("brain bridge in the runtime context", () => {
  it("omits the gateway section when no evidence is supplied", () => {
    const block = buildRuntimeContextBlock(BASE);
    expect(block).not.toContain("Brain Gateway");
  });

  it("reports an offline gateway without claiming availability", () => {
    const block = buildRuntimeContextBlock({
      ...BASE,
      brainBridge: {
        status: "offline",
        detail: "heartbeat stale",
        host: "brain.litlabs.net",
        model: "litt-builder:8k",
        lanes: BRAIN_BRIDGE_LANES,
        concurrency: 1,
        checkedAt: new Date().toISOString(),
        source: "health-file",
      },
    });
    expect(block).toContain("Brain Gateway");
    expect(block).toContain("Status: offline");
    expect(block).toContain("Enabled lanes: CHAT, BUILD");
    expect(block).toContain("Gated lanes: QUICK, CODE, TOOLS, OPENCODE");
    expect(block).toContain("inference only");
  });

  it("reports operational only when the snapshot says so", () => {
    const block = buildRuntimeContextBlock({
      ...BASE,
      brainBridge: {
        status: "operational",
        detail: "loopback proxy healthy",
        host: "brain.litlabs.net",
        model: "litt-builder:8k",
        lanes: BRAIN_BRIDGE_LANES,
        concurrency: 1,
        checkedAt: new Date().toISOString(),
        source: "health-file",
      },
    });
    expect(block).toContain("Status: operational");
    expect(block).toContain("Model: litt-builder:8k");
  });
});
