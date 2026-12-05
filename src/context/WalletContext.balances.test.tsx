import { render, screen, waitFor } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { WalletProvider, useWallet } from "./WalletContext";

/**
 * FR-054: WalletContext carries the per-bucket breakdown from the same
 * /api/wallet response as the headline balance, so Settings can render
 * its balance tiles from this one feed instead of a second endpoint
 * whose fallback zeros disagreed with every other surface.
 */
const mockAuthState = vi.hoisted(() => ({ isLoaded: true, isSignedIn: true }));

vi.mock("@/hooks/useClerkAuth", () => ({
  useClerkAuth: () => mockAuthState,
}));

function Consumer() {
  const { balance, balances } = useWallet();
  return (
    <div>
      <span data-testid="balance">{balance}</span>
      <span data-testid="monthly">{balances.monthly}</span>
      <span data-testid="starter">{balances.starter}</span>
      <span data-testid="purchased">{balances.purchased}</span>
      <span data-testid="beta">{balances.beta_promotional}</span>
    </div>
  );
}

describe("WalletContext — balances breakdown (FR-054)", () => {
  beforeEach(() => {
    mockAuthState.isLoaded = true;
    mockAuthState.isSignedIn = true;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          balance: 8573,
          balances: { monthly: 7500, purchased: 0, beta_promotional: 0, starter: 1073 },
          last_claim_date: null,
        }),
      }),
    );
  });

  it("exposes the bucket breakdown from the same response as the total", async () => {
    render(
      <WalletProvider>
        <Consumer />
      </WalletProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("balance").textContent).toBe("8573"));
    expect(screen.getByTestId("monthly").textContent).toBe("7500");
    expect(screen.getByTestId("starter").textContent).toBe("1073");
    expect(screen.getByTestId("purchased").textContent).toBe("0");
    expect(screen.getByTestId("beta").textContent).toBe("0");
  });
});
