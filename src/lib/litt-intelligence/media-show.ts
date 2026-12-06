/**
 * Media-show — deterministic retrieval of an existing Media-library
 * image into a Studio chat conversation.
 *
 * The failure this closes (staging 2026-12-05, candidate 52f96fc0):
 * asked "Please show me test-photo.png from this project's Media
 * library in this conversation, as a visible image", LiTT answered
 * "I can't display media files directly from a project's media
 * library in this text conversation, as I don't have a direct file
 * viewer tool available on this turn."
 *
 * The model was telling the truth. Chat renders images inline today —
 * assistant-message markdown passes through StudioTranscript's img
 * override, which resolves srcs via resolveChatImageSrc (the PR #1213
 * path uploaded and generated images already use). But NOTHING in the
 * product could put an EXISTING library asset's URL into a message:
 * there is no media-retrieval tool in the registry, and the plain
 * "show me X" request shape routes to the V1 text-only lane, which by
 * design attaches no tools at all. Larry's standing P0: showing a
 * picture inside the conversation is basic chat functionality and
 * must NOT require a project build session or terminal — so the fix
 * cannot be "add a workspace tool and hope routing sends the turn to
 * the tool lane". Resolution happens here, server-side in the
 * messages route, for both lanes.
 *
 * Authorization: the ONLY read is listStudioAssets (Asset Lake), the
 * same repository the Media panel reads through. It verifies project
 * ownership server-side (getProject) before reading project_assets
 * and scopes user_media / generation_jobs to the caller's own rows.
 * This module never widens that scope: a name that exists only in
 * another project or another account simply never appears in the
 * caller's scoped list, so the lookup fails closed with no match.
 *
 * Matching is deliberately strict — a wrong image shown confidently
 * is worse than none:
 *   - the message must carry a display intent (show/display/open/…)
 *     AND name an image file (name with an image extension);
 *   - the named file must match exactly one DISTINCT asset in the
 *     caller's scoped library, by asset name (uploads register their
 *     original filename as the name) or by the basename of the
 *     asset's stored/display URL;
 *   - zero matches or several different assets → no hit, the turn
 *     proceeds exactly as before.
 */

import "server-only";

import { listStudioAssets } from "@/lib/assets/repository";
import type { StudioAsset } from "@/lib/assets/types";

export interface MediaShowHit {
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

const IMAGE_FILE_PATTERN =
  /[\w][\w .\-]*?\.(?:png|jpe?g|webp|gif|svg|avif|heic|heif)/gi;

const SHOW_INTENT_PATTERN =
  /\b(?:show|display|open|view|see|render|post|pull up|bring up|look at)\b/i;

/**
 * Candidate file names (with image extensions) named in a message,
 * in order. The match span can swallow leading words ("Please show
 * me test-photo.png" — spaces are legal inside real file names), so
 * for a span containing spaces every word-suffix is also a
 * candidate, longest first: "my photo.png" (a real spaced name)
 * is tried before "photo.png", and "test-photo.png" is reached by
 * dropping the leading prose words. The resolver tries candidates
 * in order and the first one that matches library assets decides.
 */
export function extractNamedImageFiles(message: string): string[] {
  const found = message.match(IMAGE_FILE_PATTERN) ?? [];
  const seen = new Set<string>();
  const names: string[] = [];
  const push = (value: string) => {
    const name = value.trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key)) return;
    seen.add(key);
    names.push(name);
  };
  for (const raw of found) {
    const span = raw.trim();
    push(span);
    const words = span.split(/\s+/);
    for (let i = 1; i < words.length; i++) {
      push(words.slice(i).join(" "));
    }
  }
  return names;
}

/** True when the message asks to SEE an image, not merely mentions one. */
export function hasMediaShowIntent(message: string): boolean {
  return SHOW_INTENT_PATTERN.test(message);
}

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

/** Every name a user could truthfully call this asset by. */
function matchKeysOf(asset: StudioAsset): string[] {
  const keys = new Set<string>();
  if (asset.name) keys.add(asset.name.toLowerCase());
  const stored = storedUrlOf(asset);
  if (stored) keys.add(basenameOf(stored).toLowerCase());
  if (asset.url) keys.add(basenameOf(asset.url).toLowerCase());
  return [...keys];
}

/** The URL to embed for this asset (see MediaShowHit.url). */
export function mediaShowUrlForAsset(asset: StudioAsset): string {
  return storedUrlOf(asset) ?? asset.url;
}

export type ListAssetsFn = (opts: {
  clerkId: string;
  projectId?: string;
  kind?: "image";
  scope?: "project" | "user" | "all";
  limit?: number;
}) => Promise<{ assets: StudioAsset[]; error: string | null }>;

/**
 * Resolve a "show me <file>" message to the one library image it
 * names, or null. Never throws — a lookup failure is a miss, and the
 * turn proceeds unmodified.
 */
export async function resolveMediaShowRequest(opts: {
  clerkId: string;
  projectId?: string | null;
  message: string;
  listAssets?: ListAssetsFn;
}): Promise<MediaShowHit | null> {
  const named = extractNamedImageFiles(opts.message);
  if (named.length === 0) return null;
  if (!hasMediaShowIntent(opts.message)) return null;
  if (!opts.clerkId) return null;

  const listAssets = opts.listAssets ?? listStudioAssets;
  let assets: StudioAsset[];
  try {
    const result = await listAssets({
      clerkId: opts.clerkId,
      projectId: opts.projectId ?? undefined,
      kind: "image",
      // Project scope is the Asset Lake's strict surface: the
      // project's own assets plus the caller's account media (which
      // carries no project binding by design). Without a project,
      // "all" is still scoped to the caller alone.
      scope: opts.projectId ? "project" : "all",
      limit: 200,
    });
    if (result.error) return null;
    assets = result.assets;
  } catch {
    return null;
  }

  // Candidates are ordered longest-first (see extractNamedImageFiles):
  // the first candidate that matches anything decides the outcome —
  // exactly one distinct asset resolves; several fail closed.
  let asset: StudioAsset | null = null;
  for (const candidate of named) {
    const key = candidate.toLowerCase();
    const matchedById = new Map<string, StudioAsset>();
    for (const candidateAsset of assets) {
      if (candidateAsset.kind !== "image") continue;
      if (matchKeysOf(candidateAsset).some((k) => k === key)) {
        matchedById.set(candidateAsset.id, candidateAsset);
      }
    }
    if (matchedById.size === 0) continue;
    if (matchedById.size !== 1) return null;
    asset = [...matchedById.values()][0] ?? null;
    break;
  }
  if (!asset) return null;
  const url = mediaShowUrlForAsset(asset);
  if (!url) return null;
  return { assetId: asset.id, name: asset.name || basenameOf(url), url };
}

/** The markdown block that renders the image inline in the transcript. */
export function mediaShowMarkdown(hit: MediaShowHit): string {
  return `![${hit.name}](${hit.url})`;
}

/**
 * Append the image to a settled final text (the appendChatImages
 * pattern: the platform appends the render markdown itself, at the
 * tail, where no model turn can mangle or drop it). The extended
 * text is what gets persisted as the message record, so the image
 * survives refresh. No-op when the URL is already in the text.
 */
export function appendMediaShowToFinalText(
  finalText: string,
  hit: MediaShowHit,
): string {
  if (finalText.includes(hit.url)) return finalText;
  return `${finalText}\n\n${mediaShowMarkdown(hit)}`;
}

/**
 * Prompt context for a resolved hit, appended to the shared prompt so
 * both lanes answer coherently: without it the text lane — which
 * cannot see the append happening — truthfully-but-wrongly replies
 * that it has no way to display the file.
 */
export function mediaShowPromptHint(hit: MediaShowHit): string {
  return (
    `MEDIA DISPLAY (server-verified): the user asked to see "${hit.name}", ` +
    `which exists in this project's Media library. The image itself is ` +
    `attached to the end of your reply by the platform and will render ` +
    `inline in this conversation — you do not need a tool to display it. ` +
    `Confirm briefly that you are showing it; do NOT say you cannot ` +
    `display media files or that no viewer is available.`
  );
}
