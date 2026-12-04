import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectAsset } from "@/lib/visual-builds/types";
import { projectAssetToStudioAsset } from "./project-asset";

afterEach(() => {
  vi.unstubAllEnvs();
});

function makeProjectAsset(overrides: Partial<ProjectAsset> = {}): ProjectAsset {
  return {
    id: "asset-1",
    projectId: "proj-1",
    missionId: "mission-1",
    buildId: "build-1",
    sourceType: "project",
    provider: "agent",
    originalUrl: null,
    storedUrl: "/assets/images/hero.png",
    attribution: null,
    license: null,
    prompt: null,
    query: null,
    sectionKey: "hero",
    width: 1200,
    height: 800,
    bytes: 12345,
    checksum: "abc123",
    contentType: "image/png",
    inspection: {
      reachable: true,
      statusCode: 200,
      contentType: "image/png",
      width: 1200,
      height: 800,
      bytes: 12345,
      aspectRatio: 1.5,
      hasAlpha: false,
      animated: false,
      checksum: "abc123",
      quality: "usable",
      rejectionReasons: [],
    },
    selected: true,
    rejected: false,
    rejectionReason: null,
    createdAt: "2026-12-03T00:00:00.000Z",
    updatedAt: "2026-12-03T00:00:00.000Z",
    ...overrides,
  };
}

describe("projectAssetToStudioAsset display URL resolution (Defect B)", () => {
  it("rewrites a framework-shape site path to the workspace raw-file route", () => {
    const asset = projectAssetToStudioAsset(makeProjectAsset());
    expect(asset).not.toBeNull();
    expect(asset!.url).toBe(
      "/api/studio-projects/proj-1/files/raw?path=public%2Fassets%2Fimages%2Fhero.png",
    );
    // The grid thumbnail uses the same servable URL — the optimizer
    // cannot fetch the authenticated route.
    expect(asset!.thumbnailUrl).toBe(asset!.url);
    // The original site path is preserved for site-HTML use.
    expect(asset!.metadata?.storedUrl).toBe("/assets/images/hero.png");
  });

  it("rewrites a static-shape site path to the workspace raw-file route", () => {
    const asset = projectAssetToStudioAsset(
      makeProjectAsset({ storedUrl: "assets/images/hero.png" }),
    );
    expect(asset!.url).toBe(
      "/api/studio-projects/proj-1/files/raw?path=assets%2Fimages%2Fhero.png",
    );
    expect(asset!.thumbnailUrl).toBe(asset!.url);
    expect(asset!.metadata?.storedUrl).toBe("assets/images/hero.png");
  });

  it("passes absolute URLs through unchanged and records no storedUrl override", () => {
    const url = "https://images.unsplash.com/photo-1";
    const asset = projectAssetToStudioAsset(makeProjectAsset({ storedUrl: url }));
    expect(asset!.url).toBe(url);
    expect(asset!.thumbnailUrl).toBeUndefined();
    expect(asset!.metadata?.storedUrl).toBeUndefined();
  });

  it("rescues an r2.dev stored URL when R2_PUBLIC_URL is configured", () => {
    vi.stubEnv("R2_PUBLIC_URL", "https://media.litlabs.net");
    const asset = projectAssetToStudioAsset(
      makeProjectAsset({
        storedUrl: "https://littree-music.acct123.r2.dev/builds/hero.png",
      }),
    );
    expect(asset!.url).toBe("https://media.litlabs.net/builds/hero.png");
    expect(asset!.metadata?.storedUrl).toBe(
      "https://littree-music.acct123.r2.dev/builds/hero.png",
    );
  });

  it("leaves an r2.dev stored URL unchanged when R2_PUBLIC_URL is not configured", () => {
    vi.stubEnv("R2_PUBLIC_URL", "");
    const url = "https://littree-music.acct123.r2.dev/builds/hero.png";
    const asset = projectAssetToStudioAsset(makeProjectAsset({ storedUrl: url }));
    expect(asset!.url).toBe(url);
    expect(asset!.metadata?.storedUrl).toBeUndefined();
  });
});
