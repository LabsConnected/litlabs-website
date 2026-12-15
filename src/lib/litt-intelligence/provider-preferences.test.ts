import { describe, expect, it } from "vitest";
import {
  defaultPreference,
  defaultProviderStatuses,
  laneEligible,
  validatePreference,
} from "./provider-preferences";

const OWNER = "owner-account";
const CUSTOMER = "customer-account";
const OTHER = "other-account";

describe("provider preference contract (BYOK PR A)", () => {
  it("defaults OWNER and new customers to FREE_ONLY with paid off", () => {
    for (const pref of [defaultPreference(OWNER, true), defaultPreference(CUSTOMER, false)]) {
      expect(pref.mode).toBe("FREE_ONLY");
      expect(pref.allowPaid).toBe(false);
      expect(pref.monthlySpendCapCents).toBe(0);
    }
  });

  it("rejects OWNER paid opt-in", () => {
    const result = validatePreference(
      { mode: "PREMIUM", allowPaid: true, monthlySpendCapCents: 500 },
      OWNER,
      true,
    );
    expect(result.ok).toBe(false);
  });

  it("isolation: payload naming another account is rejected", () => {
    const result = validatePreference({ accountId: OTHER, mode: "AUTO" }, CUSTOMER, false);
    expect(result.ok).toBe(false);
  });

  it("paid modes require a spend cap", () => {
    expect(validatePreference({ mode: "AUTO", allowPaid: true }, CUSTOMER, false).ok).toBe(false);
    expect(
      validatePreference(
        { mode: "AUTO", allowPaid: true, monthlySpendCapCents: 1000, preferredProvider: "claude" },
        CUSTOMER,
        false,
      ).ok,
    ).toBe(true);
  });

  it("never charges another account's credential, including the owner's", () => {
    const pref = validatePreference(
      { mode: "AUTO", allowPaid: true, monthlySpendCapCents: 1000 },
      CUSTOMER,
      false,
    );
    if (!pref.ok) throw new Error(pref.error);
    const lane = {
      provider: "openai" as const,
      cost: "user_funded_paid" as const,
      credentialOwnerAccountId: OWNER,
      estimatedCostCents: 10,
    };
    expect(laneEligible(pref.preference, lane, 0).eligible).toBe(false);
    expect(
      laneEligible(pref.preference, { ...lane, credentialOwnerAccountId: CUSTOMER }, 0).eligible,
    ).toBe(true);
  });

  it("spend cap blocks paid lanes; FREE_ONLY never runs paid", () => {
    const auto = validatePreference(
      { mode: "AUTO", allowPaid: true, monthlySpendCapCents: 100 },
      CUSTOMER,
      false,
    );
    if (!auto.ok) throw new Error(auto.error);
    const paid = {
      provider: "deepseek" as const,
      cost: "user_funded_paid" as const,
      credentialOwnerAccountId: CUSTOMER,
      estimatedCostCents: 50,
    };
    expect(laneEligible(auto.preference, paid, 60).eligible).toBe(false);
    const freeOnly = defaultPreference(CUSTOMER, false);
    expect(laneEligible(freeOnly, paid, 0).eligible).toBe(false);
    expect(
      laneEligible(freeOnly, { provider: "groq", cost: "free", credentialOwnerAccountId: null, estimatedCostCents: 0 }, 0)
        .eligible,
    ).toBe(true);
  });

  it("LOCAL ONLY fails plainly instead of switching to cloud", () => {
    const local = validatePreference({ mode: "LOCAL_ONLY" }, CUSTOMER, false);
    if (!local.ok) throw new Error(local.error);
    const cloud = laneEligible(
      local.preference,
      { provider: "gemini", cost: "free", credentialOwnerAccountId: null, estimatedCostCents: 0 },
      0,
    );
    expect(cloud.eligible).toBe(false);
    expect(cloud.reason).toContain("LOCAL ONLY");
  });

  it("premium providers are labeled unverified; all seven providers listed", () => {
    const statuses = defaultProviderStatuses();
    expect(statuses.map((s) => s.provider)).toEqual([
      "gemini",
      "groq",
      "openai",
      "claude",
      "deepseek",
      "openrouter",
      "ollama",
    ]);
    for (const s of statuses) {
      if (["openai", "claude", "deepseek"].includes(s.provider)) {
        expect(s.unverified).toBe(true);
        expect(s.pricingLabel).toContain("unverified");
      }
    }
  });
});
