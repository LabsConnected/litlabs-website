import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import CommandStudioNav from "./CommandStudioNav";

/**
 * Slice-1 rail cleanup: logo, breakpoint, scroll region, and the
 * More-drawer's expanded-width offset. Mounting into the live
 * CommandStudio tree is covered separately in CommandStudio.shell.test.tsx.
 */
vi.mock("@/context/WalletContext", () => ({
  useWallet: () => ({
    balance: 0,
    balances: { monthly: 0, purchased: 0, beta_promotional: 0, starter: 0 },
    claimed: false,
    isLoading: false,
    isClaiming: false,
    isError: false,
    billingExempt: true,
    displayBalance: "DEV ∞",
    claim: async () => false,
    refresh: async () => {},
  }),
}));

function renderNav(active: "studio" | "create" | "assets" | "agents" | "missions" | "more" = "studio") {
  return render(<CommandStudioNav active={active} onSelect={vi.fn()} onSelectMoreMode={vi.fn()} />);
}

describe("CommandStudioNav — rail visual cleanup", () => {
  it("renders the brand logo exactly once, above the nav items", () => {
    renderNav();
    const logoLinks = screen.getAllByRole("link", { name: "LiTTree LabStudios home" });
    expect(logoLinks).toHaveLength(1);
  });

  it("is hidden below the lg breakpoint (1024px), not the old md (768px)", () => {
    renderNav();
    const nav = screen.getByRole("navigation", { name: "Studio navigation" });
    expect(nav.className).toMatch(/\blg:flex\b/);
    expect(nav.className).not.toMatch(/\bmd:flex\b/);
  });

  it("keeps every nav item reachable via its own scroll region, with the scrollbar hidden", () => {
    renderNav();
    const studioButton = screen.getByRole("button", { name: "Studio" });
    const scrollRegion = studioButton.closest('[class*="overflow-y-auto"]');
    expect(scrollRegion).toBeTruthy();
  });

  it("scroll region stays overflow-x visible so hover tooltips aren't clipped (regression — caught live, not in jsdom)", () => {
    // Per the CSS overflow spec, setting only overflow-y to a
    // non-visible value makes the browser compute overflow-x as
    // "auto" too, which clips every tooltip (position: absolute;
    // left-full). jsdom doesn't model real clipping, so this only
    // guards the className; the live staging screenshot is what
    // actually caught the bug this guards against.
    renderNav();
    const studioButton = screen.getByRole("button", { name: "Studio" });
    const scrollRegion = studioButton.closest('[class*="overflow-y-auto"]') as HTMLElement;
    expect(scrollRegion.className).toMatch(/\boverflow-x-visible\b/);
  });

  it("More drawer offsets by the collapsed width when collapsed", () => {
    renderNav();
    fireEvent.click(screen.getByLabelText("More"));
    const drawer = screen.getByText("More tools").closest("div.fixed") as HTMLElement;
    expect(drawer.style.left).toBe("var(--studio-nav-w)");
  });

  it("More drawer offsets by the expanded width once the rail is expanded (regression)", () => {
    renderNav();
    fireEvent.click(screen.getByTestId("studio-nav-collapse"));
    fireEvent.click(screen.getByLabelText("More"));
    const drawer = screen.getByText("More tools").closest("div.fixed") as HTMLElement;
    expect(drawer.style.left).toBe("var(--studio-nav-w-expanded)");
  });

  it("rail width itself switches to the same expanded token, no hardcoded 232", () => {
    renderNav();
    const nav = screen.getByRole("navigation", { name: "Studio navigation" });
    expect(nav.style.width).toBe("var(--studio-nav-w)");
    fireEvent.click(screen.getByTestId("studio-nav-collapse"));
    expect(nav.style.width).toBe("var(--studio-nav-w-expanded)");
  });
});
