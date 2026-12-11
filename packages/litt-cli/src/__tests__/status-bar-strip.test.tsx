/**
 * The persistent status strip, rendered for real.
 *
 * Proves the bar paints what the runtime actually reported — model,
 * provider, locus, workspace/branch, session, and a measured generation
 * rate — and that it stays silent (no invented provider, no fabricated
 * rate) when that data is absent. The width tiers and the "strip only
 * when the viewport can afford it" rule live in status-context.test.ts
 * and android-usability.test.ts respectively.
 */
import { describe, it, expect } from "vitest";
import React from "react";
import { Writable } from "node:stream";
import { render } from "ink";
import { StatusBar } from "../ink/status-bar.js";

class Capture extends Writable {
  columns = 120;
  rows = 40;
  isTTY = true;
  out = "";
  override _write(chunk: Buffer | string, _enc: BufferEncoding, cb: () => void): void {
    this.out += chunk.toString();
    cb();
  }
}

const base = {
  project: "litlabs-website",
  branch: "wip/core-intelligence-on-main",
  localRuntime: "ready",
  holoState: "IDLE" as never,
  brain: "LiTT Auto",
  activeModel: "litt-coder:8k",
  activeProvider: "ollama",
  mode: "act" as const,
  isProcessing: false,
  busySince: null,
  approvalSince: null,
  approvalAccumMs: 0,
  approvalCount: 0,
  missionState: null,
  gitModified: 0,
  gitUntracked: 0,
};

async function paint(props: Partial<React.ComponentProps<typeof StatusBar>>, columns = 120): Promise<string> {
  const out = new Capture();
  out.columns = columns;
  const inst = render(
    React.createElement(StatusBar, { ...base, ...props } as React.ComponentProps<typeof StatusBar>),
    { stdout: out as unknown as NodeJS.WriteStream, patchConsole: false },
  );
  await new Promise((r) => setTimeout(r, 60));
  const bytes = out.out;
  inst.unmount();
  return bytes;
}

describe("status strip", () => {
  it("shows the served model, provider, locus, workspace and session", async () => {
    const bytes = await paint({
      providerLabel: "Ollama",
      locus: "LOCAL",
      session: "Read package.json verbatim",
      showContextRow: true,
    });
    expect(bytes).toContain("litt-coder:8k");
    expect(bytes).toContain("Ollama");
    expect(bytes).toContain("LOCAL");
    expect(bytes).toContain("litlabs-website");
    expect(bytes).toContain("Read package.json verbatim");
  });

  it("reports PC-ASSISTED when a PC answered, never LOCAL", async () => {
    const bytes = await paint({ providerLabel: "Ollama", locus: "PC-ASSISTED", showContextRow: true });
    expect(bytes).toContain("PC-ASSISTED");
    expect(bytes).not.toMatch(/\bLOCAL\b/);
  });

  it("omits the strip when the viewport withheld it", async () => {
    const bytes = await paint({ providerLabel: "Ollama", locus: "LOCAL", showContextRow: false });
    expect(bytes).not.toContain("Ollama");
  });

  it("prints a measured rate only from real streamed characters", async () => {
    const empty = await paint({
      showContextRow: true,
      stream: { startedAt: null, lastAt: null, chars: 0 },
      isProcessing: true,
    });
    expect(empty).not.toContain("tok/s");

    const measured = await paint({
      showContextRow: true,
      isProcessing: true,
      busySince: Date.now() - 5_000,
      stream: { startedAt: Date.now() - 4_000, lastAt: Date.now(), chars: 800 },
    });
    expect(measured).toContain("tok/s");
    expect(measured).toContain("≈");
  });
});
