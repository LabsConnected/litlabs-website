import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabase";
import { isWorkspaceTool, toolRegistry } from "@/lib/litt-intelligence/tool-registry";
import { requiresApproval } from "@/lib/litt-intelligence/types";
import { createWorkspaceTransport } from "@/lib/litt-intelligence/workspace-transport";

/**
 * POST /api/litt/tools/execute
 *
 * Executes a registered LiTT tool. Checks permissions, approval status,
 * and records the execution in tool_executions.
 *
 * Request body:
 *   {
 *     toolId: string,
 *     inputs: Record<string, unknown>,
 *     runId?: string,
 *     stepId?: string,
 *     projectId?: string,
 *     hasApproval?: boolean
 *   }
 */
export async function POST(request: NextRequest) {
  const { userId } = await auth(request);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: {
    toolId: string;
    inputs?: Record<string, unknown>;
    runId?: string;
    stepId?: string;
    projectId?: string;
    hasApproval?: boolean;
  };

  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (!body.toolId) {
    return NextResponse.json({ error: "Missing toolId" }, { status: 400 });
  }

  // Check if the tool exists and is enabled
  const tool = toolRegistry.get(body.toolId);
  if (!tool) {
    return NextResponse.json({ error: `Tool "${body.toolId}" is not registered` }, { status: 404 });
  }

  if (!tool.enabled) {
    return NextResponse.json({ error: `Tool "${body.toolId}" is disabled` }, { status: 403 });
  }

  // Check if approval is required. A client-supplied hasApproval flag is
  // NEVER honored as proof of approval — approval-gated tools always
  // record a pending execution and return 202 from this endpoint. Real
  // approvals resume through the conversation approvals flow, which binds
  // the decision to an authenticated pause record.
  const needsApproval =
    requiresApproval(tool.permissionLevel) ||
    (tool.approvalPolicy.requireExplicitForMutations && !tool.readOnly);
  if (needsApproval) {
    // Record the approval request
    if (supabaseAdmin) {
      const { data: user } = await supabaseAdmin
        .from("users")
        .select("id")
        .eq("clerk_id", userId)
        .maybeSingle();

      if (user) {
        await supabaseAdmin.from("tool_executions").insert({
          tool_id: body.toolId,
          run_id: body.runId ?? null,
          step_id: body.stepId ?? null,
          user_id: user.id,
          project_id: body.projectId ?? null,
          inputs: body.inputs ?? {},
          status: "pending",
          started_at: new Date().toISOString(),
        });
      }
    }

    return NextResponse.json({
      error: "Approval required",
      toolId: body.toolId,
      permissionLevel: tool.permissionLevel,
      requiresApproval: true,
    }, { status: 202 });
  }

  // Build a workspace transport when a projectId is supplied so
  // workspace-scoped tools execute against the caller's own verified
  // project workspace. Without it those tools fail closed.
  let transport: Awaited<ReturnType<typeof createWorkspaceTransport>> | null = null;
  if (body.projectId) {
    transport = await createWorkspaceTransport(body.projectId, userId).catch(() => null);
  }

  // Workspace-scoped tools execute ONLY through a verified transport
  // (MCP capability audit F1, 2026-12-19). This route used to swallow a
  // failed transport creation and dispatch anyway with no transport, so
  // the caller got the registry's "This tool requires an active project
  // workspace" throw surfaced as a step failure — and a calling loop
  // could repeat that dead end step after step. Refuse ONCE, up front,
  // with the same coded TOOL_EXECUTION_UNAVAILABLE the messages route
  // returns for the same situation, and dispatch nothing. Transport-free
  // tools are unaffected: they never needed a transport, with or without
  // a projectId.
  if (isWorkspaceTool(body.toolId) && !transport) {
    return NextResponse.json(
      {
        error: "Tool execution unavailable for this tool",
        code: "TOOL_EXECUTION_UNAVAILABLE",
        detail: body.projectId
          ? "No verified workspace execution path is available for this project, so the tool was not run."
          : "This tool needs an active project workspace, and no project was supplied, so the tool was not run.",
        toolId: body.toolId,
        projectId: body.projectId ?? null,
      },
      { status: 409 },
    );
  }

  // Execute the tool. The authenticated userId is injected into inputs —
  // client-supplied identity fields are never trusted. hasApproval stays
  // false: approval-gated tools already returned 202 above, and the
  // registry's own approval policy enforces the rest.
  const result = await toolRegistry.execute(
    body.toolId,
    { ...(body.inputs ?? {}), userId },
    {
      hasApproval: false,
      transport: transport ?? undefined,
    },
  );

  // Record the execution
  if (supabaseAdmin) {
    const { data: user } = await supabaseAdmin
      .from("users")
      .select("id")
      .eq("clerk_id", userId)
      .maybeSingle();

    if (user) {
      await supabaseAdmin.from("tool_executions").insert({
        tool_id: body.toolId,
        run_id: body.runId ?? null,
        step_id: body.stepId ?? null,
        user_id: user.id,
        project_id: body.projectId ?? null,
        inputs: body.inputs ?? {},
        outputs: result.ok ? { result: result.result } : { error: result.error },
        status: result.ok ? "completed" : "failed",
        error_message: result.ok ? null : result.error,
        completed_at: new Date().toISOString(),
      });

      // Audit event for external-write and above
      if (needsApproval) {
        await supabaseAdmin.from("audit_events").insert({
          user_id: user.id,
          event_type: "tool_call",
          event_category: "info",
          description: `Tool "${body.toolId}" executed (${tool.permissionLevel})`,
          metadata: { toolId: body.toolId, permissionLevel: tool.permissionLevel, success: result.ok },
          related_id: body.runId,
          related_type: "agent_run",
        });
      }
    }
  }

  if (!result.ok) {
    return NextResponse.json({ error: result.error, toolId: body.toolId }, { status: 500 });
  }

  return NextResponse.json({
    toolId: body.toolId,
    result: result.result,
    status: "completed",
  });
}
