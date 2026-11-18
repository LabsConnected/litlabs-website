import { defineConfig, devices } from "@playwright/test";
import { existsSync, readFileSync } from "fs";

// Cloud-to-PC relay acceptance — isolated stack only:
//   Next.js dev :3100 (BRIDGE_RELAY_* env), bridge-relay :4300,
//   "remote PC" terminal-server :4399 reachable only via the relay.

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
  testMatch: /[\\/]local-bridge-relay-gates\.spec\.ts$/,
  timeout: 300_000,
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
      name: "local-bridge-relay",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
