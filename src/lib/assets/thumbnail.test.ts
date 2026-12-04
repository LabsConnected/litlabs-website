import { describe, expect, it } from "vitest";
import { mediaThumbnailSrc, MEDIA_THUMB_WIDTH, MEDIA_THUMB_QUALITY } from "./thumbnail";
import { nextConfig } from "../../../next.config";

const optimizer = (source: string, width = MEDIA_THUMB_WIDTH) =>
  `/_next/image?url=${encodeURIComponent(source)}&w=${width}&q=${MEDIA_THUMB_QUALITY}`;

describe("mediaThumbnailSrc", () => {
  it("prefers a real thumbnailUrl when the asset carries one", () => {
    expect(
      mediaThumbnailSrc({
        url: "https://xyz.supabase.co/storage/v1/object/public/studio-images/a.png",
        thumbnailUrl: "https://xyz.supabase.co/storage/v1/object/public/studio-images/a-thumb.png",
      }),
    ).toBe("https://xyz.supabase.co/storage/v1/object/public/studio-images/a-thumb.png");
  });

  it("routes Supabase storage originals through the optimizer", () => {
    const url = "https://rokbfvuoqildggnhappy.supabase.co/storage/v1/object/public/studio-images/u/lion.png";
    expect(mediaThumbnailSrc({ url })).toBe(optimizer(url));
  });

  it("routes default R2 public URLs (r2.dev) through the optimizer", () => {
    const url = "https://bucket.abc123.r2.dev/user/image.png";
    expect(mediaThumbnailSrc({ url })).toBe(optimizer(url));
  });

  it("routes Pollinations URLs through the optimizer", () => {
    const url = "https://image.pollinations.ai/prompt/a%20lion";
    expect(mediaThumbnailSrc({ url })).toBe(optimizer(url));
  });

  it("routes local paths through the optimizer", () => {
    expect(mediaThumbnailSrc({ url: "/assets/images/bike.png" })).toBe(
      optimizer("/assets/images/bike.png"),
    );
  });

  it("passes workspace raw-file URLs through unchanged (optimizer cannot fetch the authenticated route)", () => {
    const url =
      "/api/studio-projects/proj-1/files/raw?path=public%2Fassets%2Fimages%2Fhero.png";
    expect(mediaThumbnailSrc({ url })).toBe(url);
  });

  it("passes unconfigured hosts through unchanged (optimizer would 400)", () => {
    const url = "https://cdn.example-cdn.com/some/image.png";
    expect(mediaThumbnailSrc({ url })).toBe(url);
  });

  it("passes data: URLs through unchanged", () => {
    const url = "data:image/png;base64,iVBORw0KGgo=";
    expect(mediaThumbnailSrc({ url })).toBe(url);
  });

  it("passes blob: URLs through unchanged", () => {
    const url = "blob:https://www.litlabs.net/6f2b1d3a";
    expect(mediaThumbnailSrc({ url })).toBe(url);
  });

  it("honors a custom width", () => {
    const url = "https://xyz.supabase.co/storage/v1/object/public/studio-images/a.png";
    expect(mediaThumbnailSrc({ url }, 256)).toBe(optimizer(url, 256));
  });

  it("returns an empty url unchanged", () => {
    expect(mediaThumbnailSrc({ url: "" })).toBe("");
  });

  // D-C regression (2026-12-04 staging defect brief): the optimizer URL
  // string was always correctly built with q=MEDIA_THUMB_QUALITY — that was
  // never the bug. Next 16's image optimizer 400s any q= value not in
  // next.config.ts's images.qualities allowlist (default [75] only), so
  // every real upload thumbnail 400'd despite this file's own tests above
  // passing. Assert the actual runtime contract between the two files
  // directly, so a future quality-constant change can't silently reopen
  // this without one of these two values moving together.
  it("next.config.ts's images.qualities allowlist actually permits MEDIA_THUMB_QUALITY", () => {
    expect(nextConfig.images?.qualities).toContain(MEDIA_THUMB_QUALITY);
  });
});
