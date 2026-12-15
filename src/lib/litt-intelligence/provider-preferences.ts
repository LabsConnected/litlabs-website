/**
 * BYOK PR A — account-scoped provider preference contract.
 *
 * Pure types + validation + routing eligibility. No credentials, no I/O.
 * Credentials live in the PR B vault; Ollama pairing is PR C; UI is PR D.
 *
 * Rules (Larry, 2026-12-15):
 * - OWNER account defaults FREE ONLY and can never be silently upgraded.
 * - Never silent paid: PREMIUM/AUTO paid lanes require the account's own
 *   BYOK credential and an explicit mode + spend cap on that account.
 * - Customer usage is never charged to Larry's provider accounts: a paid
 *   lane is eligible only with credentialOwner === the requesting account.
 * - Premium integrations are mocked/unverified until real credentials prove
 *   them; status carries that label truthfully.
 */

export const PROVIDER_MODES = ["LOCAL_ONLY", "FREE_ONLY", "PREMIUM", "AUTO"] as const;
export type ProviderMode = (typeof PROVIDER_MODES)[number];

export const BYOK_PROVIDERS = [
  "gemini",
  "groq",
  "openai",
  "claude",
  "deepseek",
  "openrouter",
  "ollama",
] as const;
export type ByokProvider = (typeof BYOK_PROVIDERS)[number];

/** Cost class of a lane for one account. */
export type LaneCost = "local" | "free" | "user_funded_paid";

export interface ProviderPreference {
  /** Account that owns this preference. Isolation key — never optional. */
  accountId: string;
  mode: ProviderMode;
  /** Preferred provider, or null for planner order. */
  preferredProvider: ByokProvider | null;
  /** Preferred model id on the preferred provider, or null. */
  preferredModel: string | null;
  /** Monthly user-funded spend cap in cents. 0 = no paid spend allowed. */
  monthlySpendCapCents: number;
  /** Explicit opt-in to paid lanes. AUTO/PREMIUM without this stay free. */
  allowPaid: boolean;
}

export type ProviderConnectionStatus =
  | "not_configured"
  | "configured_unverified"
  | "verified"
  | "rate_limited"
  | "unavailable";

export interface ProviderStatus {
  provider: ByokProvider;
  label: string;
  status: ProviderConnectionStatus;
  /** True until a real credential proves the integration (mocked in tests). */
  unverified: boolean;
  capabilities: { tools: boolean; vision: boolean; coding: boolean };
  /** Pricing label shown to the user; never invented numbers. */
  pricingLabel: string;
  lastCheckedAt: string | null;
}

export const PROVIDER_LABELS: Record<ByokProvider, string> = {
  gemini: "Gemini",
  groq: "Groq",
  openai: "OpenAI",
  claude: "Claude",
  deepseek: "DeepSeek",
  openrouter: "OpenRouter",
  ollama: "Ollama (your computer)",
};

const PREMIUM_PROVIDERS: ReadonlySet<ByokProvider> = new Set([
  "openai",
  "claude",
  "deepseek",
]);

export function defaultPreference(accountId: string, isOwner: boolean): ProviderPreference {
  return {
    accountId,
    // OWNER free-only; every new account also starts free-only. Premium is
    // an explicit opt-in, never a default.
    mode: "FREE_ONLY",
    preferredProvider: null,
    preferredModel: null,
    monthlySpendCapCents: 0,
    allowPaid: false,
    ...(isOwner ? { mode: "FREE_ONLY" as ProviderMode, allowPaid: false } : {}),
  };
}

export function validatePreference(
  input: unknown,
  accountId: string,
  isOwner: boolean,
): { ok: true; preference: ProviderPreference } | { ok: false; error: string } {
  if (!accountId) return { ok: false, error: "accountId is required" };
  if (typeof input !== "object" || input === null) {
    return { ok: false, error: "preference must be an object" };
  }
  const raw = input as Record<string, unknown>;
  // Isolation: a payload naming another account is rejected, never remapped.
  if (raw.accountId !== undefined && raw.accountId !== accountId) {
    return { ok: false, error: "preference account does not match the signed-in account" };
  }
  const mode = raw.mode ?? "FREE_ONLY";
  if (!PROVIDER_MODES.includes(mode as ProviderMode)) {
    return { ok: false, error: `mode must be one of ${PROVIDER_MODES.join(", ")}` };
  }
  const preferredProvider = raw.preferredProvider ?? null;
  if (
    preferredProvider !== null &&
    !BYOK_PROVIDERS.includes(preferredProvider as ByokProvider)
  ) {
    return { ok: false, error: `preferredProvider must be one of ${BYOK_PROVIDERS.join(", ")}` };
  }
  const preferredModel = raw.preferredModel ?? null;
  if (preferredModel !== null && (typeof preferredModel !== "string" || !preferredModel.trim())) {
    return { ok: false, error: "preferredModel must be a non-empty string or null" };
  }
  const cap = raw.monthlySpendCapCents ?? 0;
  if (typeof cap !== "number" || !Number.isInteger(cap) || cap < 0) {
    return { ok: false, error: "monthlySpendCapCents must be a non-negative integer" };
  }
  const allowPaid = raw.allowPaid === true;
  if (isOwner && (allowPaid || mode === "PREMIUM")) {
    return { ok: false, error: "OWNER account stays free-only" };
  }
  if ((mode === "PREMIUM" || allowPaid) && cap === 0) {
    return { ok: false, error: "paid modes require a monthly spend cap above 0" };
  }
  return {
    ok: true,
    preference: {
      accountId,
      mode: mode as ProviderMode,
      preferredProvider: preferredProvider as ByokProvider | null,
      preferredModel: preferredModel as string | null,
      monthlySpendCapCents: cap,
      allowPaid,
    },
  };
}

export interface LaneCandidate {
  provider: ByokProvider;
  cost: LaneCost;
  /** Account whose credential would pay. Null for local/free managed lanes. */
  credentialOwnerAccountId: string | null;
  /** Estimated cost of this request in cents (0 for local/free). */
  estimatedCostCents: number;
}

/**
 * Decide whether one lane may run for this account under its preference.
 * Fails closed: anything ambiguous is ineligible with a plain reason.
 */
export function laneEligible(
  preference: ProviderPreference,
  lane: LaneCandidate,
  spentThisMonthCents: number,
): { eligible: boolean; reason: string } {
  if (lane.cost === "user_funded_paid") {
    // Never charge another account's credential — including Larry's.
    if (lane.credentialOwnerAccountId !== preference.accountId) {
      return { eligible: false, reason: "paid lane needs your own connected key" };
    }
    if (!preference.allowPaid || preference.mode === "FREE_ONLY" || preference.mode === "LOCAL_ONLY") {
      return { eligible: false, reason: "paid lanes are off for this account" };
    }
    if (spentThisMonthCents + lane.estimatedCostCents > preference.monthlySpendCapCents) {
      return { eligible: false, reason: "monthly spend cap reached" };
    }
    return { eligible: true, reason: "your key, within your cap" };
  }
  if (preference.mode === "LOCAL_ONLY" && lane.cost !== "local") {
    return { eligible: false, reason: "LOCAL ONLY: paired device offline or not selected" };
  }
  if (preference.mode === "PREMIUM" && lane.cost === "free") {
    return { eligible: false, reason: "PREMIUM mode uses your paid key only" };
  }
  return { eligible: true, reason: lane.cost === "local" ? "your hardware" : "free lane" };
}

export function defaultProviderStatuses(): ProviderStatus[] {
  return BYOK_PROVIDERS.map((provider) => ({
    provider,
    label: PROVIDER_LABELS[provider],
    status: "not_configured",
    // Premium integrations stay labeled unverified until real credentials
    // prove them; free/local lanes are proven in production today.
    unverified: PREMIUM_PROVIDERS.has(provider),
    capabilities: { tools: true, vision: provider !== "ollama", coding: true },
    pricingLabel:
      provider === "ollama"
        ? "Your hardware — no inference charge"
        : PREMIUM_PROVIDERS.has(provider)
          ? "Your API account pays — unverified until connected"
          : "Free tier on your account, within provider limits",
    lastCheckedAt: null,
  }));
}
