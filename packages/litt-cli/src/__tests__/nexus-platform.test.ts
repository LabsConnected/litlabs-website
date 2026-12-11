/**
 * NEXUS must fail cleanly off Windows — the Android/Termux path imports the
 * same bundle and must never spawn PowerShell or crash.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { probeNexus } from "../lib/nexus-probe.js";
import { nexusCommand } from "../commands/nexus.js";

const realPlatform = process.platform;

afterEach(() => {
  Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
});

describe("NEXUS off Windows", () => {
  it("returns no snapshot and exits 1 with a clear message", async () => {
    Object.defineProperty(process, "platform", { value: "android", configurable: true });
    expect(await probeNexus()).toBeNull();

    // utils.fail() prints through console.log.
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.join(" "));
    });
    let code: number;
    try {
      code = await nexusCommand([]);
    } finally {
      logSpy.mockRestore();
    }
    expect(code).toBe(1);
    expect(logs.join("\n")).toContain("Windows only");
  });
});
