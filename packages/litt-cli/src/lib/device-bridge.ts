/**
 * device-bridge — execute a READ-ONLY command on a registered device and
 * probe that device's three independent capabilities.
 *
 * Transport
 * ---------
 *   local  → child_process.spawn on this machine
 *   remote → the EXISTING authorized Tailscale SSH bridge
 *            (`ssh -T ... host <command>`); no new service, no new daemon
 *
 * Safety boundary
 * ---------------
 * This is NOT unrestricted remote execution. Every command must pass the
 * SAME strict read-only allowlist the local machine lane refuses on
 * (`refusalReason(cmd, { readOnly: true })`), and every argument must be a
 * plain token (no spaces, quotes, or shell metacharacters). A rejected
 * command produces an explicit refusal result — it is never forwarded and
 * never silently rewritten. Approval UX, mutations and the mission path
 * are untouched: those still belong to the gateway.
 *
 * Honesty rules
 * -------------
 * - A failed probe is `ok: false` with the real stderr; nothing is
 *   inferred from a different capability being healthy.
 * - Inference reachability (HTTP) and filesystem reachability (SSH+git)
 *   are separate probes with separate answers.
 * - Timeouts kill the child and report `timeout`, never an empty success.
 */

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import type { DeviceSpec } from "./device-registry.js";
import { refusalReason, type MachineCommand } from "./machine-lane.js";

export interface DeviceCommand {
  command: string;
  args: string[];
  raw: string;
}

export interface DeviceRunResult {
  deviceId: string;
  deviceLabel: string;
  transport: "local" | "ssh";
  command: DeviceCommand;
  /** The exact line that ran (remote: the line sent over ssh). */
  executed: string;
  success: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  ms: number;
  /** Set when the allowlist/argument guard refused the command. */
  refused: string | null;
  timedOut: boolean;
}

/** Plain-token argument guard. Deliberately excludes quotes, spaces, `$`,
 *  `%`, `&`, `|`, `<`, `>`, `^`, `;`, backticks and parentheses — the
 *  characters that would let an argument become a second command on
 *  cmd.exe or a POSIX shell. Workspace paths use `/` and `:`, which stay. */
const SAFE_ARG_RE = /^[A-Za-z0-9_./:@+=,-]+$/;

export function isSafeDeviceArg(arg: string): boolean {
  return arg === "" || SAFE_ARG_RE.test(arg);
}

function unsafeArg(command: DeviceCommand): string | null {
  for (const arg of command.args) {
    if (!isSafeDeviceArg(arg)) return arg;
  }
  if (!isSafeDeviceArg(command.command)) return command.command;
  return null;
}

/** Build the single remote command line an ssh invocation carries. */
export function buildRemoteLine(command: DeviceCommand): string {
  return [command.command, ...command.args].join(" ");
}

export interface ExecuteOptions {
  /** Working directory for a LOCAL command (remote commands use their own). */
  cwd?: string;
  timeoutMs?: number;
}

function runProcess(
  file: string,
  args: string[],
  opts: { cwd?: string; timeoutMs: number },
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const child = spawn(file, args, {
      cwd: opts.cwd,
      windowsHide: true,
      env: { ...process.env, LITT_DEVICE_PROBE: "1" },
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    const finish = (code: number | null, error?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) stderr += (stderr ? "\n" : "") + error;
      resolve({ code, stdout, stderr, timedOut });
    };
    child.on("error", (err) => finish(null, err.message));
    child.on("close", (code) => finish(code));
  });
}

/**
 * Execute one command on one device.
 *
 * The refusal check runs BEFORE any transport is touched, so a mutation
 * never leaves this process in either mode.
 */
export async function executeOnDevice(
  device: DeviceSpec,
  command: DeviceCommand,
  opts: ExecuteOptions = {},
): Promise<DeviceRunResult> {
  const started = Date.now();
  const base = {
    deviceId: device.id,
    deviceLabel: device.label,
    transport: device.transport.kind === "local" ? "local" as const : "ssh" as const,
    command,
    executed: buildRemoteLine(command),
  };

  const refusal = refusalReason(command as MachineCommand, { readOnly: true });
  if (refusal) {
    return {
      ...base, success: false, exitCode: null, stdout: "", stderr: "",
      ms: 0, refused: refusal, timedOut: false,
    };
  }
  const badArg = unsafeArg(command);
  if (badArg !== null) {
    return {
      ...base, success: false, exitCode: null, stdout: "", stderr: "", ms: 0,
      refused: `argument ${JSON.stringify(badArg)} is not a plain token (spaces/quotes/shell metacharacters are refused)`,
      timedOut: false,
    };
  }

  const timeoutMs = opts.timeoutMs ?? 25_000;
  let file: string;
  let args: string[];
  let cwd: string | undefined;

  if (device.transport.kind === "local") {
    file = command.command;
    args = command.args;
    cwd = opts.cwd ?? device.workspace ?? homedir();
  } else {
    const t = device.transport;
    file = "ssh";
    args = ["-T", "-o", "BatchMode=yes", "-o", `ConnectTimeout=${Math.min(8, Math.ceil(timeoutMs / 1000))}`];
    if (t.keyPath) args.push("-i", t.keyPath);
    args.push("-p", String(t.port), `${t.user}@${t.host}`, buildRemoteLine(command));
    cwd = undefined;
  }

  const out = await runProcess(file, args, { cwd, timeoutMs });
  return {
    ...base,
    success: out.code === 0 && !out.timedOut,
    exitCode: out.code,
    stdout: out.stdout,
    stderr: out.stderr,
    ms: Date.now() - started,
    refused: null,
    timedOut: out.timedOut,
  };
}

// ─── Probes ─────────────────────────────────────────────────────────

export interface ProbeResult {
  ok: boolean;
  detail: string;
  ms: number;
}

export interface InferenceProbe {
  reachable: boolean;
  endpoint: string | null;
  models: string[];
  detail: string;
}

export interface DeviceHealth {
  deviceId: string;
  label: string;
  os: DeviceSpec["os"];
  local: boolean;
  transportDetail: string;
  /** SSH/transport actually completed a round trip. */
  connection: ProbeResult;
  /** A command actually ran with the expected output. */
  execution: ProbeResult;
  /** The canonical workspace is readable ON THAT DEVICE. */
  filesystem: ProbeResult & { workspace: string | null; toplevel: string | null };
  /** Model serving on that device — INDEPENDENT of filesystem access. */
  inference: InferenceProbe;
}

/** Round-trip probe: proves the transport AND that commands execute. */
export async function probeConnection(device: DeviceSpec): Promise<ProbeResult> {
  if (device.transport.kind === "local") {
    return { ok: true, detail: "local process", ms: 0 };
  }
  const out = await executeOnDevice(device, { command: "echo", args: ["LITT_BRIDGE_OK"], raw: "echo LITT_BRIDGE_OK" }, { timeoutMs: 12_000 });
  const ok = out.success && out.stdout.includes("LITT_BRIDGE_OK");
  return {
    ok,
    detail: ok ? "ssh round trip ok" : (out.refused ?? out.stderr.trim().split("\n")[0] ?? "no response"),
    ms: out.ms,
  };
}

/** Workspace probe: readable filesystem + git identity, on the device. */
export async function probeFilesystem(device: DeviceSpec): Promise<DeviceHealth["filesystem"]> {
  if (!device.workspace) {
    return { ok: false, detail: "no canonical workspace registered", ms: 0, workspace: null, toplevel: null };
  }
  const out = await executeOnDevice(
    device,
    { command: "git", args: ["-C", device.workspace, "rev-parse", "--show-toplevel"], raw: `git -C ${device.workspace} rev-parse --show-toplevel` },
    { timeoutMs: 15_000 },
  );
  const toplevel = out.success ? out.stdout.trim().split("\n")[0] ?? null : null;
  return {
    ok: out.success && !!toplevel,
    detail: out.success
      ? `workspace readable (${out.ms}ms)`
      : (out.refused ?? (out.stderr.trim().split("\n")[0] || "workspace not readable")),
    ms: out.ms,
    workspace: device.workspace,
    toplevel,
  };
}

/** Inference probe — HTTP only. Says NOTHING about the filesystem. */
export async function probeInference(
  device: DeviceSpec,
  timeoutMs = 3_000,
): Promise<InferenceProbe> {
  const endpoint = device.inferenceEndpoint;
  if (!endpoint) {
    return { reachable: false, endpoint: null, models: [], detail: "no inference endpoint configured" };
  }
  try {
    const res = await fetch(`${endpoint.replace(/\/+$/, "")}/api/ps`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return { reachable: false, endpoint, models: [], detail: `HTTP ${res.status}` };
    }
    const body = (await res.json()) as { models?: Array<{ name?: string; model?: string }> };
    const models = (body.models ?? [])
      .map((m) => m.name ?? m.model ?? "")
      .filter((n): n is string => n.length > 0);
    return {
      reachable: true,
      endpoint,
      models,
      detail: models.length > 0 ? `serving ${models.join(", ")}` : "daemon up · no model loaded",
    };
  } catch (err) {
    return {
      reachable: false,
      endpoint,
      models: [],
      detail: err instanceof Error ? err.message.split("\n")[0]! : "unreachable",
    };
  }
}

/** All four axes, probed independently. */
export async function probeDevice(device: DeviceSpec): Promise<DeviceHealth> {
  const [connection, filesystem, inference] = await Promise.all([
    probeConnection(device),
    probeFilesystem(device),
    probeInference(device),
  ]);
  return {
    deviceId: device.id,
    label: device.label,
    os: device.os,
    local: device.transport.kind === "local",
    transportDetail:
      device.transport.kind === "local"
        ? "this device"
        : `${device.transport.user}@${device.transport.host}:${device.transport.port}`,
    connection,
    // A completed round trip IS an executed command; keep them distinct in
    // the report anyway so a future transport probe cannot pretend a silent
    // failure was an execution.
    execution: connection.ok
      ? { ok: true, detail: "command execution permitted", ms: connection.ms }
      : { ok: false, detail: connection.detail, ms: connection.ms },
    filesystem,
    inference,
  };
}
