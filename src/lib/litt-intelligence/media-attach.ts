/**
 * Media-attach — deterministic attach of an existing Media-library
 * image into a Studio chat conversation (the "Add to chat" action on
 * a Media item).
 *
 * The gap this closes (staging 2026-12-05, candidate 52f96fc0):
 * PR #1235 made a library image render inline when the user ASKED for
 * it by name in chat, but the Media library itself offered no path —
 * an item's detail view carried only Delete, so a picture the user
 * could see in Media could not be put into the conversation from
 * there. This module is the server-verified half of that action; the
 * route (POST /api/studio/conversations/[conversationId]/media-attach)
 * persists the render markdown as a message in the conversation, so
 * the image renders inline through the existing PR #1213 transcript
 * path (resolveChatImageSrc) and survives refresh, exactly like the
 * media-show append.
 *
 * Authorization: the ONLY read is listStudioAssets (Asset Lake), the
 * same repository the Media panel and the media-show resolver read
 * through. It verifies project ownership server-side (getProject)
 * before reading project_assets and scopes user_media /
 * generation_jobs to the caller's own rows. The asset is matched by
 * its exact source-qualified ID inside the caller's scoped list, so
 * an item that lives in another project or another account simply
 * never appears and the attach fails closed — the client-supplied
 * asset ID is never trusted on its own.
 *
 * Only images attach: the transcript's inline render path is the
 * markdown image (assistant-message markdown → img override). Other
 * kinds have no inline chat rendering today, so they are refused
 * honestly instead of posting markup that would render as raw text.
 */

import "server-only";

import { listStudioAssets } from "@/lib/assets/repository";
import type { StudioAsset } from "@/lib/assets/types";

export interface MediaAttachHit {
  assetId: string;
  /** Display name used as the markdown alt text. */
  name: string;
  /**
   * The URL embedded in the message markdown. For project assets this
   * is the STORED site path (metadata.storedUrl) when one exists —
   * the same value build output embeds — so the transcript's
   * resolveChatImageSrc rewrites it to the authenticated raw-file
   * route at render time, exactly like generated/uploaded chat
   * images. For account media it is the asset's durable URL.
   */
  url: string;
}

export type MediaAttachResolution =
  | { ok: true; hit: MediaAttachHit }
  | { ok: false; reason: "not_found" | "unsupported_kind" };

function basenameOf(urlOrPath: string): string {
  const clean = urlOrPath.split(/[?#]/)[0] ?? "";
  const segments = clean.split("/").filter(Boolean);
  return segments[segments.length - 1] ?? "";
}

/** The stored site path for a project asset, when the adapter kept one. */
function storedUrlOf(asset: StudioAsset): string | null {
  const stored = asset.metadata?.storedUrl;
  return typeof stored === "string" && stored.length > 0 ? stored : null;
}

/** The URL to embed for this asset (see MediaAttachHit.url). */
export function mediaAttachUrlForAsset(asset: StudioAsset): string {
  return storedUrlOf(asset) ?? asset.url;
}

export type ListAssetsFn = (opts: {
  clerkId: string;
  projectId?: string;
  scope?: "project" | "user" | "all";
  limit?: number;
}) => Promise<{ assets: StudioAsset[]; error: string | null }>;

/**
 * Resolve an asset ID to the one library image it identifies in the
 * caller's scope, or a fail-closed reason. Never throws — a lookup
 * failure is a miss, and nothing is attached.
 */
export async function resolveMediaAttachAsset(opts: {
  clerkId: string;
  projectId?: string | null;
  assetId: string;
  listAssets?: ListAssetsFn;
}): Promise<MediaAttachResolution> {
  if (!opts.clerkId || !opts.assetId) return { ok: false, reason: "not_found" };

  const listAssets = opts.listAssets ?? listStudioAssets;
  let assets: StudioAsset[];
  try {
    const result = await listAssets({
      clerkId: opts.clerkId,
      projectId: opts.projectId ?? undefined,
      // Project scope is the Asset Lake's strict surface: the
      // project's own assets plus the caller's account media (which
      // carries no project binding by design). Without a project,
      // "all" is still scoped to the caller alone.
      scope: opts.projectId ? "project" : "all",
      limit: 200,
    });
    if (result.error) return { ok: false, reason: "not_found" };
    assets = result.assets;
  } catch {
    return { ok: false, reason: "not_found" };
  }

  const asset = assets.find((a) => a.id === opts.assetId);
  if (!asset) return { ok: false, reason: "not_found" };
  if (asset.kind !== "image") return { ok: false, reason: "unsupported_kind" };
  const url = mediaAttachUrlForAsset(asset);
  if (!url) return { ok: false, reason: "not_found" };
  return {
    ok: true,
    hit: { assetId: asset.id, name: asset.name || basenameOf(url), url },
  };
}

/** The markdown block that renders the image inline in the transcript. */
export function mediaAttachMarkdown(hit: MediaAttachHit): string {
  return `![${hit.name}](${hit.url})`;
}
