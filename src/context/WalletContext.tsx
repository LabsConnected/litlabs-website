"use client";

import {
  createContext,
  useContext,
  useState,
  useEffect,
  ReactNode,
  useCallback,
} from "react";
import { useClerkAuth } from "@/hooks/useClerkAuth";

export interface WalletBalances {
  monthly: number;
  purchased: number;
  beta_promotional: number;
  /** One-time Starter remainder inside the monthly bucket (ACC-01 F6). */
  starter: number;
}

const EMPTY_BALANCES: WalletBalances = {
  monthly: 0,
  purchased: 0,
  beta_promotional: 0,
  starter: 0,
};

interface WalletContextType {
  balance: number;
  /**
   * Per-bucket breakdown from the same /api/wallet response as `balance`
   * (FR-054: one feed for every surface — Settings renders its balance
   * tiles from here, not from a second endpoint). All zeros until the
   * first successful fetch; gate rendering on isLoading/isError, exactly
   * like `balance`.
   */
  balances: WalletBalances;
  claimed: boolean;
  isLoading: boolean;
  isClaiming: boolean;
  /** True when the balance fetch failed — UI should show "unavailable" not 0 */
  isError: boolean;
  /** True when the user is billing-exempt (owner) — display "DEV ∞" */
  billingExempt: boolean;
  /** "DEV ∞" when billing-exempt, undefined otherwise */
  displayBalance?: string;
  claim: () => Promise<boolean>;
  refresh: () => Promise<void>;
}

const WalletContext = createContext<WalletContextType | undefined>(undefined);

function isSameDay(a: string | null | undefined, b: Date): boolean {
  if (!a) return false;
  const d = new Date(a);
  return (
    d.getFullYear() === b.getFullYear() &&
    d.getMonth() === b.getMonth() &&
    d.getDate() === b.getDate()
  );
}

export function WalletProvider({ children }: { children: ReactNode }) {
  const { isLoaded, isSignedIn } = useClerkAuth();
  const [balance, setBalance] = useState(0);
  const [balances, setBalances] = useState<WalletBalances>(EMPTY_BALANCES);
  const [claimed, setClaimed] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isClaiming, setIsClaiming] = useState(false);
  const [isError, setIsError] = useState(false);
  const [billingExempt, setBillingExempt] = useState(false);
  const [displayBalance, setDisplayBalance] = useState<string | undefined>(undefined);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/wallet");
      if (!res.ok) {
        if (res.status === 401) {
          setBalance(0);
          setBalances(EMPTY_BALANCES);
          setClaimed(false);
          setIsError(false);
          setBillingExempt(false);
          setDisplayBalance(undefined);
        } else {
          setIsError(true);
        }
        return;
      }
      const data = await res.json();
      setBalance(typeof data.balance === "number" ? data.balance : 0);
      setBalances({
        monthly: typeof data.balances?.monthly === "number" ? data.balances.monthly : 0,
        purchased: typeof data.balances?.purchased === "number" ? data.balances.purchased : 0,
        beta_promotional:
          typeof data.balances?.beta_promotional === "number" ? data.balances.beta_promotional : 0,
        starter: typeof data.balances?.starter === "number" ? data.balances.starter : 0,
      });
      setClaimed(isSameDay(data.last_claim_date, new Date()));
      setIsError(false);
      setBillingExempt(Boolean(data.billingExempt));
      setDisplayBalance(data.displayBalance);
    } catch {
      setIsError(true);
    } finally {
      setIsLoading(false);
    }
  }, []);

  const claim = useCallback(async () => {
    if (isClaiming || claimed) return false;
    setIsClaiming(true);
    try {
      const res = await fetch("/api/wallet", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "daily" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.error?.includes("already claimed")) setClaimed(true);
        if (data.disabled) setClaimed(true); // Daily bonus disabled
        return false;
      }
      setBalance(typeof data.balance === "number" ? data.balance : balance);
      setClaimed(true);
      return true;
    } catch {
      return false;
    } finally {
      setIsClaiming(false);
    }
  }, [balance, claimed, isClaiming]);

  useEffect(() => {
    // Delegate to refresh() for the initial load so the error-handling
    // contract is identical on first mount and on subsequent polls.
    // Previously the initial fetch swallowed errors (.catch(() => {})),
    // so a failed first load showed balance 0 instead of "Credit balance
    // unavailable." — the refresh callback already handles 401 (graceful
    // sign-out, not an error) vs 500/network (isError=true) correctly.
    //
    // Firing /api/wallet before auth initialization (or for anonymous
    // visitors) generated spurious 401s on every page load because
    // WalletProvider mounts in the (marketing) layout on public pages —
    // so wait for Clerk to finish loading before fetching at all.
    if (!isLoaded) return;

    // Reset to signed-out defaults only once Clerk has CONFIRMED there is
    // no signed-in user. Previously this branch also fired for `!isLoaded`
    // (not merely "not signed in" — "don't know yet"), so any remount or
    // Fast-Refresh re-run that briefly re-reports isLoaded=false for an
    // already-signed-in user wiped a real balance to a misleading 0
    // instead of leaving the last known value in place while Clerk
    // re-syncs (2026-12-03 Studio reliability audit).
    if (!isSignedIn) {
      setIsLoading(false);
      setBalance(0);
      setBalances(EMPTY_BALANCES);
      setClaimed(false);
      setIsError(false);
      setBillingExempt(false);
      setDisplayBalance(undefined);
      return;
    }
    void refresh();
    const id = setInterval(() => {
      if (!document.hidden) refresh();
    }, 30000);
    return () => {
      clearInterval(id);
    };
  }, [refresh, isLoaded, isSignedIn]);

  return (
    <WalletContext.Provider
      value={{ balance, balances, claimed, isLoading, isClaiming, isError, billingExempt, displayBalance, claim, refresh }}
    >
      {children}
    </WalletContext.Provider>
  );
}

export function useWallet() {
  const context = useContext(WalletContext);
  if (!context) {
    throw new Error("useWallet must be used within WalletProvider");
  }
  return context;
}
