/**
 * Regression test — Ctrl+C must not bypass the app's own cancel logic.
 *
 * Ink's render() defaults to exitOnCtrlC: true, which kills the process
 * immediately on Ctrl+C before app.tsx's holoState-aware cancelActiveWork()
 * ever runs. Production's render() call in cockpit.ts never overrode this —
 * only test harnesses did, in their own separate render() calls, which is
 * why this was never caught by the existing suite.
 */
import { describe, it, expect } from "vitest";
import { buildCockpitInkRenderOptions } from "../commands/cockpit.js";

describe("buildCockpitInkRenderOptions", () => {
  it("disables Ink's default exit-on-Ctrl+C so the app's own cancel logic runs instead", () => {
    const opts = buildCockpitInkRenderOptions(false);
    expect(opts.exitOnCtrlC).toBe(false);
  });

  it("still passes through alternateScreen", () => {
    expect(buildCockpitInkRenderOptions(true).alternateScreen).toBe(true);
    expect(buildCockpitInkRenderOptions(false).alternateScreen).toBe(false);
  });
});
