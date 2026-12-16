import { describe, expect, it } from "vitest";
import {
  CLERK_PRODUCTION_PROXY_URL,
  resolveClerkProxyUrl,
  shouldProxyClerkFrontendApi,
} from "@/lib/clerk-proxy";

// Environment isolation (2026-12-15): production uses the www Clerk
// proxy; local DEV and staging use their own Clerk development instance
// directly and must never route auth through production.
describe("clerk proxy environment isolation", () => {
  it("production (pk_live/sk_live) uses the www proxy, client and server agree", () => {
    expect(resolveClerkProxyUrl("pk_live_example")).toBe(
      CLERK_PRODUCTION_PROXY_URL,
    );
    expect(CLERK_PRODUCTION_PROXY_URL).toBe("https://www.litlabs.net/__clerk");
    expect(shouldProxyClerkFrontendApi("pk_live_example", "sk_live_example")).toBe(true);
  });

  it("staging (pk_test/sk_test) gets no proxy — own Clerk instance", () => {
    expect(resolveClerkProxyUrl("pk_test_example")).toBeUndefined();
    expect(shouldProxyClerkFrontendApi("pk_test_example", "sk_test_example")).toBe(false);
  });

  it("local DEV (pk_test / placeholder / missing) gets no proxy", () => {
    expect(resolveClerkProxyUrl("pk_test_YnVpbGQtcGxhY2Vob2xkZXIubG9jYWwk")).toBeUndefined();
    expect(resolveClerkProxyUrl(undefined)).toBeUndefined();
    expect(shouldProxyClerkFrontendApi(undefined, undefined)).toBe(false);
  });

  it("mismatched key pairs never proxy", () => {
    expect(shouldProxyClerkFrontendApi("pk_live_example", "sk_test_example")).toBe(false);
    expect(shouldProxyClerkFrontendApi("pk_test_example", "sk_live_example")).toBe(false);
  });
});
