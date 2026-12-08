/**
 * P0 — repetitive execution prevention in the machine lane.
 *
 * A request listing the same command twice ran it twice: two real process
 * runs, duplicate approval prompts for a mutating call, and duplicate
 * output. The lane has no new evidence to gain from a byte-identical
 * repeat, so repeats collapse to their first occurrence before dispatch —
 * the same rule the agent loop applies to repeated tool calls.
 */

import { describe, it, expect } from "vitest";
import {
  dedupeCommands,
  matchMachineLane,
  parseCommandLine,
  type MachineCommand,
} from "../lib/machine-lane.js";

function cmd(raw: string): MachineCommand {
  const parsed = parseCommandLine(raw);
  if (!parsed) throw new Error(`unparseable: ${raw}`);
  return parsed;
}

describe("machine-lane: repetitive command prevention", () => {
  it("collapses byte-identical commands", () => {
    const { commands, dropped } = dedupeCommands([
      cmd("git status"),
      cmd("git status"),
      cmd("git status"),
    ]);
    expect(dropped).toBe(2);
    expect(commands.map((c) => c.raw)).toEqual(["git status"]);
  });

  it("collapses whitespace/case-equivalent executables", () => {
    const { commands, dropped } = dedupeCommands([
      cmd("git status"),
      cmd("GIT status"),
    ]);
    expect(dropped).toBe(1);
    expect(commands.length).toBe(1);
  });

  it("keeps commands that differ in arguments", () => {
    const { commands, dropped } = dedupeCommands([
      cmd("git log -1"),
      cmd("git log -5"),
      cmd("git status"),
    ]);
    expect(dropped).toBe(0);
    expect(commands.length).toBe(3);
  });

  it("/local never dispatches the same command twice", () => {
    const match = matchMachineLane("/local git status\ngit status\nnode --version");
    expect(match).not.toBeNull();
    expect(match!.commands.map((c) => c.raw)).toEqual(["git status", "node --version"]);
    expect(match!.summary).toMatch(/duplicate/i);
  });

  it("natural-language Run: blocks never dispatch the same command twice", () => {
    const input = [
      "Execute locally.",
      "",
      "Run:",
      "where.exe adb",
      "where.exe adb",
      "adb devices -l",
    ].join("\n");
    const match = matchMachineLane(input);
    expect(match).not.toBeNull();
    expect(match!.commands.map((c) => c.raw)).toEqual(["where.exe adb", "adb devices -l"]);
    expect(match!.summary).toMatch(/duplicate/i);
  });

  it("a single command is reported exactly as before", () => {
    const match = matchMachineLane("/local adb devices -l");
    expect(match!.summary).toBe("LOCAL · adb devices -l");
    expect(match!.commands.length).toBe(1);
  });
});
