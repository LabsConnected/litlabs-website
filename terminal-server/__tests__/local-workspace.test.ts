/**
 * Local Project Bridge — terminal-server side.
 *
 * Covers prepareLocalWorkspace (in-place binding, authorized-roots
 * enforcement, write-grant fail-closed) and the writeEnabled gate +
 * setWorkspaceWriteEnabled persistence used by the grant endpoint.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
  readFileSync,
  renameSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustedLocalStubs } from "./helpers/trusted-local-env";
import { localWorkspaceRootIntact } from "../local-paths";

let mod: typeof import("../workspace/WorkspaceManager");
let root: string;
let allowed: string;
let denied: string;

const USER = "user-local-1";
const PROJECT = "proj-local-1";

beforeEach(async () => {
  vi.resetModules();
  root = mkdtempSync(join(tmpdir(), "litt-ts-localws-"));
  allowed = join(root, "allowed");
  denied = join(root, "denied");
  mkdirSync(join(allowed, "chatterbox"), { recursive: true });
  mkdirSync(denied, { recursive: true });
  writeFileSync(join(allowed, "chatterbox", "index.html"), "<h1>hi</h1>");

  trustedLocalStubs();
  vi.stubEnv("TERMINAL_WORKSPACE_ROOT", join(root, "managed"));
  vi.stubEnv("LITT_LOCAL_WORKSPACE_ROOTS", allowed);
  mod = await import("../workspace/WorkspaceManager");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("prepareLocalWorkspace", () => {
  it("binds an existing folder in place without copying or writing", async () => {
    const target = join(allowed, "chatterbox");
    const before = readFileSync(join(target, "index.html"), "utf8");

    const ws = await mod.prepareLocalWorkspace({
      userId: USER,
      projectId: PROJECT,
      localPath: target,
      localWriteGranted: true,
    });

    expect(ws.root).toBeTruthy();
    expect(ws.projectId).toBe(PROJECT);
    expect(ws.userId).toBe(USER);
    expect(ws.ready).toBe(true);
    expect(ws.writeEnabled).toBe(true);
    // Bound in place — same canonical path, content untouched.
    expect(readFileSync(join(target, "index.html"), "utf8")).toBe(before);
    expect(existsSync(join(target, ".git"))).toBe(false);
  });

  it("fails closed on writeEnabled when no grant is given", async () => {
    const ws = await mod.prepareLocalWorkspace({
      userId: USER,
      projectId: PROJECT,
      localPath: join(allowed, "chatterbox"),
    });
    expect(ws.writeEnabled).toBe(false);
  });

  it("uses a deterministic workspaceId for reconnect stability", async () => {
    const ws = await mod.prepareLocalWorkspace({
      userId: USER,
      projectId: PROJECT,
      localPath: join(allowed, "chatterbox"),
      localWriteGranted: true,
    });
    expect(ws.workspaceId).toBe(`local-${PROJECT}`);
    expect(mod.getWorkspace(ws.workspaceId)?.root).toBe(ws.root);
    expect(ws.localManaged).toBe(true);
  });

  it("rejects paths outside the authorized roots", async () => {
    const evil = join(denied, "evil");
    mkdirSync(evil, { recursive: true });
    await expect(
      mod.prepareLocalWorkspace({
        userId: USER,
        projectId: PROJECT,
        localPath: evil,
        localWriteGranted: true,
      }),
    ).rejects.toMatchObject({ code: "OUTSIDE_AUTHORIZED_ROOTS" });
  });

  it("rejects nonexistent paths", async () => {
    await expect(
      mod.prepareLocalWorkspace({
        userId: USER,
        projectId: PROJECT,
        localPath: join(allowed, "does-not-exist"),
        localWriteGranted: true,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("fails closed when the device has no authorized roots", async () => {
    vi.stubEnv("LITT_LOCAL_WORKSPACE_ROOTS", "");
    await expect(
      mod.prepareLocalWorkspace({
        userId: USER,
        projectId: PROJECT,
        localPath: join(allowed, "chatterbox"),
        localWriteGranted: true,
      }),
    ).rejects.toMatchObject({ code: "NO_AUTHORIZED_ROOTS" });
  });
});

describe("writeEnabled gate", () => {
  it("setWorkspaceWriteEnabled flips the flag and persists", async () => {
    const ws = await mod.prepareLocalWorkspace({
      userId: USER,
      projectId: PROJECT,
      localPath: join(allowed, "chatterbox"),
    });
    expect(mod.getWorkspace(ws.workspaceId)?.writeEnabled).toBe(false);

    const updated = mod.setWorkspaceWriteEnabled(ws.workspaceId, true);
    expect(updated?.writeEnabled).toBe(true);
    expect(mod.getWorkspace(ws.workspaceId)?.writeEnabled).toBe(true);

    // Persisted to the registry file so a restart keeps the grant.
    const registryPath = join(root, "managed", ".workspaces.json");
    expect(existsSync(registryPath)).toBe(true);
    const persisted = JSON.parse(readFileSync(registryPath, "utf8")) as Array<{
      workspaceId: string;
      writeEnabled?: boolean;
    }>;
    expect(
      persisted.find((d) => d.workspaceId === ws.workspaceId)?.writeEnabled,
    ).toBe(true);
  });

  it("returns null for unknown workspaces", () => {
    expect(mod.setWorkspaceWriteEnabled("ws-nope", true)).toBeNull();
  });
});

describe("execEnabled + deviceAccessRevoked gates", () => {
  it("exec grant is independent of the write grant", async () => {
    const ws = await mod.prepareLocalWorkspace({
      userId: USER,
      projectId: PROJECT,
      localPath: join(allowed, "chatterbox"),
      localWriteGranted: true,
      // localExecGranted intentionally absent → exec stays denied.
    });
    const descriptor = mod.getWorkspace(ws.workspaceId);
    expect(descriptor?.writeEnabled).toBe(true);
    expect(descriptor?.execEnabled).toBe(false);

    const updated = mod.setWorkspaceExecEnabled(ws.workspaceId, true);
    expect(updated?.execEnabled).toBe(true);
    expect(updated?.writeEnabled).toBe(true);
  });

  it("device-access revocation flag persists across re-prepare", async () => {
    const ws = await mod.prepareLocalWorkspace({
      userId: USER,
      projectId: PROJECT,
      localPath: join(allowed, "chatterbox"),
    });
    mod.setWorkspaceDeviceAccessRevoked(ws.workspaceId, true);
    expect(mod.getWorkspace(ws.workspaceId)?.deviceAccessRevoked).toBe(true);

    // A racing re-prepare must not silently reopen the workspace.
    const rePrepared = await mod.prepareLocalWorkspace({
      userId: USER,
      projectId: PROJECT,
      localPath: join(allowed, "chatterbox"),
      existingWorkspaceId: ws.workspaceId,
    });
    expect(rePrepared.deviceAccessRevoked).toBe(true);
    expect(mod.getWorkspace(ws.workspaceId)?.deviceAccessRevoked).toBe(true);

    mod.setWorkspaceDeviceAccessRevoked(ws.workspaceId, false);
    expect(mod.getWorkspace(ws.workspaceId)?.deviceAccessRevoked).toBe(false);
  });
});

describe("localWorkspaceRootIntact — path-replacement races", () => {
  it("passes for a normally bound root", async () => {
    const target = join(allowed, "chatterbox");
    const ws = await mod.prepareLocalWorkspace({
      userId: USER,
      projectId: PROJECT,
      localPath: target,
      localWriteGranted: true,
    });
    expect(localWorkspaceRootIntact(ws.root)).toBe(true);
  });

  it("fails closed when the bound folder is swapped for a junction", async () => {
    const target = join(allowed, "chatterbox");
    const ws = await mod.prepareLocalWorkspace({
      userId: USER,
      projectId: PROJECT,
      localPath: target,
      localWriteGranted: true,
    });
    // Simulate the replacement race: move the real folder aside and
    // drop a junction at the same path pointing outside the roots.
    const outsideTarget = join(denied, "now-outside");
    mkdirSync(outsideTarget, { recursive: true });
    const parked = `${target}.parked`;
    renameSync(target, parked);
    try {
      symlinkSync(outsideTarget, target, "junction");
    } catch {
      renameSync(parked, target);
      return; // junctions need privileges on some setups — skip
    }
    expect(localWorkspaceRootIntact(ws.root)).toBe(false);
    // Restore for afterEach cleanup.
    rmSync(target, { force: true });
    renameSync(parked, target);
  });

  it("fails closed when the bound folder is deleted", async () => {
    const target = join(allowed, "chatterbox");
    const ws = await mod.prepareLocalWorkspace({
      userId: USER,
      projectId: PROJECT,
      localPath: target,
      localWriteGranted: true,
    });
    rmSync(target, { recursive: true, force: true });
    expect(localWorkspaceRootIntact(ws.root)).toBe(false);
    mkdirSync(target, { recursive: true });
  });

  it("fails closed when authorized roots are removed from env", async () => {
    const target = join(allowed, "chatterbox");
    const ws = await mod.prepareLocalWorkspace({
      userId: USER,
      projectId: PROJECT,
      localPath: target,
      localWriteGranted: true,
    });
    vi.stubEnv("LITT_LOCAL_WORKSPACE_ROOTS", "");
    expect(localWorkspaceRootIntact(ws.root)).toBe(false);
  });
});
