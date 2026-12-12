/**
 * Cross-device registry — P0 acceptance 2026-12-11.
 *
 * The failure this suite pins down: a request that names a device was
 * answered by whichever machine the process ran on, while inference might
 * come from a different machine. Registry tests therefore assert that:
 *   - inference location, execution transport and workspace are separate;
 *   - the Windows and Android workspaces register INDEPENDENTLY;
 *   - registering one device implies nothing about the other.
 */

import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadDeviceRegistry,
  detectLocalDevice,
  getDevice,
  otherDeviceId,
  localWorkspacePresent,
  resolveSshKeyPath,
} from "../lib/device-registry.js";

const PHONE_ENV = { TERMUX_VERSION: "0.118.3" };

describe("local device detection", () => {
  it("recognises the PC and the phone", () => {
    expect(detectLocalDevice("win32")).toBe("pc");
    expect(detectLocalDevice("android")).toBe("phone");
    // Termux reports linux for process.platform; the env is the tell.
    expect(detectLocalDevice("linux")).toBe("pc");
  });

  it("keeps platform detection injectable for tests", () => {
    expect(detectLocalDevice("darwin")).toBe("pc");
  });
});

describe("independent registration", () => {
  it("registers the PC as a bridge target when running on the phone", () => {
    const reg = loadDeviceRegistry({}, "android");
    expect(reg.localId).toBe("phone");
    expect(getDevice(reg, "phone").transport.kind).toBe("local");
    const pc = getDevice(reg, "pc");
    expect(pc.transport.kind).toBe("ssh");
    expect(pc.workspace).toBe("C:/LiTT/Canonical-2026");
    expect(pc.inferenceEndpoint).toContain("100.107.123.73");
  });

  it("registers the phone as a bridge target when running on the PC", () => {
    const reg = loadDeviceRegistry({}, "win32");
    expect(getDevice(reg, "pc").transport.kind).toBe("local");
    expect(getDevice(reg, "phone").transport.kind).toBe("ssh");
    expect(getDevice(reg, "phone").workspace).toContain("litt-canonical");
  });

  it("keeps the two canonical workspaces independent", () => {
    const reg = loadDeviceRegistry(
      { ...PHONE_ENV, LITT_PC_WORKSPACE: "D:/repos/alpha", LITT_PHONE_WORKSPACE: "/home/u/beta" },
      "android",
    );
    expect(getDevice(reg, "pc").workspace).toBe("D:/repos/alpha");
    expect(getDevice(reg, "phone").workspace).toBe("/home/u/beta");
  });

  it("routes phone inference to the PC-assisted endpoint, not its empty localhost", () => {
    const onPc = loadDeviceRegistry({}, "win32");
    expect(getDevice(onPc, "phone").inferenceEndpoint).toBe("http://100.107.123.73:11434");
    const onPhone = loadDeviceRegistry({ LITT_OLLAMA_URL: "http://10.1.2.3:11434" }, "android");
    expect(getDevice(onPhone, "phone").inferenceEndpoint).toBe("http://10.1.2.3:11434");
  });

  it("separates the workspace from the inference endpoint", () => {
    const reg = loadDeviceRegistry(
      { LITT_PC_WORKSPACE: "D:/only-files", LITT_PC_OLLAMA: "http://10.0.0.9:11434" },
      "android",
    );
    const pc = getDevice(reg, "pc");
    expect(pc.workspace).toBe("D:/only-files");
    expect(pc.inferenceEndpoint).toBe("http://10.0.0.9:11434");
  });
});

describe("configuration sources", () => {
  it("reads ~/.litt/devices.json overrides", () => {
    const dir = mkdtempSync(join(tmpdir(), "litt-devices-"));
    const file = join(dir, "devices.json");
    writeFileSync(file, JSON.stringify({
      pc: { host: "100.64.0.2", port: 2200, user: "someone", workspace: "E:/canon" },
    }));
    const reg = loadDeviceRegistry({ LITT_DEVICES_FILE: file }, "android");
    const pc = getDevice(reg, "pc");
    expect(pc.transport).toMatchObject({ kind: "ssh", host: "100.64.0.2", port: 2200, user: "someone" });
    expect(pc.workspace).toBe("E:/canon");
  });

  it("environment variables win over the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "litt-devices-"));
    const file = join(dir, "devices.json");
    writeFileSync(file, JSON.stringify({ pc: { workspace: "E:/from-file" } }));
    const reg = loadDeviceRegistry(
      { LITT_DEVICES_FILE: file, LITT_PC_WORKSPACE: "F:/from-env" },
      "android",
    );
    expect(getDevice(reg, "pc").workspace).toBe("F:/from-env");
  });

  it("survives a malformed config file", () => {
    const dir = mkdtempSync(join(tmpdir(), "litt-devices-"));
    const file = join(dir, "devices.json");
    writeFileSync(file, "{ not json");
    const reg = loadDeviceRegistry({ LITT_DEVICES_FILE: file }, "win32");
    expect(getDevice(reg, "pc").workspace).toBe("C:/LiTT/Canonical-2026");
  });

  it("can unregister a workspace explicitly", () => {
    const reg = loadDeviceRegistry({ LITT_PHONE_WORKSPACE: "" }, "win32");
    expect(getDevice(reg, "phone").workspace).toBeNull();
  });
});

describe("bridge identity file", () => {
  it("prefers an explicit keyPath over the conventional name", () => {
    expect(resolveSshKeyPath("/keys/custom", "litt_phone", "/nonexistent")).toBe("/keys/custom");
  });

  it("falls back to the conventional authorized key when it exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "litt-ssh-"));
    writeFileSync(join(dir, "litt_phone"), "");
    expect(resolveSshKeyPath(null, "litt_phone", dir)).toBe(join(dir, "litt_phone"));
  });

  it("leaves key selection to ssh when no conventional key exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "litt-ssh-"));
    expect(resolveSshKeyPath(undefined, "litt_pc", dir)).toBeNull();
  });
});

describe("local workspace presence", () => {
  it("answers only for the device this process runs on", () => {
    const reg = loadDeviceRegistry({}, "win32");
    const pc = getDevice(reg, "pc");
    expect(typeof localWorkspacePresent(pc)).toBe("boolean");
    // A remote device cannot be known locally — the bridge probe answers.
    expect(localWorkspacePresent(getDevice(reg, "phone"))).toBeNull();
  });

  it("pairs each device with exactly one peer", () => {
    expect(otherDeviceId("pc")).toBe("phone");
    expect(otherDeviceId("phone")).toBe("pc");
  });
});
