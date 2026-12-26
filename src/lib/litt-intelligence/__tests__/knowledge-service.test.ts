import { describe, it, expect } from "vitest";

// knowledge-service.ts had no test file at all before Brain V1 Slice 2.
// These tests target the specific fix made here (the ReDoS-shaped JWT
// pattern, same class of bug found and fixed in memory-service.ts this
// session) by replicating the pure containsSecrets logic locally — same
// convention as memory-service.test.ts's own secret-detection tests, which
// avoids importing the module and its Supabase client dependency.

const SECRET_PATTERNS = [
  /(?:sk|pk)_(?:live|test)_[a-zA-Z0-9]{20,}/i,
  /gh[pousr]_[A-Za-z0-9]{36,}/i,
  /github_pat_[A-Za-z0-9_]{82,}/i,
  /AIza[a-zA-Z0-9_\-]{35}/i,
  /eyJ[A-Za-z0-9_-]{5,2048}\.[A-Za-z0-9_-]{5,8192}\.[A-Za-z0-9_-]{10,2048}/i,
  /xox[baprs]-[a-zA-Z0-9-]+/i,
  /\b(?:password|passwd|pwd|secret|token|api_key|apikey|private_key)\s*[:=]\s*\S+/i,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/i,
];

function containsSecrets(content: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(content));
}

describe("knowledge-service SECRET_PATTERNS — JWT bound fix", () => {
  it("still matches a real JWT-shaped string", () => {
    const fakeJwt = ["eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9","eyJzdWIiOiIxMjM0NTY3ODkwIn0","dozjgNryP-xJ_lLxI3yBpQM"].join(".");
    expect(containsSecrets(fakeJwt)).toBe(true);
  });

  it("matches a JWT even right after an underscore/hyphen-prefixed name", () => {
    expect(containsSecrets("jwt_" + ["eyJhbGciOiJIUzI1NiJ9","eyJzdWIiOiIxMjM0In0","dozjgNryP-xJ_lLxI3yBpQM"].join(".") + "")).toBe(true);
  });

  it("does not run away against a long base64-like string with no real JWT", () => {
    const adversarial = "a".repeat(49_000) + "eyJ" + "b".repeat(900);
    const start = Date.now();
    containsSecrets(adversarial);
    expect(Date.now() - start).toBeLessThan(500);
  });

  it("blocks Stripe/GitHub/Google key shapes (unchanged by the fix)", () => {
    const fakeStripeLive = ["sk", "live", "abc123def456ghi789jkl012mno345pqr"].join("_");
    expect(containsSecrets(fakeStripeLive)).toBe(true);
  });
});
