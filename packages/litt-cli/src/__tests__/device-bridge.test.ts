/**
 * Device bridge — the execution boundary.
 *
 * Two properties matter and are tested here:
 *   1. A mutation NEVER leaves the process, on any transport.
 *   2. An argument that could become a second command is refused rather
 *      than quoted-and-hoped-for. This is what keeps "PC-assisted
 *      execution" from becoming unrestricted remote execution.
 */

import { describe, it, expect } from "vitest";
import { loadDeviceRegistry, getDevice } from "../lib/device-registry.js";
import {
  executeOnDevice,
  buildRemoteLine,
  isSafeDeviceArg,
} from "../lib/device-bridge.js";
import { isReadOnlyCommand } from "../lib/machine-lane.js";

const reg = loadDeviceRegistry({}, "win32");
const pc = getDevice(reg, "pc");

describe("remote command construction", () => {
  it("builds one plain command line for ssh", () => {
    expect(buildRemoteLine({
      command: "git",
      args: ["-C", "C:/LiTT/Canonical-2026", "status", "--short"],
      raw: "git -C C:/LiTT/Canonical-2026 status --short",
    })).toBe("git -C C:/LiTT/Canonical-2026 status --short");
  });

  it("accepts paths and flags, rejects shell metacharacters", () => {
    expect(isSafeDeviceArg("C:/LiTT/Canonical-2026")).toBe(true);
    expect(isSafeDeviceArg("--short")).toBe(true);
    expect(isSafeDeviceArg("status; rm -rf /")).toBe(false);
    expect(isSafeDeviceArg("a b")).toBe(false);
    expect(isSafeDeviceArg("$(whoami)")).toBe(false);
    expect(isSafeDeviceArg("x|y")).toBe(false);
    expect(isSafeDeviceArg("x&y")).toBe(false);
    expect(isSafeDeviceArg("x`y`")).toBe(false);
    expect(isSafeDeviceArg("x>y")).toBe(false);
  });
});

describe("git global options do not hide the subcommand", () => {
  it("allows -C workspace addressing for read subcommands", () => {
    expect(isReadOnlyCommand({ command: "git", args: ["-C", "C:/LiTT/Canonical-2026", "status", "--short"], raw: "" })).toBe(true);
    expect(isReadOnlyCommand({ command: "git", args: ["-C", "C:/x", "log", "-3", "--oneline"], raw: "" })).toBe(true);
    expect(isReadOnlyCommand({ command: "git", args: ["-c", "core.pager=cat", "status"], raw: "" })).toBe(true);
  });

  it("still refuses a mutating subcommand behind the same flags", () => {
    expect(isReadOnlyCommand({ command: "git", args: ["-C", "C:/x", "checkout", "main"], raw: "" })).toBe(false);
    expect(isReadOnlyCommand({ command: "git", args: ["-C", "C:/x", "branch", "-D", "main"], raw: "" })).toBe(false);
  });
});

describe("the read-only boundary", () => {
  it("refuses destructive commands before any transport", async () => {
    const res = await executeOnDevice(pc, { command: "rm", args: ["-rf", "/"], raw: "rm -rf /" });
    expect(res.success).toBe(false);
    expect(res.refused).toContain("destructive");
    expect(res.stdout).toBe("");
    expect(res.ms).toBe(0);
  });

  it("refuses a mutating git subcommand", async () => {
    const res = await executeOnDevice(pc, { command: "git", args: ["checkout", "main"], raw: "git checkout main" });
    expect(res.refused).toContain("read-only");
  });

  it("refuses an arg that could chain a second command", async () => {
    const res = await executeOnDevice(pc, { command: "echo", args: ["a; rm -rf /"], raw: "echo a; rm -rf /" });
    expect(res.refused).toContain("not a plain token");
  });
});

describe("local execution", () => {
  it("runs an allowlisted command and reports its exit code", async () => {
    const res = await executeOnDevice(pc, { command: "git", args: ["--version"], raw: "git --version" });
    expect(res.refused).toBeNull();
    expect(res.success).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("git version");
    expect(res.deviceId).toBe("pc");
  });

  it("reports a missing binary as a failure, never a success", async () => {
    const res = await executeOnDevice(pc, { command: "where", args: ["definitely-not-installed-xyz"], raw: "where definitely-not-installed-xyz" });
    expect(res.success).toBe(false);
  });
});
