import { describe, expect, it } from "vitest";
import {
  CLERK_PRODUCTION_ISSUER,
  CLERK_PRODUCTION_PROXY_URL,
  CLERK_REGISTERED_PROXY_URL,
  extractTokenDiagnosticClaims,
  resolveAuthorizedParties,
  resolveClerkIssuer,
  resolveClerkProxyUrl,
  resolveServerClerkProxyUrl,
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

describe("clerk session server alignment (PR #1273 follow-up)", () => {
  it("production: client www proxy, server registered apex proxyUrl", () => {
    expect(resolveClerkProxyUrl("pk_live_example")).toBe(
      "https://www.litlabs.net/__clerk",
    );
    expect(resolveServerClerkProxyUrl("pk_live_example", "sk_live_example")).toBe(
      "https://litlabs.net/__clerk",
    );
    expect(CLERK_REGISTERED_PROXY_URL).toBe("https://litlabs.net/__clerk");
  });

  it("staging and local DEV: no server proxyUrl, own instance", () => {
    expect(resolveServerClerkProxyUrl("pk_test_example", "sk_test_example")).toBeUndefined();
    expect(resolveServerClerkProxyUrl(undefined, undefined)).toBeUndefined();
    expect(
      resolveServerClerkProxyUrl("pk_test_YnVpbGQtcGxhY2Vob2xkZXIubG9jYWwk", "sk_test_example"),
    ).toBeUndefined();
  });

  it("mismatched pairs: no server proxyUrl either direction", () => {
    expect(resolveServerClerkProxyUrl("pk_live_example", "sk_test_example")).toBeUndefined();
    expect(resolveServerClerkProxyUrl("pk_test_example", "sk_live_example")).toBeUndefined();
  });

  it("production issuer aligns to registered proxy, stale env overridden", () => {
    expect(CLERK_PRODUCTION_ISSUER).toBe("https://litlabs.net/__clerk");
    expect(
      resolveClerkIssuer("pk_live_example", "sk_live_example", "https://clerk.litlabs.net"),
    ).toBe("https://litlabs.net/__clerk");
    expect(
      resolveClerkIssuer("pk_live_example", "sk_live_example", "https://www.litlabs.net/__clerk"),
    ).toBe("https://litlabs.net/__clerk");
    expect(resolveClerkIssuer("pk_live_example", "sk_live_example")).toBe(
      "https://litlabs.net/__clerk",
    );
  });

  it("DEV/staging issuer is env-only; mismatch never forces prod issuer", () => {
    expect(
      resolveClerkIssuer("pk_test_example", "sk_test_example", "https://example.clerk.accounts.dev"),
    ).toBe("https://example.clerk.accounts.dev");
    expect(resolveClerkIssuer("pk_test_example", "sk_test_example")).toBeUndefined();
    expect(
      resolveClerkIssuer("pk_live_example", "sk_test_example", "https://example.clerk.accounts.dev"),
    ).toBe("https://example.clerk.accounts.dev");
  });

  it("production authorized parties always www + apex, env additions kept", () => {
    expect(resolveAuthorizedParties("pk_live_example", "sk_live_example")).toEqual([
      "https://www.litlabs.net",
      "https://litlabs.net",
    ]);
    // Apex-only env (the suspected bounce config) gains www.
    expect(
      resolveAuthorizedParties("pk_live_example", "sk_live_example", "https://litlabs.net"),
    ).toEqual(["https://www.litlabs.net", "https://litlabs.net"]);
    expect(
      resolveAuthorizedParties(
        "pk_live_example",
        "sk_live_example",
        "https://app.litlabs.net, https://www.litlabs.net",
      ),
    ).toEqual([
      "https://www.litlabs.net",
      "https://litlabs.net",
      "https://app.litlabs.net",
    ]);
  });

  it("DEV/staging parties env-only, prod origins never forced", () => {
    expect(resolveAuthorizedParties("pk_test_example", "sk_test_example")).toBeUndefined();
    expect(
      resolveAuthorizedParties("pk_test_example", "sk_test_example", "http://localhost:3000"),
    ).toEqual(["http://localhost:3000"]);
    expect(
      resolveAuthorizedParties("pk_live_example", "sk_test_example", "http://localhost:3000"),
    ).toEqual(["http://localhost:3000"]);
  });

  it("diagnostics extract iss/azp only, never subject or session", () => {
    const payload = Buffer.from(
      JSON.stringify({
        iss: "https://litlabs.net/__clerk",
        azp: "https://www.litlabs.net",
        sub: "user_secret_subject",
        sid: "sess_secret",
      }),
    ).toString("base64url");
    const claims = extractTokenDiagnosticClaims(`header.${payload}.signature`);
    expect(claims).toEqual({
      tokenIss: "https://litlabs.net/__clerk",
      tokenAzp: "https://www.litlabs.net",
    });
    expect(JSON.stringify(claims)).not.toContain("user_secret_subject");
    expect(JSON.stringify(claims)).not.toContain("sess_secret");
    expect(extractTokenDiagnosticClaims("not-a-token")).toEqual({
      tokenIss: null,
      tokenAzp: null,
    });
    expect(extractTokenDiagnosticClaims(undefined)).toEqual({
      tokenIss: null,
      tokenAzp: null,
    });
  });
});
