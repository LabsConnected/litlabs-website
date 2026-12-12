/**
 * device-registry — THE list of machines LiTT can reason about, and the
 * separation of the three locations that used to be one conflated idea:
 *
 *   inference location   where the MODEL runs        (Ollama endpoint)
 *   execution location   where a COMMAND runs        (local spawn / ssh)
 *   workspace location   which directory that command inspects
 *
 * Why the separation matters
 * --------------------------
 * A phone talking to its PC over Tailscale gets model tokens from the PC
 * while every tool call still runs on the phone. Reporting "PC" for that
 * whole turn is the bug: the model was remote, the filesystem was not.
 * Conversely a PC-reachable Ollama endpoint says NOTHING about whether the
 * PC's repository is readable — inference can be up while the SSH bridge
 * is down. Each axis is therefore its own field, probed independently.
 *
 * Registration is independent per device: the Windows PC and the Android
 * phone each carry their own canonical workspace. Registering one never
 * implies anything about the other.
 *
 * Sources (later wins):
 *   1. Built-in defaults (the owner's two machines, overridable)
 *   2. `~/.litt/devices.json` (or `LITT_DEVICES_FILE`)
 *   3. `LITT_PC_*` / `LITT_PHONE_*` environment variables
 *
 * Pure data + path work — no spawning, no network. device-bridge.ts runs
 * the probes; cross-device-lane.ts turns a request into a plan.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isMobileTerminal } from "./terminal-platform.js";

/** The two registered machines. Ids are stable — use them in commands. */
export type DeviceId = "pc" | "phone";

export type DeviceOs = "windows" | "android";

export interface SshTransport {
  kind: "ssh";
  /** Tailscale hostname or address. */
  host: string;
  port: number;
  user: string;
  /** Explicit identity file; null = let ssh pick (agent / default key). */
  keyPath: string | null;
}

export interface LocalTransport {
  kind: "local";
}

export type DeviceTransport = LocalTransport | SshTransport;

export interface DeviceSpec {
  id: DeviceId;
  /** Human label used in every provenance line ("Windows PC"). */
  os: DeviceOs;
  label: string;
  transport: DeviceTransport;
  /** The canonical repository ON THAT DEVICE. Null when unregistered. */
  workspace: string | null;
  /** Ollama endpoint for inference ON that device. Null when unknown. */
  inferenceEndpoint: string | null;
}

export interface DeviceRegistry {
  /** The device this process is running on. */
  localId: DeviceId;
  devices: DeviceSpec[];
}

// ─── Defaults ───────────────────────────────────────────────────────
// The owner's two machines. Every value is overridable; these exist so a
// fresh install already knows which device "my PC" refers to instead of
// answering with the phone it happens to be running on.

const PC_DEFAULTS = {
  host: "100.107.123.73",
  port: 2222,
  user: "litbi",
  workspace: "C:/LiTT/Canonical-2026",
  inference: "http://100.107.123.73:11434",
} as const;

const PHONE_DEFAULTS = {
  host: "100.96.125.123",
  port: 8022,
  user: "u0_a235",
  // The phone runs no Ollama daemon; its inference is PC-assisted. Probing
  // localhost on the phone produced a false negative there while probing the
  // same default from the PC hit the PC daemon and produced a false positive.
  inference: PC_DEFAULTS.inference,
} as const;

/** Termux's home. Used ONLY when the phone is a REMOTE device: `homedir()`
 *  would resolve to the PC's home and describe a filesystem the phone does
 *  not have. */
const TERMUX_HOME = "/data/data/com.termux/files/home";

interface DeviceConfigFile {
  pc?: {
    host?: string;
    port?: number;
    user?: string;
    keyPath?: string | null;
    workspace?: string | null;
    inferenceEndpoint?: string | null;
  };
  phone?: {
    host?: string;
    port?: number;
    user?: string;
    keyPath?: string | null;
    workspace?: string | null;
    inferenceEndpoint?: string | null;
  };
}

function num(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Resolve the identity file for a bridge transport.
 *
 * A command-line `ssh user@host` ignores the `Host` aliases in
 * ~/.ssh/config, so a null keyPath authenticated with ssh's default
 * identity list — which does not contain the authorized `litt_pc` /
 * `litt_phone` keys. On a machine where `ssh litt-phone` worked, the
 * bridge itself still failed with `Permission denied (publickey)`.
 *
 * Prefer an explicit path, then the conventional key if it exists, then
 * let ssh decide.
 */
export function resolveSshKeyPath(
  explicit: string | null | undefined,
  conventional: string,
  sshDir: string = join(homedir(), ".ssh"),
): string | null {
  if (explicit) return explicit;
  const candidate = join(sshDir, conventional);
  return existsSync(candidate) ? candidate : null;
}

function readConfigFile(env: NodeJS.ProcessEnv): DeviceConfigFile {
  try {
    const file = env.LITT_DEVICES_FILE ?? join(homedir(), ".litt", "devices.json");
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed as DeviceConfigFile : {};
  } catch {
    return {};
  }
}

/** Which device is this process running on? */
export function detectLocalDevice(platform: string = process.platform): DeviceId {
  if (platform === "win32") return "pc";
  if (platform === "android") return "phone";
  // Termux reports `linux` for process.platform; the env is the tell.
  return isMobileTerminal({ platform }) ? "phone" : "pc";
}

/**
 * Build the registry for this process.
 *
 * The LOCAL device is the one this process runs on: its command transport
 * is `local` and its workspace must exist on this filesystem. The other
 * device is reached over the existing authorized Tailscale SSH bridge.
 */
export function loadDeviceRegistry(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): DeviceRegistry {
  const localId = detectLocalDevice(platform);
  const file = readConfigFile(env);

  const pcCfg = {
    host: env.LITT_PC_SSH_HOST ?? file.pc?.host ?? PC_DEFAULTS.host,
    port: num(env.LITT_PC_SSH_PORT, file.pc?.port ?? PC_DEFAULTS.port),
    user: env.LITT_PC_SSH_USER ?? file.pc?.user ?? PC_DEFAULTS.user,
    keyPath: resolveSshKeyPath(env.LITT_PC_SSH_KEY ?? file.pc?.keyPath ?? null, "litt_pc"),
    workspace: env.LITT_PC_WORKSPACE ?? file.pc?.workspace ?? PC_DEFAULTS.workspace,
    inferenceEndpoint:
      env.LITT_PC_OLLAMA ?? file.pc?.inferenceEndpoint ?? PC_DEFAULTS.inference,
  };

  const phoneCfg = {
    host: env.LITT_PHONE_SSH_HOST ?? file.phone?.host ?? PHONE_DEFAULTS.host,
    port: num(env.LITT_PHONE_SSH_PORT, file.phone?.port ?? PHONE_DEFAULTS.port),
    user: env.LITT_PHONE_SSH_USER ?? file.phone?.user ?? PHONE_DEFAULTS.user,
    keyPath: resolveSshKeyPath(env.LITT_PHONE_SSH_KEY ?? file.phone?.keyPath ?? null, "litt_phone"),
    workspace:
      env.LITT_PHONE_WORKSPACE ??
      file.phone?.workspace ??
      (localId === "phone"
        ? join(homedir(), "litt-canonical")
        : `${TERMUX_HOME}/litt-canonical`),
    inferenceEndpoint:
      env.LITT_PHONE_OLLAMA ??
      file.phone?.inferenceEndpoint ??
      (localId === "phone" ? env.LITT_OLLAMA_URL ?? PHONE_DEFAULTS.inference : PHONE_DEFAULTS.inference),
  };

  const devices: DeviceSpec[] = [
    {
      id: "pc",
      os: "windows",
      label: "Windows PC",
      transport:
        localId === "pc"
          ? { kind: "local" }
          : {
              kind: "ssh",
              host: pcCfg.host,
              port: pcCfg.port,
              user: pcCfg.user,
              keyPath: pcCfg.keyPath,
            },
      workspace: pcCfg.workspace || null,
      inferenceEndpoint: pcCfg.inferenceEndpoint || null,
    },
    {
      id: "phone",
      os: "android",
      label: "Android phone",
      transport:
        localId === "phone"
          ? { kind: "local" }
          : {
              kind: "ssh",
              host: phoneCfg.host,
              port: phoneCfg.port,
              user: phoneCfg.user,
              keyPath: phoneCfg.keyPath,
            },
      workspace: phoneCfg.workspace || null,
      inferenceEndpoint: phoneCfg.inferenceEndpoint || null,
    },
  ];

  return { localId, devices };
}

export function getDevice(registry: DeviceRegistry, id: DeviceId): DeviceSpec {
  const device = registry.devices.find((d) => d.id === id);
  if (!device) throw new Error(`unknown device: ${id}`);
  return device;
}

export function otherDeviceId(localId: DeviceId): DeviceId {
  return localId === "pc" ? "phone" : "pc";
}

/** `user@host:port` for the provenance line, or `this device`. */
export function describeTransport(device: DeviceSpec): string {
  if (device.transport.kind === "local") return "this device";
  return `${device.transport.user}@${device.transport.host}:${device.transport.port} over Tailscale`;
}

/**
 * Short execution label for a command line: "PC" / "PHONE". Distinct from
 * the inference locus (LOCAL / PC-ASSISTED / REMOTE) so a transcript can
 * never read "PC" for a model and mean it for a file.
 */
export function deviceTag(device: DeviceSpec): string {
  return device.id === "pc" ? "PC" : "PHONE";
}

/**
 * True when the canonical workspace is registered AND actually present on
 * THIS filesystem. For a remote device we cannot know locally — existence
 * is probed over the bridge (device-bridge.probeFilesystem) and this
 * function only answers the local case, reporting `null` for remote.
 */
export function localWorkspacePresent(device: DeviceSpec): boolean | null {
  if (device.transport.kind !== "local") return null;
  if (!device.workspace) return false;
  return existsSync(device.workspace);
}
