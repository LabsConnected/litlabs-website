import { defineConfig, devices } from "@playwright/test";
import { existsSync, readFileSync } from "fs";

// Dedicated Local PC Bridge acceptance config. Runs against an already
// running isolated stack: local Supabase (npx supabase start), Next.js
// dev on :3100, terminal-server on :4299. No webServer — the run must
// never touch the canonical :3001/:4001 services.
//
// Clerk credentials are loaded from .env.local so @clerk/testing can
// mint passwordless sign-ins for the dedicated bridge test users.

const env = existsSync(".env.local") ? readFileSync(".env.local", "utf-8") : "";
for (const line of env.split(/\r?\n/)) {
  const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
  if (m && process.env[m[1]] === undefined) {
    process.env[m[1]] = m[2];
  }
}
if (!process.env.CLERK_PUBLISHABLE_KEY && process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY) {
  process.env.CLERK_PUBLISHABLE_KEY = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
}

export default defineConfig({
  testDir: "./tests/playwright",
  testMatch: /[\\/]local-bridge\.spec\.ts$/,
  timeout: 180_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3100",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
  },
  projects: [
    {
      name: "local-bridge",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
