import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Repo gate in the canonical runtime context (build honesty,
 * Larry 2026-12-19).
 *
 * Live failure: the home project (GitHub-backed, stored workspace
 * status "ready") reported workspaceExecutionAvailable = true because
 * buildCanonicalRuntimeContext trusted the DB row alone. A build ask
 * therefore started a run whose steps failed one by one with "Host
 * execution is disabled". On the hosted service a repo-backed project
 * cannot execute until a verified sandbox exists — the same gate
 * /api/project-runtime computes from first principles. The context
 * now applies it too: execution off, executionGate named, while reads
 * (workspaceReady / writePermission) stay available.
 */

vi.mock("@/lib/projects/project-repository", () => ({
  verifyProjectWorkspace: vi.fn(),
}));
vi.mock("@/lib/capabilities/studio-context", () => ({
  getStudioContext: vi.fn(),
}));
vi.mock("@/lib/host-execution-guard", () => ({
  isHostExecutionPermitted: vi.fn(),
}));
vi.mock("@/lib/terminal-internal-client", () => ({
  isSandboxExecutionAvailable: vi.fn(),
}));

import { buildCanonicalRuntimeContext } from "./canonical-runtime-context";
import { verifyProjectWorkspace } from "@/lib/projects/project-repository";
import { getStudioContext } from "@/lib/capabilities/studio-context";
import { isHostExecutionPermitted } from "@/lib/host-execution-guard";
import { isSandboxExecutionAvailable } from "@/lib/terminal-internal-client";

const verifyMock = vi.mocked(verifyProjectWorkspace);
const studioCtxMock = vi.mocked(getStudioContext);
const hostPermittedMock = vi.mocked(isHostExecutionPermitted);
const sandboxMock = vi.mocked(isSandboxExecutionAvailable);

function verifiedProject(overrides: Record<string, unknown> = {}) {
  return {
    workspaceId: "ws-1",
    workspaceRoot: "/workspace/ws-1",
    project: {
      id: "proj-1",
      name: "Home Project",
      framework: "nextjs",
      packageManager: "pnpm",
      githubFullName: "LabsConnected/litlabs-website",
      githubBranch: "main",
      githubDefaultBranch: "main",
      sourceType: "github",
      runtimeStatus: "ready",
      previewUrl: null,
      runtimeError: null,
      ...overrides,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  studioCtxMock.mockResolvedValue({
    repositoryConnected: true,
    repositoryName: "LabsConnected/litlabs-website",
    availableTools: [],
    terminalConnected: false,
  } as never);
  hostPermittedMock.mockReturnValue(false);
  sandboxMock.mockResolvedValue(false);
});

describe("buildCanonicalRuntimeContext — repo gate", () => {
  it("repo-backed + hosted + no sandbox: execution off, gate named, reads stay on", async () => {
    verifyMock.mockResolvedValue(verifiedProject() as never);

    const ctx = await buildCanonicalRuntimeContext("user-1", "proj-1");

    expect(ctx.workspaceReady).toBe(true);
    expect(ctx.writePermission).toBe(true);
    expect(ctx.workspaceExecutionAvailable).toBe(false);
    expect(ctx.executionGate).toBe("host-execution-unavailable");
  });

  it("sandbox available: the gate opens and execution stays available", async () => {
    verifyMock.mockResolvedValue(verifiedProject() as never);
    sandboxMock.mockResolvedValue(true);

    const ctx = await buildCanonicalRuntimeContext("user-1", "proj-1");

    expect(ctx.workspaceExecutionAvailable).toBe(true);
    expect(ctx.executionGate).toBeNull();
  });

  it("local development (host execution permitted): no gate, sandbox never probed", async () => {
    verifyMock.mockResolvedValue(verifiedProject() as never);
    hostPermittedMock.mockReturnValue(true);

    const ctx = await buildCanonicalRuntimeContext("user-1", "proj-1");

    expect(ctx.workspaceExecutionAvailable).toBe(true);
    expect(ctx.executionGate).toBeNull();
    expect(sandboxMock).not.toHaveBeenCalled();
  });

  it("managed project without a GitHub repo: no gate even on the hosted service", async () => {
    verifyMock.mockResolvedValue(verifiedProject({ githubFullName: null, sourceType: "template" }) as never);

    const ctx = await buildCanonicalRuntimeContext("user-1", "proj-1");

    expect(ctx.workspaceExecutionAvailable).toBe(true);
    expect(ctx.executionGate).toBeNull();
    expect(sandboxMock).not.toHaveBeenCalled();
  });
});
