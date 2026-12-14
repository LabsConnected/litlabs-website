import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      // `server-only` is a Next.js build-time marker that throws if imported
      // into client bundles. In vitest we just need it to resolve to nothing
      // so modules using it can be imported by tests. The stub lives in a
      // committed, source-controlled path so the test suite is reproducible
      // from a clean clone — not in an ignored local directory.
      "server-only": path.resolve(__dirname, "tests/stubs/server-only.ts"),
      // terminal-server owns simple-git; root tests import its workspace code.
      "simple-git": path.resolve(__dirname, "terminal-server/node_modules/simple-git"),
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    dangerouslyIgnoreUnhandledErrors: !!process.env.GITHUB_ACTIONS,
    isolate: true,
    // CI runners OOM with default parallelism (worker exited unexpectedly).
    maxWorkers: process.env.GITHUB_ACTIONS ? 1 : undefined,
    minWorkers: process.env.GITHUB_ACTIONS ? 1 : undefined,
    // Surface failing tests as GitHub annotations (readable without log access).
    reporters: process.env.GITHUB_ACTIONS ? ["default", "github-actions"] : ["default"],
    setupFiles: ["./tests/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}", "tests/**/*.test.{ts,tsx}"],
    exclude: [
      "node_modules",
      ".next",
      ".worktrees",
      "OmniRoute",
      "litlabs",
      "litlabs-website",
      "work",
      "Zoo-Code",
      "meta",
      "test-results",
      "playwright-report",
      "coverage",
      "**/__pycache__/**",
      "**/*.pyc",
      // Requires a built terminal server and the platform-specific node-pty binary.
      // Run this separately as an integration smoke test in a prepared environment.
      "tests/terminal-server-smoke.test.ts",
      // Import terminal-server workspace code (simple-git lives there).
      "tests/remote-protocol-contract.test.ts",
      "tests/termux-e2e-protocol.test.ts",
      // Real Chromium fixture, run separately with test:preview-browser.
      "tests/preview-static-browser.test.ts",
      // Integration tests that require live Supabase + OpenRouter credentials.
      // Run via `pnpm test:integration` (uses vitest.integration.config.ts).
      "tests/growth-engine-smoke.test.ts",
    ],
  },
});
