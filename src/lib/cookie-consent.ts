/**
 * Cookie consent utilities — GDPR compliance layer.
 *
 * The consent state is stored in localStorage under the "cookie-consent" key
 * by the CookieConsent banner component. This module provides typed access
 * so that analytics, marketing, and preference scripts can check consent
 * before loading.
 *
 * IMPORTANT: Any future analytics integration (Vercel Analytics, PostHog,
 * Google Analytics, etc.) MUST call hasConsent("analytics") before loading.
 * Loading analytics scripts before the user consents is a GDPR violation.
 */

export interface CookieConsentState {
  essential: boolean;
  preferences: boolean;
  analytics: boolean;
  marketing: boolean;
  timestamp: number;
}

const CONSENT_KEY = "cookie-consent";

/**
 * FR-094: consent is a real cookie (Domain=.litlabs.net on our hosts)
 * mirrored to localStorage. localStorage alone is per-origin, so a
 * dismissal on www/apex/localhost reappeared in Studio on another
 * origin. The cookie is the cross-subdomain record; localStorage is
 * the same-origin mirror older code paths read.
 */
export function saveConsent(state: CookieConsentState): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(CONSENT_KEY, JSON.stringify(state));
  } catch { /* mirror is best-effort */ }
  try {
    const host = window.location.hostname;
    const domain = host === "litlabs.net" || host.endsWith(".litlabs.net")
      ? "; Domain=.litlabs.net"
      : "";
    document.cookie =
      `${CONSENT_KEY}=${encodeURIComponent(JSON.stringify(state))}` +
      `; Path=/; Max-Age=${60 * 60 * 24 * 365}; SameSite=Lax${domain}`;
  } catch { /* cookie write is best-effort */ }
}

function readConsentCookie(): CookieConsentState | null {
  try {
    const prefix = `${CONSENT_KEY}=`;
    for (const part of document.cookie.split(";")) {
      const trimmed = part.trim();
      if (trimmed.startsWith(prefix)) {
        return JSON.parse(decodeURIComponent(trimmed.slice(prefix.length))) as CookieConsentState;
      }
    }
  } catch { /* fall through to localStorage */ }
  return null;
}

/** Returns the raw consent state (cookie first), or null if not set. */
export function getConsent(): CookieConsentState | null {
  if (typeof window === "undefined") return null;
  const fromCookie = readConsentCookie();
  if (fromCookie) return fromCookie;
  try {
    const raw = localStorage.getItem(CONSENT_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as CookieConsentState;
  } catch {
    return null;
  }
}

/**
 * Check if the user has consented to a specific category.
 * "essential" is always true (cannot be withdrawn).
 * Returns false if no consent has been given yet.
 */
export function hasConsent(category: keyof CookieConsentState): boolean {
  if (category === "essential") return true;
  const consent = getConsent();
  if (!consent) return false;
  return Boolean(consent[category]);
}

/** Returns true if the user has interacted with the consent banner at all. */
export function hasConsentRecord(): boolean {
  return getConsent() !== null;
}

/**
 * Gate a callback behind consent. If the user hasn't consented to the
 * given category, the callback is not called. Use this to lazily load
 * analytics scripts only after consent.
 *
 * @example
 * gateOnConsent("analytics", () => {
 *   // Load analytics or other tracking here
 *   import("some-analytics-lib").then(({ init }) => init());
 * });
 */
export function gateOnConsent(
  category: keyof CookieConsentState,
  callback: () => void,
): void {
  if (hasConsent(category)) {
    callback();
  }
}
