import { afterEach, describe, expect, it, vi } from "vitest";
import {
  rescueR2DevUrl,
  resolveChatImageSrc,
  resolveProjectAssetDisplayUrl,
  workspacePathForStoredUrl,
  workspaceRawFileUrl,
} from "./display-url";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("workspacePathForStoredUrl", () => {
  it("restores the public/ prefix for the framework shape", () => {
    expect(workspacePathForStoredUrl("/assets/images/hero.png")).toBe(
      "public/assets/images/hero.png",
    );
  });

  it("keeps the static shape workspace-relative", () => {
    expect(workspacePathForStoredUrl("assets/images/hero.png")).toBe(
      "assets/images/hero.png",
    );
  });

  it("returns null for absolute URLs", () => {
    expect(workspacePathForStoredUrl("https://example.com/x.png")).toBeNull();
    expect(workspacePathForStoredUrl("http://example.com/x.png")).toBeNull();
  });

  it("returns null for data: and blob: URLs", () => {
    expect(workspacePathForStoredUrl("data:image/png;base64,AAAA")).toBeNull();
    expect(workspacePathForStoredUrl("blob:https://www.litlabs.net/abc")).toBeNull();
  });

  it("returns null for empty and traversal-shaped input", () => {
    expect(workspacePathForStoredUrl("")).toBeNull();
    expect(workspacePathForStoredUrl("../secret.png")).toBeNull();
    expect(workspacePathForStoredUrl("/assets/../../secret.png")).toBeNull();
  });
});

describe("workspaceRawFileUrl", () => {
  it("builds the authenticated raw-file route URL for the framework shape", () => {
    expect(workspaceRawFileUrl("proj-1", "/assets/images/hero.png")).toBe(
      "/api/studio-projects/proj-1/files/raw?path=public%2Fassets%2Fimages%2Fhero.png",
    );
  });

  it("builds the raw-file route URL for the static shape", () => {
    expect(workspaceRawFileUrl("proj-1", "assets/images/hero.png")).toBe(
      "/api/studio-projects/proj-1/files/raw?path=assets%2Fimages%2Fhero.png",
    );
  });

  it("returns null for absolute URLs", () => {
    expect(workspaceRawFileUrl("proj-1", "https://example.com/x.png")).toBeNull();
  });
});

describe("rescueR2DevUrl", () => {
  it("passes URLs through unchanged when R2_PUBLIC_URL is unset", () => {
    vi.stubEnv("R2_PUBLIC_URL", "");
    const url = "https://littree-music.acct123.r2.dev/user/image.png";
    expect(rescueR2DevUrl(url)).toBe(url);
  });

  it("swaps the r2.dev base for the configured public base", () => {
    vi.stubEnv("R2_PUBLIC_URL", "https://media.litlabs.net");
    expect(
      rescueR2DevUrl("https://littree-music.acct123.r2.dev/user/image.png"),
    ).toBe("https://media.litlabs.net/user/image.png");
  });

  it("preserves the query string when swapping the base", () => {
    vi.stubEnv("R2_PUBLIC_URL", "https://media.litlabs.net/");
    expect(
      rescueR2DevUrl("https://bucket.acct.r2.dev/a/b.png?v=2"),
    ).toBe("https://media.litlabs.net/a/b.png?v=2");
  });

  it("does not touch non-r2.dev hosts", () => {
    vi.stubEnv("R2_PUBLIC_URL", "https://media.litlabs.net");
    const url = "https://xyz.supabase.co/storage/v1/object/public/studio-images/a.png";
    expect(rescueR2DevUrl(url)).toBe(url);
  });

  it("does not touch non-URL input", () => {
    vi.stubEnv("R2_PUBLIC_URL", "https://media.litlabs.net");
    expect(rescueR2DevUrl("assets/images/hero.png")).toBe("assets/images/hero.png");
  });
});

describe("resolveProjectAssetDisplayUrl", () => {
  it("rewrites the framework shape to the raw-file route", () => {
    expect(resolveProjectAssetDisplayUrl("proj-1", "/assets/images/hero.png")).toBe(
      "/api/studio-projects/proj-1/files/raw?path=public%2Fassets%2Fimages%2Fhero.png",
    );
  });

  it("rewrites the static shape to the raw-file route", () => {
    expect(resolveProjectAssetDisplayUrl("proj-1", "assets/images/hero.png")).toBe(
      "/api/studio-projects/proj-1/files/raw?path=assets%2Fimages%2Fhero.png",
    );
  });

  it("passes absolute URLs through (with the r2.dev rescue applied)", () => {
    vi.stubEnv("R2_PUBLIC_URL", "https://media.litlabs.net");
    expect(
      resolveProjectAssetDisplayUrl("proj-1", "https://bucket.acct.r2.dev/x.png"),
    ).toBe("https://media.litlabs.net/x.png");
    expect(
      resolveProjectAssetDisplayUrl(
        "proj-1",
        "https://images.unsplash.com/photo-1",
      ),
    ).toBe("https://images.unsplash.com/photo-1");
  });
});

describe("resolveChatImageSrc — chat renders what Media renders", () => {
  it("rewrites a site-relative workspace path to the raw-file route for the active project", () => {
    expect(resolveChatImageSrc("proj-1", "/assets/images/blue-mug.png")).toBe(
      "/api/studio-projects/proj-1/files/raw?path=public%2Fassets%2Fimages%2Fblue-mug.png",
    );
    expect(resolveChatImageSrc("proj-1", "assets/images/blue-mug.png")).toBe(
      "/api/studio-projects/proj-1/files/raw?path=assets%2Fimages%2Fblue-mug.png",
    );
  });

  it("passes durable public URLs through unchanged", () => {
    const url = "https://xyz.supabase.co/storage/v1/object/public/media/u/photo.png";
    expect(resolveChatImageSrc("proj-1", url)).toBe(url);
    expect(resolveChatImageSrc(null, url)).toBe(url);
  });

  it("applies the r2.dev rescue to absolute URLs", () => {
    vi.stubEnv("R2_PUBLIC_URL", "https://media.litlabs.net");
    expect(resolveChatImageSrc("proj-1", "https://bucket.acct.r2.dev/mug.png")).toBe(
      "https://media.litlabs.net/mug.png",
    );
  });

  it("leaves relative paths unchanged without an active project (no fabricated rewrite)", () => {
    expect(resolveChatImageSrc(null, "assets/images/blue-mug.png")).toBe(
      "assets/images/blue-mug.png",
    );
  });

  it("passes data: and blob: sources through unchanged", () => {
    expect(resolveChatImageSrc("proj-1", "data:image/png;base64,iVBORw0KGgo=")).toBe(
      "data:image/png;base64,iVBORw0KGgo=",
    );
    expect(resolveChatImageSrc("proj-1", "blob:https://www.litlabs.net/6f2b1d3a")).toBe(
      "blob:https://www.litlabs.net/6f2b1d3a",
    );
  });

  it("passes an already-resolved /api/ display URL through unchanged (never re-wrapped as a workspace path)", () => {
    const resolved =
      "/api/studio-projects/proj-1/files/raw?path=public%2Fassets%2Fimages%2Fblue-mug.png";
    expect(resolveChatImageSrc("proj-1", resolved)).toBe(resolved);
    expect(resolveChatImageSrc(null, resolved)).toBe(resolved);
  });
});
