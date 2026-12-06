/**
 * FR-073 — the sign-in page must hand Clerk a sign-up cross-link that
 * carries the validated return path. A bare "/sign-up" drops
 * `redirect_url`, so a first-time visitor who arrived from /pricing to
 * buy a plan would finish registering and land in /studio with the
 * pending checkout never resumed.
 */
import { describe, it, expect, vi } from "vitest";
import { render } from "@testing-library/react";
import * as React from "react";

const clerk = vi.hoisted(() => ({
  signInProps: null as Record<string, unknown> | null,
}));
const navigation = vi.hoisted(() => ({
  search: "",
}));

vi.mock("@clerk/nextjs", () => ({
  SignIn: (props: Record<string, unknown>) => {
    clerk.signInProps = props;
    return null;
  },
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(navigation.search),
}));

import SignInPage from "./page";

describe("sign-in page auth cross-link (FR-073)", () => {
  it("carries redirect_url=/pricing onto the sign-up link", () => {
    navigation.search = "redirect_url=/pricing";
    render(<SignInPage />);

    expect(clerk.signInProps).not.toBeNull();
    expect(clerk.signInProps?.forceRedirectUrl).toBe("/pricing");
    const signUpUrl = new URL(
      String(clerk.signInProps?.signUpUrl),
      "https://www.litlabs.net",
    );
    expect(signUpUrl.pathname).toBe("/sign-up");
    expect(signUpUrl.searchParams.get("redirect_url")).toBe("/pricing");
  });

  it("keeps the bare sign-up link when there is no return path to carry", () => {
    navigation.search = "";
    render(<SignInPage />);

    expect(clerk.signInProps?.forceRedirectUrl).toBe("/studio");
    expect(clerk.signInProps?.signUpUrl).toBe("/sign-up");
  });

  it("does not carry an attacker-supplied redirect onto the sign-up link", () => {
    navigation.search = "redirect_url=https%3A%2F%2Fevil.com";
    render(<SignInPage />);

    // The validator falls back to /studio, and the default is not carried.
    expect(clerk.signInProps?.forceRedirectUrl).toBe("/studio");
    expect(clerk.signInProps?.signUpUrl).toBe("/sign-up");
  });
});
