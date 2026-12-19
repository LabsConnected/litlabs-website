import { describe, it, expect } from "vitest";
import { HOST_EXECUTION_UNAVAILABLE_MESSAGE } from "@/lib/projects/runtime-state";
import { isSafeRefusalCode, safeRefusalText } from "./safe-refusals";

/**
 * Walk2 D2 (2026-12-19): the safe-refusal allowlist is the one
 * decision point for rendering a server refusal's plain detail on
 * surfaces that otherwise flatten errors (the phone banner, the
 * transcript's failure label). Only the coded host-execution
 * refusal qualifies — everything else keeps the generic treatment.
 */
describe("safe-refusals", () => {
  it("approves only the host-execution refusal code", () => {
    expect(isSafeRefusalCode("TOOL_EXECUTION_UNAVAILABLE")).toBe(true);
    expect(isSafeRefusalCode("PROJECT_MISMATCH")).toBe(false);
    expect(isSafeRefusalCode("SOME_PROVIDER_ERROR")).toBe(false);
    expect(isSafeRefusalCode(null)).toBe(false);
    expect(isSafeRefusalCode(undefined)).toBe(false);
    expect(isSafeRefusalCode("")).toBe(false);
  });

  it("extracts the canonical plain message from a persisted failure reason", () => {
    const reason = `Execution failed: ${HOST_EXECUTION_UNAVAILABLE_MESSAGE} (workspace: home)`;
    expect(safeRefusalText(reason)).toBe(HOST_EXECUTION_UNAVAILABLE_MESSAGE);
  });

  it("returns null for ordinary failure text", () => {
    expect(safeRefusalText("Groq 429: rate limited")).toBeNull();
    expect(safeRefusalText("We hit a snag")).toBeNull();
    expect(safeRefusalText(null)).toBeNull();
    expect(safeRefusalText(undefined)).toBeNull();
    expect(safeRefusalText("")).toBeNull();
  });
});
