"use client";

/**
 * FR-089 — auth forms must never fail silently.
 *
 * Clerk's prebuilt SignIn/SignUp components swallow a non-JSON upstream
 * error (e.g. a Cloudflare bot-wall 403 from the Clerk frontend API):
 * no error, no navigation, the user watches a spinner or nothing at
 * all. This watchdog only REPORTS that stuck state in plain words —
 * it does not retry, proxy, or alter the auth request, and it does not
 * fight the bot wall. Real users sign up fine; silence was the defect.
 */

import { useEffect, useRef, useState, type ReactNode } from "react";

const STUCK_AFTER_MS = 12_000;

export default function AuthSubmitWatchdog({
  label,
  onStuck,
  children,
}: {
  /** "Sign-in" or "Sign-up" — used in the plain-words banner. */
  label: string;
  /** Called when the stuck banner shows (e.g. clear a transition spinner). */
  onStuck?: () => void;
  children: ReactNode;
}) {
  const [stuck, setStuck] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null);
  const submittedRef = useRef(false);
  const onStuckRef = useRef(onStuck);
  useEffect(() => {
    onStuckRef.current = onStuck;
  }, [onStuck]);

  useEffect(() => {
    const showStuck = () => {
      if (!submittedRef.current) return;
      // A visible Clerk error means the form DID report — not stuck.
      const root = containerRef.current;
      if (root) {
        const alert = root.querySelector('[role="alert"]');
        if (alert && (alert.textContent ?? "").trim().length > 0) return;
        if (root.querySelector('[aria-invalid="true"]')) return;
      }
      setStuck(true);
      onStuckRef.current?.();
    };
    const onRejection = (event: PromiseRejectionEvent) => {
      const text = String(
        (event.reason as { message?: unknown } | null)?.message ?? event.reason ?? "",
      );
      if (/clerk|403|json|unexpected token/i.test(text)) showStuck();
    };
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("unhandledrejection", onRejection);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const arm = () => {
    submittedRef.current = true;
    setStuck(false);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      const root = containerRef.current;
      if (root) {
        const alert = root.querySelector('[role="alert"]');
        if (alert && (alert.textContent ?? "").trim().length > 0) return;
        if (root.querySelector('[aria-invalid="true"]')) return;
      }
      setStuck(true);
      onStuckRef.current?.();
    }, STUCK_AFTER_MS);
  };

  return (
    <div
      ref={containerRef}
      onSubmitCapture={arm}
      onClickCapture={(event) => {
        // Social buttons are not form submits; arm on any button click
        // inside the auth card so a blocked OAuth hop also reports.
        if ((event.target as HTMLElement).closest("button")) arm();
      }}
    >
      {stuck && (
        <div
          role="alert"
          data-testid="auth-stuck-error"
          className="mb-4 rounded-xl px-4 py-3 text-left"
          style={{ backgroundColor: "#2a1215", border: "1px solid #7f2d3a" }}
        >
          <span className="block text-sm font-bold" style={{ color: "#e2e8f0" }}>
            {label} didn&apos;t go through.
          </span>
          <span className="block text-xs leading-relaxed" style={{ color: "#cbd5e1" }}>
            A security check may have blocked the request — this isn&apos;t your
            password. Try reloading, turn off VPN or ad-blocker for this site,
            or try a different network or browser.
          </span>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-2 px-3 py-1.5 text-[11px] font-bold border-2"
            style={{ borderColor: "#7f2d3a", color: "#e2e8f0", backgroundColor: "transparent" }}
          >
            Reload and try again
          </button>
        </div>
      )}
      {children}
    </div>
  );
}
