/**
 * P0 — STRICT READ-ONLY enforcement in the machine lane.
 *
 * The lane's baseline policy refuses known-destructive commands and lets
 * the gateway approve the rest in ACT mode. That is not enough when the
 * request itself says "read only" / "do not modify anything": a command
 * that can modify state must be refused, not offered for approval.
 */

import { describe, it, expect } from "vitest";
import {
  isReadOnlyCommand,
  refusalReason,
  shouldRefuseUpFront,
  declaresReadOnly,
  matchMachineLane,
  parseCommandLine,
  type MachineCommand,
} from "../lib/machine-lane.js";

function cmd(raw: string): MachineCommand {
  const parsed = parseCommandLine(raw);
  if (!parsed) throw new Error(`unparseable test command: ${raw}`);
  return parsed;
}

describe("machine-lane: strict read-only enforcement", () => {
  it("accepts inspection commands as read-only", () => {
    for (const raw of [
      "git status",
      "git log --oneline -5",
      "git branch",
      "git diff",
      "git rev-parse HEAD",
      "git remote -v",
      "adb devices -l",
      "adb get-state",
      "fastboot devices",
      "systeminfo",
      "tasklist",
      "where.exe adb",
      "npm ls",
      "pnpm list",
      "node --version",
      "cat package.json",
      "uname -a",
      "df -h",
      "ps aux",
    ]) {
      expect(isReadOnlyCommand(cmd(raw)), raw).toBe(true);
    }
  });

  it("rejects commands that can modify state", () => {
    for (const raw of [
      "git checkout main",
      "git commit -m x",
      "git push",
      "git reset --hard",
      "git branch -D feature",
      "git remote add origin https://example.com/x.git",
      "git config user.name someone",
      "adb install app.apk",
      "adb uninstall com.example",
      "adb shell rm -rf /sdcard/x",
      "fastboot flash boot boot.img",
      "npm install",
      "pnpm add left-pad",
      "docker run alpine",
      "powershell -Command Remove-Item x",
      "cmd /c del x",
      "mytool --do-something",
    ]) {
      expect(isReadOnlyCommand(cmd(raw)), raw).toBe(false);
    }
  });

  it("baseline policy still allows non-destructive commands without read-only intent", () => {
    // Backward compatibility: without a declared read-only posture the
    // lane keeps its historical behavior (gateway enforces mode/approval).
    expect(shouldRefuseUpFront(cmd("git commit -m x"))).toBe(false);
    expect(shouldRefuseUpFront(cmd("rm -rf build"))).toBe(true);
  });

  it("strict policy refuses state-changing commands under read-only intent", () => {
    expect(refusalReason(cmd("git status"), { readOnly: true })).toBeNull();
    const reason = refusalReason(cmd("npm install"), { readOnly: true });
    expect(reason).not.toBeNull();
    expect(reason).toMatch(/read-only/i);
    expect(refusalReason(cmd("rm -rf build"), { readOnly: true })).toMatch(/destructive|read-only/i);
  });

  it("detects a declared read-only posture in the request", () => {
    expect(declaresReadOnly("Run: git status\nRead only.")).toBe(true);
    expect(declaresReadOnly("do not modify anything")).toBe(true);
    expect(declaresReadOnly("execute locally")).toBe(false);
  });

  it("marks a natural-language read-only request read-only when matched", () => {
    const input = "Execute locally.\n\nRun:\ngit status\n\nRead only. Do not modify anything.";
    const match = matchMachineLane(input);
    expect(match).not.toBeNull();
    expect(match!.readOnly).toBe(true);
  });

  it("system diagnostics are always read-only", () => {
    const match = matchMachineLane("check my system health");
    expect(match).not.toBeNull();
    expect(match!.readOnly).toBe(true);
    for (const c of match!.commands) {
      expect(refusalReason(c, { readOnly: true })).toBeNull();
    }
  });
});
