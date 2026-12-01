"use client";

import { useState, useCallback } from "react";
import { useClerkAuth } from "@/hooks/useClerkAuth";
import { track } from "@/lib/analytics";
import { PLANS } from "@/config/plans";
import {
  pricingGuestCheckoutUrl,
  savePendingPlanCheckout,
} from "@/lib/pricing-guest-checkout";

/**
 * Offer page CTA — starts Creator Beta checkout through the SAME flow the
 * pricing page uses (PricingClient.handleCheckout): signed-out visitors are
 * sent to sign-in with their plan choice remembered so checkout resumes on
 * /pricing; signed-in visitors go straight to /api/billing/checkout.
 * No new checkout is built here — this only points at the existing one.
 */
export default function OfferCta({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  const { isSignedIn } = useClerkAuth();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleCheckout = useCallback(async () => {
    const plan = PLANS.creator_beta;
    if (!isSignedIn) {
      track("signup_started", { source: "website-in-a-week", plan: plan.id });
      // Remember the choice across the sign-in redirect so checkout resumes
      // instead of dropping the visitor back empty-handed.
      savePendingPlanCheckout(plan.id);
      // redirect_url (not redirect) — sign-in only honors redirect_url.
      window.location.href = pricingGuestCheckoutUrl();
      return;
    }
    track("checkout_started", { plan: plan.id, source: "website-in-a-week" });
    setIsLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/billing/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planId: plan.id }),
      });
      const data = await res.json();
      if (data.url) {
        window.location.href = data.url;
      } else if (data.setup_required) {
        // A plan whose Stripe price is not yet provisioned returns 501 with
        // server-config detail — surface a clean customer-facing state.
        setError(
          `${plan.name} is not available for checkout yet. Please try again soon or contact support@litlabs.net.`,
        );
      } else {
        setError(data.error || "Failed to start checkout");
      }
    } catch {
      setError("Network error during checkout");
    } finally {
      setIsLoading(false);
    }
  }, [isSignedIn]);

  return (
    <span className="inline-flex flex-col items-start gap-2">
      <button type="button" className={className} disabled={isLoading} onClick={handleCheckout}>
        {children}
      </button>
      {error ? (
        <span role="alert" className="max-w-sm text-sm font-semibold text-red-700">
          {error}
        </span>
      ) : null}
    </span>
  );
}
