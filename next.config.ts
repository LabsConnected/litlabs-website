import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs";
import { CANONICAL_REDIRECTS } from "./src/lib/canonical-redirects";
import { PREVIEW_CONTENT_SECURITY_POLICY } from "./src/lib/projects/preview-csp";
import { PROXIED_DOCUMENT_CSP } from "./src/lib/studio/browser-proxy";
import { devTerminalConnectSrcEntries } from "./src/lib/terminal-csp";

// Named export of the plain config (pre-Sentry-wrap) so tests can assert on
// it directly without invoking withSentryConfig's own side effects.
export const nextConfig: NextConfig = {
  reactCompiler: true,

  // Larry, 2026-12-13: the Next dev-tools "N" badge overlaps the Studio
  // header/composer on his phone in local-first dev. Off everywhere;
  // build errors still surface as overlays and in the terminal.
  devIndicators: false,

  // Standalone output — produces a minimal self-contained server in
  // .next/standalone that doesn't need node_modules at runtime. This is
  // the recommended mode for Docker deployments (Railway). The Dockerfile
  // copies .next/standalone + .next/static + public into the runtime image.
  output: "standalone",

  // Production builds MUST fail on TypeScript errors.
  //
  // This was `ignoreBuildErrors: true`, justified by "tsc --noEmit is run
  // separately and passes cleanly". It did not: the CLI package failed to
  // compile for weeks behind this flag, because vitest transpiles without
  // type-checking and nothing else gated the build. A type error that
  // cannot fail any pipeline is a type error nobody sees.
  typescript: {
    ignoreBuildErrors: false,
  },

  // ============================================
  // PERFORMANCE OPTIMIZATIONS
  // ============================================

  // Allow local browser previews and proxy origins in dev.
  // 100.107.123.73 is Larry's PC on his Tailscale tailnet: without it,
  // Next dev blocks the HMR websocket (and chunk requests carrying an
  // Origin header) for phone previews over http://100.107.123.73:<port>,
  // which leaves the page unhydrated -- dead hamburger menu, no Clerk
  // sign-in form (verified 2026-12-10, local-first preview).
  allowedDevOrigins: ["127.0.0.1", "localhost", "192.168.0.77", "100.107.123.73", "litreeceo.tail04f279.ts.net"],

  // Avoid Windows EPERM errors during .next cleanup
  cleanDistDir: false,

  // Turbopack workspace root (fixes lockfile detection warning)
  turbopack: {
    root: process.cwd(),
  },

  experimental: {
    turbopackFileSystemCacheForBuild: true,
    optimizePackageImports: [
      "@supabase/supabase-js",
      "lucide-react",
      "react-markdown",
      "zustand",
      "framer-motion",
      "@phosphor-icons/react",
    ],
    // Server Actions origin validation (CSRF protection).
    //
    // Next.js rejects Server Action POSTs when the browser's Origin header
    // doesn't match the Host / X-Forwarded-Host header. Behind reverse
    // proxies (Cloudflare → Railway) the proxy-origin can differ from the
    // internal host, and in local dev a tunnel/proxy (e.g. stitch-mcp,
    // cloudflared) can forward to localhost:3001 while the browser's Origin
    // is 127.0.0.1:<dynamic-port>.  Listing the trusted frontend origins
    // here lets those legitimate cross-host action requests through without
    // disabling the CSRF check entirely.
    //
    // Production domains:
    //   litlabs.net / www.litlabs.net  — Cloudflare → Railway
    //   *.up.railway.app               — direct Railway internal domain
    //
    // Local dev origins:
    //   localhost:3001 / 127.0.0.1:3001 — direct dev server access
    //
    // NOTE: tunnel/proxy origins with dynamic ports (e.g. 127.0.0.1:21151)
    // cannot be statically listed. The correct fix for those is to configure
    // the proxy to set X-Forwarded-Host to the *original* request host (not
    // the destination). This config covers the known stable origins.
    serverActions: {
      allowedOrigins: [
        // Production — Cloudflare frontend
        "litlabs.net",
        "www.litlabs.net",
        // Production — Railway internal domain
        "*.up.railway.app",
        // Local dev — direct access
        "localhost:3001",
        "127.0.0.1:3001",
        "[::1]:3001",
      ],
    },
  },

  // Clerk must be transpiled by Next.js so that ClerkProvider (root layout)
  // and useSession() (used inside <SignIn/>) share ONE React context instance.
  // Without this, Turbopack can emit two separate copies of @clerk/react
  // in the client bundle — each with its own createContext() — so the context
  // ClerkProvider sets is not the same context useSession reads from, causing
  // "useSession can only be used within the <ClerkProvider /> component" on the
  // /sign-in page even though ClerkProvider is present in the tree.
  //
  // NOTE: @clerk/clerk-react was renamed to @clerk/react in Clerk Core 3
  // (shipped with @clerk/nextjs v7). The old package name is no longer used.
  transpilePackages: [
    "@clerk/nextjs",
    "@clerk/react",
    "@clerk/shared",
  ],

  // Image optimization
  images: {
    formats: ["image/avif", "image/webp"],
    deviceSizes: [640, 750, 828, 1080, 1200, 1920, 2048, 3840],
    imageSizes: [16, 32, 48, 64, 96, 128, 256, 384],
    // Next 16's optimizer rejects any q= value not explicitly listed here
    // (default allowlist is [75] only). MEDIA_THUMB_QUALITY (thumbnail.ts)
    // requests q=60 for every Media grid thumbnail — without 60 listed,
    // every uploaded-image thumbnail 400s (D-C, 2026-12-04 staging defect
    // brief). 75 stays listed for every other image path's default quality.
    qualities: [60, 75],
    remotePatterns: [
      {
        protocol: "https",
        hostname: "**.supabase.co",
      },
      {
        protocol: "https",
        hostname: "images.unsplash.com",
      },
      {
        protocol: "https",
        hostname: "image.pollinations.ai",
      },
      {
        protocol: "https",
        hostname: "img.youtube.com",
      },
      {
        protocol: "https",
        hostname: "img.clerk.com",
      },
      {
        protocol: "https",
        hostname: "images.clerk.dev",
      },
      {
        protocol: "https",
        hostname: "**.r2.cloudflarestorage.com",
      },
      {
        // Default R2 public URLs (lib/r2 getPublicAssetUrl falls back to
        // https://<bucket>.<account>.r2.dev/... when R2_PUBLIC_URL is
        // unset). Asset Lake thumbnails route through the optimizer —
        // without this entry those URLs are rejected with 400.
        protocol: "https",
        hostname: "**.r2.dev",
      },
      {
        protocol: "https",
        hostname: "**.googleusercontent.com",
      },
      {
        protocol: "https",
        hostname: "avatars.githubusercontent.com",
      },
      {
        protocol: "https",
        hostname: "thumbnails.libretro.com",
      },
    ],
  },

  productionBrowserSourceMaps: false,
  compress: true,
  poweredByHeader: false,

  // ============================================
  // CACHING & HEADERS
  // ============================================

  async headers() {
    return [
      // Security headers
      {
        source: "/(.*)",
        headers: [
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            key: "X-Frame-Options",
            value: "DENY",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "Permissions-Policy",
            value:
              "geolocation=(), microphone=(self), camera=(self), display-capture=(self), payment=(self), usb=(), gamepad=(self)",
          },
          {
            key: "Cross-Origin-Opener-Policy",
            value: "same-origin-allow-popups",
          },
          {
            key: "Cross-Origin-Embedder-Policy",
            value: "unsafe-none",
          },
          {
            key: "Content-Security-Policy",
            value: [
              "default-src 'self'",
              "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' https://*.clerk.com https://*.clerk.accounts.dev https://js.clerk.dev https://clerk.litlabs.net https://accounts.google.com https://challenges.cloudflare.com https://cdn-cgi.cloudflare.com https://static.cloudflareinsights.com https://litlabs.net https://www.litlabs.net https://cdn.emulatorjs.org https://v8.js-dos.com",
              "script-src-elem 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' https://*.clerk.com https://*.clerk.accounts.dev https://js.clerk.dev https://clerk.litlabs.net https://accounts.google.com https://challenges.cloudflare.com https://cdn-cgi.cloudflare.com https://static.cloudflareinsights.com https://litlabs.net https://www.litlabs.net https://cdn.emulatorjs.org https://v8.js-dos.com",
              "script-src-attr 'none'",
              "style-src 'self' 'unsafe-inline' https://*.clerk.com https://cdn.emulatorjs.org https://v8.js-dos.com",
              "style-src-elem 'self' 'unsafe-inline' https://*.clerk.com https://cdn.emulatorjs.org https://v8.js-dos.com",
              "img-src 'self' data: blob: https://images.unsplash.com https://*.supabase.co https://image.pollinations.ai https://img.clerk.com https://images.clerk.dev https://fal.media https://storage.googleapis.com https://img.youtube.com https://*.googleusercontent.com https://lh3.googleusercontent.com https://avatars.githubusercontent.com https://upload.wikimedia.org https://placehold.co https://vercel.com https://cdn.emulatorjs.org https://v8.js-dos.com https://thumbnails.libretro.com https://duckduckgo.com https://imgs.search.brave.com https://images.pexels.com https://*.staticflickr.com",
              "font-src 'self' data: https://*.clerk.com https://cdn.emulatorjs.org https://v8.js-dos.com",
              `connect-src 'self' blob: https://*.clerk.com https://*.clerk.accounts.dev https://api.clerk.dev https://api.clerk.com https://clerk-telemetry.com https://clerk.litlabs.net https://*.supabase.co wss://*.supabase.co https://api.openai.com https://openrouter.ai https://api.stripe.com https://fal.run https://fal.ai wss://*.fal.run https://image.pollinations.ai https://cloud.activepieces.com https://api.minimax.chat https://together.xyz https://api.together.xyz https://cloudflareinsights.com https://litlabs.net https://*.litlabs.net wss://*.litlabs.net https://*.up.railway.app wss://*.up.railway.app wss://*.pusher.com https://*.pusher.com https://cdn.emulatorjs.org https://v8.js-dos.com https://cdn.dos.zone https://generativelanguage.googleapis.com wss://generativelanguage.googleapis.com https://*.livekit.cloud wss://*.livekit.cloud${process.env.NODE_ENV === "development" ? ` ${devTerminalConnectSrcEntries().join(" ")}` : ""}`,
              "frame-src 'self' blob: data: https://open.spotify.com https://accounts.google.com https://challenges.cloudflare.com https://*.clerk.com https://*.clerk.accounts.dev https://clerk.litlabs.net https://*.github.io https://pacman.platzh1rsch.ch https://*.sudoku100.com https://minesweeper.github.io https://*.browserbase.com https://www.browserbase.com https://terminal.litlabs.net https://litlabs-terminal-server-production-0be1.up.railway.app https://terminal-server-production-68ac.up.railway.app",
              "worker-src 'self' blob: https://litlabs.net https://www.litlabs.net https://cdn.emulatorjs.org https://v8.js-dos.com",
              "media-src 'self' blob: data:",
              "object-src 'none'",
              "base-uri 'self'",
              // http://127.0.0.1:* allows the LiTT CLI's OAuth consent redirect:
              // Clerk's /v1/me/oauth/consent 303s to the CLI's ephemeral loopback
              // callback (RFC 8252 SS7.3). Browsers enforce form-action against the
              // final redirect target, not just the form's immediate POST target, so
              // without this the browser silently drops the redirect and the CLI
              // callback server never receives the authorization code.
              "form-action 'self' https://*.clerk.com https://*.clerk.accounts.dev https://api.clerk.dev https://api.clerk.com https://js.clerk.dev https://clerk.litlabs.net http://127.0.0.1:*",
              // upgrade-insecure-requests only applies in production: on an
              // http dev server bound to a LAN/Tailscale address it upgrades
              // every subresource to https and fails (no TLS in dev). It
              // would also rewrite ws:// terminal dials to wss://.
              ...(process.env.NODE_ENV === "production"
                ? ["upgrade-insecure-requests"]
                : []),
            ].join("; "),
          },
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
        ],
      },
      // Deployed USER-AUTHORED project output (/sites/[deploymentId]/...).
      //
      // This MUST override the application CSP above. The global "/(.*)" rule
      // would otherwise apply the full app CSP to user-generated HTML, and a
      // next.config header wins over one set inside a route handler — so the
      // `sandbox` directive that src/app/sites/[deploymentId]/[[...path]]/route.ts
      // documents as its primary control was silently stripped in production.
      // Verified against a live deployment: exactly one Content-Security-Policy
      // header was served, with no sandbox directive.
      //
      // Without `allow-same-origin` the document loads in an opaque origin: it
      // cannot read document.cookie or localStorage, and cannot make credentialed
      // same-origin requests to /api/*. That is what makes serving untrusted user
      // output from LiTT's own domain acceptable for V1.
      //
      // Keep this rule AFTER the global rule — for a duplicated header key the
      // later matching rule wins (same mechanism /arcade-runtime/:path* relies on).
      {
        source: "/sites/:path*",
        headers: [
          {
            key: "Content-Security-Policy",
            value: "sandbox allow-scripts allow-forms allow-popups",
          },
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
        ],
      },
      // Cache static assets for 1 year
      {
        source: "/static/(.*)",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
      // Static preview endpoint (/api/preview/[projectId]/...).
      //
      // Same rationale as /sites/:path* above: the global "/(.*)" rule would
      // otherwise apply X-Frame-Options: DENY (blocking the Studio iframe)
      // and the app CSP (stripping the route's sandbox directive).
      //
      // The preview route serves user-authored HTML from the workspace.
      // It must be frameable by Studio (same origin) and sandboxed so
      // untrusted scripts cannot access LiTT's cookies, storage, or APIs.
      //
      // The CSP comes from src/lib/projects/preview-csp.ts — the single
      // source of truth shared with the route handler (this config header
      // wins over the route header in production, so they must not drift).
      // Resource loads are intentionally unrestricted: generated sites are
      // built on third-party CDNs an origin allowlist can never enumerate,
      // and deployed user content (/sites/:path*) carries no resource
      // restrictions either. The opaque-origin sandbox and the
      // manifest-scoped preview token are the real security boundary.
      //
      // Keep this rule AFTER the global rule — later matching rule wins.
      {
        source: "/api/preview/:path*",
        headers: [
          {
            key: "Content-Security-Policy",
            value: PREVIEW_CONTENT_SECURITY_POLICY,
          },
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          // Allow framing by same origin (Studio). Do NOT use DENY here.
          {
            key: "X-Frame-Options",
            value: "SAMEORIGIN",
          },
        ],
      },
      // Studio Browser panel proxy (/api/studio/browser/proxy).
      //
      // Same rationale as /api/preview above: the global "/(.*)" rule
      // would otherwise apply X-Frame-Options: DENY and the app CSP to
      // the proxied document, and this config header wins over the
      // route's own headers in production — so the panel's iframe was
      // refused by OUR OWN headers even though the proxy route had
      // already stripped the target site's framing refusal (live
      // defect 2026-11-22: every site showed "refused to connect").
      //
      // The CSP comes from src/lib/studio/browser-proxy.ts
      // (PROXIED_DOCUMENT_CSP — the sandbox value the route stamps),
      // the single source of truth shared with the route handler, so
      // the two must not drift. The opaque-origin sandbox is the
      // security boundary for proxied content; framing is same-origin
      // only, exactly like the preview.
      //
      // Keep this rule AFTER the global rule — later matching rule wins.
      {
        source: "/api/studio/browser/proxy",
        headers: [
          {
            key: "Content-Security-Policy",
            value: PROXIED_DOCUMENT_CSP,
          },
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          // Allow framing by same origin (Studio). Do NOT use DENY here.
          {
            key: "X-Frame-Options",
            value: "SAMEORIGIN",
          },
        ],
      },
      // Cache fonts for 1 year
      {
        source: "/fonts/(.*)",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
      // Cache images for 30 days
      {
        source: "/images/(.*)",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=2592000, stale-while-revalidate=86400",
          },
        ],
      },
      // Versioned EmulatorJS runtime assets — immutable.
      // NOTE: CORP same-origin was removed — it may block the 7z decompression
      // worker from reading responses inside the srcdoc iframe in some browsers.
      // Missing files must return a real 404, never an HTML fallback.
      {
        source: "/emulatorjs/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
      // Self-hosted quick-play games — must be frameable by same-origin.
      // Overrides the global X-Frame-Options: DENY so the /games player
      // overlay can embed /games/play/2048/ and /games/play/hextris/.
      // SAMEORIGIN is safe — only litlabs.net can embed these pages.
      // The parent page CSP is intentionally NOT relaxed here: 2048 is fully
      // self-contained, and Hextris degrades gracefully to system fonts when
      // its Google Fonts stylesheet is blocked.
      {
        source: "/games/play/:path*",
        headers: [
          {
            key: "X-Frame-Options",
            value: "SAMEORIGIN",
          },
        ],
      },
      // Arcade runtime iframe host — must be frameable by same-origin.
      // Overrides the global X-Frame-Options: DENY so the emulator iframe
      // (loaded from /arcade-runtime/emulator-session.html) can be embedded
      // by the parent page at /games/retro/play/[gameId].
      // SAMEORIGIN is safe — only litlabs.net can embed these pages.
      //
      // IMPORTANT: We also override the CSP for this path. The EmulatorJS
      // 7z decompression worker (extract7z.js) runs inside a blob: Web Worker
      // and uses WASM. The parent page's strict CSP is inherited by the
      // same-origin iframe and can block the worker's WASM compilation or
      // postMessage calls, causing the "Decompress Game Core 99%" stall.
      // This permissive CSP allows everything the emulator needs while still
      // blocking external framing (X-Frame-Options: SAMEORIGIN).
      {
        source: "/arcade-runtime/:path*",
        headers: [
          {
            key: "X-Frame-Options",
            value: "SAMEORIGIN",
          },
          {
            key: "Cache-Control",
            value: "public, max-age=0, must-revalidate",
          },
          {
            key: "Content-Security-Policy",
            value: [
              "default-src 'self'",
              "base-uri 'self'",
              "object-src 'none'",
              // unsafe-eval + wasm-unsafe-eval belong in script-src (NOT
              // script-src-elem). Firefox ignores them in script-src-elem.
              // EmulatorJS needs them for WASM compilation + 7z worker.
              "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob: data:",
              "script-src-elem 'self' 'unsafe-inline' blob: data:",
              "style-src 'self' 'unsafe-inline'",
              "img-src 'self' blob: data:",
              "font-src 'self' data:",
              "connect-src 'self' blob:",
              "media-src 'self' blob: data:",
              "worker-src 'self' blob:",
              "child-src 'self' blob:",
              "frame-ancestors 'self'",
            ].join("; "),
          },
        ],
      },
    ];
  },

  // ============================================
  // ISR & REVALIDATION
  // ============================================

  async redirects() {
    return [
      { source: "/builder", destination: "/studio", permanent: false },
      { source: "/ai-builder", destination: "/studio", permanent: false },
      { source: "/chat", destination: "/studio?tool=chat", permanent: true },
      { source: "/code", destination: "/studio?intent=code", permanent: false },
      { source: "/litt", destination: "/studio?tool=chat", permanent: true },
      {
        source: "/litt-terminal",
        destination: "/studio?tool=terminal",
        permanent: true,
      },
      { source: "/flow", destination: "/studio?intent=loop", permanent: false },
      {
        source: "/generate",
        destination: "/studio?intent=image",
        permanent: false,
      },
      {
        source: "/studio/image",
        destination: "/studio?intent=image",
        permanent: false,
      },
      { source: "/agent", destination: "/studio?tool=workflows", permanent: false },
      {
        source: "/agent-chat",
        destination: "/studio?tool=agents",
        permanent: true,
      },
      { source: "/creator", destination: "/dashboard", permanent: true },
      { source: "/landing", destination: "/", permanent: true },
      { source: "/login", destination: "/sign-in", permanent: true },
      // Live verification (2026-09-26): /signup returned a branded 404.
      // Canonical route is /sign-up — alias it permanently.
      { source: "/signup", destination: "/sign-up", permanent: true },
      // Canonical route unification (polish program, issue #467): /discover
      // is the one true route for the community surface. The aliases 308 so
      // external links and future forks can never silently duplicate it.
      ...CANONICAL_REDIRECTS,
    ];
  },

  // The Clerk Frontend API proxy is handled by handleClerkProxy() in
  // src/proxy.ts, which calls clerkFrontendApiProxy() with an explicit
  // fapiUrl override and strips Cloudflare infrastructure headers (cf-*,
  // x-real-ip) that trigger Error 1000 when forwarded to clerk.litlabs.net.
  // No manual Next.js rewrite is needed.
};

export default withSentryConfig(nextConfig, {
  // For more information, see:
  // https://docs.sentry.io/platforms/javascript/guides/nextjs/

  // Upload a larger set of source maps for more accurate stack traces.
  widenClientFileUpload: true,

  // Hides source maps from generated client bundles. hideSourceMaps was
  // removed from @sentry/nextjs's SentryBuildOptions type (now
  // sourcemaps.disable) — this was a real, pre-existing type error on
  // main, just masked by incremental tsc caching; a cold typecheck (any
  // fresh PR branch) always surfaces it regardless of what the PR touches.
  sourcemaps: { disable: true },

  // Automatically tree-shake Sentry logger statements to reduce bundle size.
  disableLogger: true,
});
