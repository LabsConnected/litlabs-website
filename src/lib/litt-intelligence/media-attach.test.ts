// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  mediaAttachMarkdown,
  resolveMediaAttachAsset,
  type ListAssetsFn,
} from "./media-attach";
import type { StudioAsset } from "@/lib/assets/types";

function asset(partial: Partial<StudioAsset> & { id: string }): StudioAsset {
  return {
    kind: "image",
    source: "uploaded",
    name: "test-photo.png",
    url: "https://cdn.example/test-photo.png",
    visibility: "private",
    createdAt: "2026-12-05T00:00:00Z",
    ...partial,
  } as StudioAsset;
}

function listWith(assets: StudioAsset[]): ListAssetsFn {
  return vi.fn(async () => ({ assets, error: null }));
}

const PROJECT_IMAGE = asset({
  id: "project_asset:img-1",
  name: "roof.png",
  url: "https://r2.example/roof.png",
  metadata: { storedUrl: "images/roof.png" },
});
const ACCOUNT_IMAGE = asset({ id: "user_media:img-2", name: "test-photo.png" });
const VIDEO = asset({
  id: "user_media:vid-1",
  kind: "video",
  name: "tour.mp4",
  url: "https://cdn.example/tour.mp4",
});

describe("resolveMediaAttachAsset", () => {
  it("resolves a project image by exact ID, preferring the stored site path", async () => {
    const listAssets = listWith([PROJECT_IMAGE, ACCOUNT_IMAGE]);
    const result = await resolveMediaAttachAsset({
      clerkId: "clerk-1",
      projectId: "project-1",
      assetId: "project_asset:img-1",
      listAssets,
    });
    expect(result).toEqual({
      ok: true,
      hit: { assetId: "project_asset:img-1", name: "roof.png", url: "images/roof.png" },
    });
    // The read is the Asset Lake's strict project scope for the
    // conversation's bound project — never a client-chosen scope.
    expect(listAssets).toHaveBeenCalledWith(
      expect.objectContaining({ clerkId: "clerk-1", projectId: "project-1", scope: "project" }),
    );
  });

  it("resolves the caller's account media by ID, using its durable URL", async () => {
    const result = await resolveMediaAttachAsset({
      clerkId: "clerk-1",
      projectId: "project-1",
      assetId: "user_media:img-2",
      listAssets: listWith([PROJECT_IMAGE, ACCOUNT_IMAGE]),
    });
    expect(result).toEqual({
      ok: true,
      hit: {
        assetId: "user_media:img-2",
        name: "test-photo.png",
        url: "https://cdn.example/test-photo.png",
      },
    });
  });

  it("fails closed for an asset that lives in another project (absent from the scoped list)", async () => {
    // The scoped read for project-1 simply never surfaces project-2's
    // asset — the ID is well-formed but unresolvable in this scope.
    const result = await resolveMediaAttachAsset({
      clerkId: "clerk-1",
      projectId: "project-1",
      assetId: "project_asset:other-project-img",
      listAssets: listWith([PROJECT_IMAGE, ACCOUNT_IMAGE]),
    });
    expect(result).toEqual({ ok: false, reason: "not_found" });
  });

  it("fails closed for another account's asset (absent from the caller's scoped list)", async () => {
    const result = await resolveMediaAttachAsset({
      clerkId: "clerk-1",
      projectId: "project-1",
      assetId: "user_media:someone-elses-img",
      listAssets: listWith([PROJECT_IMAGE]),
    });
    expect(result).toEqual({ ok: false, reason: "not_found" });
  });

  it("refuses a non-image asset honestly instead of posting unrenderable markup", async () => {
    const result = await resolveMediaAttachAsset({
      clerkId: "clerk-1",
      projectId: "project-1",
      assetId: "user_media:vid-1",
      listAssets: listWith([VIDEO]),
    });
    expect(result).toEqual({ ok: false, reason: "unsupported_kind" });
  });

  it("fails closed when the scoped read errors or throws", async () => {
    const erroring: ListAssetsFn = vi.fn(async () => ({ assets: [], error: "boom" }));
    await expect(
      resolveMediaAttachAsset({
        clerkId: "clerk-1",
        projectId: "project-1",
        assetId: "project_asset:img-1",
        listAssets: erroring,
      }),
    ).resolves.toEqual({ ok: false, reason: "not_found" });

    const throwing: ListAssetsFn = vi.fn(async () => {
      throw new Error("db down");
    });
    await expect(
      resolveMediaAttachAsset({
        clerkId: "clerk-1",
        projectId: "project-1",
        assetId: "project_asset:img-1",
        listAssets: throwing,
      }),
    ).resolves.toEqual({ ok: false, reason: "not_found" });
  });

  it("fails closed with no clerk identity or no asset ID, without reading", async () => {
    const listAssets = listWith([PROJECT_IMAGE]);
    await expect(
      resolveMediaAttachAsset({ clerkId: "", projectId: "project-1", assetId: "project_asset:img-1", listAssets }),
    ).resolves.toEqual({ ok: false, reason: "not_found" });
    await expect(
      resolveMediaAttachAsset({ clerkId: "clerk-1", projectId: "project-1", assetId: "", listAssets }),
    ).resolves.toEqual({ ok: false, reason: "not_found" });
    expect(listAssets).not.toHaveBeenCalled();
  });
});

describe("mediaAttachMarkdown", () => {
  it("builds the render markdown the transcript's img override resolves", () => {
    expect(
      mediaAttachMarkdown({ assetId: "project_asset:img-1", name: "roof.png", url: "images/roof.png" }),
    ).toBe("![roof.png](images/roof.png)");
  });
});
