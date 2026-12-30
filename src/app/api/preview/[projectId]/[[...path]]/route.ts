import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { getProject } from "@/lib/projects/project-repository";
import { createTerminalToken } from "@/lib/terminal-auth";
import { requireTerminalBaseUrl } from "@/lib/terminal-config";
import { ensureWorkspaceAlive } from "@/lib/studio/workspace-recovery";
import { restoreWorkspaceFromLatestDeployment } from "@/lib/studio/workspace-rehydration";

// Marker comment stamped into the seeded welcome index.html every new
// static project starts with (studio-starter-template). Kept in sync
// with the preview-status route and the workspace-state route.
const WELCOME_SCREEN_MARKER = "LITT-WELCOME-SCREEN";
import { prepareStaticPreviewDocument } from "@/lib/projects/static-preview-document";
import { collectPreviewAssetManifest } from "@/lib/projects/preview-asset-manifest";
import { createPreviewToken, verifyPreviewToken } from "@/lib/projects/preview-token";
import { PREVIEW_CONTENT_SECURITY_POLICY } from "@/lib/projects/preview-csp";
import {
  hasGitHubFileFallback,
  readGitHubProjectFile,
  readGitHubProjectText,
} from "@/lib/projects/github-file-fallback";
import {
  isWwwStaticWorkspaceId,
  readWwwStaticFileForPreview,
  readWwwStaticText,
} from "@/lib/studio/www-static-workspace";
import {
  PREVIEW_SERVICE_SLEEPING_CODE,
  PREVIEW_SERVICE_SLEEPING_MESSAGE,
  isSleptServiceResponse,
  isSleptServiceText,
} from "@/lib/studio/slept-service-error";

/**
 * Static preview: serves HTML/CSS/JS/image files from a project's workspace
 * WITHOUT any terminal execution, dev server, or subprocess.
 *
 * Security model:
 * - Clerk auth required; project ownership enforced via getProject().
 * - Asset subrequests from the opaque-origin iframe cannot carry the
 *   session cookie, so the authenticated HTML response mints a short-lived
 *   capability token bound to (user, project, workspace) and embeds it in
 *   the asset URL path (`/t/<token>/...`). A request without a session is
 *   authorized only by such a token, and ownership + workspace binding are
 *   still enforced server-side on every request. Session-authenticated
 *   requests behave exactly as before; the token reading applies only when
 *   no session exists.
 * - MANIFEST SCOPE (security correction after Codex's FAIL on 9da01ed0):
 *   the token also carries a signed asset manifest — the entry document,
 *   its scripts, their import closure, and linked HTML documents, computed
 *   server-side at mint time (preview-asset-manifest.ts). A token-mode
 *   request for ANY path outside the manifest is refused (403) before any
 *   workspace read happens, so the bearer — visible to the untrusted
 *   preview document by construction — can never read arbitrary workspace
 *   files (logs, notes, unreferenced sources). A token without a manifest
 *   authorizes nothing.
 * - Path traversal rejected (no `..`, no absolute paths, no empty segments
 *   except the implicit directory → index.html mapping).
 * - Content-Security-Policy `sandbox` puts user content in an opaque origin:
 *   no access to LiTT cookies, localStorage, or the parent page's DOM.
 * - `X-Content-Type-Options: nosniff` prevents MIME confusion attacks.
 * - Files are fetched from the terminal server's /ws-files/read, which
 *   applies its own workspace-path resolution and ownership checks.
 *
 * Gate 1: this route spawns zero subprocesses. It performs pure HTTP
 * fetch + response streaming. Host execution remains disabled.
 */

const MIME_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  svg: "image/svg+xml",
  webp: "image/webp",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  txt: "text/plain; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  webmanifest: "application/manifest+json",
};

const PREVIEW_SECURITY_HEADERS: Record<string, string> = {
  // Opaque origin: user content cannot read LiTT cookies, localStorage,
  // sessionStorage, or reach the parent frame. allow-scripts permits the
  // site's own JS to run (needed for interactive previews) without granting
  // same-origin privileges. unsafe-inline allows Canvas-generated inline
  // styles/scripts; the sandbox still blocks same-origin access.
  //
  // NOTE: resource loads are intentionally unrestricted (parity with the
  // deployed /sites CSP) — generated sites are built on third-party CDNs
  // (Tailwind browser build, Google Fonts, stock images) that an origin
  // allowlist can never enumerate. The opaque-origin sandbox and the
  // manifest-scoped preview token are the real security boundary.
  // Single source of truth: src/lib/projects/preview-csp.ts (shared with
  // next.config.ts; the config header wins over this one in production).
  "Content-Security-Policy": PREVIEW_CONTENT_SECURITY_POLICY,
  "X-Content-Type-Options": "nosniff",
  // No referrer leakage to third parties embedded in user content.
  "Referrer-Policy": "no-referrer",
  // Never cache preview content aggressively; the user edits frequently.
  // no-transform is load-bearing, not a caching nuance: it forbids
  // intermediary rewriting of the response body. litlabs.net is proxied
  // through Cloudflare, which otherwise injects its RUM / Web Analytics
  // beacon script into HTML responses at the edge. That beacon cannot
  // run inside the preview's sandboxed opaque origin ("null"): its POST
  // to /cdn-cgi/rum is CORS-blocked and its frame access throws an
  // uncaught SecurityError — on EVERY preview load, flooding the Studio
  // console (observed live 2026-11-20). With no-transform the edge must
  // serve the document exactly as authored and injects nothing. Same
  // pattern as the streaming routes, which already send
  // "no-cache, no-transform".
  "Cache-Control": "no-cache, no-transform",
};

function mimeFor(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

/** Returns an error string when the path is unsafe, null when OK. */
function validatePreviewPath(segments: string[]): string | null {
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      return `Invalid path segment: "${seg}"`;
    }
    if (seg.includes("/") || seg.includes("\\")) {
      return `Invalid path segment: "${seg}"`;
    }
  }
  return null;
}

/**
 * Walk fix (2026-12-18): the /projects card renders this route's
 * index.html in an <iframe> as the card's preview art. When the
 * workspace isn't set up, the route answered with a JSON body
 * ({"error":"Workspace not provisioned"}) and the iframe painted
 * that raw JSON on the card — the QA scan's "Workspace not
 * provisioned on cards" sighting that desktop text searches could
 * never find, because the wording lived in the iframe body, not the
 * card's own text. A human loading the ENTRY document now gets a
 * plain-words HTML page for the not-ready / not-found / signed-out
 * states; every other request keeps its JSON error.
 *
 * The negotiation is deliberately narrow, because two security
 * contracts sit on the same branches (CI, PR #1323):
 * - Programmatic callers keep the JSON contract. A request that
 *   declares itself JSON (Content-Type: application/json, or an
 *   Accept asking for application/json without text/html) is an
 *   API caller, never a person in a browser — browsers send no
 *   Content-Type on a GET navigation and always offer text/html.
 *   tests/preview-tokenless-bypass.test.ts encodes this: its
 *   session-less entry request is built as a JSON API request and
 *   must receive { error: "Unauthorized" } as JSON.
 * - Only the ENTRY document earns the plain-words page. An
 *   unauthorized in-preview navigation to some other .html file
 *   keeps the historic JSON rejection, which the browser renders
 *   as the document text ("Unauthorized") —
 *   tests/preview-static-token-browser.test.ts encodes that.
 * The rejection itself never changes: same status, no content
 * served. Only the error body's format is negotiated.
 */
function isEntryDocumentPath(segments: string[]): boolean {
  const isIndex = (s: string | undefined) => /^index\.html?$/i.test(s ?? "");
  if (segments.length === 0) return true;
  if (segments.length === 1) return isIndex(segments[0]);
  // Token prefix with no file part → the entry document (index.html).
  if (segments.length === 2 && segments[0] === "t") return true;
  if (segments.length === 3 && segments[0] === "t") return isIndex(segments[2]);
  return false;
}

function isJsonDeclaringRequest(req: NextRequest): boolean {
  const contentType = req.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) return true;
  const accept = req.headers.get("accept") ?? "";
  return accept.includes("application/json") && !accept.includes("text/html");
}

function wantsPlainWordsDocument(req: NextRequest, segments: string[]): boolean {
  return isEntryDocumentPath(segments) && !isJsonDeclaringRequest(req);
}

function documentMessageResponse(message: string, status: number): NextResponse {
  const body = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Preview</title></head>
<body style="margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#0b0f0c;color:#a7b3a9;font:14px/1.5 system-ui,sans-serif;">
<p style="max-width:32ch;text-align:center;padding:1rem;">${message}</p>
</body>
</html>`;
  return new NextResponse(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}


const PREVIEW_NOT_BUILT_MESSAGE =
  "This project hasn't been built yet. Open it in Studio and ask LiTT to build your site — the preview will appear here.";

/**
 * Index-not-built negotiation (phone test 2026-12-30): the Projects
 * page card iframes this route, and the raw JSON
 * {"error":"File not found","code":"index-not-built"} rendered as
 * the card's preview text. A document request gets plain words;
 * programmatic callers keep the JSON code contract.
 */
function indexNotBuiltResponse(req: NextRequest, segments: string[], detail?: string): NextResponse {
  if (wantsPlainWordsDocument(req, segments)) {
    return documentMessageResponse(PREVIEW_NOT_BUILT_MESSAGE, 404);
  }
  return NextResponse.json(
    { error: "File not found", code: "index-not-built", ...(detail ? { detail } : {}) },
    { status: 404 },
  );
}

const PREVIEW_NOT_READY_MESSAGE =
  "This project's preview isn't ready yet. Open the project in Studio to finish setting it up.";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ projectId: string; path?: string[] }> },
) {
  const { projectId, path: pathSegments } = await params;
  if (!projectId) {
    return NextResponse.json({ error: "projectId is required" }, { status: 400 });
  }

  const segments = pathSegments ?? [];

  // Identity resolution. A session always wins and keeps its exact legacy
  // semantics (the segments are then a plain file path). Only a request
  // WITHOUT a session may present a capability token, in the path prefix
  // `t/<token>`; this is the shape subresource requests from the
  // opaque-origin preview iframe arrive in, because they cannot carry the
  // session cookie.
  let userId: string | null = null;
  let presentedToken: string | null = null;
  let tokenWorkspaceId: string | null = null;
  let tokenAssets: string[] | null = null;
  const { userId: sessionUserId } = await auth(req);
  if (sessionUserId) {
    userId = sessionUserId;
    // A session request may still arrive under a minted `/t/<token>/`
    // prefix — that is the URL shape preview-status hands to the Studio
    // panel and other session clients. The session is authoritative (the
    // owner can already read any workspace path), so a valid in-scope
    // token prefix is stripped for path resolution WITHOUT engaging
    // manifest enforcement; signature, audience, project and workspace
    // scope are still verified, and expiry is ignored because the token
    // here is only URL decoration. An invalid prefix falls through to be
    // treated as a literal path, exactly as before.
    if (segments[0] === "t" && segments[1]) {
      try {
        const claims = verifyPreviewToken(segments[1], { ignoreExpiry: true });
        if (claims.projectId === projectId) {
          segments.splice(0, 2);
        }
      } catch {
        // Not a preview token — leave the literal path untouched.
      }
    }
  } else if (segments[0] === "t" && segments[1]) {
    try {
      const claims = verifyPreviewToken(segments[1]);
      if (claims.projectId !== projectId) {
        return NextResponse.json({ error: "Preview token is not scoped to this project" }, { status: 403 });
      }
      userId = claims.userId;
      presentedToken = segments[1];
      tokenWorkspaceId = claims.workspaceId;
      tokenAssets = claims.assets;
    } catch {
      return NextResponse.json({ error: "Invalid or expired preview token" }, { status: 401 });
    }
  }
  if (!userId) {
    if (wantsPlainWordsDocument(req, segments)) {
      return documentMessageResponse("Sign in to see this preview.", 401);
    }
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Ownership enforced here: getProject returns null unless this user owns it.
  const project = await getProject(projectId, userId);
  if (!project) {
    if (wantsPlainWordsDocument(req, segments)) {
      return documentMessageResponse("This project couldn't be found.", 404);
    }
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }
  const githubFallbackAvailable = hasGitHubFileFallback(project);
  // www-hosted static workspace (Option B): the project's files live
  // in the www file store, served below with no terminal call.
  const wwwStatic = isWwwStaticWorkspaceId(project.workspaceId);
  if (!project.workspaceId && !githubFallbackAvailable) {
    if (wantsPlainWordsDocument(req, segments)) {
      return documentMessageResponse(PREVIEW_NOT_READY_MESSAGE, 409);
    }
    return NextResponse.json({ error: "Workspace not provisioned" }, { status: 409 });
  }
  if (
    tokenWorkspaceId !== null &&
    tokenWorkspaceId !== project.workspaceId &&
    !(tokenWorkspaceId === "github-fallback" && githubFallbackAvailable)
  ) {
    return NextResponse.json({ error: "Preview token is not scoped to this workspace" }, { status: 403 });
  }

  const fileSegments = presentedToken ? segments.slice(2) : segments;
  const pathError = validatePreviewPath(fileSegments);
  if (pathError) {
    return NextResponse.json({ error: pathError }, { status: 400 });
  }

  // Directory or empty path → index.html (static-site convention).
  const filePath = fileSegments.length === 0 ? "index.html" : fileSegments.join("/");

  // Manifest enforcement (token mode only): the capability authorizes
  // exactly the signed asset set computed when it was minted — nothing
  // else in the workspace. Refused BEFORE any workspace read, so a leaked
  // or script-visible bearer cannot probe file existence either.
  if (tokenAssets !== null && !tokenAssets.includes(filePath)) {
    return NextResponse.json(
      { error: "Preview token is not scoped to this asset" },
      {
        status: 403,
        // Same CORS/cache posture as token-mode success responses, so the
        // preview document observes a deterministic refusal rather than a
        // network error.
        headers: {
          "Access-Control-Allow-Origin": "null",
          "Vary": "Origin",
          "Cache-Control": "no-store",
        },
      },
    );
  }

  let terminalBase: string | null = null;
  try {
    terminalBase = requireTerminalBaseUrl();
  } catch {
    if (!githubFallbackAvailable && !wwwStatic) {
      return NextResponse.json(
        { error: PREVIEW_SERVICE_SLEEPING_MESSAGE, code: PREVIEW_SERVICE_SLEEPING_CODE },
        { status: 503 },
      );
    }
  }

  const token = project.workspaceId
    ? createTerminalToken(userId, {
        workspaceId: project.workspaceId,
        projectId,
      }).token
    : "";

  // Binary files (images, fonts) need base64 encoding to avoid corruption.
  // Text files use utf-8.
  const isBinary = !mimeFor(filePath).includes("charset=utf-8") && 
                   !mimeFor(filePath).startsWith("text/") &&
                   mimeFor(filePath) !== "application/json; charset=utf-8" &&
                   mimeFor(filePath) !== "image/svg+xml";

  // The workspace the reads below actually target. Recovery can swap
  // this if the terminal lost the project's original workspace.
  let activeWorkspaceId = project.workspaceId ?? "github-fallback";
  let activeToken = token;

  const wwwStoreResponse = async (): Promise<Response | null> => {
    if (!wwwStatic) return null;
    const file = await readWwwStaticFileForPreview(
      projectId,
      filePath,
      isBinary ? "base64" : "utf-8",
    );
    if (!file) return null;
    return new Response(JSON.stringify({ content: file.content }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const githubFallbackResponse = async (): Promise<Response | null> => {
    const file = await Promise.resolve(
      readGitHubProjectFile(
        project,
        userId,
        filePath,
        isBinary ? "base64" : "utf-8",
      ),
    ).catch(() => null);
    if (!file) return null;
    return new Response(JSON.stringify({ content: file.content }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const readFromWorkspace = (workspaceId: string, bearer: string): Promise<Response> =>
    fetch(`${terminalBase}/ws-files/read`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${bearer}`,
        "X-Workspace-Id": workspaceId,
      },
      body: JSON.stringify({ path: filePath, encoding: isBinary ? "base64" : "utf-8" }),
      signal: AbortSignal.timeout(15000),
    });

  let resp: Response;
  if (wwwStatic) {
    // The store is the project's file home: a miss there is a genuine
    // missing file, not a sleeping service — answer a plain 404.
    const stored = await wwwStoreResponse();
    if (!stored) {
      if (filePath === "index.html") return indexNotBuiltResponse(req, segments);
      return NextResponse.json({ error: "File not found" }, { status: 404 });
    }
    resp = stored;
  } else if (!terminalBase || !project.workspaceId) {
    const fallback = await githubFallbackResponse();
    if (!fallback) {
      return NextResponse.json(
        { error: PREVIEW_SERVICE_SLEEPING_MESSAGE, code: PREVIEW_SERVICE_SLEEPING_CODE },
        { status: 503 },
      );
    }
    resp = fallback;
  } else {
    try {
      resp = await readFromWorkspace(activeWorkspaceId, activeToken);
    } catch {
      const fallback = await githubFallbackResponse();
      if (fallback) {
        resp = fallback;
      } else {
        return NextResponse.json(
          { error: PREVIEW_SERVICE_SLEEPING_MESSAGE, code: PREVIEW_SERVICE_SLEEPING_CODE },
          { status: 503 },
        );
      }
    }
  }

  // Railway's slept-service edge 404 is availability, not a missing
  // file/workspace. Serve the bound repository's actual file when it
  // exists (session and manifest-scoped token requests alike); otherwise
  // answer plainly with Retry-able sleeping state, never raw edge JSON.
  if (!resp.ok && resp.status === 404) {
    const sleptText = await resp.clone().text().catch(() => "");
    if (isSleptServiceResponse(resp.status, sleptText)) {
      const fallback = await githubFallbackResponse();
      if (fallback) {
        resp = fallback;
      } else {
        return NextResponse.json(
          { error: PREVIEW_SERVICE_SLEEPING_MESSAGE, code: PREVIEW_SERVICE_SLEEPING_CODE },
          { status: 503 },
        );
      }
    }
  }

  // Recovery parity with the files routes: when the terminal reports
  // the WHOLE workspace missing (not just this file), a session request
  // re-prepares the workspace — restoring the deployed snapshot for
  // static projects — and retries the read once, instead of passing a
  // straight 404 to the preview. Token-mode requests skip recovery:
  // their capability was minted against the original workspace, and the
  // panel's session probe is the surface that heals the workspace.
  if (!resp.ok && resp.status === 404 && presentedToken === null) {
    const detail = await resp.text().catch(() => "");
    const safeDetail =
      isSleptServiceText(detail) || detail.trim().startsWith("{")
        ? ""
        : detail.slice(0, 200);
    let workspaceMissing = false;
    try {
      workspaceMissing =
        (JSON.parse(detail) as { error?: unknown } | null)?.error === "Workspace not found";
    } catch {
      workspaceMissing = false;
    }
    if (!workspaceMissing) {
      // Index-missing heal (2026-12-13 dog proof): the workspace is
      // alive but index.html is absent (compose landed in a workspace
      // that was later re-seeded, or the entry file was lost) and the
      // preview 404'd forever despite a published deployment holding
      // the real document. Restore the latest deployment snapshot
      // into the workspace and retry the read once. No deployment =
      // genuinely not built yet; the 404 stands with a plain code.
      if (filePath === "index.html") {
        const outcome = await restoreWorkspaceFromLatestDeployment({
          projectId,
          userId,
          workspaceId: activeWorkspaceId,
        }).catch(() => null);
        if (outcome?.kind === "restored") {
          const reread = await readFromWorkspace(activeWorkspaceId, activeToken).catch(
            () => null,
          );
          if (reread?.ok) {
            resp = reread;
          } else {
            return indexNotBuiltResponse(req, segments, safeDetail || undefined);
          }
        } else {
          return indexNotBuiltResponse(req, segments, safeDetail || undefined);
        }
      } else {
        return NextResponse.json(
          { error: "File not found", ...(safeDetail ? { detail: safeDetail } : {}) },
          { status: 404 },
        );
      }
    } else {
    let recoveredResp: Response | null = null;
    try {
      if (!project.workspaceId) {
        return NextResponse.json(
          { error: PREVIEW_SERVICE_SLEEPING_MESSAGE, code: PREVIEW_SERVICE_SLEEPING_CODE },
          { status: 503 },
        );
      }
      const recovered = await ensureWorkspaceAlive(projectId, userId, project.workspaceId);
      if (recovered.reprepared) {
        const freshProject = await getProject(projectId, userId);
        if (freshProject?.workspaceId) {
          activeWorkspaceId = freshProject.workspaceId;
          activeToken = createTerminalToken(userId, {
            workspaceId: activeWorkspaceId,
            projectId,
          }).token;
          recoveredResp = await readFromWorkspace(activeWorkspaceId, activeToken);
        }
      }
    } catch {
      // Recovery or the retried read failed at the transport level:
      // the original 404 stands (the workspace is genuinely gone).
      recoveredResp = null;
    }
    if (recoveredResp) {
      resp = recoveredResp;
    } else {
      return NextResponse.json(
        { error: "File not found", ...(safeDetail ? { detail: safeDetail } : {}) },
        { status: 404 },
      );
    }
    }
  }

  if (!resp.ok) {
    const detail = await resp.text().catch(() => "");
    if (isSleptServiceResponse(resp.status, detail)) {
      const fallback = await githubFallbackResponse();
      if (fallback) {
        resp = fallback;
      } else {
        return NextResponse.json(
          { error: PREVIEW_SERVICE_SLEEPING_MESSAGE, code: PREVIEW_SERVICE_SLEEPING_CODE },
          { status: 503 },
        );
      }
    } else {
      const status = resp.status === 404 ? 404 : 502;
      const safeDetail =
        isSleptServiceText(detail) || detail.trim().startsWith("{")
          ? ""
          : detail.slice(0, 200);
      return NextResponse.json(
        {
          error: status === 404 ? "File not found" : "Preview service error",
          ...(safeDetail ? { detail: safeDetail } : {}),
        },
        { status },
      );
    }
  }

  const data = (await resp.json().catch(() => null)) as { content?: string } | null;
  if (!data || typeof data.content !== "string") {
    return NextResponse.json({ error: "Invalid preview response" }, { status: 502 });
  }

  // Decode base64 for binary files, serve text directly for text files.
  let body = isBinary
    ? new Uint8Array(Buffer.from(data.content, "base64"))
    : data.content;

  // Shared owner-authorized text reader (stylesheets at transform time,
  // manifest closure at mint time). Session/token identity was resolved
  // above; the terminal token below carries the same binding server-side.
  const readWorkspaceText = async (path: string): Promise<string | null> => {
    if (wwwStatic) {
      return readWwwStaticText(projectId, path);
    }
    if (!terminalBase || !project.workspaceId) {
      return Promise.resolve(readGitHubProjectText(project, userId, path)).catch(() => null);
    }
    try {
      const asset = await fetch(`${terminalBase}/ws-files/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${activeToken}`, "X-Workspace-Id": activeWorkspaceId },
        body: JSON.stringify({ path, encoding: "utf-8" }),
        signal: AbortSignal.timeout(15000),
      });
      if (!asset.ok) {
        const text = await asset.text().catch(() => "");
        if (isSleptServiceResponse(asset.status, text)) {
          return Promise.resolve(readGitHubProjectText(project, userId, path)).catch(() => null);
        }
        return null;
      }
      const payload = await asset.json() as { content?: unknown };
      return typeof payload.content === "string" ? payload.content : null;
    } catch {
      return Promise.resolve(readGitHubProjectText(project, userId, path)).catch(() => null);
    }
  };

  // Set when the served document is the seeded welcome screen of a
  // project whose deployed content could NOT be restored: the scaffold
  // is served as before, but the response says so machine-readably
  // instead of passing the starter off as the project's real site.
  let contentLossHeaders: Record<string, string> = {};

  let mintedTokenHtml = false;
  if (typeof body === "string" && mimeFor(filePath).startsWith("text/html")) {
    // A session request for the entry document that still carries the
    // welcome marker means the workspace was re-seeded over a project
    // that may have real deployed content: restore the latest
    // deployment snapshot over the scaffold and serve the real
    // document. Token-mode requests skip this (their document was
    // already authorized against a healed workspace — the panel's
    // session probe and the preview-status poll are the heal points).
    if (
      presentedToken === null &&
      project.workspaceId &&
      !wwwStatic &&
      filePath === "index.html" &&
      body.includes(WELCOME_SCREEN_MARKER)
    ) {
      const outcome = await restoreWorkspaceFromLatestDeployment({
        projectId,
        userId,
        workspaceId: activeWorkspaceId,
      });
      if (outcome.kind === "restored") {
        const reread = await readFromWorkspace(activeWorkspaceId, activeToken).catch(
          () => null,
        );
        if (reread && reread.ok) {
          const payload = (await reread.json().catch(() => null)) as {
            content?: unknown;
          } | null;
          if (
            typeof payload?.content === "string" &&
            !payload.content.includes(WELCOME_SCREEN_MARKER)
          ) {
            body = payload.content;
          }
        }
      } else if (outcome.kind === "content-loss") {
        contentLossHeaders = {
          "x-litt-workspace-content-loss": "true",
          ...(outcome.survivingDeploymentId
            ? { "x-litt-surviving-deployment-id": outcome.survivingDeploymentId }
            : {}),
        };
      }
    }
    // Scripts stay external (native execution semantics) and load through a
    // token-authorized URL prefix; stylesheets are embedded by the transform.
    // A document that itself arrived under a token re-uses that token (its
    // signed manifest already covers this document and its closure — the
    // crawl follows linked documents at mint time). A session-authenticated
    // document gets a freshly minted token whose manifest is computed from
    // the ORIGINAL document, before any URL rewriting.
    let previewToken: string;
    if (presentedToken) {
      previewToken = presentedToken;
    } else {
      const manifest = await collectPreviewAssetManifest(filePath, body, readWorkspaceText);
      console.info("[preview-manifest]", {
        assetsIncluded: manifest.assets.length,
        documentsVisited: manifest.documentsVisited,
        scriptsScanned: manifest.scriptsScanned,
        durationMs: manifest.durationMs,
        complete: manifest.complete,
        truncated: manifest.truncated,
        truncationReasons: manifest.truncationReasons,
        readFailures: manifest.readFailures,
        parseFailures: manifest.parseFailures,
        timedOut: manifest.timedOut,
      });
      if (!manifest.complete) {
        return NextResponse.json(
          { error: "Preview asset manifest could not be verified" },
          { status: 503, headers: { "Cache-Control": "no-store" } },
        );
      }
      previewToken = createPreviewToken(userId, {
        projectId,
        workspaceId: activeWorkspaceId,
        assets: manifest.assets,
      }).token;
      mintedTokenHtml = true;
    }
    const assetBase = `/api/preview/${encodeURIComponent(projectId)}/t/${previewToken}/`;
    body = (await prepareStaticPreviewDocument(body, filePath, {
      assetBase,
      readStylesheet: readWorkspaceText,
    })).html;
  }

  return new NextResponse(body, {
    status: 200,
    headers: {
      "Content-Type": mimeFor(filePath),
      ...PREVIEW_SECURITY_HEADERS,
      ...contentLossHeaders,
      // Module scripts are fetched in CORS mode; from the opaque-origin
      // iframe the Origin is the serialized string "null". Token-mode
      // responses therefore allow exactly that origin — NOT "*": a normal
      // cross-origin page (which sends its real Origin) gets no readable
      // response even if it somehow obtains a token URL, and no credential
      // headers are ever echoed (Access-Control-Allow-Credentials stays
      // unset, so session-authenticated responses are never readable
      // cross-origin either). Authorization remains the token's signed
      // manifest, never the origin; this only narrows who may READ a
      // token-authorized asset response. Token-bearing responses are
      // no-store so neither the token-embedding document nor the assets
      // it authorizes persist in any cache. no-transform rides along so
      // token-served documents get the same edge-injection refusal as
      // PREVIEW_SECURITY_HEADERS (see the beacon note there).
      ...(presentedToken
        ? {
            "Access-Control-Allow-Origin": "null",
            "Vary": "Origin",
            "Cache-Control": "no-store, no-transform",
          }
        : mintedTokenHtml
          ? { "Cache-Control": "no-store, no-transform" }
          : {}),
    },
  });
}
