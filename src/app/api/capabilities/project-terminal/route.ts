import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@/lib/auth";
import type { TerminalCapability } from "@/lib/capabilities/types";
import { isSandboxExecutionEnabled } from "@/lib/capabilities/terminal-execution";
import { getTerminalServerUrl } from "@/lib/terminal-url";

export const runtime = "nodejs";

function getTerminalHttpUrl(): string {
  return getTerminalServerUrl();
}

async function handler(req: NextRequest) {
  const { userId } = await auth(req).catch(() => ({ userId: null }));

  const endpoint = getTerminalHttpUrl();

  const baseCapability: TerminalCapability = {
    id: "project-terminal",
    status: "unavailable",
    terminalStatus: "disconnected",
    sessionId: null,
    projectId: null,
    workspaceId: null,
    lastVerifiedAt: new Date().toISOString(),
    error: null,
    // Explicit on every response: the Studio derives "idle" (server up, no
    // PTY attached) vs "unavailable" (server down) from this field. It was
    // previously never set, so a healthy server always read as unavailable.
    serverReachable: false,
    // Fail-closed execution verdict, explicit on every response. The
    // server can be reachable while execution is disabled by isolation
    // policy; reachability alone must never read as idle/ready, and a
    // flaky probe must never flap the label between the two.
    executionEnabled: false,
  };

  // There is no implicit production fallback: `endpoint` is "" when nothing is
  // configured in production, and the development-only localhost default
  // otherwise. Only an explicit env var counts as "configured"; report
  // not_configured truthfully instead of probing a default URL and
  // misreporting a config gap as a network error.
  const explicitlyConfigured = !!(
    process.env.TERMINAL_PUBLIC_URL ||
    process.env.NEXT_PUBLIC_TERMINAL_WS_URL ||
    process.env.NEXT_PUBLIC_TERMINAL_HTTP_URL
  );

  if (!endpoint || !explicitlyConfigured) {
    return NextResponse.json({
      ...baseCapability,
      status: "not_configured",
      error: "Terminal server URL not configured. Set NEXT_PUBLIC_TERMINAL_WS_URL.",
    });
  }

  if (!userId) {
    return NextResponse.json({
      ...baseCapability,
      error: "Not authenticated.",
    });
  }

  try {
    const response = await fetch(`${endpoint}/health`, {
      cache: "no-store",
      signal: AbortSignal.timeout(6000),
    });

    if (!response.ok) {
      return NextResponse.json({
        ...baseCapability,
        status: "error",
        terminalStatus: "error",
        error: `Terminal server returned ${response.status}`,
      });
    }

    const health = await response.json();

    if (health.status !== "ok" && !health.ok) {
      return NextResponse.json({
        ...baseCapability,
        status: "error",
        terminalStatus: "error",
        error: "Terminal server health check failed.",
      });
    }

    // The server can be alive (status:"ok") while HOST terminal execution
    // is disabled by fail-closed isolation policy — production runs this
    // way permanently: interactive PTY sessions stay off the host. But
    // host-disabled is no longer the whole story: when the health payload
    // also reports sandbox execution enabled-and-fresh (terminal.sandbox),
    // the sandbox-wired surfaces (agent exec, prepare, preview) work, so
    // fall through to the alive-but-no-session response below instead of
    // declaring the terminal unavailable. Only when BOTH dimensions are
    // off do we surface the disabled state — reporting that as a
    // merely-disconnected terminal would hide the real state.
    if (
      health?.terminal?.execution === "disabled" &&
      !isSandboxExecutionEnabled(health)
    ) {
      const reason = typeof health?.terminal?.reason === "string"
        ? health.terminal.reason
        : "Terminal execution is disabled on this server.";
      return NextResponse.json({
        ...baseCapability,
        status: "unavailable",
        terminalStatus: "unavailable",
        serverReachable: true,
        error: reason.slice(0, 300),
      });
    }

    // Server is alive — but we can't verify a specific client session from
    // server-side without session tracking. Return "disconnected" so the UI
    // shows the truthful state: the server exists but no PTY session is
    // established. The client-side TerminalPanel manages the "connecting"
    // state when it actively opens a WebSocket.
    const executionEnabled = health?.terminal?.execution === "enabled" || isSandboxExecutionEnabled(health);
    return NextResponse.json({
      ...baseCapability,
      status: executionEnabled ? "available" : "unavailable",
      // Execution not enabled is a stable unavailable verdict, not a
      // merely-disconnected terminal waiting to attach.
      terminalStatus: executionEnabled ? "disconnected" : "unavailable",
      serverReachable: true,
      executionEnabled,
      error: executionEnabled
        ? null
        : (typeof health?.terminal?.reason === "string"
            ? health.terminal.reason.slice(0, 300)
            : "Terminal execution is disabled on this server."),
      lastVerifiedAt: new Date().toISOString(),
    });
  } catch {
    return NextResponse.json({
      ...baseCapability,
      status: "unavailable",
      terminalStatus: "disconnected",
      error: endpoint
        ? "Terminal server unreachable. Start pnpm terminal:dev, then connect the PTY."
        : "Terminal server not configured.",
    });
  }
}

export const GET = handler;
