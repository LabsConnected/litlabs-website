import { describe, it, expect } from "vitest";
import {
  getSafeRedirectUrl,
  redirectPreservingAuthUrl,
  DEFAULT_POST_LOGIN_DESTINATION,
} from "./safe-redirect-url";

describe("getSafeRedirectUrl", () => {
  it("accepts ordinary relative paths", () => {
    expect(getSafeRedirectUrl("/studio")).toBe("/studio");
    expect(getSafeRedirectUrl("/pricing")).toBe("/pricing");
    expect(getSafeRedirectUrl("/pricing?plan=pro")).toBe("/pricing?plan=pro");
    expect(getSafeRedirectUrl("/")).toBe("/");
  });

  it("rejects absolute URLs to attacker hosts", () => {
    expect(getSafeRedirectUrl("https://evil.com")).toBe(
      DEFAULT_POST_LOGIN_DESTINATION,
    );
    expect(getSafeRedirectUrl("http://evil.com/studio")).toBe(
      DEFAULT_POST_LOGIN_DESTINATION,
    );
  });

  it("rejects protocol-relative URLs", () => {
    expect(getSafeRedirectUrl("//evil.com")).toBe(
      DEFAULT_POST_LOGIN_DESTINATION,
    );
    expect(getSafeRedirectUrl("//evil.com/studio")).toBe(
      DEFAULT_POST_LOGIN_DESTINATION,
    );
  });

  it("rejects dangerous schemes", () => {
    expect(getSafeRedirectUrl("javascript:alert(1)")).toBe(
      DEFAULT_POST_LOGIN_DESTINATION,
    );
    expect(getSafeRedirectUrl("JaVaScRiPt:alert(1)")).toBe(
      DEFAULT_POST_LOGIN_DESTINATION,
    );
    expect(getSafeRedirectUrl("data:text/html,<h1>x</h1>")).toBe(
      DEFAULT_POST_LOGIN_DESTINATION,
    );
  });

  it("rejects backslash and control-character tricks", () => {
    expect(getSafeRedirectUrl("/\\evil.com")).toBe(
      DEFAULT_POST_LOGIN_DESTINATION,
    );
    expect(getSafeRedirectUrl("\\/evil.com")).toBe(
      DEFAULT_POST_LOGIN_DESTINATION,
    );
  });

  it("rejects encoded absolute URLs", () => {
    expect(
      getSafeRedirectUrl(encodeURIComponent("https://evil.com/studio")),
    ).toBe(DEFAULT_POST_LOGIN_DESTINATION);
    expect(getSafeRedirectUrl("%2F%2Fevil.com")).toBe(
      DEFAULT_POST_LOGIN_DESTINATION,
    );
  });

  it("rejects userinfo and subdomain lookalikes", () => {
    expect(getSafeRedirectUrl("https://www.litlabs.net@evil.com/")).toBe(
      DEFAULT_POST_LOGIN_DESTINATION,
    );
    expect(getSafeRedirectUrl("https://www.litlabs.net.evil.com/")).toBe(
      DEFAULT_POST_LOGIN_DESTINATION,
    );
  });

  it("falls back for empty, null, undefined, and garbage", () => {
    expect(getSafeRedirectUrl("")).toBe(DEFAULT_POST_LOGIN_DESTINATION);
    expect(getSafeRedirectUrl(null)).toBe(DEFAULT_POST_LOGIN_DESTINATION);
    expect(getSafeRedirectUrl(undefined)).toBe(DEFAULT_POST_LOGIN_DESTINATION);
    expect(getSafeRedirectUrl("   ")).toBe(DEFAULT_POST_LOGIN_DESTINATION);
    expect(getSafeRedirectUrl("notaurl")).toBe(DEFAULT_POST_LOGIN_DESTINATION);
    expect(getSafeRedirectUrl("%ZZ")).toBe(DEFAULT_POST_LOGIN_DESTINATION);
  });

  it("preserves absolute URLs on the app's own trusted hosts (Clerk OAuth flow)", () => {
    const oauth =
      "https://clerk.litlabs.net/oauth/authorize?client_id=abc&redirect_uri=https%3A%2F%2Fwww.litlabs.net%2Foauth-consent";
    expect(getSafeRedirectUrl(oauth)).toBe(oauth);
    expect(getSafeRedirectUrl("https://www.litlabs.net/studio")).toBe(
      "https://www.litlabs.net/studio",
    );
  });
});

describe("redirectPreservingAuthUrl (FR-073: auth cross-links keep the return path)", () => {
  it("carries a validated relative target onto the paired auth page", () => {
    const url = redirectPreservingAuthUrl("/sign-up", "/pricing");
    const parsed = new URL(url, "https://www.litlabs.net");
    expect(parsed.pathname).toBe("/sign-up");
    expect(parsed.searchParams.get("redirect_url")).toBe("/pricing");
  });

  it("round-trips: the receiving page's own validation recovers the target untouched", () => {
    const url = redirectPreservingAuthUrl("/sign-up", "/pricing");
    const received = new URL(url, "https://www.litlabs.net").searchParams.get(
      "redirect_url",
    );
    // This is exactly what /sign-up does with the param.
    expect(getSafeRedirectUrl(received)).toBe("/pricing");
  });

  it("carries a trusted absolute target (Clerk OAuth) as one encoded param", () => {
    const oauth =
      "https://clerk.litlabs.net/oauth/authorize?client_id=abc&redirect_uri=https%3A%2F%2Fwww.litlabs.net%2Foauth-consent";
    const url = redirectPreservingAuthUrl("/sign-up", oauth);
    const received = new URL(url, "https://www.litlabs.net").searchParams.get(
      "redirect_url",
    );
    expect(received).toBe(oauth);
    expect(getSafeRedirectUrl(received)).toBe(oauth);
  });

  it("returns the bare path when there is no intent worth carrying", () => {
    expect(
      redirectPreservingAuthUrl("/sign-up", DEFAULT_POST_LOGIN_DESTINATION),
    ).toBe("/sign-up");
    expect(redirectPreservingAuthUrl("/sign-in", "")).toBe("/sign-in");
  });
});
