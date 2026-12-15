/**
 * The ONE formatting path for LiTTBits balance display (FR-054).
 *
 * Authoritative sources, by purpose:
 *   - DISPLAY: the `get_user_balances` RPC, read through
 *     `getCreditBalances()` (src/lib/wallet-ledger.ts) and served by
 *     `GET /api/wallet`. Every surface renders from `WalletContext`,
 *     which is fed by that endpoint only, and formats through
 *     `getWalletDisplay()` here — so the header, Studio nav, Studio
 *     status popover, wallet page and Settings all show the same value
 *     for the same account at the same moment.
 *   - GATING/SETTLEMENT: the `reserve_bits` RPC (src/lib/agent-billing.ts)
 *     decides whether a run may proceed and settles charges against the
 *     ledger. It is never a display source, and display code must never
 *     read it — the two RPCs answer different questions and can
 *     legitimately differ mid-run.
 *
 * Display rules (applied here, nowhere else):
 *   - While the wallet fetch is in flight, the state is "loading" —
 *     surfaces render a placeholder, never the initial numeric 0.
 *   - When the fetch failed, the state is "error" — surfaces render an
 *     explicit unavailable marker, never a confident 0.
 *   - A billing-exempt (owner) account renders the server-provided
 *     `displayBalance` ("DEV ∞") instead of the raw bucket total.
 *   - Otherwise the resolved numeric balance, locale-formatted, with a
 *     compact form for narrow surfaces.
 */

export interface WalletDisplayState {
  balance: number;
  /** Server-provided exempt label ("DEV ∞"); undefined for normal accounts. */
  displayBalance?: string;
  isLoading?: boolean;
  isError?: boolean;
  billingExempt?: boolean;
}

export type WalletDisplay =
  | { kind: "loading" }
  | { kind: "error" }
  | {
      kind: "value";
      /** Full form: "8,573" or "DEV ∞". */
      text: string;
      /** Narrow-surface form: "8.6k" / "500" / "DEV ∞". */
      compact: string;
      /** True when the value is the billing-exempt label, not a number. */
      exempt: boolean;
      /** The resolved numeric balance behind the display (0 for exempt labels is not implied — this is the raw bucket total). */
      balance: number;
    };

export function getWalletDisplay(state: WalletDisplayState): WalletDisplay {
  if (state.isLoading) return { kind: "loading" };
  if (state.isError) return { kind: "error" };
  const exempt = Boolean(state.billingExempt) || state.displayBalance !== undefined;
  if (state.displayBalance !== undefined) {
    return {
      kind: "value",
      text: state.displayBalance,
      compact: state.displayBalance,
      exempt,
      balance: state.balance,
    };
  }
  const balance = typeof state.balance === "number" ? state.balance : 0;
  return {
    kind: "value",
    text: balance.toLocaleString(),
    compact: balance >= 1000 ? `${(balance / 1000).toFixed(1)}k` : `${balance}`,
    exempt: false,
    balance,
  };
}
