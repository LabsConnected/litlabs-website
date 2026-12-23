import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { withRateLimit } from "@/lib/rate-limiter";
import { isOwnerClerkId } from "@/lib/owner-identity";
import {
  createPairingCode,
  createRelayJob,
  getRelayJobForAccount,
  listDevices,
  revokeDevice,
  supabaseOllamaPairingStore,
} from "@/lib/litt-intelligence/ollama-pairing";
import { defaultPreference, validatePreference } from "@/lib/litt-intelligence/provider-preferences";

// BYOK Stage 3 — account side of Ollama pairing.
//   GET    list paired devices (connection, discovered models, last seen)
//   POST   { deviceName } create a one-time pairing code (shown once)
//          { action: "relay", model, prompt, preference } queue a local job
//   DELETE ?deviceId= revoke a paired device
// Ollama itself is never addressed by URL here or anywhere.

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

async function requireAccount(req: NextRequest) {
  const { userId } = await auth(req);
  if (!userId) return { error: json({ error: "Unauthorized" }, 401) };
  const store = supabaseOllamaPairingStore();
  if (!store) return { error: json({ error: "Ollama pairing is not configured" }, 503) };
  return { userId, store };
}

async function getHandler(req: NextRequest): Promise<NextResponse> {
  const ctx = await requireAccount(req);
  if (ctx.error) return ctx.error;
  const jobId = new URL(req.url).searchParams.get("jobId");
  try {
    if (jobId) {
      const job = await getRelayJobForAccount(ctx.store, ctx.userId, jobId);
      if (!job) return json({ error: "Job not found" }, 404);
      return json({ job: { ...job, prompt: undefined } });
    }
    return json({ devices: await listDevices(ctx.store, ctx.userId) });
  } catch {
    return json({ error: "Failed to load paired devices" }, 500);
  }
}

async function postHandler(req: NextRequest): Promise<NextResponse> {
  const ctx = await requireAccount(req);
  if (ctx.error) return ctx.error;
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return json({ error: "Request body must be JSON" }, 400);
  }
  try {
    if (body.action === "relay") {
      const validated = body.preference
        ? validatePreference(body.preference, ctx.userId, isOwnerClerkId(ctx.userId))
        : { ok: true as const, preference: defaultPreference(ctx.userId, isOwnerClerkId(ctx.userId)) };
      if (!validated.ok) return json({ error: validated.error }, 400);
      const result = await createRelayJob(ctx.store, {
        accountId: ctx.userId,
        preference: validated.preference,
        model: typeof body.model === "string" ? body.model : "",
        prompt: typeof body.prompt === "string" ? body.prompt : "",
      });
      if (!result.ok) return json({ error: result.error }, 409);
      return json({ jobId: result.job.id, status: result.job.status }, 202);
    }
    const result = await createPairingCode(
      ctx.store,
      ctx.userId,
      typeof body.deviceName === "string" ? body.deviceName : "My computer",
    );
    if (!result.ok) return json({ error: result.error }, 400);
    return json(result, 201);
  } catch {
    return json({ error: "Failed to pair device" }, 500);
  }
}

async function deleteHandler(req: NextRequest): Promise<NextResponse> {
  const ctx = await requireAccount(req);
  if (ctx.error) return ctx.error;
  const deviceId = new URL(req.url).searchParams.get("deviceId");
  if (!deviceId) return json({ error: "deviceId is required" }, 400);
  try {
    return json(await revokeDevice(ctx.store, ctx.userId, deviceId));
  } catch {
    return json({ error: "Failed to revoke device" }, 500);
  }
}

export const GET = withRateLimit(getHandler);
export const POST = withRateLimit(postHandler);
export const DELETE = withRateLimit(deleteHandler);
