/**
 * FR-073 — the sign-up page is where the pricing guest-checkout chain
 * either survives or dies for a first-time visitor. When the page is
 * reached carrying `redirect_url` (the sign-in page's cross-link now
 * preserves it), <SignUp> must force-redirect back to that target after
 * registration — /pricing, where the pending-plan resume fires — and
 * the reverse "Sign in" cross-link must carry the same target.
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

vi.mock("../SignupTracker", () => ({
  SignupTracker: () => null,
}));

import SignUpPage from "./page";

describe("sign-up page return path (FR-073)", () => {
  it("force-redirects a pricing arrival back to /pricing after registration", () => {
    navigation.search = "redirect_url=/pricing";
    render(<SignUpPage />);

    expect(clerk.signUpProps).not.toBeNull();
    expect(clerk.signUpProps?.forceRedirectUrl).toBe("/pricing");
    expect(clerk.signUpProps?.fallbackRedirectUrl).toBe("/studio");
  });

  it("carries the return path onto the reverse sign-in cross-link", () => {
    navigation.search = "redirect_url=/pricing";
    render(<SignUpPage />);

    const signInUrl = new URL(
      String(clerk.signUpProps?.signInUrl),
      "https://www.litlabs.net",
    );
    expect(signInUrl.pathname).toBe("/sign-in");
    expect(signInUrl.searchParams.get("redirect_url")).toBe("/pricing");
  });

  it("keeps the plain /studio landing and bare sign-in link with no return path", () => {
    navigation.search = "";
    render(<SignUpPage />);

    expect(clerk.signUpProps?.forceRedirectUrl).toBe("/studio");
    expect(clerk.signUpProps?.signInUrl).toBe("/sign-in");
  });
});
