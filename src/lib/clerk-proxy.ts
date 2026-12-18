/**
 * Canonical Clerk proxy selection — environment isolation (2026-12-15).
 *
 * Production (pk_live/sk_live, proxy-registered instance): the browser
 * uses the www proxy so the __client cookie and the OAuth callback both
 * land on www.litlabs.net, while src/proxy.ts asserts the registered
 * apex proxy identity upstream.
 *
 * Local DEV and staging use their own Clerk development instance
 * (pk_test/sk_test): NO proxyUrl, so Clerk JS talks directly to that
 * instance's Frontend API. Hardcoding the production www proxy for every
 * environment routed DEV/staging auth through production — never again.
 * Client and server derive the mode from the same key pair, so they
 * cannot disagree; a mismatched pair never proxies.
 */
export const CLERK_PRODUCTION_PROXY_URL = "https://www.litlabs.net/__clerk";

/**
 * Dashboard-registered proxy identity / OIDC issuer (apex). The browser
 * reaches the proxy on www (Cloudflare 301s apex to www; an apex
 * browser proxyUrl blanked the sign-in form via script CORS), but Clerk
 * registered `https://litlabs.net/__clerk` and mints session tokens
 * with that issuer. Server middleware handshake and bearer-token
 * verification must therefore expect the registered apex proxy, while
 * ClerkProvider keeps the www proxy. PR #1273 shipped only the client
 * half: Google OAuth reached Studio, then server session validation
 * bounced to sign-in. This is the server half.
 */
export const CLERK_REGISTERED_PROXY_URL = "https://litlabs.net/__clerk";
export const CLERK_PRODUCTION_ISSUER = CLERK_REGISTERED_PROXY_URL;

/** Canonical production authorized parties (token `azp` origins). */
export const CLERK_PRODUCTION_AUTHORIZED_PARTIES = [
  "https://www.litlabs.net",
  "https://litlabs.net",
] as const;

export function isProductionClerkKey(key: string | undefined): boolean {
  return !!key && (key.startsWith("pk_live_") || key.startsWith("sk_live_"));
}

/** Browser proxyUrl for ClerkProvider: production instance only. */
export function resolveClerkProxyUrl(
  publishableKey: string | undefined,
): string | undefined {
  return isProductionClerkKey(publishableKey)
    ? CLERK_PRODUCTION_PROXY_URL
    : undefined;
}

/**
 * Server /__clerk proxy gate: only when BOTH keys are the production
 * pair. DEV/staging (test pair) and mismatched pairs never proxy to the
 * production Frontend API.
 */
export function shouldProxyClerkFrontendApi(
  publishableKey: string | undefined,
  secretKey: string | undefined,
): boolean {
  return isProductionClerkKey(publishableKey) && isProductionClerkKey(secretKey);
}

export function isProductionClerkPair(
  publishableKey: string | undefined,
  secretKey: string | undefined,
): boolean {
  return shouldProxyClerkFrontendApi(publishableKey, secretKey);
}

/**
 * Server clerkMiddleware proxyUrl: the Dashboard-registered apex proxy,
 * production key pair only. DEV/staging (test pair) and mismatched
 * pairs get undefined and use their own Clerk instance directly.
 * Required alongside the custom /__clerk handler
 * (frontendApiProxy:{enabled:false}) so the auth handshake validates
 * sessions minted through the registered proxy issuer.
 */
export function resolveServerClerkProxyUrl(
  publishableKey: string | undefined,
  secretKey: string | undefined,
): string | undefined {
  return isProductionClerkPair(publishableKey, secretKey)
    ? CLERK_REGISTERED_PROXY_URL
    : undefined;
}

/**
 * Expected session-token issuer for bearer verification. Production
 * always aligns to the registered proxy issuer, even if a stale
 * CLERK_ISSUER / Frontend API env points at clerk.litlabs.net or www.
 * DEV/staging keep their env issuer (their own instance) or undefined.
 */
export function resolveClerkIssuer(
  publishableKey: string | undefined,
  secretKey: string | undefined,
  envIssuer?: string | undefined,
): string | undefined {
  if (isProductionClerkPair(publishableKey, secretKey)) {
    return CLERK_PRODUCTION_ISSUER;
  }
  const trimmed = envIssuer?.trim();
  return trimmed ? trimmed : undefined;
}

export function parseAuthorizedParties(
  envValue: string | undefined,
): string[] {
  return (envValue ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

/**
 * Authorized parties shared by middleware and bearer verification.
 * Production always includes www + apex (a www `azp` must never be
 * rejected because env listed apex only), plus any env additions.
 * DEV/staging use env only — production origins are never forced.
 * Returns undefined when there is nothing to enforce (non-prod, no env).
 */
export function resolveAuthorizedParties(
  publishableKey: string | undefined,
  secretKey: string | undefined,
  envValue?: string | undefined,
): string[] | undefined {
  const fromEnv = parseAuthorizedParties(envValue);
  if (!isProductionClerkPair(publishableKey, secretKey)) {
    return fromEnv.length > 0 ? fromEnv : undefined;
  }
  return [...new Set([...CLERK_PRODUCTION_AUTHORIZED_PARTIES, ...fromEnv])];
}

export interface ClerkTokenDiagnosticClaims {
  tokenIss: string | null;
  tokenAzp: string | null;
}

/**
 * Diagnostics only: read `iss`/`azp` claim values from an UNVERIFIED
 * token payload. Never returns the token, subject, session id, or any
 * other claim. Verification remains Clerk's job; this exists so a
 * gated debug log can name an issuer/azp mismatch without secrets.
 */
export function extractTokenDiagnosticClaims(
  token: string | undefined | null,
): ClerkTokenDiagnosticClaims {
  const empty: ClerkTokenDiagnosticClaims = { tokenIss: null, tokenAzp: null };
  if (!token) return empty;
  const parts = token.split(".");
  if (parts.length !== 3) return empty;
  try {
    const payload = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = payload.padEnd(Math.ceil(payload.length / 4) * 4, "=");
    const json =
      typeof atob === "function"
        ? atob(padded)
        : Buffer.from(padded, "base64").toString("utf8");
    const claims = JSON.parse(json) as Record<string, unknown>;
    return {
      tokenIss: typeof claims.iss === "string" ? claims.iss : null,
      tokenAzp: typeof claims.azp === "string" ? claims.azp : null,
    };
  } catch {
    return empty;
  }
}
