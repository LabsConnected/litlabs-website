import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { clerkFrontendApiProxy } from "@clerk/backend/proxy";
import { NextResponse, NextRequest } from "next/server";
import { isAnonymousDevAllowed, isClerkConfigured, isDeployed } from "@/lib/env";
import {
  extractTokenDiagnosticClaims,
  resolveAuthorizedParties,
  resolveClerkIssuer,
  resolveServerClerkProxyUrl,
  shouldProxyClerkFrontendApi,
} from "@/lib/clerk-proxy";

// ─── Bot detection ────────────────────────────────────────────────
// Merged from the former src/middleware.ts. Next.js 16 forbids having
// both middleware.ts and proxy.ts, and Clerk 6.39+ now detects proxy.ts
// on Next 16, so the bot-protection logic lives here alongside Clerk.
//
// This runs BEFORE Clerk auth. It blocks:
//   - Requests with no User-Agent (bots almost never send one)
//   - Known malicious bot signatures (scrapers, crawlers, attack tools)
//   - Requests with suspicious header patterns
//
// It does NOT block:
//   - Legitimate crawlers (Googlebot, Bingbot) — they're allowed for SEO
//   - Webhook calls from Stripe, Clerk, GitHub (verified by signature in handlers)
//   - API calls from authenticated users
//   - Health check probes (Vercel, UptimeRobot) and the /metrics scrape

/** User-Agent patterns that are always blocked. */
const BLOCKED_BOT_PATTERNS: readonly RegExp[] = [
  // Attack/scanning tools
  /sqlmap/i,
  /nikto/i,
  /nmap/i,
  /masscan/i,
  /dirbuster/i,
  /wpscan/i,
  /hydra/i,
  /burpcollaborator/i,
  /acunetix/i,
  /nessus/i,
  /zap/i,
  /fiddler/i,
  // Aggressive scrapers (not search engines)
  /scrapy/i,
  /mechanize/i,
  /python-requests/i,
  /python-urllib/i,
  /curl\/[0-9]/i,
  /wget\/[0-9]/i,
  /httpclient/i,
  /httpx\/[0-9]/i,
  /go-http-client/i,
  /java\/[0-9]/i,
  /okhttp\/[0-9]/i,
  /node-fetch/i,
  /axios\/[0-9]/i,
  /got\/[0-9]/i,
  /aiohttp/i,
  /perl/i,
  /libwww/i,
  /lwp-/i,
  // Known spam bots
  /semrush/i,
  /ahrefsbot/i,
  /dotbot/i,
  /blexbot/i,
  /bombora/i,
  /petalbot/i,
  /yandexbot/i, // Yandex is rarely needed for EU/US-focused sites
];

/** User-Agent patterns that are always allowed (legitimate crawlers). */
const ALLOWED_CRAWLER_PATTERNS: readonly RegExp[] = [
  /googlebot/i,
  /bingbot/i,
  /duckduckbot/i,
  /slurp/i, // Yahoo
  /baiduspider/i,
  /facebookexternalhit/i,
  /twitterbot/i,
  /linkedinbot/i,
  /discordbot/i,
  /telegrambot/i,
  /whatsapp/i,
  /applebot/i,
];

/** Paths that skip bot detection (webhooks verify signatures themselves). */
const WEBHOOK_PATHS: readonly string[] = [
  "/api/webhook/clerk",
  "/api/webhooks/meta-developer",
  "/api/github/webhook",
  "/api/gitlab/webhook",
  "/api/webhook/agent-action",
  "/api/stripe/webhook",
  "/api/vapi/tools",
  "/api/vapi/events",
  "/api/vapi/turn",
];

/** Paths that skip bot detection (health checks + metrics scrape). */
const HEALTH_PATHS: readonly string[] = [
  "/api/health",
  "/api/llm/health",
  "/api/voice/health",
  "/api/system-health",
  "/metrics",
];

function isAllowedCrawler(ua: string): boolean {
  return ALLOWED_CRAWLER_PATTERNS.some((p) => p.test(ua));
}

function isBlockedBot(ua: string): boolean {
  return BLOCKED_BOT_PATTERNS.some((p) => p.test(ua));
}

function isWebhookPath(pathname: string): boolean {
  return WEBHOOK_PATHS.some((p) => pathname === p || pathname.startsWith(p + "/"));
}

function isHealthPath(pathname: string): boolean {
  return HEALTH_PATHS.some((p) => pathname === p);
}

/**
 * Runs bot detection before delegating to the inner middleware. Returns a
 * 403/400 response for blocked requests, otherwise calls `inner(...args)` to
 * continue with Clerk auth + route protection.
 *
 * The inner function is typed loosely so it can accept whatever signature
 * Clerk's `NextMiddleware` expects (e.g. `(req, event)`).
 */
function withBotProtection(inner: (...args: never[]) => unknown) {
  return async function botProtected(
    req: NextRequest,
    ...rest: unknown[]
  ): Promise<NextResponse> {
    const { pathname } = req.nextUrl;

    // Skip webhooks + health checks + metrics — they verify themselves.
    // This check MUST come before validateAuthConfig() so that health probes
    // (Railway/Vercel healthcheck at /api/health) succeed even when Clerk env
    // vars are not yet configured. Without this ordering, the middleware throws
    // on every request including /api/health, causing a blanket 500 that makes
    // the deployment fail healthcheck and blocks all debugging.
    if (isWebhookPath(pathname) || isHealthPath(pathname)) {
      return (inner(req as never, ...rest as never[]) as Promise<NextResponse>) ??
        NextResponse.next();
    }

    const userAgent = req.headers.get("user-agent") ?? "";

    // Block requests with no User-Agent (legitimate browsers always send one)
    if (!userAgent.trim()) {
      return new NextResponse(
        JSON.stringify({ error: "User-Agent header required" }),
        {
          status: 403,
          headers: { "Content-Type": "application/json" },
        },
      );
    }

    // Allow legitimate crawlers (for SEO)
    if (isAllowedCrawler(userAgent)) {
      return (inner(req as never, ...rest as never[]) as Promise<NextResponse>) ??
        NextResponse.next();
    }

    // Validate auth config only for protected routes, on first request
    // (not at module load). Public routes (landing page, pricing, etc.) must
    // render even when Clerk env vars are not yet configured. Without this
    // guard, the middleware throws on every request including public pages,
    // causing a blanket 500 that blocks the entire site.
    if (isProtectedRoute(req)) {
      validateAuthConfig();
    }

    // Block known malicious bots
    if (isBlockedBot(userAgent)) {
      return new NextResponse(
        JSON.stringify({ error: "Access denied" }),
        {
          status: 403,
          headers: { "Content-Type": "application/json" },
        },
      );
    }

    // Block requests with suspiciously long User-Agents (buffer overflow attempts)
    if (userAgent.length > 512) {
      return new NextResponse(
        JSON.stringify({ error: "Invalid request" }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        },
      );
    }

    return (inner(req as never, ...rest as never[]) as Promise<NextResponse>) ??
      NextResponse.next();
  };
}

// ─── Clerk auth + route protection ────────────────────────────────
//
// ONE SOURCE OF TRUTH for public vs protected routes.
//
// Public page routes (explicitly NOT in the protected list):
//   /              — landing page (a signed-in request redirects to
//                    /studio instead; see redirectSignedInRootToStudio)
//   /pricing       — public pricing
//   /docs          — public documentation
//   /about         — public about
//   /privacy       — public privacy policy
//   /terms         — public terms of service
//   /cookies       — public cookie policy
//   /sign-in/*     — Clerk sign-in (catch-all)
//   /sign-up/*     — Clerk sign-up (catch-all)
//   /login         — legacy redirect → /sign-in
//   /gallery/*     — public gallery viewing
//   /games/*       — public games
//   /resources/*   — public resources
//   /discover      — public discover
//   /u/*           — public user profiles
//   /profile/<username> — 308 → /u/<username> (legacy redirect, runs before auth)
//   /post/*        — public post thread pages
//   /api/posts     — public feed API (signed-out sees public posts only)
//   /api/link-preview — public link-preview API
//   /api/users/by-username/* — public profile lookup (GET only)
//   /showcase/*    — public showcase
//   /marketplace/* — public marketplace browsing (install/checkout are protected APIs)
//   /voice         — public voice playground
//   /social        — public social feed
//   /generate      — public generate page
//   /creator       — public creator page
//   /chat          — public chat
//   /agent         — public agent info
//   /builder       — public builder
//   /ai-builder    — public AI builder
//
// Protected page routes (require authentication):
//   /dashboard, /studio/*, /create, /projects, /wallet,
//   /deployments, /settings/*, /profile/*, /admin/*, /owner,
//   /library/*, /memories, /flow, /code, /agent-chat,
//   /ai-builder, /builder, /chat, /generate,
//   /litt, /litt-terminal, /order/*

const isProtectedRouteInner = createRouteMatcher([
  // Protected page routes
  "/studio(.*)",
  "/dashboard(.*)",
  "/create(.*)",
  "/projects(.*)",
  "/wallet(.*)",
  "/deployments(.*)",
  "/settings(.*)",
  "/profile(.*)",
  "/admin(.*)",
  "/owner(.*)",
  "/library(.*)",
  "/memories(.*)",
  "/flow(.*)",
  "/code(.*)",
  "/agent-chat(.*)",
  "/ai-builder(.*)",
  "/builder(.*)",
  "/chat(.*)",
  "/generate(.*)",
  "/litt(.*)",
  "/litt-terminal(.*)",
  "/order(.*)",
  // /hire is retired from the public V1 surface and redirects to /studio.
  // Guests hitting it directly are sent to /sign-in with redirect_url=/hire
  // preserved, so they land back on /hire (which forwards to /studio) after
  // sign-in instead of losing the original destination.
  "/hire(.*)",
  // OAuth consent — must be authenticated; signed-out users redirect
  // to /sign-in with the full OAuth consent URL preserved as redirect_url
  "/oauth-consent",
  "/projects(.*)",
  "/wallet(.*)",
  "/deployments(.*)",
  "/settings(.*)",
  "/profile(.*)",
  "/admin(.*)",
  "/owner(.*)",
  "/library(.*)",
  "/memories(.*)",
  "/flow(.*)",
  "/code(.*)",
  "/agent-chat(.*)",
  "/ai-builder(.*)",
  "/builder(.*)",
  "/chat(.*)",
  "/generate(.*)",
  "/litt(.*)",
  "/litt-terminal(.*)",
  "/order(.*)",
  // Protected API routes
  "/api/user-agents(.*)",
  "/api/conversations(.*)",
  "/api/settings/(.*)",
  "/api/runtime-feed",
  "/api/wallet(.*)",
  "/api/users/(.*)",
  "/api/account",
  "/api/orchestrate",
  "/api/ghl/test(.*)",
  "/api/marketplace/agents/(.*)/install(.*)",
  "/api/marketplace/agents/(.*)/checkout(.*)",
  "/api/marketplace/installations(.*)",
]);

/**
 * Public-read exemption for the profile lookup backing the public
 * /u/[handle] pages. Signed-out visitors' server fetches carry no session
 * cookie, so without this exemption the profile page would 401 for guests.
 * The route is GET-only and returns public profile fields + counts.
 *
 * Demo lane (PR1, feat/demo-lane): /demo is the anonymous limited LiTT demo
 * rendered in the Studio visual shell. Exemptions are deliberately narrow:
 *   - GET /demo (the page only — never /studio(.*) or any other protected route)
 *   - POST /api/demo/* (the demo chat API only; GET/PUT/DELETE stay protected)
 * The chat route enforces its own server-side session + IP rate limits,
 * message ceiling, pinned free-tier provider, and kill switch.
 */
const isProtectedRoute = (req: NextRequest) => {
  if (
    req.method === "GET" &&
    req.nextUrl.pathname.startsWith("/api/users/by-username/")
  ) {
    return false;
  }
  const pathname = req.nextUrl.pathname;
  if (
    req.method === "GET" &&
    (pathname === "/demo" || pathname.startsWith("/demo/"))
  ) {
    return false;
  }
  if (
    req.method === "POST" &&
    (pathname === "/api/demo" || pathname.startsWith("/api/demo/"))
  ) {
    return false;
  }
  return isProtectedRouteInner(req);
};

const clerkConfigured = isClerkConfigured();
// One canonical story, derived from the key pair (env isolation):
// client ClerkProvider uses the www proxy (layout.tsx); server
// middleware handshake uses the Dashboard-registered apex proxyUrl;
// authorized parties always include www + apex in production.
// DEV/staging test pairs get no proxy and env-only parties.
const clerkPublishableKey = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
const clerkSecretKey = process.env.CLERK_SECRET_KEY;
const clerkServerProxyUrl = resolveServerClerkProxyUrl(
  clerkPublishableKey,
  clerkSecretKey,
);
const clerkAuthorizedParties =
  resolveAuthorizedParties(
    clerkPublishableKey,
    clerkSecretKey,
    process.env.CLERK_AUTHORIZED_PARTIES,
  ) ?? [];

/**
 * Test-only auth bypass.
 *
 * PLAYWRIGHT_AUTH_DISABLED is ONLY accepted when ALL of these are true:
 *   - CI === "true"
 *   - PLAYWRIGHT_TEST === "true"
 *   - Not in a deployed environment (VERCEL / RAILWAY_ENVIRONMENT absent)
 *
 * Any deployed environment (Vercel, Railway, Docker, etc.) will reject this
 * flag and fail fast if Clerk is not configured.
 */
const isTestAuthDisabled =
  process.env.PLAYWRIGHT_AUTH_DISABLED === "true" &&
  process.env.CI === "true" &&
  process.env.PLAYWRIGHT_TEST === "true" &&
  !isDeployed();

/**
 * Whether anonymous dev mode is allowed.
 *
 * ALLOW_ANONYMOUS_DEV=true lets local dev run without Clerk. In production
 * (NODE_ENV=production) this is only honored when not deployed — i.e.
 * local `next start` testing. On Railway/Vercel, production always requires
 * real Clerk keys.
 */
function isAnonymousModeAllowed(): boolean {
  if (isDeployed()) return false; // deployed — never allow anonymous
  return isAnonymousDevAllowed() || process.env.ALLOW_ANONYMOUS_DEV === "true";
}

/**
 * Validate auth configuration. Called inside the request handler (not at module
 * load) so the middleware module always loads successfully. A misconfigured
 * deployed environment will still fail closed — but on the first request, not
 * at import time, which prevents the blanket 500 that made debugging impossible.
 */
function validateAuthConfig(): void {
  if (!clerkConfigured && !isTestAuthDisabled && !isAnonymousModeAllowed()) {
    throw new Error(
      "FATAL: Clerk is not configured. " +
        "Set NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY, " +
        "or set ALLOW_ANONYMOUS_DEV=true for local development. " +
        "PLAYWRIGHT_AUTH_DISABLED is only valid when CI=true, PLAYWRIGHT_TEST=true, " +
        "and not in a deployed environment.",
    );
  }

  // Also reject if someone sets PLAYWRIGHT_AUTH_DISABLED in a deployed environment
  if (process.env.PLAYWRIGHT_AUTH_DISABLED === "true" && !isTestAuthDisabled) {
    throw new Error(
      "FATAL: PLAYWRIGHT_AUTH_DISABLED is set but not in a valid test environment. " +
        "This flag requires CI=true, PLAYWRIGHT_TEST=true, and not deployed.",
    );
  }
}

function setCacheHeaders(response: NextResponse, pathname: string): NextResponse {
  if (pathname === "/") {
    response.headers.set("Cache-Control", "public, s-maxage=60, stale-while-revalidate=300");
  }

  if (["/docs", "/pricing"].includes(pathname)) {
    response.headers.set("Cache-Control", "public, max-age=1800, stale-while-revalidate=3600");
  }

  if (pathname.startsWith("/sign-in") || pathname.startsWith("/sign-up") || pathname.startsWith("/oauth-consent")) {
    response.headers.set("Cache-Control", "no-store, must-revalidate");
  }

  response.headers.set("Vary", "Accept-Encoding");
  return response;
}

function protectRoute(req: NextRequest): NextResponse {
  if (!isProtectedRoute(req)) {
    return setCacheHeaders(NextResponse.next(), req.nextUrl.pathname);
  }

  // API routes should return JSON 401, not redirect to sign-in.
  // Page routes redirect to sign-in with the intended destination preserved.
  if (req.nextUrl.pathname.startsWith("/api/")) {
    // Route handlers verify Bearer tokens themselves. Let a request with a
    // token reach them even when the short-lived Clerk session cookie is
    // missing; otherwise auth(req)'s verified-token fallback is unreachable.
    if (req.headers.get("authorization")?.match(/^Bearer\s+\S+/i)) {
      return setCacheHeaders(NextResponse.next(), req.nextUrl.pathname);
    }
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const signInUrl = new URL("/sign-in", req.url);
  signInUrl.searchParams.set("redirect_url", req.nextUrl.pathname + req.nextUrl.search);
  return NextResponse.redirect(signInUrl);
}

const useClerkMiddleware = clerkConfigured && !isTestAuthDisabled;
const innerMiddleware = useClerkMiddleware
  ? clerkMiddleware(async (auth, req) => {
      let userId: string | null = null;
      try {
        const authResult = await auth();
        userId = authResult.userId;
        if (process.env.CLERK_AUTH_DEBUG === "1" && isProtectedRoute(req)) {
          // Names/origins only — never token or cookie values.
          const claims = extractTokenDiagnosticClaims(
            req.cookies.get("__session")?.value,
          );
          console.info("[clerk-auth-diagnostic]", {
            phase: "middleware",
            pathname: req.nextUrl.pathname,
            hostname: req.nextUrl.hostname,
            userPresent: Boolean(userId),
            sessionCookiePresent: Boolean(req.cookies.get("__session")),
            serverProxyUrl: clerkServerProxyUrl ?? null,
            expectedIssuer:
              resolveClerkIssuer(
                clerkPublishableKey,
                clerkSecretKey,
                process.env.CLERK_ISSUER ??
                  process.env.NEXT_PUBLIC_CLERK_FRONTEND_API_URL,
              ) ?? null,
            authorizedParties: clerkAuthorizedParties,
            ...claims,
          });
        }
      } catch {
        // Clerk unreachable — allow request through, API will 401
      }

      if (isProtectedRoute(req) && !userId) {
        // API routes should return JSON 401, not redirect to sign-in.
        // Page routes redirect to sign-in with the intended destination preserved.
        if (req.nextUrl.pathname.startsWith("/api/")) {
          // The route-level auth helper verifies this token with Clerk. Do not
          // reject it here merely because the cookie-based middleware context
          // is empty or stale.
          if (req.headers.get("authorization")?.match(/^Bearer\s+\S+/i)) {
            return setCacheHeaders(NextResponse.next(), req.nextUrl.pathname);
          }
          return NextResponse.json(
            { error: "Unauthorized" },
            { status: 401 },
          );
        }
        const signInUrl = new URL("/sign-in", req.url);
        signInUrl.searchParams.set("redirect_url", req.nextUrl.pathname + req.nextUrl.search);
        return NextResponse.redirect(signInUrl);
      }

      // Signed-in return routing: hop a signed-in user who lands on the
      // front page straight back into Studio (which restores their last
      // project/conversation). Signed-out visitors fall through and get
      // the marketing homepage as before.
      const rootRedirect = redirectSignedInRootToStudio(req, userId);
      if (rootRedirect) return rootRedirect;

      return setCacheHeaders(NextResponse.next(), req.nextUrl.pathname);
    },
    {
      // The /__clerk proxy is handled by handleClerkProxy() in the middleware
      // wrapper below, which calls clerkFrontendApiProxy() with an explicit
      // fapiUrl override AND strips Cloudflare infrastructure headers that
      // trigger Error 1000 when forwarded to clerk.litlabs.net.
      frontendApiProxy: { enabled: false },
      // Custom proxy above disables Clerk's derivation, so the
      // registered apex proxyUrl must be explicit or the handshake
      // rejects sessions minted through the proxy (Studio bounce).
      ...(clerkServerProxyUrl ? { proxyUrl: clerkServerProxyUrl } : {}),
      ...(clerkAuthorizedParties.length > 0
        ? { authorizedParties: clerkAuthorizedParties }
        : {}),
    },
  )
  : function passthroughMiddleware(req: NextRequest) {
      // When test auth is disabled (Playwright CI), allow all routes through
      // so E2E tests can access protected pages without authentication.
      if (isTestAuthDisabled) {
        return setCacheHeaders(NextResponse.next(), req.nextUrl.pathname);
      }
      // Redirect protected routes to sign-in when Clerk is not configured
      return protectRoute(req);
    };

// ─── Clerk Frontend API proxy with Cloudflare header stripping ─────
//
// The Clerk Dashboard's registered proxy_url is https://litlabs.net/__clerk
// (the apex domain) — confirmed authoritatively via
// https://clerk.litlabs.net/.well-known/openid-configuration, whose
// `issuer` is "https://litlabs.net/__clerk". The production app is
// canonically served at `www.litlabs.net` via a Cloudflare Worker that
// forwards to Railway, and Cloudflare 301-redirects any apex request to
// `www` before it ever reaches this app — so in production this app ALWAYS
// sees Host: www.litlabs.net, never the apex, on every request.
//
// clerkFrontendApiProxy() builds the `Clerk-Proxy-Url` header it sends to
// Clerk's real FAPI from whatever we set as x-forwarded-host. Clerk
// validates that header on proxied requests — most strictly on
// /v1/client/handshake (which sets session cookies) — against the EXACT
// registered proxy_url. It does not care what domain the browser's address
// bar shows; Clerk-Proxy-Url is a FIXED identity, not something that
// should track the incoming request.
//
// A prior fix here mistakenly derived x-forwarded-host from the browser's
// visible Host header (allowlisting both www.litlabs.net and litlabs.net).
// Since production requests are always on www, that made Clerk-Proxy-Url
// always "https://www.litlabs.net/__clerk" — which does NOT match the
// registered "https://litlabs.net/__clerk" — so Clerk rejected every
// /v1/client/handshake call with { code: "host_invalid" }, breaking
// sign-in. Confirmed directly: hitting this app with Host: www.litlabs.net
// (bypassing Cloudflare) reproduces host_invalid; the fix is to always
// assert the fixed, Dashboard-registered apex identity, never a value
// derived from the request.
//
// When the Cloudflare Worker fetches from Railway, it also passes
// Cloudflare infrastructure headers (cf-connecting-ip, cf-ray, etc.)
// through to the Next.js app. If handleClerkProxy() forwards these headers
// to clerk.litlabs.net (which is also on Cloudflare's edge), Cloudflare
// detects a Cloudflare-to-Cloudflare loop and returns Error 1000
// ("DNS points to prohibited IP").
//
// The fix: strip all cf-* and related Cloudflare infrastructure headers
// from the request before calling clerkFrontendApiProxy(), so the
// Railway → Clerk hop looks like a clean origin request, not a
// Cloudflare-internal forwarding chain.
//
// We do NOT strip: cookie, authorization, user-agent, origin, referer,
// host, accept, content-type, or other standard HTTP headers that Clerk
// needs to function.

/**
 * The Clerk Dashboard's registered proxy_url for this instance, host-only
 * (no scheme/path). This MUST equal the `issuer` host reported at
 * https://clerk.litlabs.net/.well-known/openid-configuration. It is a
 * fixed identity — never derive this from the incoming request.
 */
const CLERK_PROXY_CANONICAL_HOST = "litlabs.net";

const CLERK_FAPI_URL = "https://clerk.litlabs.net";

/**
 * Resolves the host to forward to Clerk's proxy as x-forwarded-host.
 * Always the fixed, Dashboard-registered canonical host — Clerk validates
 * Clerk-Proxy-Url against its exact registered proxy_url (most strictly on
 * /v1/client/handshake), so this must never vary with the incoming
 * request's Host header, regardless of which legitimate domain
 * (www.litlabs.net or the apex) the browser actually used.
 */
export function resolveClerkProxyHost(_req: NextRequest): string {
  return CLERK_PROXY_CANONICAL_HOST;
}

/**
 * Cloudflare infrastructure headers that must NOT be forwarded to
 * clerk.litlabs.net. These are injected by Cloudflare's edge and, when
 * forwarded to another Cloudflare-backed host, trigger Error 1000
 * (loop detection).
 */
const CLOUDFLARE_HOP_HEADERS: readonly string[] = [
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "cf-worker",
  "cf-ew-via",
  "cf-radius",
  "cf-place",
  "cf-timezone",
  "cf-access-jwt-assertion",
  "cf-access-client-id",
  "x-real-ip",
];

/**
 * Clerk Frontend API proxy with explicit fapiUrl override and
 * Cloudflare header stripping.
 *
 * Strips cf-* and related infrastructure headers that cause Error 1000
 * when forwarded to clerk.litlabs.net (Cloudflare loop detection).
 * Sets x-forwarded-host to the fixed, Dashboard-registered canonical host
 * so Clerk-Proxy-Url always matches Clerk's registered proxy_url, never
 * the (possibly different) domain the browser happens to be on.
 */
async function handleClerkProxy(req: NextRequest): Promise<NextResponse | null> {
  if (!req.nextUrl.pathname.startsWith("/__clerk")) return null;
  if (!isDeployed()) return null;
  // Environment isolation: only the production key pair proxies to the
  // production Frontend API. DEV/staging (pk_test/sk_test) use their own
  // Clerk instance directly; mismatched pairs never proxy.
  if (
    !shouldProxyClerkFrontendApi(
      process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY,
      process.env.CLERK_SECRET_KEY,
    )
  ) {
    return null;
  }

  const requestHeaders = new Headers(req.headers);

  // Strip Cloudflare infrastructure headers that trigger Error 1000
  // when forwarded to clerk.litlabs.net (another Cloudflare-backed host).
  for (const header of CLOUDFLARE_HOP_HEADERS) {
    requestHeaders.delete(header);
  }

  // Set x-forwarded-host to the fixed canonical proxy identity so
  // Clerk-Proxy-Url matches Clerk's registered proxy_url exactly.
  requestHeaders.set("x-forwarded-host", resolveClerkProxyHost(req));

  const proxyReq = new NextRequest(req, { headers: requestHeaders });

  // Use Clerk's own proxy function with explicit fapiUrl override
  const response = await clerkFrontendApiProxy(proxyReq, {
    proxyPath: "/__clerk",
    fapiUrl: CLERK_FAPI_URL,
  });

  // clerkFrontendApiProxy() returns a Response from fetch(), whose
  // headers are IMMUTABLE in the Fetch API spec. We cannot mutate the
  // Location header in-place — we must construct a new Response with
  // the rewritten headers. See rewriteClerkProxyLocation() for the
  // full root-cause explanation.
  return rewriteClerkProxyLocation(response as unknown as NextResponse);
}

/**
 * Rewrite the Location header on 3xx redirect responses from the Clerk
 * proxy so the host is www.litlabs.net instead of the apex litlabs.net.
 *
 * Root cause of the production sign-in failure (2026-09-07):
 *
 * Clerk's FAPI resolves version ranges (e.g. @clerk/clerk-js@6) to exact
 * versions (e.g. @6.31.0) via a 307 redirect. Because handleClerkProxy
 * sets x-forwarded-host to the Dashboard-registered canonical host
 * (litlabs.net — required for Clerk-Proxy-Url validation), Clerk builds
 * the Location URL using that host. The browser then follows the
 * redirect to litlabs.net (apex), which Cloudflare 301-redirects to
 * www.litlabs.net.
 *
 * That Cloudflare 301 response does NOT include Access-Control-Allow-Origin.
 * The Clerk JS and Clerk UI <script> tags use crossorigin="anonymous",
 * so the browser enforces CORS on every response in the redirect chain.
 * The 301 fails the CORS check → the script load is blocked → Clerk JS
 * never initializes → the <SignIn> component never renders (the shell
 * and loading bar appear, but the actual auth controls never show).
 *
 * Fix: rewrite the Location header on 3xx responses from the Clerk proxy
 * to use www.litlabs.net. This keeps the redirect same-origin (www→www),
 * avoiding the Cloudflare apex→www 301 entirely. Clerk-Proxy-Url still
 * uses the canonical apex identity (set in handleClerkProxy), so Clerk's
 * proxy validation is unaffected — only the browser-facing redirect
 * target changes.
 *
 * IMPORTANT: clerkFrontendApiProxy() returns a Response from fetch().
 * Fetch API Response headers are IMMUTABLE — calling headers.set()
 * silently fails (or throws in strict environments). This function
 * creates a NEW NextResponse with copied + rewritten headers instead of
 * mutating the original.
 *
 * This function is exported for direct unit testing.
 */
export function rewriteClerkProxyLocation(
  response: NextResponse,
): NextResponse {
  const status = response.status;
  // Non-redirect responses pass through unchanged.
  if (status < 300 || status >= 400) return response;

  const location = response.headers.get("location");
  if (!location) return response;

  const rewritten = location.replace(
    /^(https?:\/\/)litlabs\.net(\/)/i,
    "$1www.litlabs.net$2",
  );
  // No rewrite needed — return original.
  if (rewritten === location) return response;

  // Build a new response with all headers copied + Location rewritten.
  // We can't mutate the original (fetch Response headers are immutable).
  const newHeaders = new Headers(response.headers);
  newHeaders.set("location", rewritten);

  // Preserve the body (redirects typically have none, but be safe).
  // init.body is used for streaming/cloning, status + headers are explicit.
  return new NextResponse(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  });
}

// ─── Dev proxy header fix ──────────────────────────────────────────
//
// In local development, a tunnel/proxy (e.g. stitch-mcp, cloudflared) may
// forward browser requests to the Next.js dev server at localhost:3001 while
// the browser's Origin header reflects the proxy's local address
// (e.g. http://127.0.0.1:21151).  The proxy sets `x-forwarded-host` to the
// *destination* host (localhost:3001) instead of the *original* host, so
// Next.js's Server Action CSRF check rejects the request with
// "Invalid Server Actions request" because Origin ≠ X-Forwarded-Host.
//
// This dev-only fix corrects the `x-forwarded-host` header to match the
// browser's Origin for local/trusted origins only.  It does NOT run in
// production (deployed environments) and only affects Server Action POSTs
// from localhost / private-IP origins — it does not disable the CSRF check,
// it makes the proxy headers consistent so the existing CSRF check passes.
//
// The proper long-term fix is to configure the proxy to set
// X-Forwarded-Host to the original request host, not the destination.

/** Local/trusted origin hosts that may need proxy header correction in dev. */
const LOCAL_ORIGIN_PATTERNS: readonly RegExp[] = [
  /^localhost(:\d+)?$/i,
  /^127\.0\.0\.1(:\d+)?$/,
  /^::1(:\d+)?$/,
  /^\[::1\](:\d+)?$/,
  /^192\.168\.\d{1,3}\.\d{1,3}(:\d+)?$/,
  /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}(:\d+)?$/,
  /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}(:\d+)?$/,
];

function isLocalOriginHost(host: string): boolean {
  return LOCAL_ORIGIN_PATTERNS.some((p) => p.test(host));
}

/**
 * Dev-only: if a Server Action POST has a local Origin that doesn't match
 * x-forwarded-host, rewrite x-forwarded-host to match the Origin so the
 * Next.js CSRF check passes.  Returns a modified NextResponse or undefined
 * to continue with the normal middleware chain.
 */
function fixDevProxyHeaders(req: NextRequest): NextResponse | undefined {
  // Never run in production / deployed environments.
  if (isDeployed()) return undefined;

  // Only relevant for Server Action POSTs (Next-Action header present).
  const nextActionHeader = req.headers.get("next-action");
  if (!nextActionHeader) return undefined;

  const originHeader = req.headers.get("origin");
  if (!originHeader) return undefined;

  let originHost: string;
  try {
    originHost = new URL(originHeader).host;
  } catch {
    return undefined;
  }

  if (!isLocalOriginHost(originHost)) return undefined;

  const forwardedHost = req.headers.get("x-forwarded-host");
  const hostHeader = req.headers.get("host");

  // If x-forwarded-host already matches the origin, no fix needed.
  if (forwardedHost === originHost) return undefined;
  // If host header already matches the origin, no fix needed.
  if (!forwardedHost && hostHeader === originHost) return undefined;

  // Rewrite x-forwarded-host to match the browser's Origin so the
  // Server Action CSRF origin/host validation passes.
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-forwarded-host", originHost);
  return NextResponse.next({
    request: { headers: requestHeaders },
  });
}

/**
 * Redirect naked-domain requests to www.litlabs.net.
 *
 * Larry's site audit (2026-09-23 round 2): the bare domain must never render
 * a stuck loading state — apex → www is the canonical host for EVERY path
 * (previously only /sign-in and /oauth-consent were covered here; the rest
 * relied solely on the Cloudflare edge rule). This is defense in depth
 * behind that edge rule: Cloudflare 301s the apex before requests reach the
 * app, but if the edge rule is ever dropped the app still canonicalizes.
 *
 * Clerk session cookies and the <SignIn> component behave correctly only on
 * the canonical application domain (www.litlabs.net); the naked litlabs.net
 * domain returns an empty/broken sign-in page.
 *
 * This runs before bot detection to avoid leaking bot-detection headers
 * in the redirect and before Clerk middleware so the browser never sees
 * a broken Clerk state on the naked domain. Path and query string are
 * preserved; 308 keeps the request method for non-GET requests.
 */
export function redirectNakedToWww(req: NextRequest): NextResponse | null {
  if (process.env.NODE_ENV === "development") return null;

  const rawHost = req.headers.get("host") ?? "";
  // Strip port suffix and normalize case — proxies and browsers may send
  // "litlabs.net:443" or mixed case.
  const host = rawHost.split(":")[0].toLowerCase();

  // Canonical host takes precedence: if Host is already www or any other
  // non-apex host, never redirect (prevents loops when proxies set
  // x-forwarded-host differently from the actual Host).
  if (host !== "" && host !== "litlabs.net") return null;

  // Fallback: check x-forwarded-host only when Host is empty or is the apex.
  // This handles proxies that rewrite Host but preserve the original in
  // x-forwarded-host.
  const forwardedHost = (req.headers.get("x-forwarded-host") ?? "").split(":")[0].toLowerCase();
  const isApex = host === "litlabs.net" || (host === "" && forwardedHost === "litlabs.net");
  if (!isApex) return null;

  const redirectUrl = new URL(req.nextUrl.pathname + req.nextUrl.search, `https://www.litlabs.net`);
  // Preserve the full query string on the canonical host
  return NextResponse.redirect(redirectUrl, 308);
}

/**
 * Redirect legacy /profile/<username> URLs to the canonical /u/<username>
 * public profiles (social-mission Phase 2).
 *
 * The legacy route used to fabricate a person for any username; PR #333
 * replaced that with an honest placeholder, and the real database-backed
 * profiles now live at /u/[handle] (PR #334 + the social Phase 1 migration,
 * which has been applied to production).
 *
 * This runs before bot detection and Clerk auth so signed-out visitors
 * following old links land on the public profile instead of being bounced
 * to sign-in (/profile/* is a protected route; /u/* is public).
 *
 * Only the single-segment form redirects — bare /profile (the Account menu
 * link) and deeper paths are left alone.
 */
/**
 * Signed-in return routing (Larry, 2026-12-19): a signed-in user who
 * returns to the front page should be hopped straight back into Studio
 * instead of being parked on the public marketing homepage, which reads
 * as "signed out" even though the session is alive (the header already
 * showed his name and an "Open Studio" button; /studio restored his
 * project — only the hop was missing).
 *
 * Runs inside the Clerk middleware callback with the userId that the
 * existing session resolution already produced — no auth, session,
 * cookie, or sign-in logic changes. Signed-out requests return null and
 * render the marketing homepage exactly as before.
 *
 * 307 (temporary), never a permanent redirect: whether the hop applies
 * depends on the caller's session, so browsers must not cache it —
 * a user who signs out must land on the marketing page and stay there.
 * Only the exact root path hops; every other path is untouched, and
 * /studio itself never redirects here, so no loop is possible.
 *
 * Exported for direct unit testing, like redirectNakedToWww and
 * redirectLegacyProfileToU above/below.
 */
export function redirectSignedInRootToStudio(
  req: NextRequest,
  userId: string | null,
): NextResponse | null {
  if (!userId) return null;
  if (req.nextUrl.pathname !== "/") return null;
  return NextResponse.redirect(new URL("/studio", req.nextUrl.origin), 307);
}

export function redirectLegacyProfileToU(req: NextRequest): NextResponse | null {
  const match = /^\/profile\/([^/]+)\/?$/.exec(req.nextUrl.pathname);
  if (!match) return null;
  // nextUrl.pathname is already percent-encoded, so splice the raw segment
  // in directly (encoding it again would double-encode % as %25).
  // Build from the origin rather than clone(): NextURL's trailing-slash
  // normalization would otherwise carry the original trailing slash over,
  // and /profile/foo/ should land on the same canonical /u/foo. The query
  // string is preserved explicitly.
  const url = new URL(`/u/${match[1]}`, req.nextUrl.origin);
  url.search = req.nextUrl.search;
  return NextResponse.redirect(url, 308);
}

// Dev proxy header fix wraps the bot detection so it runs first.
// Bot detection wraps the Clerk/passthrough middleware so it runs next.
const middleware = (req: NextRequest, ...rest: never[]): Promise<NextResponse> => {
  const nakedRedirect = redirectNakedToWww(req);
  if (nakedRedirect) return Promise.resolve(nakedRedirect);

  // Break broken OAuth state cycles: if the sign-in/sign-up page has a
  // stale `sign_in_force_redirect` or `sign_in_fallback_redirect` param from
  // a failed OAuth attempt, the Clerk SDK fails to initialize. Strip the
  // param and redirect to a clean URL so the user gets a fresh form.
  const pathname = req.nextUrl.pathname;
  const hasBrokenParam = req.nextUrl.searchParams.has("sign_in_force_redirect") ||
    req.nextUrl.searchParams.has("sign_in_fallback_redirect");
  if ((pathname === "/sign-in" || pathname === "/sign-up") && hasBrokenParam) {
    const cleanUrl = new URL(pathname, req.url);
    // Preserve redirect_url if present (legitimate post-sign-in destination)
    const redirectUrl = req.nextUrl.searchParams.get("redirect_url");
    if (redirectUrl) cleanUrl.searchParams.set("redirect_url", redirectUrl);
    // Force no-cache so browsers don't serve a stale cached error page
    const res = NextResponse.redirect(cleanUrl, 302);
    res.headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
    res.headers.set("Pragma", "no-cache");
    return Promise.resolve(res);
  }

  // Legacy /profile/<username> -> /u/<username>. Runs before auth so
  // signed-out visitors reach the public profile (see redirectLegacyProfileToU).
  const legacyProfileRedirect = redirectLegacyProfileToU(req);
  if (legacyProfileRedirect) return Promise.resolve(legacyProfileRedirect);

  const fixed = fixDevProxyHeaders(req);
  if (fixed) return Promise.resolve(fixed);
  // Handle /__clerk proxy requests before clerkMiddleware (which would
  // forward to frontend-api.clerk.dev without the fapiUrl override or
  // Cloudflare header stripping).
  if (req.nextUrl.pathname.startsWith("/__clerk") && isDeployed()) {
    return handleClerkProxy(req).then(res =>
      res ?? withBotProtection(innerMiddleware)(req, ...rest as never[])
    );
  }
  return withBotProtection(innerMiddleware)(req, ...rest as never[]);
};

export default middleware;

export const config = {
  matcher: [
    // Generated assets require the same authenticated middleware context as
    // their HTML entry; the broad static-extension exclusion must not skip it.
    "/api/preview/(.*)",
    // Exclude: Next.js internals, static images, the self-hosted EmulatorJS
    // runtime (large binary .data/.wasm/.js assets in public/), and other
    // static asset extensions. Running Clerk + bot middleware on these caused
    // 500s and wasted RAM.
    "/((?!_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml|manifest.json|emulatorjs|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|font|woff|woff2|ttf|eot|css|js|map)).*)",
    // Clerk Frontend API proxy path — handled by handleClerkProxy() in
    // the middleware. Must be in the matcher so the middleware intercepts
    // these requests before they reach a raw route handler.
    "/__clerk/(.*)",
  ],
};
