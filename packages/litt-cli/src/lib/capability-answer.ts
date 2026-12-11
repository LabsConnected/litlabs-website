/**
 * Capability answers — deterministic "what can you do" responses.
 *
 * These questions classify as CHAT, where the model has NO tool list in
 * its context — so it invents capabilities (observed: claims of tools
 * that do not exist). The truthful answer is generated here from the
 * SAME ToolRegistry the gateway executes against: every advertised
 * capability is a registered, invocable tool — nothing else.
 *
 * Mutating vs read-only comes from each ToolDefinition's own `readOnly`
 * flag, and the execution mode is stated explicitly so PLAN mode never
 * over-promises.
 */

import { createDefaultRegistry } from "@litt/agent-core";
import { BROWSER_TOOL_ENTRIES } from "./browser/tools.js";

/** Whole-message capability asks only — never hijack real requests. */
const CAPABILITY_PATTERNS: RegExp[] = [
  /^what\s+can\s+(?:you|litt|u)\s+do[\s?.!]*$/,
  /^what\s+do\s+you\s+do[\s?.!]*$/,
  /^what\s+are\s+your\s+(?:capabilities|features|abilities|tools)[\s?.!]*$/,
  /^what\s+(?:tools|capabilities|features)\s+(?:do\s+you\s+have|are\s+available|can\s+you\s+use)[\s?.!]*$/,
  /^(?:list|show|tell\s+me)\s+(?:me\s+)?your\s+(?:capabilities|features|abilities)[\s?.!]*$/,
  /^(?:capabilities|features|abilities)\??$/,
];

export function isCapabilityQuestion(lower: string): boolean {
  return CAPABILITY_PATTERNS.some((p) => p.test(lower));
}

interface CapabilityTool {
  id: string;
  description: string;
  readOnly: boolean;
}

/** The exact tool surface the session gateway can execute. */
function registeredTools(): CapabilityTool[] {
  const registryTools = createDefaultRegistry()
    .list()
    .map((d) => ({ id: d.id, description: d.description, readOnly: d.readOnly }));
  const browserTools = Object.values(BROWSER_TOOL_ENTRIES).map((e) => ({
    id: e.definition.id,
    description: e.definition.description,
    readOnly: e.definition.readOnly,
  }));
  return [...registryTools, ...browserTools].sort((a, b) => a.id.localeCompare(b.id));
}

const NAMESPACE_LABELS: Record<string, string> = {
  project: "Project tools",
  web: "Web access",
  weather: "Weather",
  browser: "Browser automation",
};

function describeTool(t: CapabilityTool): string {
  const firstSentence = t.description.split(/(?<=[.!?])\s/)[0] ?? t.description;
  return `- \`${t.id}\` — ${firstSentence}${t.readOnly ? "" : " *(approval-gated)*"}`;
}

/**
 * Render the truthful capability list. `mode` is the live execution mode
 * ("plan" | "act" | "auto") so the answer never promises mutations that
 * the current mode would deny.
 */
export interface CapabilityRuntime {
  execution?: "LOCAL" | "REMOTE";
  localOnly?: boolean;
  model?: string | null;
  mcpServers?: string[];
  workspace?: string;
  workspaceWritable?: boolean;
}

export function formatCapabilities(
  mode: "plan" | "act" | "auto",
  runtime?: CapabilityRuntime,
): string {
  const tools = registeredTools();
  const byNs = new Map<string, CapabilityTool[]>();
  for (const t of tools) {
    const ns = t.id.split(".")[0] ?? "other";
    const list = byNs.get(ns) ?? [];
    list.push(t);
    byNs.set(ns, list);
  }

  const lines: string[] = [
    "I'm LiTT, an AI development operating system (LiTTree Lab Studios) running in this terminal — the model serving this session is only the engine, not the product.",
    "Here's what I can actually do here — every item below is a registered tool, routed through the execution gateway. A registered tool can still fail if its dependency is missing; that failure is reported, never hidden.",
    "",
  ];

  if (runtime) {
    lines.push("**Runtime**");
    if (runtime.execution) {
      lines.push(
        `- Execution: ${runtime.execution}${runtime.localOnly ? " (local-only mode ON)" : ""}`,
      );
    }
    if (runtime.model) {
      lines.push(`- Provider: ${runtime.model} (configured; reachability is probed per request, not claimed here)`);
    }
    if (runtime.mcpServers) {
      lines.push(
        runtime.mcpServers.length > 0
          ? `- MCP: ${runtime.mcpServers.length} configured (${runtime.mcpServers.join(", ")}); connectivity is checked per call`
          : "- MCP: none configured",
      );
    }
    if (runtime.workspace) {
      lines.push(
        `- Workspace: ${runtime.workspace} (${runtime.workspaceWritable ? "writable" : "read-only or unverified"})`,
      );
    }
    lines.push("");
  }

  for (const [ns, nsTools] of byNs) {
    const label = NAMESPACE_LABELS[ns] ?? `${ns} tools`;
    lines.push(`**${label}**`);
    for (const t of nsTools) lines.push(describeTool(t));
    lines.push("");
  }

  lines.push("**Local lanes**");
  lines.push(
    "- Vision: attached PNG/JPEG/WebP/GIF images are read by the local vision model " +
      "(PC-assisted on a device that runs none). Reasoning traces are never returned as an image answer.",
  );
  lines.push(
    "- Documents: PDF and DOCX text is extracted locally; a PDF URL is downloaded through the " +
      "SSRF-safe fetch before extraction. No cloud parser is used.",
  );
  lines.push("");

  if (mode === "plan") {
    lines.push(
      "Note: PLAN mode is active — mutating tools (marked approval-gated) are denied until you switch modes (`/act` or `/auto`).",
    );
  } else {
    lines.push(
      "Mutating tools (marked approval-gated) ask for your approval before they run.",
    );
  }
  lines.push("Slash commands and the full palette are in `/help`.");
  return lines.join("\n").trimEnd();
}
