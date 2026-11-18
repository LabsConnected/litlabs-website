import { describe, it, expect } from "vitest";
import { redactLocalSecrets } from "./local-secret-filter";

describe("redactLocalSecrets", () => {
  it("passes clean content through untouched", () => {
    const src = "export const x = 1;\n// hello world\n";
    const r = redactLocalSecrets(src);
    expect(r.text).toBe(src);
    expect(r.redactedCount).toBe(0);
  });

  it("redacts private keys, tokens, and KEY= assignments", () => {
    const src = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEpAIBAAKCAQEA7",
      "-----END RSA PRIVATE KEY-----",
      'OPENAI_API_KEY="sk-abcdefghijklmnopqrstuvwxyz123456"',
      "ghp_abcdefghijklmnopqrstuvwxyz1234567890",
      "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      "const url = 'https://api.example.com';",
    ].join("\n");
    const r = redactLocalSecrets(src);
    expect(r.redactedCount).toBeGreaterThanOrEqual(4);
    expect(r.text).not.toContain("MIIEpAIBAAKCAQEA7");
    expect(r.text).not.toContain("sk-abcdef");
    expect(r.text).not.toContain("ghp_abcdef");
    expect(r.text).toContain("api.example.com");
  });

  it("redacts JWTs and Bearer tokens", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const r = redactLocalSecrets(`token: Bearer abcdefghijklmnopqrstuvwxyz012345\n${jwt}`);
    expect(r.redactedCount).toBeGreaterThanOrEqual(2);
    expect(r.text).not.toContain(jwt);
  });
});
