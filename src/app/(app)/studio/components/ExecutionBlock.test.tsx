import { describe, it, expect } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ExecutionBlock, plainVerdictLabel } from "./ExecutionBlock";

describe("ExecutionBlock \u2014 compact plain row", () => {
  it("hides raw provider chains from old persisted runs behind Details", () => {
    const raw =
      "Failed \u00b7 All tool-calling models failed. Attempts: ollama/litt-hermes:64k(timeout, 30016ms). Excluded: gemini(health_cooldown:server_error), openrouter(credential_missing)";
    render(
      <ExecutionBlock
        verdict={{ label: raw, color: "#ef4444" }}
        details={[{ id: "d1", summary: "raw detail row", dotColor: "#ef4444" }]}
        settledAt={Date.UTC(2026, 11, 13, 20, 52)}
      />,
    );
    const log = screen.getByTestId("studio-work-log");
    expect(log.textContent).toContain("models were unreachable");
    expect(log.textContent).not.toContain("ollama");
    expect(log.textContent).not.toContain("credential_missing");
    expect(screen.queryByTestId("execution-details")).toBeNull();
    fireEvent.click(screen.getByTestId("execution-details-toggle"));
    expect(screen.getByTestId("execution-details").textContent).toContain("raw detail row");
  });

  it("keeps ordinary verdicts untouched", () => {
    expect(plainVerdictLabel("2 of 2 steps complete")).toBe("2 of 2 steps complete");
  });
});
