/**
 * POST /api/studio-projects — sourceType "local" contract tests.
 *
 * Covers the Local Project Bridge registration path: path
 * authorization, device-pairing enforcement, write-grant capture,
 * and workspace provisioning hand-off. Path validation stays real
 * (it is pure fs + env); auth, persistence and provisioning are
 * mocked at the module boundary.
 *
 * Run: npx vitest run src/app/api/studio-projects/route.local.test.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { mockGetProject, mockGetDevice } = vi.hoisted(() => ({
  mockGetProject: vi.fn(),
  mockGetDevice: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/projects/project-repository", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/projects/project-repository")>();
  return {
    ...actual,
    createLocalProject: vi.fn(),
    getProject: mockGetProject,
    listProjects: vi.fn(async () => ({ projects: [], legacyOnly: [] })),
  };
});
vi.mock("@/lib/projects/local-devices", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/projects/local-devices")>();
  return {
    ...actual,
    getActivePairedDevice: mockGetDevice,
  };
});
vi.mock("@/lib/studio/workspace-recovery", () => ({
  provisionWorkspaceForProject: vi.fn(async () => "ws-local-1"),
}));
vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    after: (callback: () => unknown) => {
      void callback();
    },
  };
});

import { POST } from "./route";
import { auth } from "@/lib/auth";
import { createLocalProject } from "@/lib/projects/project-repository";
import { provisionWorkspaceForProject } from "@/lib/studio/workspace-recovery";

const mockAuth = vi.mocked(auth);
const mockCreateLocal = vi.mocked(createLocalProject);
const mockProvision = vi.mocked(provisionWorkspaceForProject);

const USER = "user_123";
const DEVICE_ID = "dev-1";

let base: string;
let authorized: string;
let projectDir: string;

function req(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/studio-projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  base = mkdtempSync(join(tmpdir(), "litt-route-local-"));
  authorized = join(base, "authorized");
  projectDir = join(authorized, "chatterbox-x");
  mkdirSync(projectDir, { recursive: true });
  process.env.LITT_LOCAL_PROJECT_ROOTS = authorized;

  mockAuth.mockResolvedValue({ userId: USER } as never);
  mockGetDevice.mockResolvedValue({
    id: DEVICE_ID,
    userId: USER,
    name: "dev-box",
    fingerprint: "fp",
    pairedAt: "",
    lastSeenAt: null,
    revokedAt: null,
  });
  mockCreateLocal.mockResolvedValue({
    id: "proj-local",
    userId: USER,
    name: "CHATTERBOX X",
    slug: "chatterbox-x-local",
    sourceType: "local",
    localPath: projectDir,
    localDeviceId: DEVICE_ID,
    localWriteGranted: false,
  } as never);
  mockGetProject.mockResolvedValue({ id: "proj-local" } as never);
});

afterEach(() => {
  delete process.env.LITT_LOCAL_PROJECT_ROOTS;
  rmSync(base, { recursive: true, force: true });
});

describe("POST /api/studio-projects sourceType=local", () => {
  it("registers a local project inside an authorized root", async () => {
    const res = await POST(req({
      sourceType: "local",
      name: "CHATTERBOX X",
      path: projectDir,
      deviceId: DEVICE_ID,
    }));
    expect(res.status).toBe(201);
    expect(mockCreateLocal).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER,
        localPath: expect.stringContaining("chatterbox-x"),
        localDeviceId: DEVICE_ID,
        writeGranted: false,
      }),
    );
    expect(mockProvision).toHaveBeenCalledWith("proj-local", USER);
  });

  it("captures explicit writeAccess at registration", async () => {
    await POST(req({
      sourceType: "local",
      name: "CHATTERBOX X",
      path: projectDir,
      deviceId: DEVICE_ID,
      writeAccess: true,
    }));
    expect(mockCreateLocal).toHaveBeenCalledWith(
      expect.objectContaining({ writeGranted: true }),
    );
  });

  it("captures execAccess independently of writeAccess", async () => {
    await POST(req({
      sourceType: "local",
      name: "CHATTERBOX X",
      path: projectDir,
      deviceId: DEVICE_ID,
      writeAccess: false,
      execAccess: true,
    }));
    expect(mockCreateLocal).toHaveBeenCalledWith(
      expect.objectContaining({ writeGranted: false, execGranted: true }),
    );
  });

  it("rejects when deviceId is missing", async () => {
    const res = await POST(req({
      sourceType: "local",
      name: "X",
      path: projectDir,
    }));
    expect(res.status).toBe(400);
    expect(mockCreateLocal).not.toHaveBeenCalled();
  });

  it("rejects unpaired or revoked devices", async () => {
    mockGetDevice.mockResolvedValue(null);
    const res = await POST(req({
      sourceType: "local",
      name: "X",
      path: projectDir,
      deviceId: DEVICE_ID,
    }));
    expect(res.status).toBe(403);
    expect(mockCreateLocal).not.toHaveBeenCalled();
  });

  it("rejects paths outside authorized roots", async () => {
    const outsideDir = join(base, "outside", "evil");
    mkdirSync(outsideDir, { recursive: true });
    const res = await POST(req({
      sourceType: "local",
      name: "X",
      path: outsideDir,
      deviceId: DEVICE_ID,
    }));
    expect(res.status).toBe(403);
    expect(mockCreateLocal).not.toHaveBeenCalled();
  });

  it("rejects nonexistent paths", async () => {
    const res = await POST(req({
      sourceType: "local",
      name: "X",
      path: join(authorized, "ghost"),
      deviceId: DEVICE_ID,
    }));
    expect(res.status).toBe(400);
    expect(mockCreateLocal).not.toHaveBeenCalled();
  });

  it("requires authentication", async () => {
    mockAuth.mockResolvedValue({ userId: null } as never);
    const res = await POST(req({
      sourceType: "local",
      name: "X",
      path: projectDir,
      deviceId: DEVICE_ID,
    }));
    expect(res.status).toBe(401);
  });
});
