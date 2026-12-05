import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { resolveDeployConfig } from "@/lib/litt-intelligence/deploy";
import { railwayAuthHeaders } from "@/lib/railway-client";

/**
 * POST /api/deploy/trigger
 *
 * Triggers a Railway deployment via the Railway GraphQL API.
 * Requires admin auth and the same fail-closed self-deploy target
 * validation as deploy.execute (resolveDeployConfig) — see
 * src/lib/litt-intelligence/deploy.ts for why presence of
 * RAILWAY_API_TOKEN/SERVICE_ID/ENVIRONMENT_ID alone is not sufficient
 * authorization.
 *
 * Railway deployments are normally triggered by git push, but this endpoint
 * allows manual redeployment from the admin dashboard.
 *
 * Replaced the former Vercel deploy trigger (api.vercel.com/v13/deployments).
 */
export async function POST(req: NextRequest) {
  const { userId } = await auth(req);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const admin = await isAdmin();
  if (!admin) {
    return NextResponse.json({ error: "Admin only" }, { status: 403 });
  }

  const resolved = resolveDeployConfig();
  if (!resolved.ok) {
    return NextResponse.json({ error: resolved.error }, { status: 503 });
  }
  const { token, tokenType, projectId: serviceId } = resolved.config;

  try {
    // Railway GraphQL API — trigger a redeployment of the service.
    // This creates a new deployment from the latest connected branch.
    const res = await fetch("https://backboard.railway.app/graphql/v1", {
      method: "POST",
      headers: {
        ...railwayAuthHeaders(token, tokenType),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: `
          mutation DeployService($serviceId: String!) {
            deploymentCreate(input: { serviceId: $serviceId, status: QUEUED }) {
              id
              status
            }
          }
        `,
        variables: { serviceId },
      }),
    });

    const data = await res.json();
    if (!res.ok) {
      const message = data.errors?.[0]?.message || "Railway API error";
      return NextResponse.json({ error: message }, { status: res.status });
    }

    const deployment = data.data?.deploymentCreate;
    return NextResponse.json({
      ok: true,
      id: deployment?.id,
      status: deployment?.status,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Deploy failed";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
