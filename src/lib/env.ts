import "server-only";
import { z } from "zod";

/* ------------------------------------------------------------------ */
/*  Schema definitions                                                 */
/* ------------------------------------------------------------------ */

// Variables that must be present for the core app to function at all.
// Without these, the app should refuse to start (or degrade to a
// landing page with no backend).
const coreSchema = z.object({
  NEXT_PUBLIC_SITE_URL: z.string().url().optional().default("https://litlabs.net"),
  NEXT_PUBLIC_SUPABASE_URL: z.string().min(1, "NEXT_PUBLIC_SUPABASE_URL is required"),
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: z.string().min(10).optional(),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().min(10).optional(),
  SUPABASE_SECRET_KEY: z.string().min(10).optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(10).optional(),
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: z.string().min(10, "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY is required"),
  CLERK_SECRET_KEY: z.string().min(10, "CLERK_SECRET_KEY is required"),
}).superRefine((value, ctx) => {
  if (!value.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY && !value.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
    ctx.addIssue({ code: "custom", path: ["NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"], message: "A Supabase publishable key is required" });
  }
  if (!value.SUPABASE_SECRET_KEY && !value.SUPABASE_SERVICE_ROLE_KEY) {
    ctx.addIssue({ code: "custom", path: ["SUPABASE_SECRET_KEY"], message: "A Supabase secret key is required" });
  }
});

// Variables required only in production deployments.
const productionSchema = z.object({
  CLERK_WEBHOOK_SECRET: z.string().min(1, "CLERK_WEBHOOK_SECRET is required in production"),
  STRIPE_SECRET_KEY: z.string().min(1, "STRIPE_SECRET_KEY is required in production"),
  STRIPE_WEBHOOK_SECRET: z.string().min(1, "STRIPE_WEBHOOK_SECRET is required in production"),
  // NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY is intentionally NOT required here.
  // Checkout uses a server-created Stripe Checkout Session redirect
  // (window.location.href = session.url) — see PricingClient.tsx and
  // api/billing/checkout, api/stripe/checkout. There is no Stripe.js/Elements
  // usage anywhere in the client bundle, so no code path ever reads the
  // publishable key. Listing it here made preflight/health checks report a
  // false "missing required var" on any environment that doesn't happen to
  // have it set, even though checkout works fine without it. It remains
  // available as an optional var (optionalIntegrationSchema below) in case
  // an embedded Elements flow is added later.
  AUTH_SECRET: z.string().min(16, "AUTH_SECRET must be at least 16 characters in production"),
});

// Browser-exposed (NEXT_PUBLIC_) variables. These are safe to expose.
const publicSchema = z.object({
  NEXT_PUBLIC_APP_URL: z.string().optional(),
  NEXT_PUBLIC_CLERK_SIGN_IN_URL: z.string().optional().default("/sign-in"),
  NEXT_PUBLIC_CLERK_SIGN_UP_URL: z.string().optional().default("/sign-up"),
  NEXT_PUBLIC_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL: z.string().optional().default("/studio"),
  NEXT_PUBLIC_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL: z.string().optional().default("/studio"),
  NEXT_PUBLIC_TERMINAL_WS_URL: z.string().optional(),
  NEXT_PUBLIC_TERMINAL_HTTP_URL: z.string().optional(),
  NEXT_PUBLIC_VOICE_WS_URL: z.string().optional(),
  NEXT_PUBLIC_API_BASE: z.string().optional(),
  NEXT_PUBLIC_MEDIA_BASE: z.string().optional(),
  NEXT_PUBLIC_MODEL_NAME: z.string().optional(),
  NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION: z.string().optional(),
  NEXT_PUBLIC_VAPID_PUBLIC_KEY: z.string().optional(),
  NEXT_PUBLIC_SPOTIFY_CLIENT_ID: z.string().optional(),
});

// Optional AI provider keys — at least one should be set for AI features.
const optionalAISchema = z.object({
  GEMINI_API_KEY: z.string().optional(),
  GOOGLE_API_KEY: z.string().optional(),
  OPENROUTER_API_KEY: z.string().optional(),
  GROQ_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().optional().default("gpt-4o"),
  TOGETHER_API_KEY: z.string().optional(),
  HUGGING_FACE_API_KEY: z.string().optional(),
  FAL_KEY: z.string().optional(),
  MINIMAX_API_KEY: z.string().optional(),
  RECRAFT_API_KEY: z.string().optional(),
  GEMINI_IMAGE_MODEL: z.string().optional(),
  CLOUDFLARE_ACCOUNT_ID: z.string().optional(),
  CLOUDFLARE_AI_API_TOKEN: z.string().optional(),
  CLOUDFLARE_IMAGE_MODEL: z.string().optional(),
  SUPERMEMORY_API_KEY: z.string().optional(),
  // Defaults are the self-healing "-latest" aliases (changed
  // 2026-12-20): the pinned gemini-2.5-flash 404s "no longer available
  // to new users" on projects without past 2.5 usage — including this
  // project's key (prod probe 2026-12-01; production logs 2026-12-20).
  GEMINI_PRIMARY_MODEL: z.string().optional().default("gemini-flash-latest"),
  GEMINI_FALLBACK_MODEL: z.string().optional().default("gemini-flash-lite-latest"),
  OPENROUTER_MODEL: z.string().optional(),
  GROQ_MODEL: z.string().optional(),
  MISTRAL_API_KEY: z.string().optional(),
  MISTRAL_MODEL: z.string().optional(),
  CLOUDFLARE_AI_MODEL: z.string().optional(),
  OLLAMA_BASE_URL: z.string().optional(),
  OLLAMA_HOST: z.string().optional(),
  OLLAMA_HOST_PC: z.string().optional(),
  LITT_OLLAMA_URL: z.string().optional(),
  OLLAMA_MODEL: z.string().optional(),
  LITT_DISABLE_OLLAMA: z.string().optional(),
});

// Demo lane (anonymous limited /demo) — all optional, validated loosely.
const optionalDemoSchema = z.object({
  DEMO_ENABLED: z.string().optional(),
  DEMO_KILL_SWITCH: z.string().optional(),
  DEMO_MAX_MESSAGES: z.string().optional(),
  DEMO_MAX_TOKENS: z.string().optional(),
  DEMO_MODEL_PROVIDER: z.string().optional(),
  DEMO_SESSION_TTL_SECONDS: z.string().optional(),
  DEMO_SESSION_SECRET: z.string().optional(),
  DEMO_SESSION_PER_MINUTE: z.string().optional(),
  DEMO_IP_PER_MINUTE: z.string().optional(),
  DEMO_MAX_HISTORY_ENTRIES: z.string().optional(),
  DEMO_MAX_MESSAGE_CHARS: z.string().optional(),
});

// Optional integration keys.
const optionalIntegrationSchema = z.object({
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET_NAME: z.string().optional(),
  R2_PUBLIC_URL: z.string().optional(),
  AWS_ACCESS_KEY_ID: z.string().optional(),
  AWS_SECRET_ACCESS_KEY: z.string().optional(),
  AWS_REGION: z.string().optional(),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: z.string().optional(),
  CLERK_WEBHOOK_SECRET: z.string().optional(),
  AUTH_SECRET: z.string().optional(),
  GITHUB_APP_ID: z.string().optional(),
  GITHUB_APP_SLUG: z.string().optional(),
  GITHUB_PRIVATE_KEY: z.string().optional(),
  GITHUB_WEBHOOK_SECRET: z.string().optional(),
  GITHUB_INSTALL_STATE_SECRET: z.string().optional(),
  GITLAB_WEBHOOK_SECRET: z.string().optional(),
  META_APP_ID: z.string().optional(),
  META_APP_SECRET: z.string().optional(),
  META_REDIRECT_URI: z.string().optional(),
  META_APP_MODE: z.string().optional(),
  META_WEBHOOK_VERIFY_TOKEN: z.string().optional(),
  ALIBABA_DASHSCOPE_API_KEY: z.string().optional(),
  ALIBABA_MODELSTUDIO_WORKSPACE_ID: z.string().optional(),
  ALIBABA_MODELSTUDIO_REGION: z.string().optional(),
  ALIBABA_VIDEO_MODEL: z.string().optional(),
  ALIBABA_IMAGE_MODEL: z.string().optional(),
  SPOTIFY_CLIENT_ID: z.string().optional(),
  SPOTIFY_CLIENT_SECRET: z.string().optional(),
  RESEND_API_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().optional(),
  INWORLD_API_KEY: z.string().optional(),
  INWORLD_LITT_VOICE: z.string().optional(),
  INWORLD_SPARK_VOICE: z.string().optional(),
  VOICE_AUTH_SECRET: z.string().optional(),
  HA_API_URL: z.string().optional(),
  HA_WS_URL: z.string().optional(),
  HA_SUPERVISOR_TOKEN: z.string().optional(),
  SUPERVISOR_TOKEN: z.string().optional(),
  HA_ADDON_MODE: z.string().optional(),
  DISCORD_WEBHOOK_URL: z.string().optional(),
  DISCORD_ALERTS_WEBHOOK: z.string().optional(),
  DISCORD_SYSTEM_WEBHOOK: z.string().optional(),
  VOICE_MONKEY_TOKEN: z.string().optional(),
  VOICE_MONKEY_DEVICE: z.string().optional(),
  RAILWAY_API_TOKEN: z.string().optional(),
  RAILWAY_SERVICE_ID: z.string().optional(),
  RAILWAY_ENVIRONMENT_ID: z.string().optional(),
  RAILWAY_PROJECT_ID: z.string().optional(),
  DEPLOY_PRODUCTION_URL: z.string().optional(),
  VERCEL_TOKEN: z.string().optional(),
  VERCEL_PROJECT_ID: z.string().optional(),
  VERCEL_PROJECT_NAME: z.string().optional(),
  AGENT_API_KEY: z.string().optional(),
});

// Terminal server configuration.
const terminalSchema = z.object({
  TERMINAL_AUTH_SECRET: z.string().optional(),
  TERMINAL_ALLOWED_ORIGIN: z.string().optional(),
  TERMINAL_SERVER_PORT: z.string().optional(),
  TERMINAL_WORKSPACE_ROOT: z.string().optional(),
  TERMINAL_USE_DOCKER: z.string().optional(),
  TERMINAL_INTERNAL_SERVICE_KEY: z.string().optional(),
  TERMINAL_SERVER_INTERNAL_URL: z.string().optional(),
});

// Admin / internal.
const adminSchema = z.object({
  ADMIN_CLERK_ID: z.string().optional(),
  ADMIN_CLERK_IDS: z.string().optional(),
  ADMIN_EMAIL: z.string().optional(),
  ADMIN_USER_ID: z.string().optional(),
  ADMIN_USER_IDS: z.string().optional(),
  INTERNAL_API_KEY: z.string().optional(),
  ENABLE_AGENT_COMMANDS: z.string().optional(),
  ENABLE_LOCAL_BUILD_API: z.string().optional(),
  TARGET_AGENT_SLUG: z.string().optional(),
  MAX_CONCURRENCY: z.string().optional(),
  POLL_INTERVAL_MS: z.string().optional(),
});

/* ------------------------------------------------------------------ */
/*  Validation logic                                                   */
/* ------------------------------------------------------------------ */

export type EnvCategory = "core" | "production" | "public" | "ai" | "integration" | "terminal" | "admin" | "demo";

export interface EnvValidationResult {
  valid: boolean;
  category: EnvCategory;
  errors: string[];
  warnings: string[];
}

/**
 * Detect whether the app is running in a deployed (non-local) environment.
 *
 * Checks for platform-specific env vars that hosting providers inject:
 *   - Railway: RAILWAY_ENVIRONMENT, RAILWAY_PROJECT_ID
 *   - Vercel:  VERCEL (kept for backward compat during transition)
 *
 * This replaces the old `process.env.VERCEL` checks scattered across the
 * codebase, which would incorrectly return false on Railway and allow
 * test-auth bypass / anonymous mode in production.
 */
export function isDeployed(): boolean {
  return Boolean(
    process.env.RAILWAY_ENVIRONMENT ||
      process.env.RAILWAY_PROJECT_ID ||
      process.env.VERCEL,
  );
}

function validateCategory(
  category: EnvCategory,
  schema: z.ZodTypeAny,
  prefix: string,
): EnvValidationResult {
  const result = schema.safeParse(process.env);
  if (result.success) {
    return { valid: true, category, errors: [], warnings: [] };
  }
  const errors = result.error.issues.map(
    (issue) => `${prefix}: ${issue.path.join(".")} — ${issue.message}`,
  );
  return { valid: false, category, errors, warnings: [] };
}

/**
 * Validate all environment variables.
 * In production, both core AND production schemas must pass.
 * In development, only core is required; production vars produce warnings.
 */
export function validateEnv(): EnvValidationResult[] {
  const isProduction = process.env.NODE_ENV === "production";
  const results: EnvValidationResult[] = [];

  // Core — always required
  results.push(validateCategory("core", coreSchema, "[core]"));

  // Production-only
  if (isProduction) {
    results.push(validateCategory("production", productionSchema, "[production]"));
  } else {
    const prodResult = validateCategory("production", productionSchema, "[production]");
    if (!prodResult.valid) {
      results.push({
        valid: true,
        category: "production",
        errors: [],
        warnings: prodResult.errors.map((e) => e + " (not required in dev)"),
      });
    }
  }

  // Public — always validated but warnings only
  const publicResult = validateCategory("public", publicSchema, "[public]");
  results.push({
    valid: true,
    category: "public",
    errors: [],
    warnings: publicResult.errors,
  });

  // AI — at least one provider key should be set
  const _aiResult = validateCategory("ai", optionalAISchema, "[ai]");
  const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";
  const hasAIKey = !!(
    geminiKey ||
    process.env.OPENROUTER_API_KEY ||
    process.env.GROQ_API_KEY ||
    process.env.MISTRAL_API_KEY ||
    (process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_AI_API_TOKEN) ||
    process.env.OPENAI_API_KEY
  );
  const aiWarnings: string[] = [];
  // Validate Gemini key format at boot: Google API keys are either legacy
  // "AIza" + 35 chars (39 total) or the new "AQ.Ab..." format. A corrupted
  // paste (whitespace, truncation) returns HTTP 400 "API key not valid" on
  // every call — catch it here instead of failing silently at runtime
  // (2026-09-30 incident: bad key hid for 2 days).
  if (geminiKey) {
    if (geminiKey !== geminiKey.trim()) {
      aiWarnings.push("[ai] GEMINI_API_KEY has leading/trailing whitespace — Google will reject it with 400 'API key not valid'. Re-paste the key cleanly.");
    } else if (!/^AIza[A-Za-z0-9_-]{35}$/.test(geminiKey) && !/^AQ\.Ab[A-Za-z0-9_-]+$/.test(geminiKey)) {
      aiWarnings.push("[ai] GEMINI_API_KEY does not match Google API key format (AIza + 35 chars, or new AQ.Ab... format) — it may be truncated or the wrong key. Agent calls will fail.");
    }
  }
  if (!hasAIKey) {
    aiWarnings.push("[ai] No AI provider key set — AI features will be unavailable. Set at least one of: GEMINI_API_KEY, OPENROUTER_API_KEY, GROQ_API_KEY, MISTRAL_API_KEY, OPENAI_API_KEY");
  }
  results.push({
    valid: true,
    category: "ai",
    errors: [],
    warnings: aiWarnings,
  });

  // Integration — optional, warnings only
  results.push(validateCategory("integration", optionalIntegrationSchema, "[integration]"));
  results.push(validateCategory("terminal", terminalSchema, "[terminal]"));

  // Admin — schema fields are all optional, but a deployed production
  // environment with no owner identity configured leaves every owner-gated
  // surface fail-closed-denied (nobody can ever be owner/admin). Fail the
  // deploy preflight in that case; local dev only warns so the app still
  // starts without the owner configured.
  const adminResult = validateCategory("admin", adminSchema, "[admin]");
  const hasOwnerIdentity = Boolean(
    (process.env.LITTLABS_VAPI_OWNER_CLERK_ID || "").trim() ||
      (process.env.ADMIN_CLERK_IDS || "").trim(),
  );
  if (!hasOwnerIdentity) {
    const msg =
      "no owner identity configured — set LITTLABS_VAPI_OWNER_CLERK_ID or ADMIN_CLERK_IDS or every admin/owner surface will deny all users";
    if (isProduction && isDeployed()) {
      adminResult.valid = false;
      adminResult.errors.push(`[admin] ${msg}`);
    } else {
      adminResult.warnings.push(`[admin] ${msg} (not required in local dev)`);
    }
  }
  results.push(adminResult);
  results.push(validateCategory("demo", optionalDemoSchema, "[demo]"));

  return results;
}

/**
 * Check if ALLOW_ANONYMOUS_DEV is enabled.
 * This must NEVER be true in production.
 */
export function isAnonymousDevAllowed(): boolean {
  if (process.env.NODE_ENV === "production") {
    return false;
  }
  return process.env.ALLOW_ANONYMOUS_DEV === "true";
}

/**
 * Get a summary of missing required variables.
 * Never prints secret values.
 */
export function getMissingRequiredVars(): string[] {
  const missing: string[] = [];
  const coreResult = coreSchema.safeParse(process.env);
  if (!coreResult.success) {
    for (const issue of coreResult.error.issues) {
      // Keep the legacy name in diagnostics for the secret-key alias group.
      // Existing deployment tooling and health checks look for
      // SUPABASE_SERVICE_ROLE_KEY, while newer environments may provide the
      // equivalent SUPABASE_SECRET_KEY instead.
      if (issue.path[0] === "SUPABASE_SECRET_KEY") {
        missing.push("SUPABASE_SERVICE_ROLE_KEY");
      } else {
        missing.push(String(issue.path.join(".")));
      }
    }
  }
  // Zod can collapse the two accepted secret-key aliases into a single
  // refinement issue depending on the loaded environment. Keep this
  // summary deterministic for deployment checks.
  if (
    !process.env.SUPABASE_SERVICE_ROLE_KEY &&
    !process.env.SUPABASE_SECRET_KEY &&
    !missing.includes("SUPABASE_SERVICE_ROLE_KEY")
  ) {
    missing.push("SUPABASE_SERVICE_ROLE_KEY");
  }
  if (process.env.NODE_ENV === "production") {
    const prodResult = productionSchema.safeParse(process.env);
    if (!prodResult.success) {
      for (const issue of prodResult.error.issues) {
        missing.push(String(issue.path.join(".")));
      }
    }
  }
  return missing;
}

/**
 * Check if Clerk authentication is properly configured.
 * Both publishable key and secret key must be present and non-trivial.
 */
export function isClerkConfigured(): boolean {
  const key = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
  const secret = process.env.CLERK_SECRET_KEY;
  return !!(key && key.length > 10 && secret && secret.length > 10);
}

/**
 * Throw if required environment variables are missing.
 * Call this at startup in server-only contexts.
 * In production, also asserts production-only variables.
 */
export function assertRequiredEnv(): void {
  const missing = getMissingRequiredVars();
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missing.join(", ")}. ` +
        `Check .env.local or your deployment environment configuration.`,
    );
  }
}
