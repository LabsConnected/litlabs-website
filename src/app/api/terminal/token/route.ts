import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { createTerminalToken } from "@/lib/terminal-auth";
import { resolveTerminalBrowserBaseUrl } from "@/lib/terminal-url";
import { verifyProjectWorkspace } from "@/lib/projects/project-repository";
import { getWorkspaceInternal } from "@/lib/terminal-internal-client";
import { isFeatureEnabled } from "@/config/feature-flags";
import { isTerminalOwnerUser } from "@/lib/terminal-owner";
import { isTailnetTerminalHost, isUntrustedLocalRequest } from "@/lib/host-execution-guard";

export const runtime = "nodejs";

/**
 * GET /api/terminal/token
 * GET /api/terminal/token?projectId=xxx
 *
 * Issues a terminal token. If projectId is provided, verifies that the
 * user owns the project, that Supabase says the workspace is ready, AND
 * that the workspace still exists on the terminal server. If the terminal
 * server lost the workspace (restart, ephemeral storage), reports
 * WORKSPACE_NOT_READY so the client can re-provision — without demoting
 * the stored workspace status (see the registry-miss branch below).
 *
 * When the terminal gate refuses (public access flag off, user not a
 * terminal owner), the refusal is a coded 200 — see the gate below.
 */
export async function GET(request: NextRequest) {
  const { userId } = await auth(request);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Public terminal access is off until container isolation is verified.
  // Checked before any workspace lookup or token minting. Terminal owners
  // bypass the flag (the terminal server still enforces isolation itself).
  //
  // The refusal is answered as a coded 200, not an error status: it is a
  // standing policy verdict (the fail-soft shape the workspace-state route
  // uses for expected unavailable states), and the browser logs EVERY
  // error-status response as a console error — so a 403 here put a red
  // "Failed to load resource" row in the console on every Studio load for
  // a state that is neither transient nor a failure. The gate itself is
  // unchanged: no token is minted, and the verdict is latched client-side
  // for the session (terminal-client.ts), so this stays one quiet request.
  // Larry 2026-12-13, CLI on phone + PC: on his own local-first box,
  // an authenticated request arriving via loopback or his allowlisted
  // tailnet host is the owner route — token + project ownership below
  // still gate, and the terminal server enforces its own gate. Public
  // hosted requests keep the flag/owner gate exactly as before.
  const requestHost = (request.headers.get("host") ?? request.nextUrl.hostname).split(":")[0].toLowerCase();
  const trustedLocalRoute =
    !isUntrustedLocalRequest(request.headers) &&
    (["localhost", "127.0.0.1", "::1"].includes(requestHost) || isTailnetTerminalHost(requestHost));
  if (!isFeatureEnabled("terminalRuntime") && !isTerminalOwnerUser(userId) && !trustedLocalRoute) {
    return NextResponse.json(
      {
        code: "TERMINAL_DISABLED",
        error: "The terminal is not available yet.",
        terminalAvailable: false,
      },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  }

  const projectId = request.nextUrl.searchParams.get("projectId");
  // The baseUrl is used by the browser to connect the WebSocket.
  // TERMINAL_SERVER_URL is the internal Railway URL (not browser-reachable).
  // NEXT_PUBLIC_TERMINAL_WS_URL is the public WebSocket URL the browser needs.
  // A loopback literal only reaches the terminal server when browser and
  // server share the device — follow the page origin so tunneled/mobile
  // dev clients dial the same host the app came from (the socket auth
  // token is unchanged either way).
  const configuredBaseUrl = process.env.NEXT_PUBLIC_TERMINAL_WS_URL || process.env.TERMINAL_SERVER_URL || "";
  const baseUrl = resolveTerminalBrowserBaseUrl(configuredBaseUrl, request.nextUrl.hostname);

  try {
    // If projectId is provided, the token MUST be bound to the project's
    // workspace. We do NOT issue a fallback unbound token — that would let
    // the terminal server open a generic directory instead of the actual
    // repository, silently hiding the provisioning failure.
    if (projectId) {
      try {
        const { workspaceId } = await verifyProjectWorkspace(projectId, userId);

        // Supabase says the workspace is ready, but the terminal server is
        // the source of truth for whether the workspace actually exists.
        // Verify before issuing the token — if the terminal server lost the
        // workspace (restart, ephemeral /tmp storage), report not-ready so
        // the client's self-heal flow can re-provision.
        let ws;
        try {
          ws = await getWorkspaceInternal(workspaceId, userId);
        } catch {
          // Terminal server unreachable — fail soft with WORKSPACE_NOT_READY
          // so the client can retry. Don't issue a token we can't validate.
          return NextResponse.json(
            {
              code: "WORKSPACE_NOT_READY",
              error: "Terminal server unreachable. Retrying...",
              detail: "Could not verify workspace on terminal server",
            },
            { status: 409, headers: { "Cache-Control": "no-store" } },
          );
        }
        if (!ws) {
          // Registry miss — report not-ready WITHOUT stamping
          // workspaceStatus "not_prepared". That demotion is what PR #989
          // removed from the provisioning path: a single failed liveness
          // check can be a transient probe failure or a restart-window
          // gap, and a demoted row falls out of reach of the GitHub-mirror
          // heal in workspace-recovery.ts, which only engages for "ready"
          // rows. Leaving the row untouched keeps every recovery path
          // available; the client's prepare flow re-registers the
          // descriptor.
          return NextResponse.json(
            {
              code: "WORKSPACE_NOT_READY",
              error: "The terminal server doesn't have this workspace yet. Re-preparing...",
              detail: "Workspace not found on terminal server",
            },
            { status: 409, headers: { "Cache-Control": "no-store" } },
          );
        }

        const tokenData = createTerminalToken(userId, { workspaceId, projectId });
        return NextResponse.json(
          { ...tokenData, baseUrl },
          { headers: { "Cache-Control": "no-store" } },
        );
      } catch (err) {
        // Workspace is not ready — tell the client to prepare it first.
        // The UI should call POST /api/studio-projects/[projectId]/workspace/prepare,
        // wait until workspaceStatus === "ready", then retry this endpoint.
        return NextResponse.json(
          {
            code: "WORKSPACE_NOT_READY",
            error: "Prepare the project workspace before opening the terminal.",
            detail: err instanceof Error ? err.message : undefined,
          },
          { status: 409, headers: { "Cache-Control": "no-store" } },
        );
      }
    }

    // No projectId — issue a plain token (for non-project terminals)
    const plainToken = createTerminalToken(userId);
    return NextResponse.json(
      { ...plainToken, baseUrl },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return NextResponse.json(
      { error: "Terminal authentication is unavailable" },
      { status: 503 },
    );
  }
}
