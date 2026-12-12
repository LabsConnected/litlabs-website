/**
 * cross-device-lane — turn "check my PC health" / "inspect my Android
 * workspace" / "which model is the PC running" into a concrete plan on a
 * REGISTERED device, and format the result with its real execution locus.
 *
 * The bug this replaces: every diagnostic ran on whatever machine the
 * process happened to be on (`systemDiagnosticCommands(process.platform)`),
 * so from the phone "check my PC health" inspected the PHONE and the
 * answer was confidently wrong. Inference could be pointed at the PC at
 * the same time, which made the wrong answer look plausible.
 *
 * Rules
 * -----
 * - A request that names a device is answered BY that device, or refused
 *   with the reason. There is no silent fallback to the local machine.
 * - A request that names a workspace is answered against THAT device's
 *   canonical workspace. No project root is needed locally: the phone can
 *   inspect `C:/LiTT/Canonical-2026` without opening a project there.
 * - "Which model" is an INFERENCE question; it never touches the
 *   filesystem, and the reverse is also true.
 * - Every plan is read-only (device-bridge enforces the allowlist).
 */

import type { DeviceId, DeviceOs, DeviceRegistry, DeviceSpec } from "./device-registry.js";
import { getDevice, otherDeviceId } from "./device-registry.js";
import type { DeviceCommand, DeviceHealth, DeviceRunResult, InferenceProbe } from "./device-bridge.js";
import { RESEARCH_SYNTHESIS_RE } from "./machine-lane.js";

export type DevicePurpose = "health" | "workspace" | "model" | "explicit";

export interface DevicePlan {
  device: DeviceId;
  purpose: DevicePurpose;
  commands: DeviceCommand[];
  /** One-line description shown in the activity feed. */
  summary: string;
  /** The device has no canonical workspace registered for this request. */
  missingWorkspace: boolean;
}

// ─── Intent detection ───────────────────────────────────────────────

const PC_NOUN_RE = /\b(?:pc|computer|laptop|desktop|workstation|windows)\b/i;
const PHONE_NOUN_RE = /\b(?:phone|android|termux|tablet)\b/i;
/** "this machine", "my system" — whatever device the process runs on. */
const SELF_NOUN_RE = /\b(?:this|current)\s+(?:machine|device|host|box)\b|\bmy\s+(?:system|machine|device)\b/i;

/** Only what the diagnostic commands actually measure. `battery` and
 *  `temperature` are deliberately absent: no command here reports them, so
 *  matching those words would promise an answer the lane cannot give. */
const HEALTH_RE =
  /\b(?:health|healthy|status|diagnos\w*|performance|perf|slow|lag\w*|freez\w*|cpu|ram|memory|disk|space|storage|uptime|resource\w*|running|process(?:es)?|checks?)\b/i;
const WORKSPACE_RE =
  /\b(?:repos?|repository|repositories|workspace|codebase|checkout|git|branch|commit|source|tree|files?)\b/i;
const MODEL_RE = /\b(?:ai\s+model|model|llm|brain)\b/i;
const MODEL_QUERY_RE =
  /\b(?:loaded|running|active|current|serving|serve|which|what|what's|identify|name|is)\b/i;

/** A request that starts with a mutation verb belongs on the mission path. */
const MUTATION_LEAD_RE =
  /^\s*(?:fix|repair|clean|cleanup|delete|remove|uninstall|install|update|upgrade|replace|reset|optimize|boost|change|set|move|copy|write|edit|kill|stop|start|restart)\b/i;

/**
 * A definitional question ("explain the Windows file system", "what is a
 * PC") is CHAT, not inspection: the word "file" must not turn it into a
 * git status of the PC's repository. Only a possessive self-reference
 * ("why is MY PC slow") makes it a real diagnostic.
 */
const DEFINITIONAL_LEAD_RE =
  /^\s*(?:explain|define|what\s+(?:is|are|does)|how\s+(?:does|do|is)|why\s+(?:is|are|does))\b/i;
const POSSESSIVE_DEVICE_RE =
  /\b(?:my|our|this)\s+(?:pc|computer|phone|android|windows|machine|device|system|workspace|repos?|repository)\b|\bthe\s+(?:pc|computer|phone|android|machine|device|system|workspace|repos?|repository)\b/i;

/**
 * Which device does this text name? Returns null when it names none.
 * "my PC" on the PC still means the PC — this function answers intent,
 * not reachability; the plan decides local vs bridge.
 */
export function detectDeviceTarget(
  input: string,
  registry: DeviceRegistry,
): DeviceId | null {
  const pc = PC_NOUN_RE.test(input);
  const phone = PHONE_NOUN_RE.test(input);
  // A request naming BOTH ("my pc and my phone") is out of scope for a
  // single-device plan; the first mentioned wins rather than guessing.
  if (pc && phone) {
    const pcIdx = input.search(PC_NOUN_RE);
    const phoneIdx = input.search(PHONE_NOUN_RE);
    return pcIdx <= phoneIdx ? "pc" : "phone";
  }
  if (pc) return "pc";
  if (phone) return "phone";
  if (SELF_NOUN_RE.test(input)) return registry.localId;
  return null;
}

function explicitCommand(body: string): DeviceCommand[] {
  const commands: DeviceCommand[] = [];
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const tokens = trimmed.match(/"[^"]*"|\S+/g) ?? [];
    const parts = tokens.map((t) => t.replace(/^"|"$/g, ""));
    if (parts.length === 0) continue;
    const [command, ...args] = parts;
    if (!command) continue;
    commands.push({ command, args, raw: trimmed });
  }
  return commands;
}

/** Local read-only diagnostics for a device's OS. */
export function diagnosticCommands(os: DeviceOs): DeviceCommand[] {
  if (os === "windows") {
    return [
      { command: "systeminfo", args: [], raw: "systeminfo" },
      { command: "tasklist", args: [], raw: "tasklist" },
    ];
  }
  return [
    { command: "uname", args: ["-a"], raw: "uname -a" },
    { command: "df", args: ["-h"], raw: "df -h" },
    { command: "ps", args: ["aux"], raw: "ps aux" },
  ];
}

/** Read-only inspection of a repository ON the device that owns it. */
export function workspaceCommands(workspace: string): DeviceCommand[] {
  return [
    { command: "git", args: ["-C", workspace, "rev-parse", "--show-toplevel"], raw: `git -C ${workspace} rev-parse --show-toplevel` },
    { command: "git", args: ["-C", workspace, "status", "--short", "--branch"], raw: `git -C ${workspace} status --short --branch` },
    { command: "git", args: ["-C", workspace, "log", "-3", "--oneline"], raw: `git -C ${workspace} log -3 --oneline` },
  ];
}

/**
 * Match a request to a device plan, or null when this lane does not own it.
 *
 * Explicit forms always win:
 *   /pc <command>      /phone <command>      (multi-line allowed)
 */
export function matchDevicePlan(
  input: string,
  registry: DeviceRegistry,
): DevicePlan | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const explicit = /^\/(pc|phone)\b/i.exec(trimmed);
  if (explicit) {
    const device = explicit[1]!.toLowerCase() as DeviceId;
    const body = trimmed.slice(explicit[0].length).trim();
    if (!body) return null;
    const commands = explicitCommand(body);
    if (commands.length === 0) return null;
    return {
      device,
      purpose: "explicit",
      commands,
      summary: `${device.toUpperCase()} · ${commands.length} explicit command(s)`,
      missingWorkspace: false,
    };
  }

  if (MUTATION_LEAD_RE.test(trimmed)) return null;
  if (DEFINITIONAL_LEAD_RE.test(trimmed) && !POSSESSIVE_DEVICE_RE.test(trimmed)) return null;
  // A device/model/health clause that is only ONE part of a larger request
  // for web research, source comparison or citations is not a pure
  // device-lane query: this lane never contacts the model or the web, so
  // it cannot satisfy the rest of the ask. Measured live 2026-12-11: "...
  // Identify your active model, execution provider..." alone matched
  // MODEL_RE+MODEL_QUERY_RE and returned a zero-command plan, dropping the
  // request's actual research/synthesis/citation requirements entirely.
  if (RESEARCH_SYNTHESIS_RE.test(trimmed)) return null;

  const deviceId = detectDeviceTarget(trimmed, registry);
  if (!deviceId) return null;
  const device = getDevice(registry, deviceId);

  // Model identity: inference only — no filesystem question is implied.
  if (MODEL_RE.test(trimmed) && MODEL_QUERY_RE.test(trimmed)) {
    return {
      device: deviceId,
      purpose: "model",
      commands: [],
      summary: `${device.label} · inference model identity`,
      missingWorkspace: false,
    };
  }

  if (WORKSPACE_RE.test(trimmed)) {
    if (!device.workspace) {
      return {
        device: deviceId,
        purpose: "workspace",
        commands: [],
        summary: `${device.label} · no canonical workspace registered`,
        missingWorkspace: true,
      };
    }
    return {
      device: deviceId,
      purpose: "workspace",
      commands: workspaceCommands(device.workspace),
      summary: `${device.label} · workspace ${device.workspace}`,
      missingWorkspace: false,
    };
  }

  if (HEALTH_RE.test(trimmed)) {
    return {
      device: deviceId,
      purpose: "health",
      commands: diagnosticCommands(device.os),
      summary: `${device.label} · system diagnostic (${device.os})`,
      missingWorkspace: false,
    };
  }

  return null;
}

// ─── Formatting (always carries the real execution device) ──────────

export const INLINE_MAX_LINES = 18;

export function clipForInline(text: string, maxLines = INLINE_MAX_LINES): string {
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length <= maxLines) return lines.join("\n");
  const head = Math.max(1, Math.ceil(maxLines * 0.6));
  const tail = Math.max(1, maxLines - head - 1);
  const omitted = lines.length - head - tail;
  return [
    ...lines.slice(0, head),
    `… ${omitted} more line${omitted === 1 ? "" : "s"} hidden`,
    ...lines.slice(-tail),
  ].join("\n");
}

/** `PC · systeminfo — exit 0 (912ms)` + the real output. */
export function formatDeviceResult(res: DeviceRunResult, opts: { inline?: boolean } = {}): string {
  const tag = res.deviceId === "pc" ? "PC" : "PHONE";
  const head = `${tag} · ${res.command.raw}`;
  if (res.refused) return `${head} — REFUSED (${res.refused})`;
  if (res.timedOut) return `${head} — TIMEOUT after ${res.ms}ms`;
  const clip = (t: string): string => (opts.inline === false ? t : clipForInline(t));
  if (res.success) {
    const body = res.stdout.trim();
    return `${head} — exit 0 (${res.ms}ms)${body ? `\n${clip(body)}` : ""}`;
  }
  const err = res.stderr.trim();
  return `${head} — exit ${res.exitCode ?? "?"} (${res.ms}ms)${err ? `\n${clip(err)}` : ""}`;
}

/** The line that answers "where did this actually run?". */
export function formatExecutionFooter(device: DeviceSpec): string {
  const via = device.transport.kind === "local"
    ? "on this device"
    : `via Tailscale bridge ${device.transport.user}@${device.transport.host}:${device.transport.port}`;
  const ws = device.workspace ? ` · workspace ${device.workspace}` : " · no workspace";
  return `ran on: ${device.label} (${via})${ws}`;
}

export function formatModelAnswer(device: DeviceSpec, inference: InferenceProbe): string {
  const head = `inference on: ${device.label} · ${inference.endpoint ?? "no endpoint"}`;
  if (!inference.reachable) {
    return `${head}\nmodel: unavailable — ${inference.detail}\n` +
      `note: inference reachability is independent of filesystem access; no files were read.`;
  }
  if (inference.models.length === 0) {
    return `${head}\nmodel: none loaded (daemon up)\n` +
      `note: inference reachability is independent of filesystem access; no files were read.`;
  }
  return `${head}\nmodel: ${inference.models.join(", ")}\n` +
    `note: this is the model serving tokens, not a claim about the PC's filesystem.`;
}

function mark(ok: boolean): string {
  return ok ? "ok" : "FAILED";
}

/** Multi-line health block for `/devices`. */
export function formatDeviceHealth(h: DeviceHealth): string {
  const lines = [
    `${h.label} (${h.os}) · ${h.local ? "this device" : h.transportDetail}`,
    `  connection : ${mark(h.connection.ok)} — ${h.connection.detail}${h.connection.ms ? ` (${h.connection.ms}ms)` : ""}`,
    `  execution  : ${mark(h.execution.ok)} — ${h.execution.detail}`,
    `  filesystem : ${mark(h.filesystem.ok)} — ${h.filesystem.workspace ?? "unregistered"}${h.filesystem.ok ? "" : ` (${h.filesystem.detail})`}`,
    `  inference  : ${h.inference.reachable ? "ok" : "unreachable"} — ${h.inference.detail}`,
  ];
  return lines.join("\n");
}

/** The peer device for a "check the other machine" plan. */
export function peerOf(registry: DeviceRegistry, device: DeviceId): DeviceId {
  return device === registry.localId ? otherDeviceId(registry.localId) : registry.localId;
}
