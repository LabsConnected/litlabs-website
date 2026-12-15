import { defineConfig, devices } from "@playwright/test";
import { existsSync, readFileSync } from "fs";
import path from "path";

const localServerURL = process.env.PLAYWRIGHT_DEV_SERVER === "true"
  ? "http://localhost:3001"
  : "http://127.0.0.1:3001";

function canonicalizeTestBaseURL(value: string): string {
  try {
    const url = new URL(value);
    // The apex is permanently redirected to www by Cloudflare. Normalize it
    // here so POST-based API tests keep their method across the redirect.
    if (url.hostname === "litlabs.net") url.hostname = "www.litlabs.net";
    return url.toString().replace(/\/$/, "");
  } catch {
    return value;
  }
}

const baseURL = canonicalizeTestBaseURL(
  process.env.PLAYWRIGHT_BASE_URL ??
    process.env.SMOKE_TEST_URL ??
    localServerURL,
);

const authDir = path.join(__dirname, "tests/playwright/.clerk");
const userAAuthFile = path.join(authDir, "user-a.json");
const userBAuthFile = path.join(authDir, "user-b.json");
const localEnv = existsSync(".env.local") ? readFileSync(".env.local", "utf-8") : "";
const hasLocalAuthState = existsSync(userAAuthFile);

// Check if .env.local has real Clerk credentials for integration tests
const hasRealClerk = (() => {
  if (process.env.PLAYWRIGHT_BASE_URL || process.env.SMOKE_TEST_URL) return true;
  return (
    localEnv.includes("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=") &&
    localEnv.includes("CLERK_SECRET_KEY=") &&
    !localEnv.includes('NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=""') &&
    !localEnv.includes('CLERK_SECRET_KEY=""')
  );
})();

const hasTestUsers = !!(
  process.env.CLERK_TEST_USER_A_EMAIL &&
  process.env.CLERK_TEST_USER_B_EMAIL
);

// Only include auth-dependent projects when credentials are available
const authProjects = (hasRealClerk && hasTestUsers) ? [
  {
    name: "auth-setup",
    testMatch: /auth\.setup\.ts/,
    use: { ...devices["Desktop Chrome"] },
  },
  {
    name: "mobile-chromium",
    testMatch: /mobile|golden/,
    use: {
      ...devices["Pixel 7"],
      storageState: path.join(authDir, "user-a.json"),
    },
    dependencies: ["auth-setup"],
  },
  {
    name: "authenticated-chromium",
    testMatch: /studio|chat|image|files|agents|billing|golden|projects|settings|profile|marketplace/,
    use: {
      ...devices["Desktop Chrome"],
      storageState: path.join(authDir, "user-a.json"),
    },
    dependencies: ["auth-setup"],
  },
  {
    name: "buyer-b",
    testMatch: /isolation|marketplace/,
    use: {
      ...devices["Desktop Chrome"],
      storageState: path.join(authDir, "user-b.json"),
    },
    dependencies: ["auth-setup"],
  },
] : [];

// The integration suite mixes anonymous API assertions with authenticated
// browser contexts created by auth.setup.ts. The existing authenticated
// projects do not match integration.spec.ts, so expose an explicit mapping
// only for the manual staging-auth workflow. The isolation spec assigns
// User A/User B storage state per describe block, so this project stays
// storage-state neutral.
const stagingAuthProjects = process.env.PLAYWRIGHT_STAGING_AUTH === "true"
  ? [
      {
        name: "staging-integration",
        testMatch: /integration\.spec\.ts/,
        use: { ...devices["Desktop Chrome"] },
      },
      {
        name: "staging-isolation",
        testMatch: /isolation\.spec\.ts/,
        use: { ...devices["Desktop Chrome"] },
      },
    ]
  : [];

const localMobileAcceptanceProject =
  !process.env.PLAYWRIGHT_BASE_URL &&
  !process.env.SMOKE_TEST_URL &&
  hasRealClerk &&
  hasLocalAuthState
    ? [{
        name: "local-mobile-acceptance",
        testMatch: /mobile-acceptance\.spec\.ts/,
        use: {
          ...devices["Pixel 7"],
          storageState: userAAuthFile,
        },
      },
      {
        name: "local-authenticated-chromium",
        testMatch: /studio\.spec\.ts/,
        use: {
          ...devices["Desktop Chrome"],
          storageState: userAAuthFile,
        },
      },
    ]
    : [];

export default defineConfig({
  testDir: "./tests/playwright",

  timeout: 90_000,
  expect: {
    timeout: 15_000,
    toHaveScreenshot: {
      animations: "disabled",
      maxDiffPixelRatio: 0.01,
    },
  },

  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 2 : undefined,

  reporter: [
    ["list"],
    // GitHub annotations name the failing Playwright test in CI;
    // without it the job shows only a generic exit-code line.
    ...(process.env.CI ? [["github"] as const] : []),
    ["html", { open: "never", outputFolder: "playwright-report" }],
    ["junit", { outputFile: "test-results/playwright-junit.xml" }],
  ],

  // Automatically start the production server before tests when testing locally.
  // Requires `pnpm build` to have been run first.
  // Set PLAYWRIGHT_BASE_URL or SMOKE_TEST_URL to test a remote deployment instead.
  ...(process.env.PLAYWRIGHT_BASE_URL || process.env.SMOKE_TEST_URL
    ? {}
    : {
        webServer: {
          command: process.env.PLAYWRIGHT_DEV_SERVER === "true" ? "pnpm dev:webpack" : "pnpm start",
          url: localServerURL,
          // Always allow 2 min — CI builds a full Next.js prod bundle before
          // `pnpm start`, which can take longer than the old 60 s limit.
          // Dev-server mode was already 120 s; match it for consistency.
          timeout: 120_000,
          // CI must always bind the server it launched for this run — reusing
          // an existing server risks testing stale state from an earlier job
          // or a stray local dev server. Local runs may reuse.
          reuseExistingServer: !process.env.CI,
          cwd: ".",
          env: (() => {
            const env: Record<string, string> = {};
            for (const [key, value] of Object.entries(process.env)) {
              if (!key.startsWith("VERCEL") && value !== undefined) {
                env[key] = value;
              }
            }
            env.CI = "true";
            env.PLAYWRIGHT_TEST = "true";
            // Middleware-level auth bypass is only valid when NO auth-capable
            // project is in the run. With real Clerk credentials + test users,
            // authenticated projects must see real enforcement — e.g. the
            // /wallet 307 redirect in billing.spec is a middleware guarantee
            // the bypass would silently invalidate.
            if (authProjects.length === 0 && localMobileAcceptanceProject.length === 0) {
              env.PLAYWRIGHT_AUTH_DISABLED = "true";
            }
            env.HOSTNAME = "0.0.0.0";
            env.PORT = "3001";
            return env;
          })(),
        },
      }),

  use: {
    baseURL,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },

  projects: [
    // ── LiTT agent smoke tests ──
    // Kept in tests/ so the autonomous builder can own a small, stable loop
    // without coupling its selectors to authenticated Studio state.
    {
      name: "litt-smoke",
      testDir: "./tests",
      testMatch: /[\\/]litt-smoke\.spec\.ts$/,
      use: {
        ...devices["Desktop Chrome"],
        // NOTE: javaScriptEnabled must stay on — the landing hero hydrates
        // client-side (mounted gate on the CTA), so a JS-disabled run only
        // ever sees the "Loading..." fallback and can never pass.
        storageState: { cookies: [], origins: [] },
      },
    },

    // ── Core blocking tests (deterministic, no external deps) ──
    // Homepage, pricing, marketplace, signup, protected routes, navigation,
    // security, accessibility, error states, API health
    {
      name: "public-chromium",
      testMatch: /public-routes|public-critical|error-states|security|site-audit|navigation|terminal|auth-gating/,
      use: {
        ...devices["Desktop Chrome"],
        storageState: { cookies: [], origins: [] },
      },
    },
    {
      name: "public-firefox",
      testMatch: /public-critical|routes-critical/,
      use: {
        ...devices["Desktop Firefox"],
        storageState: { cookies: [], origins: [] },
      },
    },
    {
      name: "public-webkit",
      testMatch: /public-critical|routes-critical/,
      use: {
        ...devices["Desktop Safari"],
        storageState: { cookies: [], origins: [] },
      },
    },

    // ── Accessibility tests (blocking — critical WCAG violations) ──
    {
      name: "accessibility-chromium",
      testMatch: /accessibility/,
      use: {
        ...devices["Desktop Chrome"],
        storageState: { cookies: [], origins: [] },
      },
    },

    // ── Self-contained auth tests — use Clerk backend API, no auth-setup dependency ──
    // Studio isolation needs terminal-server + DB — only run when explicitly enabled
    ...(process.env.PLAYWRIGHT_INTEGRATION === "true" ? [{
      name: "self-contained-auth",
      testMatch: /isolation/,
      use: {
        ...devices["Desktop Chrome"],
      },
    }] : []),

    // ── Visual regression (separate — needs baseline snapshots) ──
    // Run with: pnpm exec playwright test --project=visual-regression
    ...(process.env.PLAYWRIGHT_VISUAL === "true" ? [{
      name: "visual-regression",
      testMatch: /visual/,
      use: {
        ...devices["Desktop Chrome"],
        storageState: { cookies: [], origins: [] },
      },
    }] : []),

    // ── Provider smoke tests (needs API keys — not in core CI) ──
    // Run with: PLAYWRIGHT_PROVIDER_SMOKE=true pnpm exec playwright test
    ...(process.env.PLAYWRIGHT_PROVIDER_SMOKE === "true" ? [{
      name: "provider-smoke",
      testMatch: /public-chat-litt-smoke/,
      use: {
        ...devices["Desktop Chrome"],
        storageState: { cookies: [], origins: [] },
      },
    }] : []),

    // ── Authenticated projects — only when Clerk credentials are available ──
    ...stagingAuthProjects,
    ...localMobileAcceptanceProject,
    ...authProjects,
  ],
});
