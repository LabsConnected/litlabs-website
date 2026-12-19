import { describe, it, expect } from "vitest";
import { buildRuntimeContextBlock, type CanonicalRuntimeContext } from "@/lib/litt-intelligence/canonical-runtime-context";

describe("buildRuntimeContextBlock", () => {
  it("includes all runtime fields", () => {
    const ctx: CanonicalRuntimeContext = {
      projectId: "proj-123",
      projectName: "litlabs-website",
      workspaceId: "ws-123",
      workspaceReady: true,
      workspaceExecutionAvailable: true,
      executionGate: null,
      workspaceRoot: "/workspace/proj-123",
      terminalConnected: true,
      terminalStatus: "connected",
      terminalServerAlive: true,
      githubConnected: true,
      repository: "LabsConnected/litlabs-website",
      branch: "main",
      writePermission: true,
      previewStatus: "ready",
      availableTools: ["repository", "terminal"],
      executionMode: "act",
      model: null,
      provider: null,
      sourceType: "github",
      deploymentStatus: "not_started",
      deploymentUrl: null,
    };

    const block = buildRuntimeContextBlock(ctx);

    expect(block).toContain("litlabs-website");
    expect(block).toContain("Workspace: ready");
    expect(block).toContain("Workspace execution: available");
    expect(block).toContain("LabsConnected/litlabs-website");
    expect(block).toContain("Branch: main");
    expect(block).toContain("Write permission: allowed");
    expect(block).toContain("Execution mode: act");
  });

  it("never contains DEMO", () => {
    const ctx: CanonicalRuntimeContext = {
      projectId: "proj-123",
      projectName: "litlabs-website",
      workspaceId: "ws-123",
      workspaceReady: true,
      workspaceExecutionAvailable: true,
      executionGate: null,
      workspaceRoot: "/workspace/proj-123",
      terminalConnected: true,
      terminalStatus: "connected",
      terminalServerAlive: true,
      githubConnected: true,
      repository: "LabsConnected/litlabs-website",
      branch: "main",
      writePermission: true,
      previewStatus: "ready",
      availableTools: ["repository", "terminal"],
      executionMode: "act",
      model: null,
      provider: null,
      sourceType: "github",
      deploymentStatus: "not_started",
      deploymentUrl: null,
    };

    const block = buildRuntimeContextBlock(ctx);
    expect(block).not.toContain("DEMO");
    expect(block).not.toContain("demo");
  });

  it("handles null project gracefully", () => {
    const ctx: CanonicalRuntimeContext = {
      projectId: null,
      projectName: null,
      workspaceId: null,
      workspaceReady: false,
      workspaceExecutionAvailable: false,
      executionGate: null,
      workspaceRoot: null,
      terminalConnected: false,
      terminalStatus: "disconnected",
      terminalServerAlive: false,
      githubConnected: false,
      repository: null,
      branch: null,
      writePermission: false,
      previewStatus: "unknown",
      availableTools: [],
      executionMode: "act",
      model: null,
      provider: null,
      sourceType: null,
      deploymentStatus: "not_started",
      deploymentUrl: null,
    };

    const block = buildRuntimeContextBlock(ctx);
    expect(block).toContain("Project: none");
    expect(block).toContain("Workspace: not ready");
    expect(block).toContain("Workspace execution: not available");
    expect(block).toContain("No workspace execution or terminal");
  });

  it("instructs LLM about terminal server alive but no session", () => {
    const ctx: CanonicalRuntimeContext = {
      projectId: "proj-123",
      projectName: "litlabs-website",
      workspaceId: null,
      workspaceReady: false,
      workspaceExecutionAvailable: false,
      executionGate: null,
      workspaceRoot: null,
      terminalConnected: false,
      terminalStatus: "disconnected",
      terminalServerAlive: true,
      githubConnected: true,
      repository: "LabsConnected/litlabs-website",
      branch: "main",
      writePermission: false,
      previewStatus: "unknown",
      availableTools: ["terminal"],
      executionMode: "act",
      model: null,
      provider: null,
      sourceType: "github",
      deploymentStatus: "not_started",
      deploymentUrl: null,
    };

    const block = buildRuntimeContextBlock(ctx);
    expect(block).toContain("server alive");
  });

  it("distinguishes workspace execution available from terminal UI disconnected", () => {
    const ctx: CanonicalRuntimeContext = {
      projectId: "proj-123",
      projectName: "litlabs-website",
      workspaceId: "ws-123",
      workspaceReady: true,
      workspaceExecutionAvailable: true,
      executionGate: null,
      workspaceRoot: "/workspace/proj-123",
      terminalConnected: false,
      terminalStatus: "disconnected",
      terminalServerAlive: true,
      githubConnected: true,
      repository: "LabsConnected/litlabs-website",
      branch: "main",
      writePermission: true,
      previewStatus: "ready",
      availableTools: ["repository"],
      executionMode: "act",
      model: null,
      provider: null,
      sourceType: "github",
      deploymentStatus: "not_started",
      deploymentUrl: null,
    };

    const block = buildRuntimeContextBlock(ctx);
    expect(block).toContain("Workspace execution: available");
    expect(block).toContain("Visible terminal UI: disconnected");
    expect(block).toContain("Workspace execution is available even though the visible terminal UI is disconnected");
    expect(block).toContain("Do NOT say 'terminal is not connected'");
  });

  it("includes the Tailwind styling contract for static frameworks", () => {
    const ctx: CanonicalRuntimeContext = {
      projectId: "proj-123",
      projectName: "north-shore-test",
      workspaceId: "ws-123",
      workspaceReady: true,
      workspaceExecutionAvailable: true,
      executionGate: null,
      workspaceRoot: "/workspace/proj-123",
      terminalConnected: false,
      terminalStatus: "disconnected",
      terminalServerAlive: true,
      githubConnected: false,
      repository: null,
      branch: null,
      writePermission: true,
      previewStatus: "unknown",
      availableTools: [],
      executionMode: "act",
      framework: "static",
      model: null,
      provider: null,
      sourceType: "blank",
      deploymentStatus: "not_started",
      deploymentUrl: null,
    };

    const block = buildRuntimeContextBlock(ctx);
    expect(block).toContain("STYLING CONTRACT (Tailwind browser CDN)");
    expect(block).toContain("@tailwindcss/browser@4");
    expect(block).toContain("NEVER put an @import line inside");
    // ACC-08 Defect 2a: the responsive-layout rule rides the same
    // static contract — a wide desktop container, no phone-width cap
    // on the page, grids that expand. Run 1 on ba16d435 collapsed at
    // desktop width because the contract never asked for any of it.
    expect(block).toContain("RESPONSIVE LAYOUT RULE (ACC-08)");
    expect(block).toContain("max-w-6xl or max-w-7xl");
    expect(block).toContain("never at phone width");
    expect(block).toContain("below about 64rem");
    expect(block).toContain("md:grid-cols-2 lg:grid-cols-3");
  });

  it("omits the Tailwind styling contract for non-static frameworks", () => {
    const ctx: CanonicalRuntimeContext = {
      projectId: "proj-123",
      projectName: "app",
      workspaceId: "ws-123",
      workspaceReady: true,
      workspaceExecutionAvailable: true,
      executionGate: null,
      workspaceRoot: "/workspace/proj-123",
      terminalConnected: false,
      terminalStatus: "disconnected",
      terminalServerAlive: true,
      githubConnected: false,
      repository: null,
      branch: null,
      writePermission: true,
      previewStatus: "unknown",
      availableTools: [],
      executionMode: "act",
      framework: "nextjs",
      model: null,
      provider: null,
      sourceType: "github",
      deploymentStatus: "not_started",
      deploymentUrl: null,
    };

    const block = buildRuntimeContextBlock(ctx);
    expect(block).not.toContain("STYLING CONTRACT");
  });
});

describe("buildRuntimeContextBlock — failing file operations", () => {
  const baseCtx: CanonicalRuntimeContext = {
    projectId: "proj-123",
    projectName: "litlabs-website",
    workspaceId: "ws-123",
    workspaceReady: true,
    workspaceExecutionAvailable: true,
    executionGate: null,
    workspaceRoot: "/workspace/proj-123",
    terminalConnected: true,
    terminalStatus: "connected",
    terminalServerAlive: true,
    githubConnected: true,
    repository: "LabsConnected/litlabs-website",
    branch: "main",
    writePermission: true,
    previewStatus: "ready",
    availableTools: ["repository", "terminal"],
    executionMode: "act",
    model: null,
    provider: null,
    sourceType: "github",
    deploymentStatus: "not_started",
    deploymentUrl: null,
  };

  it("reports failing file operations instead of claiming write permission", () => {
    const block = buildRuntimeContextBlock({
      ...baseCtx,
      writePermission: false,
      workspaceFileOpsFailing: true,
    });

    expect(block).toContain("Write permission: not allowed");
    expect(block).toContain("Workspace file operations: FAILING");
    expect(block).not.toContain("Write permission: allowed");
  });

  it("omits the failing line when the transport is healthy", () => {
    const block = buildRuntimeContextBlock(baseCtx);

    expect(block).toContain("Write permission: allowed");
    expect(block).not.toContain("FAILING");
  });
});
