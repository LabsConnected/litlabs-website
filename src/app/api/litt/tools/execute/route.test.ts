import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/litt/tools/execute/route";

/**
 * /api/litt/tools/execute — transport honesty (MCP capability audit F1,
 * 2026-12-19).
 *
 * Demonstrated failure: the route built the workspace transport with
 * `.catch(() => null)` and then dispatched the tool anyway, so a
 * workspace-scoped tool ran with NO transport and the caller got the
 * registry's "This tool requires an active project workspace" throw as
 * a step failure — repeatable step after step by any calling loop. The
 * messages route already stops honestly for the same situation (#1330);
 * this route now refuses ONCE with the same coded
 * TOOL_EXECUTION_UNAVAILABLE and dispatches nothing. Transport-free
 * tools are unaffected.
 */

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/supabase", () => ({ supabaseAdmin: null }));
vi.mock("@/lib/litt-intelligence/tool-registry", () => ({
  toolRegistry: { get: vi.fn(), execute: vi.fn() },
  isWorkspaceTool: vi.fn(),
}));
vi.mock("@/lib/litt-intelligence/workspace-transport", () => ({
  createWorkspaceTransport: vi.fn(),
}));

import { auth } from "@/lib/auth";
import { isWorkspaceTool, toolRegistry } from "@/lib/litt-intelligence/tool-registry";
import { createWorkspaceTransport } from "@/lib/litt-intelligence/workspace-transport";

const authMock = vi.mocked(auth);
const getToolMock = vi.mocked(toolRegistry.get);
const executeMock = vi.mocked(toolRegistry.execute);
const isWorkspaceToolMock = vi.mocked(isWorkspaceTool);
const createTransportMock = vi.mocked(createWorkspaceTransport);

// A read-only tool that never needs approval, so tests reach the
// transport gate instead of the 202 approval path.
const FAKE_TOOL = {
  id: "fake.tool",
  enabled: true,
  readOnly: true,
  permissionLevel: "read" as const,
  approvalPolicy: { requireExplicitForMutations: false },
};

function makeRequest(body: unknown) {
  return new NextRequest("http://localhost/api/litt/tools/execute", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  authMock.mockResolvedValue({ userId: "user-1" } as never);
  getToolMock.mockReturnValue(FAKE_TOOL as never);
  executeMock.mockResolvedValue({ ok: true, result: { done: true } } as never);
});

describe("workspace-scoped tool with no usable transport", () => {
  it("refuses once with coded TOOL_EXECUTION_UNAVAILABLE when transport creation fails — and dispatches nothing", async () => {
    isWorkspaceToolMock.mockReturnValue(true);
    createTransportMock.mockRejectedValue(new Error("workspace not provisioned"));

    const res = await POST(makeRequest({ toolId: "fake.tool", projectId: "proj-1", inputs: {} }));

    expect(res.status).toBe(409);
    const payload = (await res.json()) as { code?: string; error?: string; detail?: string; toolId?: string; projectId?: string };
    expect(payload.code).toBe("TOOL_EXECUTION_UNAVAILABLE");
    expect(payload.toolId).toBe("fake.tool");
    expect(payload.projectId).toBe("proj-1");
    expect(payload.detail).toContain("was not run");
    // The whole point: no dispatch happened, so no per-step
    // "requires an active project workspace" failure can repeat.
    expect(executeMock).not.toHaveBeenCalled();
  });

  it("refuses the same way when no projectId is supplied at all", async () => {
    isWorkspaceToolMock.mockReturnValue(true);

    const res = await POST(makeRequest({ toolId: "fake.tool", inputs: {} }));

    expect(res.status).toBe(409);
    const payload = (await res.json()) as { code?: string; projectId?: string | null };
    expect(payload.code).toBe("TOOL_EXECUTION_UNAVAILABLE");
    expect(payload.projectId).toBeNull();
    expect(createTransportMock).not.toHaveBeenCalled();
    expect(executeMock).not.toHaveBeenCalled();
  });

  it("dispatches normally when the transport IS created", async () => {
    isWorkspaceToolMock.mockReturnValue(true);
    const transport = { projectId: "proj-1" };
    createTransportMock.mockResolvedValue(transport as never);

    const res = await POST(makeRequest({ toolId: "fake.tool", projectId: "proj-1", inputs: { a: 1 } }));

    expect(res.status).toBe(200);
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(executeMock.mock.calls[0][2]).toMatchObject({ transport });
  });
});

describe("transport-free tool", () => {
  it("still dispatches when transport creation fails — it never needed one", async () => {
    isWorkspaceToolMock.mockReturnValue(false);
    createTransportMock.mockRejectedValue(new Error("workspace not provisioned"));

    const res = await POST(makeRequest({ toolId: "fake.tool", projectId: "proj-1", inputs: {} }));

    expect(res.status).toBe(200);
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(executeMock.mock.calls[0][2]).toMatchObject({ transport: undefined });
  });

  it("still dispatches with no projectId", async () => {
    isWorkspaceToolMock.mockReturnValue(false);

    const res = await POST(makeRequest({ toolId: "fake.tool", inputs: {} }));

    expect(res.status).toBe(200);
    expect(executeMock).toHaveBeenCalledTimes(1);
  });
});
