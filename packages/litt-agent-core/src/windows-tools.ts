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

/** A concrete alternative read per discovery label, named in failures. */
const FALLBACK_QUERY: Readonly<Record<string, string>> = {
  services: "Get-Service",
  "scheduled tasks": "Get-ScheduledTask",
  processes: "Get-Process",
  "listening endpoints": "Get-NetTCPConnection -State Listen",
};

/** The host did not run PowerShell at all — try the other binary. */
function binaryUnavailable(result: ToolResult): boolean {
  if (result.success) return false;
  const message = `${result.message}\n${typeof result.data?.stderr === "string" ? result.data.stderr : ""}`;
  return /(?:is not recognized|not found|ENOENT|cannot find|no such file)/i.test(message);
}

/**
 * Run one fixed read-only script and parse its JSON into `data.items`.
 *
 * ABSENCE MUST BE PROVEN, NOT ASSUMED. This is the whole point of the
 * parser below:
 *   - a failed run stays failed (missing cmdlet, access denied, no host);
 *   - PowerShell missing as `powershell` is retried once as `pwsh`
 *     (Windows PowerShell 5 vs PowerShell 7 have different binaries);
 *   - EMPTY stdout is NOT "zero services". An unfiltered discovery query
 *     that returns nothing is a failed query — every Windows machine has
 *     services, processes and scheduled tasks — so it is reported as an
 *     unproven discovery, never as an empty success;
 *   - UNPARSEABLE output is a failure, not an empty list;
 *   - a zero-item result is only an honest success when a FILTER was
 *     applied, and then the message says "no match for <filter>" rather
 *     than "none exist".
 */
async function runJsonQuery(
  ctx: ToolContext,
  script: string,
  label: string,
  opts: { limit?: number; filtered?: boolean } = {},
): Promise<ToolResult> {
  let result = await runCommand(ctx.shell, "powershell", ps(script), { cwd: ctx.cwd });
  if (binaryUnavailable(result)) {
    result = await runCommand(ctx.shell, "pwsh", ps(script), { cwd: ctx.cwd });
  }
  if (!result.success) return result;

  const stdout = typeof result.data?.stdout === "string" ? result.data.stdout : "";
  return interpretQueryOutput(stdout, label, opts);
}

/**
 * Interpret the stdout of a discovery query. Exported so the honesty
 * rules below are testable without a Windows host: the defect they guard
 * against (an empty or unparseable result presented as "none exist") is
 * a parsing decision, not a shell decision.
 */
export function interpretQueryOutput(
  stdout: string,
  label: string,
  opts: { limit?: number; filtered?: boolean } = {},
): ToolResult {
  const trimmed = stdout.trim();

  if (trimmed === "") {
    if (opts.filtered) {
      // A legitimate empty SET, but still not proof the objects do not
      // exist — only that none matched the filter.
      return {
        status: "success",
        success: true,
        message: `${label}: no match for the filter (0 items). Nothing was proven about ${label} outside the filter.`,
        data: { items: [], count: 0, total: 0, parsed: true, filtered: true, empty: true },
      };
    }
    return {
      status: "failed",
      success: false,
      message:
        `${label}: the query produced NO OUTPUT. This is a discovery FAILURE, not evidence that ` +
        `no ${label} exist. Do not report that none exist. ` +
        `Run a different read-only query (for example project.run with ` +
        `powershell -NoProfile -Command "${FALLBACK_QUERY[label] ?? "Get-Item"}") ` +
        `before drawing any conclusion.`,
      data: { items: [], count: 0, parsed: false, code: "DISCOVERY_EMPTY_OUTPUT" },
    };
  }

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Older PowerShell can emit a warning line before the JSON. Keep the
    // raw text and report the failure honestly rather than pretending the
    // parse succeeded and returning an empty list.
    return {
      status: "failed",
      success: false,
      message:
        `${label}: output could not be parsed (${trimmed.split("\n").length} lines). ` +
        `This is a discovery FAILURE — absence of ${label} is NOT established. Do not report that none exist.`,
      data: { items: [], count: 0, stdout: trimmed.slice(0, 2000), parsed: false, code: "DISCOVERY_UNPARSED" },
    };
  }

  const items = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
  if (items.length === 0 && !opts.filtered) {
    return {
      status: "failed",
      success: false,
      message:
        `${label}: the query returned zero items with NO filter applied. That is not credible for a ` +
        `Windows machine and is reported as an unproven discovery, NOT as proof that none exist. ` +
        `Try another read-only query before drawing any conclusion.`,
      data: { items: [], count: 0, total: 0, parsed: true, code: "DISCOVERY_EMPTY_UNPROVEN" },
    };
  }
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
  // Match the DISPLAY name too. Operators and models name services the way
  // Windows shows them ("Print Spooler"), while the service Name is
  // "Spooler" — a Name-only filter returned zero for a service that was
  // installed and running (measured 2026-12-11 through `litt ask`).
  const where = filter ? ` | Where-Object { $_.Name -like '*${filter}*' -or $_.DisplayName -like '*${filter}*' }` : "";
  // Get-Service is preferred (fast, no WMI dependency). Win32_Service via
  // CIM is the fallback when the cmdlet is unavailable — the same real
  // state through a different provider, never a fabricated empty list.
  // Status is normalized to a string in both branches so ConvertTo-Json
  // does not emit a bare enum number.
  const rows =
    `$svc = if (Get-Command Get-Service -ErrorAction SilentlyContinue) { ` +
    `Get-Service | ForEach-Object { [pscustomobject]@{ Name = $_.Name; DisplayName = $_.DisplayName; Status = $_.Status.ToString() } } ` +
    `} else { ` +
    `Get-CimInstance Win32_Service | ForEach-Object { [pscustomobject]@{ Name = $_.Name; DisplayName = $_.DisplayName; Status = $_.State } } ` +
    `}; ` +
    `$svc`;
  const selected = ` | Sort-Object Name | Select-Object Name,DisplayName,Status | ConvertTo-Json -Depth 3 -Compress`;
  return runFilteredQuery(
    ctx,
    `${rows}${where}${selected}`,
    `${rows}${selected}`,
    "services",
    filter,
    { limit: 300 },
  );
};

/**
 * Run a FILTERED discovery query and make a zero-match prove presence.
 *
 * A zero-match is an honest empty SET, but it is never evidence that the
 * object does not exist: the filter may be too narrow (measured: "Print
 * Spooler" against a Name-only match, and a task filter that names the
 * folder instead of the leaf). When the filtered query matches nothing,
 * the unfiltered query is run once so the result can state how many
 * objects DO exist, and the message tells the model to widen the filter.
 * This is the difference between "no match" and "none exist".
 */
async function runFilteredQuery(
  ctx: ToolContext,
  filteredScript: string,
  unfilteredScript: string,
  label: string,
  filter: string,
  opts: { limit?: number } = {},
): Promise<ToolResult> {
  if (!filter) return runJsonQuery(ctx, unfilteredScript, label, opts);
  const result = await runJsonQuery(ctx, filteredScript, label, { ...opts, filtered: true });
  const count = typeof result.data?.count === "number" ? result.data.count : 0;
  if (!result.success || count > 0) return result;

  // Zero matches — establish the real population before answering.
  const population = await runJsonQuery(ctx, unfilteredScript, label, { limit: 1 });
  const total = typeof population.data?.total === "number"
    ? population.data.total
    : typeof population.data?.count === "number"
      ? population.data.count
      : null;
  if (total === null) return result;
  return {
    status: "success",
    success: true,
    message:
      `${label}: no match for "${filter}" (0 of ${total}). This proves the filter matched nothing, ` +
      `NOT that nothing exists. Widen the filter or list without one.`,
    data: { ...result.data, items: [], count: 0, total, matched: 0, filter, filtered: true },
  };
}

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
  const where = filter
    ? ` | Where-Object { $_.TaskName -like '*${filter}*' -or $_.TaskPath -like '*${filter}*' }`
    : "";
  // Get-ScheduledTask needs the ScheduledTasks module (absent on older
  // hosts). schtasks.exe is present on every Windows install, so the
  // fallback reads the SAME task store through the classic CLI instead of
  // reporting that no tasks exist.
  const rows =
    `$tsk = if (Get-Command Get-ScheduledTask -ErrorAction SilentlyContinue) { ` +
    `Get-ScheduledTask | ForEach-Object { [pscustomobject]@{ TaskName = $_.TaskName; TaskPath = $_.TaskPath; State = $_.State.ToString() } } ` +
    `} else { ` +
    `schtasks.exe /Query /FO CSV 2>$null | ConvertFrom-Csv | ForEach-Object { [pscustomobject]@{ TaskName = $_.TaskName; TaskPath = ''; State = $_.Status } } ` +
    `}; ` +
    `$tsk`;
  const selected = ` | Select-Object TaskName,TaskPath,State | ConvertTo-Json -Depth 3 -Compress`;
  return runFilteredQuery(
    ctx,
    `${rows}${where}${selected}`,
    `${rows}${selected}`,
    "scheduled tasks",
    filter,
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
    { filtered: name.length > 0 },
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
    { limit: 200, filtered: port !== null },
  );
};

const RESOURCES_DEF: ToolDefinition = {
  id: "system.resources",
  name: "resources",
  description:
    "Report this machine's real CPU, memory, disk and GPU specs/usage: processor name, " +
    "core/logical-processor counts, current CPU load percentage, total and free physical " +
    "memory (MB), per-fixed-drive size and free space (bytes), and installed GPU " +
    "name(s)/VRAM. Read-only. The only source of real hardware data for 'inspect my " +
    "CPU/RAM/GPU/storage' questions — never estimate these from the model's own memory.",
  inputSchema: { type: "object", properties: {} },
  readOnly: true,
};

const resourcesHandler: ToolHandler = async (ctx) => {
  const script =
    `$cpu = Get-CimInstance Win32_Processor | Select-Object Name,NumberOfCores,NumberOfLogicalProcessors,LoadPercentage; ` +
    `$os = Get-CimInstance Win32_OperatingSystem | Select-Object TotalVisibleMemorySize,FreePhysicalMemory; ` +
    `$disks = Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | Select-Object DeviceID,Size,FreeSpace; ` +
    `$gpu = Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM; ` +
    `[pscustomobject]@{ cpu = $cpu; memory = $os; disks = $disks; gpu = $gpu } | ConvertTo-Json -Depth 4 -Compress`;
  // A composite single-object report, not a list — runJsonQuery/
  // interpretQueryOutput wraps a bare object as items:[that object], which
  // is exactly the one-row shape this tool wants (count:1 on success).
  return runJsonQuery(ctx, script, "system resources");
};

/** Registered only on Windows — no cross-platform capability is claimed. */
export const WINDOWS_TOOL_ENTRIES: Record<string, ToolEntry> = {
  "system.services.list": { definition: SERVICES_DEF, handler: servicesHandler, metadata: READ_ONLY_META },
  "system.tasks.list": { definition: TASKS_DEF, handler: tasksHandler, metadata: READ_ONLY_META },
  "system.processes.list": { definition: PROCESSES_DEF, handler: processesHandler, metadata: READ_ONLY_META },
  "system.network.status": { definition: NETWORK_DEF, handler: networkHandler, metadata: READ_ONLY_META },
  "system.resources": { definition: RESOURCES_DEF, handler: resourcesHandler, metadata: READ_ONLY_META },
};
