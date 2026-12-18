import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

/**
 * Terminal token route: public access is disabled until container isolation
 * is verified. These tests prove the gate runs before any workspace lookup
 * or token minting, that owners still pass, and that the flag ships disabled.
 */

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/terminal-auth", () => ({ createTerminalToken: vi.fn() }));
vi.mock("@/lib/projects/project-repository", () => ({
  verifyProjectWorkspace: vi.fn(),
  updateProjectWorkspace: vi.fn(),
}));
vi.mock("@/lib/terminal-internal-client", () => ({ getWorkspaceInternal: vi.fn() }));
vi.mock("@/config/feature-flags", async () => {
  const actual = await vi.importActual<typeof import("@/config/feature-flags")>(
    "@/config/feature-flags",
  );
  return { ...actual, isFeatureEnabled: vi.fn(actual.isFeatureEnabled) };
});

import { GET } from "./route";
import { auth } from "@/lib/auth";
import { createTerminalToken } from "@/lib/terminal-auth";
import { verifyProjectWorkspace, updateProjectWorkspace } from "@/lib/projects/project-repository";
import { getWorkspaceInternal } from "@/lib/terminal-internal-client";
import { FEATURE_FLAGS, isFeatureEnabled } from "@/config/feature-flags";

const request = (query = "") =>
  new NextRequest(`http://localhost/api/terminal/token${query}`);

describe("GET /api/terminal/token", () => {
  const originalOwners = process.env.TERMINAL_OWNER_CLERK_IDS;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TERMINAL_OWNER_CLERK_IDS = "user_owner";
    vi.mocked(createTerminalToken).mockReturnValue({ token: "tok", expiresAt: 123 } as never);
  });

  afterEach(() => {
    if (originalOwners === undefined) delete process.env.TERMINAL_OWNER_CLERK_IDS;
    else process.env.TERMINAL_OWNER_CLERK_IDS = originalOwners;
  });

  it("ships with public terminal access disabled", () => {
    expect(FEATURE_FLAGS.terminalRuntime.enabled).toBe(false);
  });

  it("returns 401 when unauthenticated", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: null } as never);
    const res = await GET(request());
    expect(res.status).toBe(401);
    expect(createTerminalToken).not.toHaveBeenCalled();
  });

  it("refuses a non-owner before any workspace lookup or token minting, as a coded 200", async () => {
    // The refusal itself is unchanged (gate first, no token minted) — but a
    // standing policy verdict is an expected state, not a request failure,
    // so it is answered with the fail-soft coded-200 shape (same pattern as
    // the workspace-state route) instead of an error status the browser
    // logs as a console error on every Studio load.
    vi.mocked(auth).mockResolvedValue({ userId: "user_public" } as never);
    const res = await GET(request("?projectId=p1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.code).toBe("TERMINAL_DISABLED");
    expect(body.terminalAvailable).toBe(false);
    expect(body.token).toBeUndefined();
    expect(verifyProjectWorkspace).not.toHaveBeenCalled();
    expect(createTerminalToken).not.toHaveBeenCalled();
  });

  it("still lets a terminal owner through the flag (the server enforces isolation)", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: "user_owner" } as never);
    const res = await GET(request());

    expect(res.status).toBe(200);
    expect(createTerminalToken).toHaveBeenCalledWith("user_owner");
  });

  it("reports WORKSPACE_NOT_READY on a registry miss WITHOUT demoting the project row", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: "user_owner" } as never);
    vi.mocked(verifyProjectWorkspace).mockResolvedValue({ workspaceId: "ws-1" } as never);
    // The terminal server's registry has lost the descriptor even
    // though the DB row says ready.
    vi.mocked(getWorkspaceInternal).mockResolvedValue(null as never);

    const res = await GET(request("?projectId=p1"));
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("WORKSPACE_NOT_READY");
    // The user-facing line states the plain fact — the server doesn't
    // have the workspace yet — never a "workspace was lost" breakage
    // claim (2026-12-18: that wording reached the Terminal window as
    // its standing state on the live site).
    expect(body.error).toContain("doesn't have this workspace yet");
    expect(body.error).not.toMatch(/lost/i);
    // The #989 posture, aligned with the provisioning path: no
    // "not_prepared" stamp on a liveness miss — a demoted row falls
    // out of reach of the GitHub-mirror heal, which only engages for
    // "ready" rows, so the failure would stick instead of healing.
    expect(updateProjectWorkspace).not.toHaveBeenCalled();
    expect(createTerminalToken).not.toHaveBeenCalled();
  });

  it("lets a non-owner through only when the flag is explicitly enabled", async () => {
    vi.mocked(isFeatureEnabled).mockReturnValueOnce(true);
    vi.mocked(auth).mockResolvedValue({ userId: "user_public" } as never);
    const res = await GET(request());

    expect(res.status).toBe(200);
    expect(createTerminalToken).toHaveBeenCalledWith("user_public");
  });
});
