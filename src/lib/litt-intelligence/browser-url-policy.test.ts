/**
 * Agent Browser Phase 2 — URL policy regression tests (§5.3).
 *
 * Pure unit tests over checkBrowserUrlPolicy / normalizeBrowserUrl:
 * loopback, link-local, metadata endpoints, non-http(s) schemes, and
 * credential-phishing hostname patterns must be blocked; ordinary
 * https URLs must pass.
 */
import { describe, it, expect } from "vitest";
import { checkBrowserUrlPolicy, normalizeBrowserUrl } from "./browser-url-policy";

describe("normalizeBrowserUrl", () => {
  it("adds https:// to bare domains", () => {
    expect(normalizeBrowserUrl("example.com")).toBe("https://example.com/");
  });

  it("rejects non-http(s) schemes", () => {
    expect(normalizeBrowserUrl("file:///etc/passwd")).toBeNull();
    expect(normalizeBrowserUrl("chrome://settings")).toBeNull();
    expect(normalizeBrowserUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeBrowserUrl("data:text/html,hi")).toBeNull();
    expect(normalizeBrowserUrl("ftp://example.com")).toBeNull();
  });
});

describe("checkBrowserUrlPolicy", () => {
  it("allows ordinary https URLs", () => {
    expect(checkBrowserUrlPolicy("https://example.com/page?q=1").allowed).toBe(true);
    expect(checkBrowserUrlPolicy("example.com").allowed).toBe(true);
  });

  it("blocks loopback addresses", () => {
    for (const url of [
      "http://127.0.0.1/",
      "http://127.0.0.1:3000/admin",
      "http://127.1.2.3/",
      "http://localhost/",
      "http://localhost:8080/",
      "http://[::1]/",
    ]) {
      const r = checkBrowserUrlPolicy(url);
      expect(r.allowed, url).toBe(false);
      expect(r.reason).toMatch(/loopback|localhost/i);
    }
  });

  it("blocks the unspecified address", () => {
    const r = checkBrowserUrlPolicy("http://0.0.0.0/");
    expect(r.allowed).toBe(false);
  });

  it("blocks link-local addresses", () => {
    const r = checkBrowserUrlPolicy("http://169.254.10.20/");
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/link-local/i);
  });

  it("blocks the cloud metadata IP explicitly", () => {
    const r = checkBrowserUrlPolicy("http://169.254.169.254/latest/meta-data/");
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/metadata/i);
    expect(r.host).toBe("169.254.169.254");
  });

  it("blocks cloud metadata hostnames", () => {
    for (const host of ["metadata.google.internal", "instance-data"]) {
      const r = checkBrowserUrlPolicy(`http://${host}/`);
      expect(r.allowed, host).toBe(false);
      expect(r.reason).toMatch(/metadata/i);
    }
  });

  it("blocks non-http(s) schemes", () => {
    for (const url of ["file:///etc/passwd", "chrome://settings", "javascript:alert(1)"]) {
      const r = checkBrowserUrlPolicy(url);
      expect(r.allowed, url).toBe(false);
    }
  });

  it("blocks credential-phishing hosts", () => {
    for (const url of [
      "https://paypa1-secure-login.com/",
      "https://apple-id-verify.net/",
      "https://micorsoft-login.com/",
      "https://account-suspended-alert.com/",
      "https://xn--pple-43d.com/",
    ]) {
      const r = checkBrowserUrlPolicy(url);
      expect(r.allowed, url).toBe(false);
      expect(r.reason).toMatch(/phishing/i);
    }
  });

  it("does not block legitimate lookalike-adjacent hosts used in tests", () => {
    // example.com is the canonical safe host; policy must not false-positive.
    expect(checkBrowserUrlPolicy("https://example.com/").allowed).toBe(true);
  });

  it("allows the canonical brand domains and their subdomains", () => {
    // The typosquat patterns' character classes ([o0], [l1], …) match the
    // brands' real spellings, so the canonical domains must be exempt —
    // otherwise the policy blocks the real sites.
    for (const url of [
      "https://google.com/",
      "https://www.google.com/",
      "https://mail.google.com/",
      "https://accounts.google.com/",
      "https://microsoft.com/",
      "https://www.microsoft.com/",
      "https://amazon.com/",
      "https://www.amazon.com/",
      "https://facebook.com/",
      "https://www.facebook.com/",
      "https://netflix.com/",
      "https://www.netflix.com/",
      "https://paypal.com/",
      "https://www.paypal.com/",
    ]) {
      const r = checkBrowserUrlPolicy(url);
      expect(r.allowed, url).toBe(true);
    }
  });

  it("regression: https://google.com is allowed (brand false positive)", () => {
    // Larry hit this live: the Studio browser blocked google.com with
    // "blocked by phishing policy (typosquat of a tech brand)" because
    // /g[o0]{2}gle/ matches the real spelling.
    const r = checkBrowserUrlPolicy("https://google.com/");
    expect(r.allowed).toBe(true);
    expect(r.host).toBe("google.com");
  });

  it("still blocks typosquats and lookalikes of the canonical brands", () => {
    for (const url of [
      "https://g00gle.com/",
      "https://googel.com/",
      "https://google-login.com/",
      "https://google.com.evil.com/",
      "https://paypa1.com/",
      "https://micorsoft.com/",
      "https://amaz0n.com/",
      "https://faceb00k.com/",
      "https://netf1ix.com/",
    ]) {
      const r = checkBrowserUrlPolicy(url);
      expect(r.allowed, url).toBe(false);
      expect(r.reason, url).toMatch(/phishing/i);
    }
  });

  it("labels blocked brand lookalikes as typosquats", () => {
    const r = checkBrowserUrlPolicy("https://g00gle.com/");
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/typosquat of a tech brand/i);
  });

  it("rejects garbage input", () => {
    const r = checkBrowserUrlPolicy("not a url!!!");
    expect(r.allowed).toBe(false);
  });
});
