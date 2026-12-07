import { describe, it, expect, vi } from "vitest";
import {
  appendMediaShowToFinalText,
  extractNamedImageFiles,
  hasMediaShowIntent,
  mediaShowMarkdown,
  resolveMediaShowRequest,
  type ListAssetsFn,
} from "./media-show";
import type { StudioAsset } from "@/lib/assets/types";

/**
 * Media-show resolver — the deterministic route-level retrieval that
 * lets a plain "show me <file>" chat request render an existing
 * Media-library image inline (live failure 2026-12-05: the text lane
 * has no tools and the registry had no media-retrieval tool, so LiTT
 * truthfully answered it had "no direct file viewer tool").
 *
 * The lister stub below stands in for listStudioAssets (Asset Lake):
 * it returns ONLY the assets inside the caller's server-enforced
 * scope — project ownership verified, user_media / generation_jobs
 * restricted to the caller's own rows. The isolation tests therefore
 * model the repository contract exactly: an asset that exists only
 * in another project or another account is absent from the list, and
 * the resolver must fail closed (no hit) rather than reach for it.
 */

function asset(partial: Partial<StudioAsset>): StudioAsset {
  return {
    id: "user_media:1",
    projectId: null,
    kind: "image",
    source: "uploaded",
    name: "test-photo.png",
    url: "https://cdn.example.com/uploads/test-photo.png",
    visibility: "private",
    createdAt: "2026-12-05T00:00:00Z",
    ...partial,
  };
}

function listerReturning(assets: StudioAsset[]): ListAssetsFn {
  return async () => ({ assets, error: null });
}

const SHOW_MESSAGE =
  "Please show me test-photo.png from this project's Media library in this conversation, as a visible image.";

describe("media-show intent + filename extraction", () => {
  it("extracts the named image file from the live failure's exact wording", () => {
    const names = extractNamedImageFiles(SHOW_MESSAGE);
    // The match span swallows leading prose words; the bare file
    // name is among the candidates and is what resolves.
    expect(names).toContain("test-photo.png");
    expect(names[names.length - 1]).toBe("test-photo.png");
    expect(hasMediaShowIntent(SHOW_MESSAGE)).toBe(true);
  });

  it("keeps a real spaced file name among the candidates, longest first", () => {
    const names = extractNamedImageFiles("please show my photo.png here");
    expect(names).toContain("my photo.png");
    expect(names.indexOf("my photo.png")).toBeLessThan(names.indexOf("photo.png"));
  });

  it("a filename mention without display intent is not a show request", () => {
    const buildAsk = "Use test-photo.png as the hero image on the homepage.";
    expect(extractNamedImageFiles(buildAsk)).toContain("test-photo.png");
    expect(hasMediaShowIntent(buildAsk)).toBe(false);
  });

  it("display intent without a named file is not resolvable", () => {
    expect(extractNamedImageFiles("Show me the picture from earlier.")).toEqual([]);
    expect(hasMediaShowIntent("Show me the picture from earlier.")).toBe(true);
  });
});

describe("resolveMediaShowRequest", () => {
  it("resolves an uploaded library image by its registered filename", async () => {
    const hit = await resolveMediaShowRequest({
      clerkId: "clerk_1",
      projectId: "proj-1",
      message: SHOW_MESSAGE,
      listAssets: listerReturning([asset({})]),
    });
    expect(hit).toEqual({
      assetId: "user_media:1",
      name: "test-photo.png",
      url: "https://cdn.example.com/uploads/test-photo.png",
    });
  });

  it("asks the Asset Lake for the caller's project-scoped images only", async () => {
    const listAssets = vi.fn<ListAssetsFn>(async () => ({ assets: [], error: null }));
    await resolveMediaShowRequest({
      clerkId: "clerk_1",
      projectId: "proj-1",
      message: SHOW_MESSAGE,
      listAssets,
    });
    expect(listAssets).toHaveBeenCalledWith({
      clerkId: "clerk_1",
      projectId: "proj-1",
      kind: "image",
      scope: "project",
      limit: 200,
    });
  });

  it("prefers the stored site path for project assets so chat resolution rewrites it like build images", async () => {
    const projectAsset = asset({
      id: "project_asset:9",
      projectId: "proj-1",
      name: "Hero image",
      url: "/api/studio-projects/proj-1/files/raw?path=public%2Fassets%2Fimages%2Fhero.png",
      metadata: { storedUrl: "/assets/images/hero.png" },
    });
    const hit = await resolveMediaShowRequest({
      clerkId: "clerk_1",
      projectId: "proj-1",
      message: "Show me hero.png here.",
      listAssets: listerReturning([projectAsset]),
    });
    expect(hit?.url).toBe("/assets/images/hero.png");
    expect(hit?.assetId).toBe("project_asset:9");
  });

  it("matches case-insensitively", async () => {
    const hit = await resolveMediaShowRequest({
      clerkId: "clerk_1",
      projectId: "proj-1",
      message: "SHOW ME TEST-PHOTO.PNG",
      listAssets: listerReturning([asset({})]),
    });
    expect(hit?.assetId).toBe("user_media:1");
  });

  it("no display intent → no hit even when the asset exists", async () => {
    const hit = await resolveMediaShowRequest({
      clerkId: "clerk_1",
      projectId: "proj-1",
      message: "Use test-photo.png as the hero image on the homepage.",
      listAssets: listerReturning([asset({})]),
    });
    expect(hit).toBeNull();
  });

  it("no such asset in the caller's scope → no hit", async () => {
    const hit = await resolveMediaShowRequest({
      clerkId: "clerk_1",
      projectId: "proj-1",
      message: SHOW_MESSAGE,
      listAssets: listerReturning([]),
    });
    expect(hit).toBeNull();
  });

  it("ambiguous name (two different assets) fails closed", async () => {
    const hit = await resolveMediaShowRequest({
      clerkId: "clerk_1",
      projectId: "proj-1",
      message: SHOW_MESSAGE,
      listAssets: listerReturning([
        asset({ id: "user_media:1" }),
        asset({ id: "project_asset:2", projectId: "proj-1" }),
      ]),
    });
    expect(hit).toBeNull();
  });

  it("the same asset listed twice (cross-source duplicate) still resolves", async () => {
    const hit = await resolveMediaShowRequest({
      clerkId: "clerk_1",
      projectId: "proj-1",
      message: SHOW_MESSAGE,
      listAssets: listerReturning([asset({}), asset({})]),
    });
    expect(hit?.assetId).toBe("user_media:1");
  });

  it("non-image assets never match", async () => {
    const hit = await resolveMediaShowRequest({
      clerkId: "clerk_1",
      projectId: "proj-1",
      message: SHOW_MESSAGE,
      listAssets: listerReturning([asset({ kind: "video" })]),
    });
    expect(hit).toBeNull();
  });

  it("a lister error is a miss, never a throw into the turn", async () => {
    const hit = await resolveMediaShowRequest({
      clerkId: "clerk_1",
      projectId: "proj-1",
      message: SHOW_MESSAGE,
      listAssets: async () => ({ assets: [], error: "Database is not configured." }),
    });
    expect(hit).toBeNull();
  });
});

describe("media-show isolation (fail closed across projects and accounts)", () => {
  it("an asset that exists only in ANOTHER project is not shown in this one", async () => {
    // The repository's project scope excludes project B's assets when
    // the caller asks inside project A — the lister contract. The
    // resolver sees an empty scope and must not reach beyond it.
    const hit = await resolveMediaShowRequest({
      clerkId: "clerk_1",
      projectId: "proj-A",
      message: SHOW_MESSAGE,
      listAssets: listerReturning([]),
    });
    expect(hit).toBeNull();
  });

  it("an asset owned by ANOTHER account is never in the caller's list and cannot be shown", async () => {
    // user_media / generation_jobs reads are keyed to the caller's
    // resolved internal user id inside listStudioAssets; another
    // account's upload cannot appear. The resolver holds no other
    // read path — no clerkId, no lookup at all.
    const listAssets = vi.fn<ListAssetsFn>(async () => ({ assets: [], error: null }));
    const hit = await resolveMediaShowRequest({
      clerkId: "clerk_other",
      projectId: null,
      message: SHOW_MESSAGE,
      listAssets,
    });
    expect(hit).toBeNull();
    expect(listAssets).toHaveBeenCalledWith(
      expect.objectContaining({ clerkId: "clerk_other", scope: "all" }),
    );
  });

  it("no authenticated identity → no lookup, no hit", async () => {
    const listAssets = vi.fn<ListAssetsFn>(async () => ({ assets: [asset({})], error: null }));
    const hit = await resolveMediaShowRequest({
      clerkId: "",
      projectId: "proj-1",
      message: SHOW_MESSAGE,
      listAssets,
    });
    expect(hit).toBeNull();
    expect(listAssets).not.toHaveBeenCalled();
  });
});

describe("media-show final-text append (persistence shape)", () => {
  const hit = {
    assetId: "user_media:1",
    name: "test-photo.png",
    url: "https://cdn.example.com/uploads/test-photo.png",
  };

  it("renders as the same markdown image shape generated images use", () => {
    expect(mediaShowMarkdown(hit)).toBe(
      "![test-photo.png](https://cdn.example.com/uploads/test-photo.png)",
    );
  });

  it("appends the markdown to the settled text — the persisted message record carries the image", () => {
    expect(appendMediaShowToFinalText("Here is the photo you asked for.", hit)).toBe(
      "Here is the photo you asked for.\n\n![test-photo.png](https://cdn.example.com/uploads/test-photo.png)",
    );
  });

  it("does not double-append when the URL is already in the text", () => {
    const text = "Here it is:\n\n![test-photo.png](https://cdn.example.com/uploads/test-photo.png)";
    expect(appendMediaShowToFinalText(text, hit)).toBe(text);
  });
});
