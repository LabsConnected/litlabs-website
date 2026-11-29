import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { withRateLimit } from "@/lib/rate-limiter";
import { getUserByClerkId, getUserPreferences, upsertUserPreferences } from "@/lib/user-db";

/**
 * GET/PUT /api/settings/model-default
 *
 * The CLI's account-synced default model/routing-mode choice. Stored as the
 * `modelDefault` key inside the existing `user_preferences.agent_settings`
 * JSONB column (see 20260805100000_agent_settings_column.sql) — no new
 * migration. Unlike /api/settings/agents, writes here read the current
 * agent_settings blob first and merge, so this endpoint never clobbers
 * unrelated keys (defaultAgent, responseStyle, ...) that Studio's agent
 * settings UI owns.
 */

const VALID_ROUTING_MODES = new Set(["auto", "fixed", "budget", "max"]);

interface ModelDefaultPayload {
  routingMode: "auto" | "fixed" | "budget" | "max";
  selectedModel: string | null;
}

function readAgentSettings(prefs: unknown): Record<string, unknown> {
  const blob = (prefs as Record<string, unknown> | null)?.agent_settings;
  return blob && typeof blob === "object" ? { ...(blob as Record<string, unknown>) } : {};
}

function readModelDefault(agentSettings: Record<string, unknown>): ModelDefaultPayload | null {
  const raw = agentSettings.modelDefault;
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (!VALID_ROUTING_MODES.has(record.routingMode as string)) return null;
  if (record.selectedModel !== null && typeof record.selectedModel !== "string") return null;
  return {
    routingMode: record.routingMode as ModelDefaultPayload["routingMode"],
    selectedModel: (record.selectedModel as string | null) ?? null,
  };
}

async function getHandler(req: NextRequest) {
  try {
    const { userId: clerkId } = await auth(req);
    if (!clerkId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const prefs = await getUserPreferences(clerkId);
    const modelDefault = readModelDefault(readAgentSettings(prefs));
    return NextResponse.json({ modelDefault, accountId: clerkId });
  } catch {
    return NextResponse.json(
      { error: "Failed to load model default" },
      { status: 500 },
    );
  }
}

async function putHandler(req: NextRequest) {
  try {
    const { userId: clerkId } = await auth(req);
    if (!clerkId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = (await req.json().catch(() => null)) as Partial<ModelDefaultPayload> | null;
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid body" }, { status: 400 });
    }
    if (!VALID_ROUTING_MODES.has(body.routingMode as string)) {
      return NextResponse.json({ error: "Invalid routingMode" }, { status: 400 });
    }
    if (body.selectedModel !== null && typeof body.selectedModel !== "string") {
      return NextResponse.json({ error: "Invalid selectedModel" }, { status: 400 });
    }

    const user = await getUserByClerkId(clerkId);
    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    // Read-modify-write: merge into the existing agent_settings blob so
    // other keys (defaultAgent, responseStyle, ...) are preserved.
    const existingPrefs = await getUserPreferences(clerkId);
    const agentSettings = readAgentSettings(existingPrefs);
    const modelDefault: ModelDefaultPayload = {
      routingMode: body.routingMode as ModelDefaultPayload["routingMode"],
      selectedModel: body.selectedModel ?? null,
    };
    agentSettings.modelDefault = modelDefault;

    await upsertUserPreferences(user.id, {
      ...({ agent_settings: agentSettings } as Record<string, unknown>),
    } as Parameters<typeof upsertUserPreferences>[1]);

    return NextResponse.json({ modelDefault, accountId: clerkId });
  } catch {
    return NextResponse.json(
      { error: "Failed to update model default" },
      { status: 500 },
    );
  }
}

export const GET = withRateLimit(getHandler, 100, 60);
export const PUT = withRateLimit(putHandler, 60, 60);
