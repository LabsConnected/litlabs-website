"use client";

import { brand, color } from "@/lib/design/litt-tokens";
import { SignUp } from "@clerk/nextjs";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { Suspense, useEffect, useState } from "react";
import {
  getSafeRedirectUrl,
  redirectPreservingAuthUrl,
} from "@/lib/safe-redirect-url";
import { SignupTracker } from "../SignupTracker";
import AuthSubmitWatchdog from "@/components/AuthSubmitWatchdog";
import { useClerkAuth } from "@/hooks/useClerkAuth";
import {
  formatBits,
  getPlanCreditAllowance,
} from "@/config/plan-entitlements";

/**
 * Mirrors /sign-in: preserves the `redirect_url` query parameter (used by
 * OAuth flows and deep links) instead of always dropping new users in
 * /studio. Validated via getSafeRedirectUrl — an unvalidated redirect_url
 * would be an open redirect.
 */
function SignUpContent() {
  const searchParams = useSearchParams();
  const redirectUrl = getSafeRedirectUrl(searchParams.get("redirect_url"));
  const { isLoaded, isSignedIn } = useClerkAuth();
  const [continuing, setContinuing] = useState(false);

  // Clerk can reload this page during its development-instance handshake.
  // Persist the transition marker for that reload so the user never returns
  // to a blank heading while the account/session is being created.
  useEffect(() => {
    const startedAt = Number(
      window.sessionStorage.getItem("litt-signup-transition-started-at"),
    );
    if (startedAt && Date.now() - startedAt < 60000) {
      setContinuing(true);
    }
  }, []);

  useEffect(() => {
    if (isSignedIn) {
      window.sessionStorage.removeItem("litt-signup-transition-started-at");
      return;
    }
    if (!continuing) return;
    const timer = window.setTimeout(() => {
      window.sessionStorage.removeItem("litt-signup-transition-started-at");
      setContinuing(false);
    }, 60000);
    return () => window.clearTimeout(timer);
  }, [continuing, isSignedIn]);

  const showTransition = continuing || (isLoaded && isSignedIn);

  return (
    <div
      className="min-h-dvh flex items-center justify-center px-4 py-8"
      style={{ backgroundColor: "#0f0f14" }}
    >
      <SignupTracker />
      <div className="w-full max-w-sm">
        <div className="text-center mb-8">
          <h1
            className="text-xl font-black tracking-tight mb-1"
            style={{ color: "#e2e8f0" }}
          >
            Create your free LiTT account
          </h1>
          <p className="text-xs opacity-70" style={{ color: "#94a3b8" }}>
            Start with {formatBits(getPlanCreditAllowance("starter"))} LiTTBits. No credit card required.
          </p>
          <p
            className="text-[11px] mt-2 leading-relaxed opacity-60"
            style={{ color: "#94a3b8" }}
          >
            Verify your email, land in Studio, and give LiTT your first
            mission — you&apos;ll be building in under two minutes.
          </p>
        </div>

        {showTransition && (
          <div
            role="status"
            aria-live="polite"
            data-testid="signup-transition-status"
            className="mb-4 flex items-center gap-3 rounded-xl px-4 py-3 text-left"
            style={{ backgroundColor: "#102016", border: "1px solid #245c36" }}
          >
            <span
              aria-hidden="true"
              className="h-5 w-5 shrink-0 animate-spin rounded-full border-2 border-[#2fbf5a]/30 border-t-[#2fbf5a]"
            />
            <span>
              <span className="block text-sm font-bold" style={{ color: "#e2e8f0" }}>
                {isSignedIn ? "Account ready — opening Studio…" : "Creating your account…"}
              </span>
              <span className="block text-xs leading-relaxed" style={{ color: "#94a3b8" }}>
                Keep this tab open. Studio can take a few seconds the first time it loads.
              </span>
            </span>
          </div>
        )}

        <AuthSubmitWatchdog
          label="Sign-up"
          onStuck={() => {
            window.sessionStorage.removeItem("litt-signup-transition-started-at");
            setContinuing(false);
          }}
        >
        <div
          className="rounded-xl p-1"
          style={{ backgroundColor: "#1a1a24", border: "1px solid #2a2a3a" }}
          onSubmitCapture={() => {
            window.sessionStorage.setItem(
              "litt-signup-transition-started-at",
              String(Date.now()),
            );
            setContinuing(true);
          }}
        >
          <SignUp
            forceRedirectUrl={redirectUrl}
            fallbackRedirectUrl="/studio"
            // Symmetric hop: a visitor who arrived here carrying a return
            // path and clicks "Sign in" instead keeps it (FR-073).
            signInUrl={redirectPreservingAuthUrl("/sign-in", redirectUrl)}
            appearance={{
              elements: {
                header: { display: "none" },
                rootBox: { width: "100%" },
                cardBox: { width: "100%", maxWidth: "100%" },
                formButtonPrimary: {
                  backgroundColor: brand.primary.DEFAULT,
                  color: color.text.onPrimary,
                  border: "none",
                  fontSize: "13px",
                  fontWeight: "bold",
                  borderRadius: "8px",
                },
                formFieldInput: {
                  backgroundColor: "#0f0f14",
                  border: "1px solid #2a2a3a",
                  color: "#e2e8f0",
                  borderRadius: "8px",
                },
                footerActionLink: { color: brand.primary.DEFAULT },
                headerTitle: { color: "#e2e8f0" },
                headerSubtitle: { color: "#94a3b8" },
                socialButtonsBlockButton: {
                  border: "1px solid #2a2a3a",
                  backgroundColor: "transparent",
                  borderRadius: "8px",
                },
                card: { backgroundColor: "transparent", boxShadow: "none" },
                formFieldLabel: { color: "#94a3b8", fontSize: "12px" },
                identityPreviewText: { color: "#e2e8f0" },
                alternativeMethodsBlockButton: {
                  border: "1px solid #2a2a3a",
                  color: "#94a3b8",
                  borderRadius: "8px",
                },
              },
              variables: {
                colorPrimary: brand.primary.DEFAULT,
                colorBackground: "#1a1a24",
                colorForeground: "#e2e8f0",
                colorMutedForeground: "#94a3b8",
                colorInput: "#0f0f14",
                colorInputForeground: "#e2e8f0",
                borderRadius: "8px",
                fontFamily: "system-ui, -apple-system, sans-serif",
              },
            }}
          />
        </div>
        </AuthSubmitWatchdog>

        <div className="text-center mt-5 space-y-2">
          <p className="text-[11px] opacity-60" style={{ color: "#94a3b8" }}>
            By signing up you agree to our{" "}
            <Link
              href="/terms"
              className="hover:opacity-100 transition-opacity underline"
              style={{ color: "#94a3b8" }}
            >
              Terms
            </Link>{" "}
            and{" "}
            <Link
              href="/privacy"
              className="hover:opacity-100 transition-opacity underline"
              style={{ color: "#94a3b8" }}
            >
              Privacy Policy
            </Link>
            .
          </p>
          <div>
            <Link
              href="/"
              className="text-[11px] opacity-70 hover:opacity-100 transition-opacity"
              style={{ color: "#94a3b8", textDecoration: "none" }}
            >
              ← Back to Home
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function SignUpPage() {
  return (
    <Suspense
      fallback={
        <div
          role="status"
          className="flex min-h-dvh items-center justify-center px-4 text-center text-sm font-semibold"
          style={{ backgroundColor: "#0f0f14", color: "#e2e8f0" }}
        >
          Loading sign-up…
        </div>
      }
    >
      <SignUpContent />
    </Suspense>
  );
}
