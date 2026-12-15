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
  isReadOnlyCommand,
  matchMachineLane,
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
    expect(isProvablyReadOnly(cmd("sc", "stop", "sshd"))).toBe(false);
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

  it("auto-approves read-only Windows service and Tailscale inspection", () => {
    expect(isProvablyReadOnly(cmd("sc", "query", "sshd"))).toBe(true);
    expect(isProvablyReadOnly(cmd("sc", "qc", "sshd"))).toBe(true);
    expect(isProvablyReadOnly(cmd("tailscale", "status"))).toBe(true);
    expect(isProvablyReadOnly(cmd("tailscale", "ip"))).toBe(true);
  });

  it("auto-approves a single read-only PowerShell cmdlet", () => {
    expect(isProvablyReadOnly(cmd("powershell", "-NoProfile", "-Command", "Get-Service sshd"))).toBe(true);
    expect(isProvablyReadOnly(cmd("pwsh", "-Command", "Get-ScheduledTask"))).toBe(true);
    expect(isProvablyReadOnly(cmd("powershell", "-Command", "Test-Path C:\\Windows"))).toBe(true);
  });

  it("never auto-approves a PowerShell script that can mutate", () => {
    // Chaining a harmless Get- with a mutation is the exact hole that
    // would make a cmdlet allowlist unsafe.
    expect(isProvablyReadOnly(cmd("powershell", "-Command", "Get-Service sshd; Remove-Item C:\\x"))).toBe(false);
    expect(isProvablyReadOnly(cmd("powershell", "-Command", "Get-Service sshd | Stop-Service"))).toBe(false);
    expect(isProvablyReadOnly(cmd("powershell", "-Command", "Remove-Item C:\\x"))).toBe(false);
    expect(isProvablyReadOnly(cmd("powershell", "-Command", "Set-Service sshd -StartupType Manual"))).toBe(false);
    expect(isProvablyReadOnly(cmd("powershell", "-Command", "$(Get-Process)"))).toBe(false);
    expect(isProvablyReadOnly(cmd("powershell", "-EncodedCommand", "RwBlAHQALQ=="))).toBe(false);
  });

  it("keeps service and Tailscale MUTATIONS behind a human", () => {
    expect(isReadOnlyCommand(cmd("sc", "stop", "sshd"))).toBe(false);
    expect(isReadOnlyCommand(cmd("sc", "start", "sshd"))).toBe(false);
    expect(isReadOnlyCommand(cmd("sc", "delete", "sshd"))).toBe(false);
    expect(isReadOnlyCommand(cmd("sc", "config", "sshd", "start=", "auto"))).toBe(false);
    expect(isReadOnlyCommand(cmd("tailscale", "up"))).toBe(false);
    expect(isReadOnlyCommand(cmd("tailscale", "down"))).toBe(false);
    expect(isReadOnlyCommand(cmd("tailscale", "set", "--exit-node=x"))).toBe(false);
    expect(isReadOnlyCommand(cmd("sc"))).toBe(false);
  });

  it("agrees with the refusal path — no command is both safe and refused", () => {
    const sample = [
      cmd("systeminfo"),
      cmd("git", "status"),
      cmd("npm", "install"),
      cmd("taskkill", "/F"),
      cmd("where.exe", "node"),
      cmd("docker", "ps"),
      cmd("sc", "query", "sshd"),
      cmd("tailscale", "status"),
    ];
    for (const c of sample) {
      if (isProvablyReadOnly(c)) {
        expect(refusalReason(c, { readOnly: true })).toBeNull();
      }
    }
  });
});

describe("pasted local command lists", () => {
  const PASTED =
    "Run these locally, read only:\nwhere.exe ssh\nwhere.exe tailscale\nsc query sshd";

  it("routes 'Run these locally' to the machine lane", () => {
    const match = matchMachineLane(PASTED);
    expect(match).not.toBeNull();
    expect(match!.locus).toBe("local");
    expect(match!.readOnly).toBe(true);
  });

  it("keeps every command's arguments — a lost argv turns `where.exe ssh` into bare `where.exe`", () => {
    const match = matchMachineLane(PASTED)!;
    expect(match.commands.map((c) => c.raw)).toEqual([
      "where.exe ssh",
      "where.exe tailscale",
      "sc query sshd",
    ]);
  });

  it("accepts the singular phrasing too", () => {
    const match = matchMachineLane("Run this locally:\nwhere.exe ssh");
    expect(match?.commands.map((c) => c.raw)).toEqual(["where.exe ssh"]);
  });
});
