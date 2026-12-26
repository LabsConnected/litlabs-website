import { describe, it, expect } from "vitest";
import { computeContentHash } from "./document-hash";

describe("computeContentHash", () => {
  it("returns the same hash for identical bytes", () => {
    const a = computeContentHash(Buffer.from("hello world"));
    const b = computeContentHash(Buffer.from("hello world"));
    expect(a).toBe(b);
  });

  it("returns a different hash for different bytes", () => {
    const a = computeContentHash(Buffer.from("hello world"));
    const b = computeContentHash(Buffer.from("hello worlD"));
    expect(a).not.toBe(b);
  });

  it("returns a 64-char lowercase hex sha256 digest", () => {
    const h = computeContentHash(Buffer.from("x"));
    expect(h).toMatch(/^[0-9a-f]{64}$/);
  });
});
