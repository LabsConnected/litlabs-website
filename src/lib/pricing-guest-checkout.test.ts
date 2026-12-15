import { describe, it, expect, beforeEach } from "vitest";
import {
  pricingGuestCheckoutUrl,
  savePendingPlanCheckout,
  takePendingPlanCheckout,
} from "./pricing-guest-checkout";
import {
  getSafeRedirectUrl,
  redirectPreservingAuthUrl,
} from "./safe-redirect-url";

describe("pricingGuestCheckoutUrl", () => {
  it("sends guests to sign-in with the redirect_url param (not the dropped `redirect` param)", () => {
    const url = pricingGuestCheckoutUrl();
    expect(url.startsWith("/sign-in?")).toBe(true);
    const params = new URL(url, "https://www.litlabs.net").searchParams;
    expect(params.get("redirect_url")).toBe("/pricing");
    expect(params.get("redirect")).toBeNull();
  });

  it("the return path survives the same-origin redirect validator", () => {
    const url = pricingGuestCheckoutUrl();
    const params = new URL(url, "https://www.litlabs.net").searchParams;
    // This is exactly what /sign-in does with the param after the fix.
    expect(getSafeRedirectUrl(params.get("redirect_url"))).toBe("/pricing");
  });
});

describe("guest checkout survives the sign-up branch (FR-073)", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it("the return path reaches /pricing through sign-in → sign-up, with the plan intact", () => {
    // 1. Guest clicks a paid plan on /pricing: the plan is remembered and
    //    the browser is sent to the guest checkout entry.
    savePendingPlanCheckout("pro_builder_beta");
    const entry = pricingGuestCheckoutUrl();

    // 2. /sign-in validates the entry's redirect_url (its forceRedirectUrl).
    const signInTarget = getSafeRedirectUrl(
      new URL(entry, "https://www.litlabs.net").searchParams.get(
        "redirect_url",
      ),
    );
    expect(signInTarget).toBe("/pricing");

    // 3. The visitor has no account and clicks "Sign up": the cross-link
    //    the sign-in page hands Clerk carries the validated target.
    const signUpUrl = redirectPreservingAuthUrl("/sign-up", signInTarget);
    expect(new URL(signUpUrl, "https://www.litlabs.net").pathname).toBe(
      "/sign-up",
    );

    // 4. /sign-up validates the carried param the same way — this becomes
    //    the <SignUp> forceRedirectUrl, so the new account lands back on
    //    /pricing instead of the /studio fallback.
    const signUpTarget = getSafeRedirectUrl(
      new URL(signUpUrl, "https://www.litlabs.net").searchParams.get(
        "redirect_url",
      ),
    );
    expect(signUpTarget).toBe("/pricing");

    // 5. The plan PricingClient saved in step 1 is still the one waiting
    //    for the resume effect when /pricing mounts signed-in.
    expect(takePendingPlanCheckout()).toBe("pro_builder_beta");
  });
});

describe("pending plan checkout (resume after sign-in)", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it("remembers the picked plan across the sign-in redirect", () => {
    savePendingPlanCheckout("creator_beta");
    expect(takePendingPlanCheckout()).toBe("creator_beta");
  });

  it("take is read-once: a second take returns null", () => {
    savePendingPlanCheckout("pro_builder_beta");
    expect(takePendingPlanCheckout()).toBe("pro_builder_beta");
    expect(takePendingPlanCheckout()).toBeNull();
  });

  it("returns null when the visitor never picked a plan", () => {
    expect(takePendingPlanCheckout()).toBeNull();
  });

  it("never throws when storage is unavailable", () => {
    const original = Object.getOwnPropertyDescriptor(window, "sessionStorage");
    Object.defineProperty(window, "sessionStorage", {
      value: undefined,
      configurable: true,
    });
    try {
      expect(() => savePendingPlanCheckout("creator_beta")).not.toThrow();
      expect(takePendingPlanCheckout()).toBeNull();
    } finally {
      if (original) Object.defineProperty(window, "sessionStorage", original);
    }
  });
});
