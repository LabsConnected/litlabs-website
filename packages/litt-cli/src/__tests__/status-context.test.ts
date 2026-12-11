/**
 * status-context — the persistent status strip's derivations.
 *
 * Pins the truthfulness rules: the locus follows the lane that answered
 * (a phone pointed at its PC is PC-ASSISTED, not LOCAL), the session name
 * follows the opening user turn, metrics are absent rather than invented
 * when the data is too thin, and the strip degrades by width instead of
 * truncating into an unreadable smear.
 */
import { describe, it, expect } from "vitest";
import {
  deriveExecutionLocus,
  sessionLabel,
  formatGenerationSpeed,
  formatContextUsage,
  formatStatusContext,
  emptyStreamMetrics,
  LOCUS_COLOR_ROLE,
} from "../ink/status-context.js";

describe("execution locus", () => {
  it("is REMOTE when the model executes on the server", () => {
    expect(deriveExecutionLocus({ executionTarget: "remote" })).toBe("REMOTE");
  });

  it("is LOCAL only when this machine's daemon answered", () => {
    expect(deriveExecutionLocus({ executionTarget: "local", laneRoute: "local", laneReady: true })).toBe("LOCAL");
    // Not yet probed / unavailable: still this machine's lane, never REMOTE.
    expect(deriveExecutionLocus({ executionTarget: "local", laneRoute: null, laneReady: false })).toBe("LOCAL");
  });

  it("is PC-ASSISTED when a PC answered over LAN or Tailscale", () => {
    expect(deriveExecutionLocus({ executionTarget: "local", laneRoute: "lan", laneReady: true })).toBe("PC-ASSISTED");
    expect(deriveExecutionLocus({ executionTarget: "local", laneRoute: "tailscale", laneReady: true })).toBe("PC-ASSISTED");
  });

  it("colors each locus distinctly (PC-assisted is not mistaken for local)", () => {
    expect(LOCUS_COLOR_ROLE.LOCAL).not.toBe(LOCUS_COLOR_ROLE["PC-ASSISTED"]);
    expect(LOCUS_COLOR_ROLE.REMOTE).not.toBe(LOCUS_COLOR_ROLE.LOCAL);
  });
});

describe("session label", () => {
  it("is the opening user turn, collapsed to one line", () => {
    expect(sessionLabel([
      { role: "assistant", content: "hello" },
      { role: "user", content: "Read package.json\nverbatim please" },
    ])).toBe("Read package.json verbatim please");
  });

  it("says 'new session' before the first message", () => {
    expect(sessionLabel([])).toBe("new session");
    expect(sessionLabel([{ role: "assistant", content: "hi" }])).toBe("new session");
  });

  it("truncates long openings", () => {
    const label = sessionLabel([{ role: "user", content: "x".repeat(200) }], 20);
    expect(label.length).toBeLessThanOrEqual(20);
    expect(label.endsWith("…")).toBe(true);
  });
});

describe("generation speed is measured, never guessed", () => {
  it("states nothing without enough signal", () => {
    expect(formatGenerationSpeed(null, Date.now())).toBeNull();
    const empty = emptyStreamMetrics();
    expect(formatGenerationSpeed(empty, Date.now())).toBeNull();
    // Too few characters / too short a window.
    expect(formatGenerationSpeed({ startedAt: 1000, lastAt: 1100, chars: 20 }, 1100)).toBeNull();
    expect(formatGenerationSpeed({ startedAt: 0, lastAt: 400, chars: 400 }, 400)).toBeNull();
  });

  it("reports tokens/sec from real characters over the real window", () => {
    // 400 chars in 2s → 100 tokens (4 chars/token) → 50 tok/s.
    expect(formatGenerationSpeed({ startedAt: 0, lastAt: 2000, chars: 400 }, 2000)).toBe("≈ 50 tok/s");
  });

  it("does not inflate the rate with idle time after the stream", () => {
    const metrics = { startedAt: 0, lastAt: 2000, chars: 400 };
    expect(formatGenerationSpeed(metrics, 60_000)).toBe("≈ 50 tok/s");
  });
});

describe("context usage appears only when the window is known", () => {
  it("omits unknown windows and negligible usage", () => {
    expect(formatContextUsage(5000, null)).toBeNull();
    expect(formatContextUsage(5000, 0)).toBeNull();
    // 5000 chars ≈ 1250 tokens in a 200k window → under 1%, not noise.
    expect(formatContextUsage(5000, 200_000)).toBeNull();
  });

  it("reports the share of a known window", () => {
    // 51_200 chars = 12_800 tokens of 128_000 → 10%.
    expect(formatContextUsage(51_200, 128_000)).toBe("ctx 10%");
  });
});

describe("the strip adapts to width", () => {
  const base = {
    model: "litt-coder:8k",
    provider: "Ollama",
    locus: "LOCAL" as const,
    project: "litlabs-website",
    branch: "main",
    session: "Read package.json verbatim",
    context: "ctx 10%",
    speed: "≈ 41 tok/s",
    elapsed: "0:12",
  };

  const text = (width: number) =>
    formatStatusContext({ ...base, width }).map((s) => s.text).join("");

  it("keeps model, provider and locus on a phone", () => {
    const line = text(40);
    expect(line).toContain("litt-coder:8k");
    expect(line).toContain("Ollama");
    expect(line).toContain("LOCAL");
    // No room for the rest — dropped, not truncated to garbage.
    expect(line).not.toContain("litlabs-website");
    expect(line).not.toContain("ctx");
  });

  it("adds the workspace and timing at standard width", () => {
    const line = text(80);
    expect(line).toContain("litlabs-website/main");
    expect(line).toContain("≈ 41 tok/s");
    expect(line).toContain("0:12");
    expect(line).not.toContain("Read package.json");
  });

  it("adds session and context on a wide terminal", () => {
    const line = text(120);
    expect(line).toContain("Read package.json verbatim");
    expect(line).toContain("ctx 10%");
  });

  it("never invents a model or provider", () => {
    const line = formatStatusContext({
      ...base, model: null, provider: null, width: 80,
    }).map((s) => s.text).join("");
    expect(line).toContain("model pending");
    expect(line).not.toContain("Ollama");
  });
});
