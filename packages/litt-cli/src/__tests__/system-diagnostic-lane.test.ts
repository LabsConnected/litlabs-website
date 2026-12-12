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

  it("does not hijack a compound request that also asks for research/synthesis", () => {
    // P0: "Inspect my CPU/RAM" is one clause inside a much larger request
    // for model identification, web research, comparison, and citations.
    // The diagnostic clause alone must not swallow the whole turn into a
    // deterministic, no-model-contact lane that can never satisfy the rest.
    const compound =
      "Act as my personal AI systems engineer. Inspect my current CPU, RAM, " +
      "GPU and storage usage. Identify your active model, execution provider " +
      "and available tools. Research current Ollama performance optimization " +
      "techniques relevant to my hardware. Open three credible sources, " +
      "compare findings against my system, recommend five improvements and " +
      "provide verified citations. Do not modify anything.";
    expect(isSystemDiagnosticRequest(compound)).toBe(false);
    expect(matchMachineLane(compound)).toBeNull();

    expect(
      isSystemDiagnosticRequest(
        "Check my CPU and RAM, then research how to speed up Ollama and give me three sources.",
      ),
    ).toBe(false);
    expect(
      isSystemDiagnosticRequest(
        "Inspect my system memory and recommend five improvements with citations.",
      ),
    ).toBe(false);

    // Plain single-intent diagnostics are unaffected.
    expect(isSystemDiagnosticRequest("Why is my PC slow?")).toBe(true);
    expect(isSystemDiagnosticRequest("check my system health")).toBe(true);
  });

  it("generalizes beyond the exact reported phrasing (other research-cue framings)", () => {
    // The fix's exclusion list (research/sources/citations/recommend/
    // "compare findings"/"credible sources"/"browse web") missed other
    // common research framings. Each case below names a diagnostic
    // noun+intent AND independent external-research intent the machine
    // lane cannot satisfy (it never contacts the model or the web).
    expect(
      isSystemDiagnosticRequest(
        "Check my CPU and RAM usage, then look into ways to speed up my Ollama setup and find documentation on it.",
      ),
    ).toBe(false);
    expect(
      isSystemDiagnosticRequest(
        "Inspect my disk usage and browse for tutorials on cleaning it up.",
      ),
    ).toBe(false);
    expect(
      isSystemDiagnosticRequest(
        "What is my current memory usage? Also search online for upgrade guides and tell me what you find.",
      ),
    ).toBe(false);
    expect(
      isSystemDiagnosticRequest(
        "Check my CPU temperature and search the web for cooling tips.",
      ),
    ).toBe(false);
  });

  it("generalizes regardless of clause order (diagnostic clause last)", () => {
    expect(
      isSystemDiagnosticRequest(
        "Research current best practices for keeping a PC cool, then check my CPU temperature.",
      ),
    ).toBe(false);
    expect(
      isSystemDiagnosticRequest(
        "Open three credible sources on SSD longevity, then inspect my disk usage.",
      ),
    ).toBe(false);
  });

  it("true-negative: pure diagnostics with zero research intent still match, however phrased", () => {
    // Guards against the exclusion becoming so broad it defeats the lane.
    expect(isSystemDiagnosticRequest("Check my current disk usage.")).toBe(true);
    expect(isSystemDiagnosticRequest("Diagnose my CPU performance.")).toBe(true);
    expect(isSystemDiagnosticRequest("What's eating my memory right now?")).toBe(true);
    expect(matchMachineLane("Check my current disk usage.")).not.toBeNull();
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
