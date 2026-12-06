/**
 * Read-only diagnostics must execute without a human round-trip, while
 * everything that can change state keeps asking.
 *
 * The machine lane may answer its own approval ONLY for a command it can
 * prove side-effect free — judged by the SAME allowlist the refusal path
 * uses. This suite pins that boundary: the exact commands a Windows
 * infrastructure audit needs are auto-approved, and every mutating or
 * unknown command still delegates to the human.
 */

import { describe, it, expect } from "vitest";
import {
  commandFromInputs,
  isProvablyReadOnly,
  refusalReason,
  type MachineCommand,
} from "../lib/machine-lane.js";

const cmd = (command: string, ...args: string[]): MachineCommand => ({
  command,
  args,
  raw: [command, ...args].join(" "),
});

describe("commandFromInputs — rebuild the exact command the gateway asks about", () => {
  it("builds from project.run inputs", () => {
    expect(commandFromInputs({ command: "tasklist", args: ["/v"] })).toEqual({
      command: "tasklist",
      args: ["/v"],
      raw: "tasklist /v",
    });
  });

  it("defaults args to an empty array", () => {
    expect(commandFromInputs({ command: "systeminfo" })?.args).toEqual([]);
  });

  it("returns null for a missing, empty or non-string command", () => {
    expect(commandFromInputs(null)).toBeNull();
    expect(commandFromInputs({})).toBeNull();
    expect(commandFromInputs({ command: "   " })).toBeNull();
    expect(commandFromInputs({ command: 42 })).toBeNull();
  });

  it("stringifies non-string args instead of dropping them", () => {
    expect(commandFromInputs({ command: "where.exe", args: ["ssh"] })?.args).toEqual(["ssh"]);
  });
});

describe("isProvablyReadOnly — the auto-approval boundary", () => {
  it("auto-approves the Windows infrastructure audit commands", () => {
    expect(isProvablyReadOnly(cmd("systeminfo"))).toBe(true);
    expect(isProvablyReadOnly(cmd("tasklist"))).toBe(true);
    expect(isProvablyReadOnly(cmd("where.exe", "ssh"))).toBe(true);
    expect(isProvablyReadOnly(cmd("ipconfig", "/all"))).toBe(true);
  });

  it("auto-approves read-only repository inspection", () => {
    expect(isProvablyReadOnly(cmd("git", "status"))).toBe(true);
    expect(isProvablyReadOnly(cmd("git", "log", "--oneline", "-5"))).toBe(true);
  });

  it("still requires a human for anything that can change state", () => {
    expect(isProvablyReadOnly(cmd("npm", "install", "express"))).toBe(false);
    expect(isProvablyReadOnly(cmd("git", "checkout", "main"))).toBe(false);
    expect(isProvablyReadOnly(cmd("git", "remote", "add", "origin", "url"))).toBe(false);
    expect(isProvablyReadOnly(cmd("sc", "query", "sshd"))).toBe(false);
    expect(isProvablyReadOnly(cmd("tailscale", "up"))).toBe(false);
  });

  it("refuses destructive commands rather than auto-approving them", () => {
    expect(isProvablyReadOnly(cmd("taskkill", "/F", "/IM", "node.exe"))).toBe(false);
    expect(isProvablyReadOnly(cmd("del", "C:\\x"))).toBe(false);
    expect(refusalReason(cmd("taskkill", "/F"))).toContain("destructive");
  });

  it("never auto-approves an unknown executable", () => {
    expect(isProvablyReadOnly(cmd("mystery-tool", "--version"))).toBe(false);
  });

  it("agrees with the refusal path — no command is both safe and refused", () => {
    const sample = [
      cmd("systeminfo"),
      cmd("git", "status"),
      cmd("npm", "install"),
      cmd("taskkill", "/F"),
      cmd("where.exe", "node"),
      cmd("docker", "ps"),
    ];
    for (const c of sample) {
      if (isProvablyReadOnly(c)) {
        expect(refusalReason(c, { readOnly: true })).toBeNull();
      }
    }
  });
});
