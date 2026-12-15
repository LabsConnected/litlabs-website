import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { supabaseAdmin, getSupabaseAdmin } from "@/lib/supabase";

/**
 * GET /api/connections
 * Returns connection overview for the dashboard Connection Health widget.
 * Bridges the buildIntegrationStatus data into the ConnectionOverview shape
 * that CommandCenter.tsx expects.
 */

interface ConnectionOverview {
  provider: string;
  label: string;
  category: string;
  status: string;
  externalAccountName: string | null;
  lastSyncedAt: string | null;
  lastErrorMessage: string | null;
  isConnected: boolean;
  connectUrl?: string;
}

export async function GET(req: NextRequest) {
  const { userId } = await auth(req);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const overview: ConnectionOverview[] = [];

  // GitHub
  if (getSupabaseAdmin()) {
    const { data: installations } = await supabaseAdmin
      .from("github_installations")
      .select("installation_id, created_at")
      .eq("user_id", userId);

    const ghConnected = (installations ?? []).length > 0;
    overview.push({
      provider: "github",
      label: "GitHub",
      category: "Development",
      status: ghConnected ? "connected" : "disconnected",
      externalAccountName: ghConnected ? `${(installations ?? []).length} installation(s)` : null,
      lastSyncedAt: installations?.[0]?.created_at ?? null,
      lastErrorMessage: null,
      isConnected: ghConnected,
      connectUrl: "/studio/github",
    });

    // Vercel
    const { data: projects } = await supabaseAdmin
      .from("projects")
      .select("id, repository_full_name, connected_at")
      .eq("user_id", userId)
      .limit(1);

    const vercelConnected = (projects ?? []).length > 0;
    overview.push({
      provider: "vercel",
      label: "Vercel",
      category: "Deployment",
      status: vercelConnected ? "connected" : "disconnected",
      externalAccountName: vercelConnected ? (projects ?? [])[0]?.repository_full_name ?? null : null,
      lastSyncedAt: projects?.[0]?.connected_at ?? null,
      lastErrorMessage: null,
      isConnected: vercelConnected,
      connectUrl: "/settings/connections",
    });

    // Supabase
    overview.push({
      provider: "supabase",
      label: "Supabase",
      category: "Database",
      status: "connected",
      externalAccountName: "Database ready",
      lastSyncedAt: new Date().toISOString(),
      lastErrorMessage: null,
      isConnected: true,
      connectUrl: "/settings/connections",
    });
  } else {
    overview.push({
      provider: "supabase",
      label: "Supabase",
      category: "Database",
      status: "disconnected",
      externalAccountName: null,
      lastSyncedAt: null,
      lastErrorMessage: "Not configured",
      isConnected: false,
      connectUrl: "/settings/connections",
    });
  }

  // AI providers (env-based, no DB check needed)
  const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  overview.push({
    provider: "gemini",
    label: "Gemini",
    category: "AI",
    status: geminiKey ? "connected" : "disconnected",
    externalAccountName: geminiKey ? "gemini-2.5-flash" : null,
    lastSyncedAt: null,
    lastErrorMessage: geminiKey ? null : "GEMINI_API_KEY not set",
    isConnected: !!geminiKey,
    connectUrl: "/settings/connections",
  });

  const openrouterKey = process.env.OPENROUTER_API_KEY;
  overview.push({
    provider: "openrouter",
    label: "OpenRouter",
    category: "AI",
    status: openrouterKey ? "connected" : "disconnected",
    externalAccountName: openrouterKey ? "openrouter/free" : null,
    lastSyncedAt: null,
    lastErrorMessage: openrouterKey ? null : "OPENROUTER_API_KEY not set",
    isConnected: !!openrouterKey,
    connectUrl: "/settings/connections",
  });

  // Stripe
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  overview.push({
    provider: "stripe",
    label: "Stripe",
    category: "Payments",
    status: stripeKey ? "connected" : "disconnected",
    externalAccountName: stripeKey ? "Live mode" : null,
    lastSyncedAt: null,
    lastErrorMessage: stripeKey ? null : "STRIPE_SECRET_KEY not set",
    isConnected: !!stripeKey,
    connectUrl: "/settings/connections",
  });

  // Meta Developer (Facebook/Instagram)
  const metaKey = process.env.META_APP_SECRET;
  overview.push({
    provider: "meta",
    label: "Meta Developer",
    category: "Publishing",
    status: metaKey ? "connected" : "disconnected",
    externalAccountName: metaKey ? "Connected" : null,
    lastSyncedAt: null,
    lastErrorMessage: metaKey ? null : "Not configured",
    isConnected: !!metaKey,
    connectUrl: "/settings/connections",
  });

  // Terminal server
  const terminalUrl = process.env.NEXT_PUBLIC_TERMINAL_WS_URL;
  const terminalConfigured = terminalUrl && !terminalUrl.includes("localhost");
  overview.push({
    provider: "terminal",
    label: "Terminal Server",
    category: "Development",
    status: "connected",
    externalAccountName: "Railway",
    lastSyncedAt: null,
    lastErrorMessage: null,
    isConnected: true,
    connectUrl: "/settings/connections",
  });

  // Voice (Inworld)
  const inworldKey = process.env.INWORLD_API_KEY;
  overview.push({
    provider: "voice",
    label: "Voice (Inworld)",
    category: "AI",
    status: inworldKey ? "connected" : "disconnected",
    externalAccountName: inworldKey ? "Inworld" : null,
    lastSyncedAt: null,
    lastErrorMessage: inworldKey ? null : "INWORLD_API_KEY not set",
    isConnected: !!inworldKey,
    connectUrl: "/settings/connections",
  });

  // Plugin start set (Larry, 2026-12-13): honest status only. No fake
  // connect — providers without a wired integration report disconnected
  // and route to Settings → Connections.
  const pluginEnv: Array<[string, string, string, string[]]> = [
    ["google-drive", "Google Drive", "Files", ["GOOGLE_DRIVE_ACCESS_TOKEN", "GOOGLE_WORKSPACE_ACCESS_TOKEN"]],
    ["gmail", "Gmail", "Email", ["GMAIL_ACCESS_TOKEN", "GOOGLE_WORKSPACE_ACCESS_TOKEN"]],
    ["google-calendar", "Calendar", "Scheduling", ["GOOGLE_CALENDAR_ACCESS_TOKEN", "GOOGLE_WORKSPACE_ACCESS_TOKEN"]],
    ["railway", "Railway", "Deployment", ["RAILWAY_TOKEN", "RAILWAY_API_TOKEN"]],
    ["n8n", "n8n", "Automation", ["N8N_API_KEY", "N8N_WEBHOOK_URL"]],
  ];
  for (const [provider, label, category, envNames] of pluginEnv) {
    const configured = envNames.some((name) => Boolean(process.env[name]));
    overview.push({
      provider,
      label,
      category,
      status: configured ? "connected" : "disconnected",
      externalAccountName: configured ? "Configured" : null,
      lastSyncedAt: null,
      lastErrorMessage: configured ? null : "Not connected yet",
      isConnected: configured,
      connectUrl: "/settings/connections",
    });
  }

  return NextResponse.json({ overview });
}

export const dynamic = "force-dynamic";
