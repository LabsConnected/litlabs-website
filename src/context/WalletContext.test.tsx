import { render, screen, waitFor } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { WalletProvider, useWallet } from "./WalletContext";

// 2026-12-03 Studio reliability audit: a brief isLoaded=false tick for an
// already-signed-in user (Fast Refresh remount, Clerk re-sync, etc.) must
// never wipe a real balance to a misleading 0 — only a CONFIRMED sign-out
// (isLoaded=true, isSignedIn=false) may do that.
const mockAuthState = vi.hoisted(() => ({ isLoaded: true, isSignedIn: true }));

vi.mock("@/hooks/useClerkAuth", () => ({
  useClerkAuth: () => mockAuthState,
}));

function Consumer() {
  const { balance, isError } = useWallet();
  return (
    <div>
      <span data-testid="balance">{balance}</span>
      <span data-testid="error">{String(isError)}</span>
    </div>
  );
}

describe("WalletContext — auth-loading transitions", () => {
  beforeEach(() => {
    mockAuthState.isLoaded = true;
    mockAuthState.isSignedIn = true;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ balance: 500 }),
      }),
    );
  });

  it("does not reset a loaded balance to 0 when isLoaded briefly goes false for a still-signed-in user", async () => {
    const { rerender } = render(
      <WalletProvider>
        <Consumer />
      </WalletProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("balance").textContent).toBe("500"));

    // Simulate a remount-induced re-run of the effect where Clerk briefly
    // reports "not loaded yet" while the user is in fact still signed in.
    mockAuthState.isLoaded = false;
    rerender(
      <WalletProvider>
        <Consumer />
      </WalletProvider>,
    );

    // Must still show the last known balance, not the misleading default.
    expect(screen.getByTestId("balance").textContent).toBe("500");
  });

  it("does reset to 0 once Clerk confirms the user is actually signed out", async () => {
    const { rerender } = render(
      <WalletProvider>
        <Consumer />
      </WalletProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("balance").textContent).toBe("500"));

    mockAuthState.isLoaded = true;
    mockAuthState.isSignedIn = false;
    rerender(
      <WalletProvider>
        <Consumer />
      </WalletProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("balance").textContent).toBe("0"));
  });
});
