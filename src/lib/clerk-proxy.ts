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
