import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Media Tranche 1 — the shared agent image registrar.
 *
 * Pins the contract the diagnosis demanded: every image the agent
 * materializes becomes a real project_assets row (so the Media panel
 * can see it), registration is idempotent via the repository's
 * (project_id, checksum) dedupe, the placement record rides on the
 * asset, and a registration failure is a named result — never a throw,
 * never silent.
 */

const h = vi.hoisted(() => ({
  adminConfigured: true,
  missions: [] as Array<Record<string, unknown>>,
  builds: [] as Array<Record<string, unknown>>,
  createMission: vi.fn(),
  createVisualBuild: vi.fn(),
  createProjectAsset: vi.fn(),
}));

vi.mock("@/lib/supabase", () => ({
  getSupabaseAdmin: () => (h.adminConfigured ? {} : null),
}));

vi.mock("@/lib/missions/mission-repository", () => ({
  listMissions: async () => h.missions,
  createMission: (...args: unknown[]) => h.createMission(...args),
}));

vi.mock("@/lib/visual-builds/repository", () => ({
  listVisualBuilds: async () => h.builds,
  createVisualBuild: (...args: unknown[]) => h.createVisualBuild(...args),
  createProjectAsset: (...args: unknown[]) => h.createProjectAsset(...args),
}));

import { createProjectImageRegistrar } from "./registration";
import type { AssetInspection } from "@/lib/visual-builds/types";

const INSPECTION: AssetInspection = {
  reachable: true,
  statusCode: 200,
  contentType: "image/jpeg",
  width: 1600,
  height: 900,
  bytes: 123_456,
  aspectRatio: 1.78,
  hasAlpha: false,
  animated: false,
  checksum: "sha256-abc",
  quality: "usable",
  rejectionReasons: [],
};

function registerInput() {
  return {
    sourceType: "stock" as const,
    provider: "pexels",
    originalUrl: "https://images.pexels.com/photo-1.jpg",
    storedUrl: "/assets/images/photo-1.jpg",
    attribution: "Photo by A. Photographer",
    query: "coffee beans",
    inspection: INSPECTION,
    placement: {
      page: "index.html",
      sectionKey: "hero",
      slotKind: "img" as const,
      purpose: null,
      aspectRatio: "16:9",
      focalX: 0.5,
      focalY: 0.5,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.adminConfigured = true;
  h.missions = [];
  h.builds = [];
  h.createMission.mockImplementation(async (input: Record<string, unknown>) => ({
    id: "mission-anchor",
    projectId: input.projectId,
    userId: input.userId,
    name: input.name,
    description: input.description ?? null,
    graph: input.graph ?? {},
    status: "draft",
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
  }));
  h.createVisualBuild.mockImplementation(async (input: Record<string, unknown>) => ({
    id: "build-anchor",
    projectId: input.projectId,
    missionId: input.missionId,
    workspaceId: input.workspaceId,
    status: input.status ?? "queued",
    request: input.request,
    summary: input.summary ?? {},
  }));
  h.createProjectAsset.mockImplementation(async (input: Record<string, unknown>) => ({
    id: "asset-1",
    ...input,
  }));
});

describe("createProjectImageRegistrar", () => {
  it("creates the anchor mission + build once and reuses them across registrations", async () => {
    const registrar = createProjectImageRegistrar({
      projectId: "p1",
      userId: "u1",
      workspaceId: "w1",
    });
    const first = await registrar.register(registerInput());
    const second = await registrar.register(registerInput());

    expect(first.assetId).toBe("project_asset:asset-1");
    expect(second.assetId).toBe("project_asset:asset-1");
    expect(h.createMission).toHaveBeenCalledTimes(1);
    expect(h.createVisualBuild).toHaveBeenCalledTimes(1);
    expect(h.createProjectAsset).toHaveBeenCalledTimes(2);

    const missionInput = h.createMission.mock.calls[0][0] as { graph: Record<string, unknown> };
    expect(missionInput.graph.kind).toBe("agent-asset-registry");
    const buildInput = h.createVisualBuild.mock.calls[0][0] as {
      request: Record<string, unknown>;
      budget: { maxStockSearches: number };
    };
    expect(buildInput.request.origin).toBe("agent-asset-registry");
    expect(buildInput.budget.maxStockSearches).toBe(0);
  });

  it("reuses a pre-existing anchor instead of creating new rows", async () => {
    h.missions = [
      { id: "m-old", graph: { kind: "agent-asset-registry", version: 1 } },
      { id: "m-other", graph: { kind: "visual-build" } },
    ];
    h.builds = [
      { id: "b-old", missionId: "m-old", request: { origin: "agent-asset-registry" } },
    ];
    const registrar = createProjectImageRegistrar({ projectId: "p1", userId: "u1" });
    const res = await registrar.register(registerInput());

    expect(res.assetId).toBe("project_asset:asset-1");
    expect(h.createMission).not.toHaveBeenCalled();
    expect(h.createVisualBuild).not.toHaveBeenCalled();
    const assetInput = h.createProjectAsset.mock.calls[0][0] as {
      missionId: string;
      buildId: string;
    };
    expect(assetInput.missionId).toBe("m-old");
    expect(assetInput.buildId).toBe("b-old");
  });

  it("passes checksum, provider, attribution and the placement record through to the asset", async () => {
    const registrar = createProjectImageRegistrar({ projectId: "p1", userId: "u1" });
    await registrar.register(registerInput());

    const input = h.createProjectAsset.mock.calls[0][0] as {
      checksum: string;
      provider: string;
      attribution: string;
      sectionKey: string;
      selected: boolean;
      inspection: AssetInspection;
    };
    expect(input.checksum).toBe("sha256-abc");
    expect(input.provider).toBe("pexels");
    expect(input.attribution).toBe("Photo by A. Photographer");
    expect(input.sectionKey).toBe("hero");
    expect(input.selected).toBe(true);
    expect(input.inspection.placement).toEqual({
      page: "index.html",
      sectionKey: "hero",
      slotKind: "img",
      purpose: null,
      aspectRatio: "16:9",
      focalX: 0.5,
      focalY: 0.5,
    });
  });

  it("is idempotent at the seam: a deduped (existing) row returns its id as success", async () => {
    // createProjectAsset dedupes on (project_id, checksum) and returns
    // the existing row — a re-run of the same build must surface that as
    // a successful registration of the SAME asset, not a duplicate.
    h.createProjectAsset.mockImplementation(async () => ({ id: "asset-existing" }));
    const registrar = createProjectImageRegistrar({ projectId: "p1", userId: "u1" });
    const res = await registrar.register(registerInput());
    expect(res).toEqual({ assetId: "project_asset:asset-existing", rawId: "asset-existing", error: null });
  });

  it("returns a named error instead of throwing when the repository fails", async () => {
    h.createProjectAsset.mockRejectedValue(new Error("db unavailable"));
    const registrar = createProjectImageRegistrar({ projectId: "p1", userId: "u1" });
    const res = await registrar.register(registerInput());
    expect(res.assetId).toBeNull();
    expect(res.error).toContain("asset registration failed");
    expect(res.error).toContain("db unavailable");
  });

  it("skips with a named error and touches nothing when the database is not configured", async () => {
    h.adminConfigured = false;
    const registrar = createProjectImageRegistrar({ projectId: "p1", userId: "u1" });
    const res = await registrar.register(registerInput());
    expect(res.assetId).toBeNull();
    expect(res.error).toContain("database is not configured");
    expect(h.createMission).not.toHaveBeenCalled();
    expect(h.createProjectAsset).not.toHaveBeenCalled();
  });
});
