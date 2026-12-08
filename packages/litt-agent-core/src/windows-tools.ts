/**
 * WINDOWS-NATIVE READ-ONLY INSPECTION TOOLS
 *
 * LiTT's default registry exposed project.* and browser.* tools only, so
 * "what services are running", "which scheduled tasks exist" and "what is
 * listening" were answerable only by an ad-hoc `project.run` command the
 * model had to compose itself — with no fixed argv, no read-only
 * classification and no structured result.
 *
 * These tools are the Windows counterpart of project.status: a bounded,
 * fixed PowerShell query whose output is parsed into structured data.
 * Every script here READS state. None takes a command or a script from
 * the model — the arguments are filters only — so marking them read-only
 * is a statement about the tool, not about model input.
 *
 * They register through the SAME ToolRegistry and the SAME
 * ExecutionGateway as every other tool: policy, approval, sandboxing and
 * eventing are unchanged.
 */

import { runCommand } from "./execution.js";
import type { ToolContext, ToolDefinition, ToolEntry, ToolHandler, ToolResult } from "./types.js";

const READ_ONLY_META = {
  projectScoped: false,
  mutating: false,
  readOnly: true,
} as const;

/** PowerShell invocation with a fixed, non-interactive script. */
function ps(script: string): string[] {
  return ["-NoProfile", "-NonInteractive", "-Command", script];
}

/**
 * Run one fixed read-only script and parse its JSON into `data.items`.
 *
 * A failed run stays failed (missing cmdlet, access denied, non-Windows):
 * the message is the real stderr and no empty success is fabricated.
 */
async function runJsonQuery(
  ctx: ToolContext,
  script: string,
  label: string,
  opts: { limit?: number } = {},
): Promise<ToolResult> {
  const result = await runCommand(ctx.shell, "powershell", ps(script), { cwd: ctx.cwd });
  if (!result.success) return result;

  const stdout = typeof result.data?.stdout === "string" ? result.data.stdout : "";
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(stdout.trim() || "[]");
  } catch {
    // Older PowerShell can emit a warning line before the JSON. Keep the
    // raw text and say so rather than pretending the parse succeeded.
    return {
      status: "success",
      success: true,
      message: `${label}: unparsed output (${stdout.trim().split("\n").length} lines)`,
      data: { items: [], count: 0, stdout, parsed: false },
    };
  }
  const items = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
  const limited = opts.limit ? items.slice(0, opts.limit) : items;
  return {
    status: "success",
    success: true,
    message: `${label}: ${limited.length}${items.length > limited.length ? ` of ${items.length}` : ""}`,
    data: { items: limited, count: limited.length, total: items.length, parsed: true },
  };
}

const SERVICES_DEF: ToolDefinition = {
  id: "system.services.list",
  name: "services",
  description:
    "List Windows services with Name, DisplayName and Status (running/stopped). " +
    "Read-only. Optional `filter` matches the service name case-insensitively.",
  inputSchema: {
    type: "object",
    properties: {
      filter: { type: "string", description: "Optional substring to match against the service Name" },
    },
  },
  readOnly: true,
};

const servicesHandler: ToolHandler = async (ctx, args) => {
  const filter = typeof args.filter === "string" ? args.filter.trim().replace(/['"`;$|&<>]/g, "") : "";
  const where = filter ? ` | Where-Object { $_.Name -like '*${filter}*' }` : "";
  return runJsonQuery(
    ctx,
    // Status is an enum; ConvertTo-Json would emit a bare number.
    `Get-Service${where} | Sort-Object Name | Select-Object Name,DisplayName,@{N='Status';E={$_.Status.ToString()}} | ConvertTo-Json -Depth 3 -Compress`,
    "services",
    { limit: 300 },
  );
};

const TASKS_DEF: ToolDefinition = {
  id: "system.tasks.list",
  name: "tasks",
  description:
    "List Windows scheduled tasks with TaskName, TaskPath and State (Ready/Running/Disabled). " +
    "Read-only. Optional `filter` matches the task name case-insensitively.",
  inputSchema: {
    type: "object",
    properties: {
      filter: { type: "string", description: "Optional substring to match against TaskName" },
    },
  },
  readOnly: true,
};

const tasksHandler: ToolHandler = async (ctx, args) => {
  const filter = typeof args.filter === "string" ? args.filter.trim().replace(/['"`;$|&<>]/g, "") : "";
  const where = filter ? ` | Where-Object { $_.TaskName -like '*${filter}*' }` : "";
  return runJsonQuery(
    ctx,
    `Get-ScheduledTask${where} | Select-Object TaskName,TaskPath,@{N='State';E={$_.State.ToString()}} | ConvertTo-Json -Depth 3 -Compress`,
    "scheduled tasks",
    { limit: 300 },
  );
};

const PROCESSES_DEF: ToolDefinition = {
  id: "system.processes.list",
  name: "processes",
  description:
    "List the top Windows processes by working set, with Id, ProcessName, CPU seconds and " +
    "working-set bytes. Read-only. Optional `name` filters by process name.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Optional process name to match (e.g. \"node\")" },
    },
  },
  readOnly: true,
};

const processesHandler: ToolHandler = async (ctx, args) => {
  const name = typeof args.name === "string" ? args.name.trim().replace(/['"`;$|&<>]/g, "") : "";
  const where = name ? `Get-Process -Name '*${name}*'` : "Get-Process";
  return runJsonQuery(
    ctx,
    `${where} | Sort-Object -Property WS -Descending | Select-Object -First 40 Id,ProcessName,CPU,WS | ConvertTo-Json -Compress`,
    "processes",
  );
};

const NETWORK_DEF: ToolDefinition = {
  id: "system.network.status",
  name: "network",
  description:
    "Show listening TCP endpoints with LocalAddress, LocalPort and OwningProcess. " +
    "Read-only. Optional `port` limits the result to one local port.",
  inputSchema: {
    type: "object",
    properties: {
      port: { type: "number", description: "Optional local port to inspect" },
    },
  },
  readOnly: true,
};

const networkHandler: ToolHandler = async (ctx, args) => {
  const port = typeof args.port === "number" && Number.isFinite(args.port) ? Math.trunc(args.port) : null;
  const where = port !== null ? ` | Where-Object { $_.LocalPort -eq ${port} }` : "";
  return runJsonQuery(
    ctx,
    `Get-NetTCPConnection -State Listen${where} | Select-Object LocalAddress,LocalPort,OwningProcess | ConvertTo-Json -Compress`,
    "listening endpoints",
    { limit: 200 },
  );
};

/** Registered only on Windows — no cross-platform capability is claimed. */
export const WINDOWS_TOOL_ENTRIES: Record<string, ToolEntry> = {
  "system.services.list": { definition: SERVICES_DEF, handler: servicesHandler, metadata: READ_ONLY_META },
  "system.tasks.list": { definition: TASKS_DEF, handler: tasksHandler, metadata: READ_ONLY_META },
  "system.processes.list": { definition: PROCESSES_DEF, handler: processesHandler, metadata: READ_ONLY_META },
  "system.network.status": { definition: NETWORK_DEF, handler: networkHandler, metadata: READ_ONLY_META },
};
