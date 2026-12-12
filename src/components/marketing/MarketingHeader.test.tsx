import { render, screen, within, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

// Controllable Clerk session state. Defaults match the original fixed
// mock (loaded, signed out) so the nav-order tests below run against
// exactly the session they were written for.
const authState = vi.hoisted(() => ({ isLoaded: true, isSignedIn: false }));

vi.mock("@/hooks/useClerkAuth", () => ({
  useClerkAuth: () => authState,
}));

// The signed-in identity controls (avatar/name menu + balance badge)
// are ClerkAuth.tsx's — stub them so this suite pins the header's own
// contract (WHEN they render), not their internals.
vi.mock("@/components/ClerkAuth", () => ({
  NavAuth: () => <div data-testid="nav-auth" />,
  UsageBadge: () => <div data-testid="usage-badge" />,
}));

vi.mock("@/lib/analytics", () => ({
  track: vi.fn(),
}));

vi.mock("./BrandMark", () => ({
  default: () => <span data-testid="brand-mark" />,
}));

import MarketingHeader from "./MarketingHeader";

// Nav order: AI Chat · CLI · Business Services · Pricing · Docs.
// Studio was removed from the nav (Larry, 2026-12-11) because the
// header's "Open Studio" / "Start free" button is already the one
// Studio door — a Studio nav row only repeated it. Labels and hrefs
// must match.
const EXPECTED_ORDER = ["AI Chat", "CLI", "Business Services", "Pricing", "Docs"];

const EXPECTED_HREFS = ["/chat", "/cli", "/#business-services", "/pricing", "/docs"];

describe("MarketingHeader nav order", () => {
  it("renders the desktop nav with exactly the required items", () => {
    render(<MarketingHeader />);
    const nav = screen.getByLabelText("Primary navigation");
    const links = within(nav).getAllByRole("link");
    expect(links.map((l) => l.textContent)).toEqual(EXPECTED_ORDER);
    expect(links.map((l) => l.getAttribute("href"))).toEqual(EXPECTED_HREFS);
  });

  it("links Docs to the public /docs route", () => {
    render(<MarketingHeader />);
    const link = screen.getByRole("link", { name: "Docs" });
    expect(link.getAttribute("href")).toBe("/docs");
  });

  it("renders the mobile menu in the same order", async () => {
    render(<MarketingHeader />);
    fireEvent.click(screen.getByRole("button", { name: "Open menu" }));
    const mobileNav = await screen.findByLabelText("Mobile navigation");
    const links = within(mobileNav).getAllByRole("link");
    // Mobile rows render an icon chip, the label, and a chevron;
    // only the label carries text.
    expect(links.map((l) => l.textContent?.trim() ?? "")).toEqual(
      EXPECTED_ORDER,
    );
    expect(
      within(mobileNav).getByRole("link", { name: /Docs/ }),
      "Docs must appear in the mobile nav",
    ).toHaveAttribute("href", "/docs");
  });
});

// FR-061 (staging acceptance, 2026-12-05): a signed-in user on a public
// page saw only nav links + the "Open Studio" CTA — no avatar, name or
// balance — while the in-app header showed all three for the same
// session. The public header's signed-in branch must render the same
// identity controls the in-app header uses (NavAuth + UsageBadge).
describe("MarketingHeader auth state (FR-061)", () => {
  afterEach(() => {
    authState.isLoaded = true;
    authState.isSignedIn = false;
  });

  it("signed-in: renders the identity control, balance badge and Open Studio — not the signed-out CTAs", () => {
    authState.isLoaded = true;
    authState.isSignedIn = true;
    render(<MarketingHeader />);
    expect(screen.getByTestId("nav-auth")).toBeTruthy();
    expect(screen.getByTestId("usage-badge")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Open Studio/ })).toHaveAttribute("href", "/studio");
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
    expect(screen.queryByRole("link", { name: /Start free/ })).toBeNull();
  });

  it("signed-out: renders Sign in / Start free and no identity controls", () => {
    authState.isLoaded = true;
    authState.isSignedIn = false;
    render(<MarketingHeader />);
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/sign-in");
    expect(screen.getByRole("link", { name: /Start free/ })).toHaveAttribute("href", "/sign-up");
    expect(screen.queryByTestId("nav-auth")).toBeNull();
    expect(screen.queryByTestId("usage-badge")).toBeNull();
    expect(screen.queryByRole("link", { name: /Open Studio/ })).toBeNull();
  });

  it("loading: asserts neither state — no identity controls and no signed-out CTAs", () => {
    authState.isLoaded = false;
    authState.isSignedIn = false;
    render(<MarketingHeader />);
    expect(screen.queryByTestId("nav-auth")).toBeNull();
    expect(screen.queryByTestId("usage-badge")).toBeNull();
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
    expect(screen.queryByRole("link", { name: /Start free/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /Open Studio/ })).toBeNull();
  });
});
