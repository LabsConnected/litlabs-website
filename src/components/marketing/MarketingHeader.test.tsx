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
    // only the label carries text. The first five rows are the nav
    // items in the pinned order; the auth section follows them
    // (pinned separately below).
    expect(links.slice(0, EXPECTED_ORDER.length).map((l) => l.textContent?.trim() ?? "")).toEqual(
      EXPECTED_ORDER,
    );
    expect(
      within(mobileNav).getByRole("link", { name: /Docs/ }),
      "Docs must appear in the mobile nav",
    ).toHaveAttribute("href", "/docs");
  });
});

// Landing V8 staging verify (2027-01-01): the mobile hamburger
// measured 35.75x35.75px on staging, below the 44px touch-target
// bar, even though it carried h-11 w-11 — rem-based sizing shrinks
// with the root font size. Pin explicit px sizing so the target
// stays at least 44x44px regardless of root font scaling.
describe("MarketingHeader mobile menu button touch target", () => {
  it("keeps the hamburger at least 44x44px with explicit px sizing", () => {
    render(<MarketingHeader />);
    const button = screen.getByRole("button", { name: "Open menu" });
    expect(button.className).toContain("h-[44px]");
    expect(button.className).toContain("min-h-[44px]");
    expect(button.className).toContain("w-[44px]");
    expect(button.className).toContain("min-w-[44px]");
    expect(button.className).not.toMatch(/(^|\s)h-11(\s|$)/);
    expect(button.className).not.toMatch(/(^|\s)w-11(\s|$)/);
  });
});

// Visitor fix (2026-12-17): the header's "Sign in" link is hidden on
// phones and the mobile menu carried no auth rows, so a signed-out
// phone visitor could not reach sign-in from the menu at all. The
// mobile menu now ends with an auth section mirroring the header's
// own states.
describe("MarketingHeader mobile menu auth rows", () => {
  afterEach(() => {
    authState.isLoaded = true;
    authState.isSignedIn = false;
  });

  async function openMenu() {
    render(<MarketingHeader />);
    fireEvent.click(screen.getByRole("button", { name: "Open menu" }));
    return screen.findByLabelText("Mobile navigation");
  }

  it("signed-out: mobile menu offers Sign in and Start free rows", async () => {
    authState.isLoaded = true;
    authState.isSignedIn = false;
    const mobileNav = await openMenu();
    expect(within(mobileNav).getByRole("link", { name: /Sign in/ })).toHaveAttribute("href", "/sign-in");
    expect(within(mobileNav).getByRole("link", { name: /Start free/ })).toHaveAttribute("href", "/sign-up");
    expect(within(mobileNav).queryByRole("link", { name: /Open Studio/ })).toBeNull();
  });

  it("signed-in: mobile menu offers Open Studio and no signed-out rows", async () => {
    authState.isLoaded = true;
    authState.isSignedIn = true;
    const mobileNav = await openMenu();
    expect(within(mobileNav).getByRole("link", { name: /Open Studio/ })).toHaveAttribute("href", "/studio");
    expect(within(mobileNav).queryByRole("link", { name: /Sign in/ })).toBeNull();
    expect(within(mobileNav).queryByRole("link", { name: /Start free/ })).toBeNull();
  });

  it("loading: mobile menu renders no auth rows at all", async () => {
    authState.isLoaded = false;
    authState.isSignedIn = false;
    const mobileNav = await openMenu();
    expect(within(mobileNav).queryByTestId("mobile-auth-section")).toBeNull();
    expect(within(mobileNav).queryByRole("link", { name: /Sign in/ })).toBeNull();
    expect(within(mobileNav).queryByRole("link", { name: /Open Studio/ })).toBeNull();
  });

  it("tapping a mobile auth row closes the menu", async () => {
    authState.isLoaded = true;
    authState.isSignedIn = false;
    const mobileNav = await openMenu();
    fireEvent.click(within(mobileNav).getByRole("link", { name: /Sign in/ }));
    expect(screen.queryByLabelText("Mobile navigation")).toBeNull();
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
