import { describe, it, expect } from "vitest";
import { getWalletDisplay } from "./wallet-display";

/**
 * FR-054 — one formatting path for every balance surface. These cases
 * pin the contract that made the production owner account disagree with
 * itself: an unresolved wallet must never render as a numeric 0, and a
 * billing-exempt account must render the server-provided "DEV ∞" label
 * on every surface, not the raw bucket total.
 */
describe("getWalletDisplay", () => {
  it("reports loading while the wallet fetch is in flight — never a 0 flash", () => {
    expect(getWalletDisplay({ balance: 0, isLoading: true }).kind).toBe("loading");
    expect(getWalletDisplay({ balance: 500, isLoading: true }).kind).toBe("loading");
  });

  it("reports error when the fetch failed — never a confident 0", () => {
    expect(getWalletDisplay({ balance: 0, isError: true }).kind).toBe("error");
  });

  it("renders the exempt label instead of the raw bucket total", () => {
    const d = getWalletDisplay({
      balance: 12345,
      displayBalance: "DEV ∞",
      billingExempt: true,
    });
    expect(d.kind).toBe("value");
    if (d.kind !== "value") throw new Error("expected value");
    expect(d.text).toBe("DEV ∞");
    expect(d.compact).toBe("DEV ∞");
    expect(d.exempt).toBe(true);
  });

  it("formats a resolved numeric balance with locale separators and a compact form", () => {
    const d = getWalletDisplay({ balance: 8573 });
    expect(d.kind).toBe("value");
    if (d.kind !== "value") throw new Error("expected value");
    expect(d.text).toBe("8,573");
    expect(d.compact).toBe("8.6k");
    expect(d.exempt).toBe(false);
  });

  it("shows a real resolved zero as 0 — only unresolved states hide the number", () => {
    const d = getWalletDisplay({ balance: 0, isLoading: false, isError: false });
    expect(d.kind).toBe("value");
    if (d.kind !== "value") throw new Error("expected value");
    expect(d.text).toBe("0");
    expect(d.compact).toBe("0");
  });

  it("loading wins over a stale exempt label from a previous account state", () => {
    expect(
      getWalletDisplay({ balance: 0, displayBalance: "DEV ∞", isLoading: true }).kind,
    ).toBe("loading");
  });
});
