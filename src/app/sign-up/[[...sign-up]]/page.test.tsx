/**
 * Sign-up page auth cross-link + redirect preservation.
 *
 * Symmetric to the sign-in page's FR-073 contract: the sign-up page
 * preserves the validated `redirect_url` for its own post-signup
 * redirect, and hands Clerk a "Sign in" cross-link that carries the
 * same return path instead of dropping it.
 */
import { describe, it, expect, vi } from "vitest";
import { render } from "@testing-library/react";
import * as React from "react";

const clerk = vi.hoisted(() => ({
  signUpProps: null as Record<string, unknown> | null,
}));
const navigation = vi.hoisted(() => ({
  search: "",
}));

vi.mock("@clerk/nextjs", () => ({
  SignUp: (props: Record<string, unknown>) => {
    clerk.signUpProps = props;
    return null;
  },
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(navigation.search),
}));

vi.mock("@/hooks/useClerkAuth", () => ({
  useClerkAuth: () => ({ isLoaded: true, isSignedIn: false }),
}));

vi.mock("../SignupTracker", () => ({
  SignupTracker: () => null,
}));

vi.mock("@/components/AuthSubmitWatchdog", () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import SignUpPage from "./page";

describe("sign-up page auth cross-link", () => {
  it("carries redirect_url=/pricing onto its redirect and the sign-in link", () => {
    navigation.search = "redirect_url=/pricing";
    render(<SignUpPage />);

    expect(clerk.signUpProps).not.toBeNull();
    expect(clerk.signUpProps?.forceRedirectUrl).toBe("/pricing");
    const signInUrl = new URL(
      String(clerk.signUpProps?.signInUrl),
      "https://www.litlabs.net",
    );
    expect(signInUrl.pathname).toBe("/sign-in");
    expect(signInUrl.searchParams.get("redirect_url")).toBe("/pricing");
  });

  it("keeps the bare sign-in link when there is no return path to carry", () => {
    navigation.search = "";
    render(<SignUpPage />);

    expect(clerk.signUpProps?.forceRedirectUrl).toBe("/studio");
    expect(clerk.signUpProps?.signInUrl).toBe("/sign-in");
  });

  it("does not carry an attacker-supplied redirect onto the sign-in link", () => {
    navigation.search = "redirect_url=https%3A%2F%2Fevil.com";
    render(<SignUpPage />);

    expect(clerk.signUpProps?.forceRedirectUrl).toBe("/studio");
    expect(clerk.signUpProps?.signInUrl).toBe("/sign-in");
  });
});
