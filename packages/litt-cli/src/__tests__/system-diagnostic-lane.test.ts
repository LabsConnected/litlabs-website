/**
 * P0 — natural-language system diagnostics route through the MACHINE lane.
 *
 * A request like "why is my PC slow" names the computer, not the
 * repository. A model has no access to the machine and can only invent
 * numbers, so the lane must answer it with real read-only local commands
 * (systeminfo/tasklist on Windows, uname/ps/df elsewhere) and mark the
 * request read-only.
 */

import { describe, it, expect } from "vitest";
import {
  isSystemDiagnosticRequest,
  systemDiagnosticCommands,
  matchMachineLane,
  shouldRefuseUpFront,
} from "../lib/machine-lane.js";

describe("machine-lane: natural-language system diagnostics", () => {
  it("recognizes common diagnostic phrasings", () => {
    expect(isSystemDiagnosticRequest("Why is my PC slow?")).toBe(true);
    expect(isSystemDiagnosticRequest("diagnose my computer performance")).toBe(true);
    expect(isSystemDiagnosticRequest("check my system health")).toBe(true);
    expect(isSystemDiagnosticRequest("what's slowing down this laptop")).toBe(true);
    expect(isSystemDiagnosticRequest("inspect my machine memory usage")).toBe(true);
    expect(isSystemDiagnosticRequest("high cpu usage on my desktop")).toBe(true);
  });

  it("does not treat definitional questions as diagnostics", () => {
    expect(isSystemDiagnosticRequest("what is a CPU")).toBe(false);
    expect(isSystemDiagnosticRequest("explain what RAM is")).toBe(false);
    expect(isSystemDiagnosticRequest("how does a hard drive work")).toBe(false);
  });

  it("does not treat mutation requests as diagnostics", () => {
    // Fixing/cleaning a PC requires the mission path with approval UX.
    expect(isSystemDiagnosticRequest("fix my slow pc")).toBe(false);
    expect(isSystemDiagnosticRequest("clean up my computer")).toBe(false);
    expect(isSystemDiagnosticRequest("optimize my system")).toBe(false);
  });

  it("ignores machine nouns without diagnostic intent", () => {
    expect(isSystemDiagnosticRequest("run the tests on my machine")).toBe(false);
    expect(isSystemDiagnosticRequest("what time is it")).toBe(false);
    expect(isSystemDiagnosticRequest("build the project")).toBe(false);
  });

  it("builds read-only commands per platform", () => {
    const win = systemDiagnosticCommands("win32");
    expect(win.map((c) => c.command)).toEqual(["systeminfo", "tasklist"]);

    const linux = systemDiagnosticCommands("linux");
    expect(linux.map((c) => c.command)).toEqual(["uname", "ps", "df"]);

    const mac = systemDiagnosticCommands("darwin");
    expect(mac.map((c) => c.command)).toEqual(["uname", "ps", "df"]);
  });

  it("every diagnostic command passes the destructive pre-check", () => {
    for (const platform of ["win32", "linux", "darwin"] as const) {
      for (const cmd of systemDiagnosticCommands(platform)) {
        expect(shouldRefuseUpFront(cmd)).toBe(false);
      }
    }
  });

  it("routes a diagnostic request through matchMachineLane as read-only LOCAL", () => {
    const match = matchMachineLane("Why is my PC slow?");
    expect(match).not.toBeNull();
    expect(match!.locus).toBe("local");
    expect(match!.readOnly).toBe(true);
    expect(match!.commands.length).toBeGreaterThan(0);
    expect(match!.summary).toContain("system diagnostic");
  });

  it("does not hijack repo missions or plain chat", () => {
    expect(matchMachineLane("scan the project")).toBeNull();
    expect(matchMachineLane("what is a CPU")).toBeNull();
    expect(matchMachineLane("fix my slow pc")).toBeNull();
  });

  it("still matches explicit local-intent requests unchanged", () => {
    const match = matchMachineLane("/local where.exe adb");
    expect(match).not.toBeNull();
    expect(match!.readOnly).toBeUndefined();
  });
});
