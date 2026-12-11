import { describe, it, expect } from "vitest";
import { homedir } from "node:os";
import { getCredentialFilePath, createCredentialStore } from "../lib/auth/credential-store.js";

/**
 * Regression guard for test isolation: if these fail, the suite is running
 * against the developer's real home or keychain and could damage a session.
 */
describe("test isolation guard", () => {
  it("runs under a temp HOME, never the real user home", () => {
    expect(homedir()).toContain("litt-vitest-home-");
  });

  it("places file credentials inside the sandbox", () => {
    const file = getCredentialFilePath("default");
    expect(file.startsWith(homedir())).toBe(true);
    expect(file).toContain(".config");
  });

  it("uses a test-only keychain namespace", async () => {
    expect(process.env.LITT_AUTH_KEYCHAIN_SERVICE).toMatch(/^litt-cli-auth-vitest-/);
  });

  it("has no ambient Clerk token", () => {
    expect(process.env.LITT_CLERK_TOKEN).toBeUndefined();
  });

  it("a file store write stays inside the sandbox", async () => {
    const store = createCredentialStore("file");
    await store.set("tokens", "sentinel");
    expect(await store.get("tokens")).toBe("sentinel");
    await store.delete("tokens");
    expect(await store.get("tokens")).toBeNull();
  });
});
