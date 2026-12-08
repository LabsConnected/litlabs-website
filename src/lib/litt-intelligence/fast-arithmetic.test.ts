import { describe, it, expect, afterEach } from "vitest";
import { detectFastArithmetic, evaluateFastExpression } from "./fast-arithmetic";

/**
 * Deterministic FAST lane — the Nexus-side calculator that mirrors the
 * CLI utility-lane. Contracts: whole-prompt arithmetic only, bounded
 * parser (no eval), prose with numbers/operators falls through, kill
 * switch disables.
 */

afterEach(() => {
  delete process.env.LITT_DISABLE_FAST_ARITHMETIC;
});

describe("evaluateFastExpression", () => {
  it("evaluates basic arithmetic", () => {
    expect(evaluateFastExpression("12 * 8")).toBe(96);
    expect(evaluateFastExpression("2 + 3 * 4")).toBe(14);
    expect(evaluateFastExpression("(2 + 3) * 4")).toBe(20);
    expect(evaluateFastExpression("10 / 4")).toBe(2.5);
    expect(evaluateFastExpression("2 ^ 10")).toBe(1024);
    expect(evaluateFastExpression("-5 + 2")).toBe(-3);
  });

  it("rejects unparseable and non-finite input", () => {
    expect(evaluateFastExpression("1 / 0")).toBeNull();
    expect(evaluateFastExpression("1 % 0")).toBeNull();
    expect(evaluateFastExpression("abc")).toBeNull();
    expect(evaluateFastExpression("1 +")).toBeNull();
    expect(evaluateFastExpression("(1 + 2")).toBeNull();
    expect(evaluateFastExpression("")).toBeNull();
  });
});

describe("detectFastArithmetic", () => {
  it("answers symbolic arithmetic", () => {
    expect(detectFastArithmetic("12 * 8")).toBe("96");
    expect(detectFastArithmetic("what is 12 times 8")).toBe("96");
    expect(detectFastArithmetic("calculate 100 / 4")).toBe("25");
    expect(detectFastArithmetic("2+2=")).toBe("4");
  });

  it("answers natural-language operator words", () => {
    expect(detectFastArithmetic("25 multiplied by 16")).toBe("400");
    expect(detectFastArithmetic("what is 100 divided by 4?")).toBe("25");
    expect(detectFastArithmetic("10 plus 5")).toBe("15");
    expect(detectFastArithmetic("20 minus 8")).toBe("12");
  });

  it("answers percent-of queries", () => {
    expect(detectFastArithmetic("what is 45% of 200")).toBe("90");
    expect(detectFastArithmetic("15% of 80")).toBe("12");
  });

  it("falls through on prose that merely contains numbers", () => {
    expect(detectFastArithmetic("rewrite 2 + 2 in Python")).toBeNull();
    expect(detectFastArithmetic("how many times did the test fail")).toBeNull();
    expect(detectFastArithmetic("the timeout is over 5000")).toBeNull();
    expect(detectFastArithmetic("write a function that adds two numbers")).toBeNull();
    expect(detectFastArithmetic("what is the meaning of 42")).toBeNull();
  });

  it("falls through on non-arithmetic and oversized input", () => {
    expect(detectFastArithmetic("")).toBeNull();
    expect(detectFastArithmetic("   ")).toBeNull();
    expect(detectFastArithmetic("hello there")).toBeNull();
    expect(detectFastArithmetic(`1 + 1 ${"x".repeat(300)}`)).toBeNull();
  });

  it("kill switch disables the lane", () => {
    process.env.LITT_DISABLE_FAST_ARITHMETIC = "1";
    expect(detectFastArithmetic("12 * 8")).toBeNull();
  });
});
