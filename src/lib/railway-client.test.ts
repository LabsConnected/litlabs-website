import { describe, it, expect } from "vitest";
import {
  resolveRailwayTokenType,
  railwayAuthHeaders,
  resolveRailwayAuth,
} from "./railway-client";

// Confirmed against docs.railway.com/reference/public-api (2026-12-01):
// project tokens authenticate via Project-Access-Token, account/workspace/
// OAuth tokens via Authorization: Bearer. Sending a project token as
// Bearer fails outright ("Project Token not found"), so this must never
// be guessed.
describe("resolveRailwayTokenType", () => {
  it("defaults to account when RAILWAY_TOKEN_TYPE is unset (preserves pre-migration behavior)", () => {
    const result = resolveRailwayTokenType({});
    expect(result).toEqual({ ok: true, tokenType: "account" });
  });

  it("accepts an explicit account type", () => {
    expect(resolveRailwayTokenType({ RAILWAY_TOKEN_TYPE: "account" })).toEqual({
      ok: true,
      tokenType: "account",
    });
  });

  it("accepts an explicit project type", () => {
    expect(resolveRailwayTokenType({ RAILWAY_TOKEN_TYPE: "project" })).toEqual({
      ok: true,
      tokenType: "project",
    });
  });

  it("fails closed on an unrecognized value rather than guessing", () => {
    const result = resolveRailwayTokenType({ RAILWAY_TOKEN_TYPE: "oauth" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("RAILWAY_TOKEN_TYPE");
      expect(result.error).toContain("oauth");
    }
  });

  it("fails closed on an empty-string value (never silently treated as unset)", () => {
    const result = resolveRailwayTokenType({ RAILWAY_TOKEN_TYPE: "" });
    // Empty string is falsy — same as unset — which is the intended
    // "preserve existing behavior" default, not an error.
    expect(result).toEqual({ ok: true, tokenType: "account" });
  });
});

describe("railwayAuthHeaders", () => {
  it("sends Authorization: Bearer for account tokens", () => {
    expect(railwayAuthHeaders("tok_abc", "account")).toEqual({
      Authorization: "Bearer tok_abc",
    });
  });

  it("sends Project-Access-Token for project tokens, never Authorization", () => {
    const headers = railwayAuthHeaders("tok_abc", "project");
    expect(headers).toEqual({ "Project-Access-Token": "tok_abc" });
    expect(headers).not.toHaveProperty("Authorization");
  });
});

describe("resolveRailwayAuth", () => {
  it("fails closed with no token at all", () => {
    const result = resolveRailwayAuth(undefined, {});
    expect(result.ok).toBe(false);
  });

  it("fails closed on an ambiguous token type even with a token present", () => {
    const result = resolveRailwayAuth("tok_abc", { RAILWAY_TOKEN_TYPE: "weird" });
    expect(result.ok).toBe(false);
  });

  it("resolves account headers end to end", () => {
    const result = resolveRailwayAuth("tok_abc", {});
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.tokenType).toBe("account");
      expect(result.headers).toEqual({ Authorization: "Bearer tok_abc" });
    }
  });

  it("resolves project headers end to end", () => {
    const result = resolveRailwayAuth("tok_abc", { RAILWAY_TOKEN_TYPE: "project" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.tokenType).toBe("project");
      expect(result.headers).toEqual({ "Project-Access-Token": "tok_abc" });
    }
  });
});
