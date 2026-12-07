/**
 * Asset Lake — read-time display URL resolution.
 *
 * Two stored URL shapes can never render in the Studio UI as-is
 * (TRIO-DEFECT-DIAGNOSIS-2026-12-03, Defect B):
 *
 * 1. Agent-built images are registered in project_assets with the
 *    SITE-relative path the built pages reference ("/assets/images/x.png"
 *    for framework builds, "assets/images/x.png" for static ones). The
 *    bytes live in the project workspace, not in the Studio app's own
 *    public/ — so the browser resolves the path against the Studio
 *    origin and 404s, and the Next.js image optimizer cannot fetch it
 *    either. The workspace raw-file route
 *    (GET /api/studio-projects/[projectId]/files/raw?path=...) already
 *    streams those bytes with auth and traversal protection; it was
 *    simply never wired into the asset read path. Resolution therefore
 *    happens HERE, at read time: the stored site path stays in the row
 *    (site HTML keeps referencing it), and the Studio-facing url is
 *    rewritten to the raw-file route. Existing rows are fixed without
 *    a data migration.
 *
 * 2. Generated / visual-build images are stored as presumed-public
 *    `https://<bucket>.<account>.r2.dev/<key>` URLs (see
 *    src/lib/r2.ts getPublicAssetUrl). r2.dev public access is disabled
 *    by default per bucket, so those URLs are dead unless a public
 *    custom domain is configured via R2_PUBLIC_URL. When R2_PUBLIC_URL
 *    IS set in the environment, read time can rescue rows minted while
 *    it was unset: the object key (the URL path) is identical under
 *    either base, so the base is swapped to the configured public one.
 *    When R2_PUBLIC_URL is not set there is nothing truthful to swap
 *    to — the URL is returned unchanged (and the environment still
 *    needs the variable; see RAILWAY.md).
 *
 * Pure and dependency-free on purpose: adapters call these helpers
 * without pulling the R2 SDK (and its module-level client) into the
 * asset read path.
 */

/** Configured public base for R2 assets (no trailing slash), or null. */
export function r2PublicBase(): string | null {
  const base = process.env.R2_PUBLIC_URL?.trim();
  return base ? base.replace(/\/+$/, "") : null;
}

function isAbsoluteHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/**
 * Swap a dead-by-default `*.r2.dev` base for the configured public
 * base (R2_PUBLIC_URL). No-op when the variable is unset, the URL is
 * not http(s), or the host is not an r2.dev host.
 */
export function rescueR2DevUrl(url: string): string {
  const base = r2PublicBase();
  if (!base) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return url;
  if (!parsed.hostname.endsWith(".r2.dev")) return url;
  return `${base}${parsed.pathname}${parsed.search}`;
}

/**
 * Map a stored site-relative path to the workspace path the raw-file
 * route expects:
 *   "/assets/images/x.png"  → "public/assets/images/x.png" (framework
 *                             shape: registration stripped "public/")
 *   "assets/images/x.png"   → "assets/images/x.png" (static shape:
 *                             already workspace-relative)
 * Returns null for anything that is not a workspace-relative path
 * (absolute URLs, data:/blob:, empty, or traversal-shaped input).
 */
export function workspacePathForStoredUrl(storedUrl: string): string | null {
  const trimmed = storedUrl.trim();
  if (!trimmed) return null;
  if (isAbsoluteHttpUrl(trimmed)) return null;
  if (trimmed.startsWith("data:") || trimmed.startsWith("blob:")) return null;
  const normalized = trimmed.replace(/^\.\//, "").replace(/\\/g, "/");
  if (normalized.split("/").some((segment) => segment === "..")) return null;
  if (normalized.startsWith("/")) {
    return `public${normalized}`;
  }
  return normalized;
}

/**
 * The Studio-servable URL for a workspace-stored asset, via the
 * authenticated raw-file route. Null when the stored URL is not a
 * workspace-relative path.
 */
export function workspaceRawFileUrl(
  projectId: string,
  storedUrl: string,
): string | null {
  const workspacePath = workspacePathForStoredUrl(storedUrl);
  if (!workspacePath) return null;
  return (
    `/api/studio-projects/${encodeURIComponent(projectId)}/files/raw` +
    `?path=${encodeURIComponent(workspacePath)}`
  );
}

/**
 * Resolve a project_assets storedUrl into the URL the Studio UI can
 * actually load:
 *   - http(s) URLs pass through (with the r2.dev rescue applied);
 *   - site-relative workspace paths are rewritten to the raw-file
 *     route for the owning project;
 *   - anything else is returned unchanged (never fabricated).
 */
/**
 * Resolve an image src embedded in Studio CHAT message content.
 *
 * Assistant messages reference build assets by the URL the build
 * stored — the site-relative workspace path ("/assets/images/x.png"
 * or "assets/images/x.png") or a presumed-public r2.dev URL. The
 * Media grid never shows those raw values: its adapters resolve them
 * at read time via resolveProjectAssetDisplayUrl. Chat rendered the
 * raw stored value verbatim, so the same image that renders in Media
 * failed to decode in the transcript (staging 2026-12-05). Route chat
 * images through the same resolution: workspace paths become the
 * authenticated raw-file URL for the active project, r2.dev bases get
 * the configured-base rescue, and everything else (durable public
 * URLs, data:/blob:) passes through unchanged. Without an active
 * project there is no truthful rewrite for a relative path, so it is
 * returned unchanged.
 */
export function resolveChatImageSrc(
  projectId: string | null,
  src: string,
): string {
  if (!src) return src;
  if (isAbsoluteHttpUrl(src)) return rescueR2DevUrl(src);
  if (src.startsWith("data:") || src.startsWith("blob:")) return src;
  // An already-resolved app route (e.g. the authenticated raw-file
  // route an adapter or a prior resolution produced) is servable
  // as-is. Feeding it back through the workspace-path mapping would
  // wrap it as "public/api/…" and break the render.
  if (src.startsWith("/api/")) return src;
  if (!projectId) return src;
  return workspaceRawFileUrl(projectId, src) ?? src;
}

export function resolveProjectAssetDisplayUrl(
  projectId: string,
  storedUrl: string,
): string {
  if (isAbsoluteHttpUrl(storedUrl)) return rescueR2DevUrl(storedUrl);
  return workspaceRawFileUrl(projectId, storedUrl) ?? storedUrl;
}
