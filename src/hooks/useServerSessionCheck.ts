"use client";

import { useEffect, useState } from "react";
import { useClerkAuth } from "@/hooks/useClerkAuth";

/**
 * Server-verified session check for hybrid public paths
 * (walk2 D5c, 2026-12-19).
 *
 * The client auth context can commit instantly to a signed-out
 * verdict — its DEFAULT_AUTH is isLoaded:true / isSignedIn:false,
 * so any hiccup in the client provider presents as "signed out"
 * with no recovery (Larry's Discover rendered the signed-out page
 * while he was signed in, and the shell wrapped it in signed-out
 * chrome). On hybrid paths (/discover, /marketplace, /hire,
 * /showcase) a client signed-out verdict is therefore verified
 * against the server session (GET /api/auth/session) before the
 * public page or chrome is committed to:
 *
 *   client signed-in            → "signed-in" (no probe, unchanged)
 *   client signed-out, probing  → "checking" (render nothing final)
 *   probe says session exists   → "signed-in"
 *   probe says no session / 401 → "signed-out" (the genuine public
 *                                  experience, byte-identical)
 *   probe unreachable           → "signed-out" (never trap a real
 *                                  visitor behind a loading state)
 *
 * Page and shell both consume THIS hook, so they can never disagree
 * about which experience renders. The probe result is shared
 * module-wide for 30 s so the page and the shell together make at
 * most one request per window.
 */
export type ServerSessionCheck = "idle" | "checking" | "signed-in" | "signed-out";

type ProbeVerdict = "signed-in" | "signed-out";

let cachedProbe: { at: number; verdict: ProbeVerdict } | null = null;
let inflightProbe: Promise<ProbeVerdict> | null = null;

async function probeServerSession(): Promise<ProbeVerdict> {
  if (cachedProbe && Date.now() - cachedProbe.at < 30_000) {
    return cachedProbe.verdict;
  }
  if (!inflightProbe) {
    inflightProbe = (async (): Promise<ProbeVerdict> => {
      try {
        const res = await fetch("/api/auth/session", {
          credentials: "same-origin",
          cache: "no-store",
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          const data = (await res.json().catch(() => null)) as {
            signedIn?: boolean;
          } | null;
          return data?.signedIn ? "signed-in" : "signed-out";
        }
        return "signed-out";
      } catch {
        return "signed-out";
      }
    })()
      .then((verdict) => {
        cachedProbe = { at: Date.now(), verdict };
        return verdict;
      })
      .finally(() => {
        inflightProbe = null;
      });
  }
  return inflightProbe;
}

/** Test seam: forget the shared probe verdict between cases. */
export function resetServerSessionProbeCache(): void {
  cachedProbe = null;
  inflightProbe = null;
}

export function useServerSessionCheck(enabled: boolean): ServerSessionCheck {
  const { isLoaded, isSignedIn } = useClerkAuth();
  const [verdict, setVerdict] = useState<ServerSessionCheck>("idle");
  const shouldProbe = enabled && isLoaded && !isSignedIn;

  useEffect(() => {
    if (!shouldProbe) return;
    let cancelled = false;
    setVerdict("checking");
    void probeServerSession().then((result) => {
      if (!cancelled) setVerdict(result);
    });
    return () => {
      cancelled = true;
    };
  }, [shouldProbe]);

  if (isSignedIn) return "signed-in";
  if (!enabled) return "idle";
  if (!isLoaded) return "checking";
  return verdict === "idle" ? "checking" : verdict;
}
