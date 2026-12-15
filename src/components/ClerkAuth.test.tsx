import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

/**
 * FR-061 round-2 (staging acceptance, 2026-12-05): at a narrow
 * viewport the signed-in public header showed the avatar control but
 * NO LiTTBits balance anywhere — the UsageBadge is hidden below the
 * md breakpoint and the account menu carried no figure. Two pins:
 *   1. UsageBadge renders through the ONE shared wallet formatter
 *      (FR-054) — the billing-exempt label and the error state, not a
 *      raw bucket total or a confident number on a failed fetch.
 *   2. The NavAuth account menu carries the balance at every width,
 *      so the figure is always reachable from the header avatar.
 */

// NavAuth self-renders a signed-out fallback unless a Clerk publishable
// key is configured at module load — set one before ClerkAuth imports.
vi.hoisted(() => {
  process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = "pk_test_clerk_auth";
});

const authState = vi.hoisted(() => ({ isLoaded: true, isSignedIn: true }));

vi.mock("@/hooks/useClerkAuth", () => ({
  useClerkAuth: () => authState,
}));

vi.mock("@clerk/nextjs", () => ({
  useUser: () => ({
    user: {
      firstName: "Acceptance",
      username: "acceptance",
      imageUrl: "",
    },
  }),
  useClerk: () => ({ signOut: vi.fn(async () => undefined) }),
  SignInButton: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/context/ProfileContext", () => ({
  useProfile: () => ({
    profile: { displayName: "Acceptance", username: "acceptance", avatarUrl: null },
  }),
}));

const mockWallet = vi.hoisted(() => ({
  state: {
    balance: 0,
    balances: { monthly: 0, purchased: 0, beta_promotional: 0, starter: 0 },
    claimed: false,
    isLoading: false,
    isClaiming: false,
    isError: false,
    billingExempt: false,
    displayBalance: undefined as string | undefined,
    claim: async () => false,
    refresh: async () => {},
  },
}));

vi.mock("@/context/WalletContext", () => ({
  useWallet: () => mockWallet.state,
}));

import { NavAuth, UsageBadge } from "./ClerkAuth";

function setWallet(partial: Partial<(typeof mockWallet)["state"]>) {
  mockWallet.state = { ...mockWallet.state, ...partial };
}

describe("UsageBadge wallet formatter (FR-054/FR-061)", () => {
  it("shows the resolved numeric balance for a normal account", () => {
    setWallet({ balance: 8573, isLoading: false, isError: false, billingExempt: false, displayBalance: undefined });
    render(<UsageBadge accentColor="#B6FF4A" />);
    expect(screen.getByTitle("Your AI credits balance").textContent).toContain("8,573");
  });

  it("shows the billing-exempt label, not the raw bucket total", () => {
    setWallet({ balance: 12345, isLoading: false, isError: false, billingExempt: true, displayBalance: "DEV ∞" });
    render(<UsageBadge accentColor="#B6FF4A" />);
    const badge = screen.getByTitle("Your AI credits balance");
    expect(badge.textContent).toContain("DEV ∞");
    expect(badge.textContent).not.toContain("12,345");
  });

  it("shows an unavailable marker on a failed fetch, never a confident number", () => {
    setWallet({ balance: 8573, isLoading: false, isError: true, billingExempt: false, displayBalance: undefined });
    render(<UsageBadge accentColor="#B6FF4A" />);
    const badge = screen.getByTitle("Your AI credits balance");
    expect(badge.textContent).toContain("--");
    expect(badge.textContent).not.toContain("8,573");
  });

  it("shows the loading placeholder while the wallet resolves", () => {
    setWallet({ balance: 0, isLoading: true, isError: false, billingExempt: false, displayBalance: undefined });
    render(<UsageBadge accentColor="#B6FF4A" />);
    expect(screen.getByTitle("Your AI credits balance").textContent).toContain("—");
  });
});

describe("NavAuth account-menu balance (FR-061 round-2)", () => {
  it("carries the balance in the account menu so it is reachable at any width", () => {
    setWallet({ balance: 8513, isLoading: false, isError: false, billingExempt: false, displayBalance: undefined });
    render(<NavAuth linkColor="#B6FF4A" />);
    fireEvent.click(screen.getByRole("button", { name: "Profile menu" }));
    const row = screen.getByTestId("nav-auth-balance");
    expect(row.textContent).toContain("8,513 LiTTBits");
  });

  it("shows the exempt label in the account menu for the owner account", () => {
    setWallet({ balance: 999, isLoading: false, isError: false, billingExempt: true, displayBalance: "DEV ∞" });
    render(<NavAuth linkColor="#B6FF4A" />);
    fireEvent.click(screen.getByRole("button", { name: "Profile menu" }));
    expect(screen.getByTestId("nav-auth-balance").textContent).toContain("DEV ∞ LiTTBits");
  });

  it("shows unavailable in the account menu on a failed fetch", () => {
    setWallet({ balance: 0, isLoading: false, isError: true, billingExempt: false, displayBalance: undefined });
    render(<NavAuth linkColor="#B6FF4A" />);
    fireEvent.click(screen.getByRole("button", { name: "Profile menu" }));
    expect(screen.getByTestId("nav-auth-balance").textContent).toContain("LiTTBits unavailable");
  });
});
