import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import CommandStudioNav from "./CommandStudioNav";

/**
 * FR-054 surface consistency: the Studio nav footer used to render the
 * raw numeric balance only — it flashed "0" before /api/wallet resolved
 * and showed the owner a bucket total while the app header showed
 * "DEV ∞". It now renders through the shared wallet formatter, like
 * every other surface.
 */
const mockWallet = vi.hoisted(() => ({
  state: {
    balance: 0,
    balances: { monthly: 0, purchased: 0, beta_promotional: 0, starter: 0 },
    claimed: false,
    isLoading: true,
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

vi.mock("@/hooks/useClerkAuth", () => ({
  useClerkAuth: () => ({ userId: "user_test", getToken: async () => null }),
}));

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: true,
    json: async () => ({ projects: [] }),
  })));
});

function renderNav() {
  return render(
    <CommandStudioNav
      active="studio"
      onSelect={vi.fn()}
      onSelectStage={vi.fn()}
      projectId={null}
      projectName={null}
      onSelectProject={vi.fn()}
    />,
  );
}

describe("CommandStudioNav wallet footer (FR-054)", () => {
  it("shows the billing-exempt label, not the raw bucket total", () => {
    mockWallet.state = {
      ...mockWallet.state,
      balance: 12345,
      isLoading: false,
      billingExempt: true,
      displayBalance: "DEV ∞",
    };
    renderNav();
    const link = screen.getByRole("link", { name: "View wallet" });
    expect(link.getAttribute("title")).toBe("LiTTBits: DEV ∞");
    expect(link.textContent).toContain("DEV ∞");
    expect(link.textContent).not.toContain("12,345");
  });

  it("never flashes 0 while the wallet is loading — shows a spinner, not a number", () => {
    mockWallet.state = {
      ...mockWallet.state,
      balance: 0,
      isLoading: true,
      billingExempt: false,
      displayBalance: undefined,
    };
    renderNav();
    const link = screen.getByRole("link", { name: "View wallet" });
    expect(link.textContent?.trim()).toBe("");
    expect(link.querySelector("svg.animate-spin")).toBeTruthy();
    expect(link.getAttribute("title")).toBe("LiTTBits");
  });

  it("shows the resolved numeric balance for a normal account", () => {
    mockWallet.state = {
      ...mockWallet.state,
      balance: 8573,
      isLoading: false,
      billingExempt: false,
      displayBalance: undefined,
    };
    renderNav();
    const link = screen.getByRole("link", { name: "View wallet" });
    expect(link.getAttribute("title")).toBe("LiTTBits: 8,573");
    expect(link.textContent).toContain("8.6k");
  });
});
