/**
 * Runtime Context Injector — builds a structured runtime context object
 * and performs deterministic intent routing BEFORE the LLM is called.
 *
 * This module is the bridge between Studio UI state and the model request.
 * It ensures LiTT is grounded in actual platform state, not guessing.
 *
 * Used by:
 *   - /api/studio/conversations/[conversationId]/messages  (Studio chat)
 *   - /api/agents/chat  (legacy agent chat)
 *   - /api/litt/think   (LiTT command center)
 */

import "server-only";
import type { AgentMode } from "../litt-intelligence/agent-identity";
import type { BrainBridgeSnapshot } from "./brain-bridge-capability";

// ─── Types ────────────────────────────────────────────────────────

export interface RuntimeContextSnapshot {
  // Project
  projectId: string | null;
  projectName: string | null;
  // Repository
  repositoryConnected: boolean;
  repositoryName: string | null;
  activeBranch: string | null;
  // Workspace
  workspaceStatus: string | null;
  workspaceReady: boolean;
  // Terminal
  terminalConnected: boolean;
  terminalStatus: string | null;
  terminalSessionId: string | null;
  // Deployment
  deploymentStatus: string | null;
  deploymentUrl: string | null;
  // Approval
  writeAccess: boolean;
  approvalRequired: boolean;
  // Model
  selectedModelLabel: string | null;
  selectedModelId: string | null;
  // Agent
  activeAgentMode: AgentMode;
  activeAgentSlug: string;
  // Health
  recentHealthResults: HealthCheckResult[];
  // Voice (optional)
  voiceConfigured?: boolean;
  voiceTransportConnected?: boolean;
  /**
   * Local brain bridge capability (optional). Only set from a fresh heartbeat;
   * absent means the caller has no evidence and the context says nothing.
   */
  brainBridge?: BrainBridgeSnapshot;
}

export interface HealthCheckResult {
  check: string;
  status: "healthy" | "degraded" | "down" | "unknown";
  message: string;
  timestamp: string;
}

export type IntentCategory =
  | "project_status"
  | "weather"
  | "web_search"
  | "terminal_status"
  | "repository_info"
  | "code_change"
  | "deployment_status"
  | "creative"
  | "general";

export interface IntentDetectionResult {
  category: IntentCategory;
  confidence: number;
  matchedKeywords: string[];
  /** Tools that should be called before answering */
  requiredTools: string[];
}

export interface ToolCapability {
  id: string;
  name: string;
  description: string;
  available: boolean;
  /** Why the tool is unavailable, if applicable */
  unavailableReason?: string;
}

export interface ToolCapabilityManifest {
  tools: ToolCapability[];
  /** Formatted text block for the system prompt */
  manifestBlock: string;
}

// ─── Intent Detection ─────────────────────────────────────────────

const INTENT_KEYWORDS: Record<IntentCategory, string[]> = {
  project_status: [
    "where do things stand",
    "where does everything stand",
    "whats the status",
    "what's the status",
    "project status",
    "project health",
    "how are things",
    "where are we",
    "where do we stand",
    "give me an update",
    "status update",
    "what's going on",
    "whats going on",
    "overall status",
    "health check",
    "how's the project",
    "how is the project",
    "what state",
    "current state",
    "stand",
  ],
  weather: [
    "weather",
    "temperature",
    "forecast",
    "rain",
    "snow",
    "wind",
    "humidity",
    "how hot",
    "how cold",
    "is it hot",
    "is it cold",
    "umbrella",
    "what should i wear",
  ],
  web_search: [
    "search for",
    "look up",
    "find information",
    "what's the latest",
    "whats the latest",
    "current news",
    "google",
    "search the web",
    "find out",
    "what's happening",
  ],
  terminal_status: [
    "terminal",
    "is my terminal connected",
    "terminal connected",
    "terminal status",
    "can i run",
    "shell",
    "command line",
    "pty",
  ],
  repository_info: [
    "repository",
    "repo",
    "what repo",
    "which repo",
    "what branch",
    "which branch",
    "github",
    "what repository",
    "what repository am i using",
    "what branch am i on",
  ],
  code_change: [
    "change the code",
    "edit",
    "modify",
    "refactor",
    "fix the bug",
    "implement",
    "add a feature",
    "update the code",
    "write code",
    "build",
  ],
  deployment_status: [
    "deploy",
    "deployment",
    "deployed",
    "is it deployed",
    "vercel",
    "preview url",
    "production",
  ],
  creative: [
    "generate image",
    "create image",
    "make art",
    "design",
    "branding",
    "logo",
    "music",
    "song",
    "video",
    "creative",
    "artwork",
    "edm",
  ],
  general: [],
};

/**
 * Detect the intent category of a user message.
 * Uses keyword matching — deterministic, no LLM call needed.
 * Returns the category, confidence, matched keywords, and required tools.
 */
export function detectIntent(message: string): IntentDetectionResult {
  const lower = message.toLowerCase().trim();

  // Check each category in priority order
  const categories: IntentCategory[] = [
    "project_status",
    "weather",
    "terminal_status",
    "repository_info",
    "deployment_status",
    "code_change",
    "creative",
    "web_search",
  ];

  for (const category of categories) {
    const keywords = INTENT_KEYWORDS[category];
    const matched = keywords.filter((kw) => lower.includes(kw));

    if (matched.length > 0) {
      const confidence = Math.min(matched.length / 2, 1.0);
      const requiredTools = getRequiredToolsForCategory(category);
      return { category, confidence, matchedKeywords: matched, requiredTools };
    }
  }

  return {
    category: "general",
    confidence: 0,
    matchedKeywords: [],
    requiredTools: [],
  };
}

function getRequiredToolsForCategory(category: IntentCategory): string[] {
  switch (category) {
    case "project_status":
      return ["project.health", "project.status"];
    case "weather":
      return ["weather.current"];
    case "web_search":
      return ["web.search"];
    case "terminal_status":
      return ["terminal.status"];
    case "repository_info":
      return ["repository.info"];
    case "deployment_status":
      return ["deployment.status"];
    case "code_change":
      return ["workspace.write", "file.read"];
    case "creative":
      return ["image.generate", "audio.generate"];
    case "general":
      return [];
  }
}

// ─── Tool Capability Manifest ─────────────────────────────────────

/**
 * Build a tool capability manifest from the runtime context.
 * Only advertises tools that are actually available and healthy.
 */
export function buildToolManifest(ctx: RuntimeContextSnapshot): ToolCapabilityManifest {
  const tools: ToolCapability[] = [
    {
      id: "project.health",
      name: "Project Health Check",
      description: "Reports current project status, repository, branch, workspace, and terminal state",
      available: ctx.projectId !== null,
      unavailableReason: ctx.projectId === null ? "No active project selected" : undefined,
    },
    {
      id: "project.status",
      name: "Project Status",
      description: "Returns the full runtime context snapshot",
      available: true,
    },
    {
      id: "repository.info",
      name: "Repository Info",
      description: "Reports connected repository name, branch, and access level",
      available: ctx.repositoryConnected,
      unavailableReason: !ctx.repositoryConnected ? "No GitHub repository connected (optional — the project has its own Git history)" : undefined,
    },
    {
      id: "terminal.status",
      name: "Terminal Status",
      description: "Reports terminal connection state and session ID",
      available: true,
    },
    {
      id: "terminal.execute",
      name: "Terminal Execute",
      description: "Executes shell commands. Read-only commands (git status, ls, cat, tsc, lint, tests) run automatically. Mutation commands require approval.",
      available: ctx.terminalConnected,
      unavailableReason: !ctx.terminalConnected ? "Terminal is disconnected" : undefined,
    },
    {
      id: "git.status",
      name: "Git Status",
      description: "Get current git status, branch, recent commits, and diff summary",
      available: true,
    },
    {
      id: "project.health",
      name: "Project Health Check",
      description: "Run TypeScript check, ESLint, and tests to assess project health",
      available: true,
    },
    {
      id: "deployment.status",
      name: "Deployment Status",
      description: "Reports current deployment state and preview URL",
      available: ctx.deploymentStatus !== null,
      unavailableReason: ctx.deploymentStatus === null ? "No deployment information available" : undefined,
    },
    {
      id: "files.list",
      name: "List Files",
      description: "Lists files in a project directory",
      available: ctx.projectId !== null,
      unavailableReason: ctx.projectId === null ? "No active project selected" : undefined,
    },
    {
      id: "files.read",
      name: "Read File",
      description: "Reads files from the project workspace",
      available: ctx.projectId !== null,
      unavailableReason: ctx.projectId === null ? "No active project selected" : undefined,
    },
    {
      id: "files.write",
      name: "Write File",
      description: "Writes files to the project workspace (requires approval)",
      available: ctx.projectId !== null,
      unavailableReason: ctx.projectId === null ? "No active project selected" : undefined,
    },
    {
      id: "project.insert_asset",
      name: "Insert Asset into Project",
      description:
        "Saves an image URL into the project workspace (the directory the site's web root serves) and returns the site-relative path. " +
        "Call after image.generate, then reference the returned sitePath in the site's HTML.",
      available: ctx.projectId !== null,
      unavailableReason: ctx.projectId === null ? "No active project selected" : undefined,
    },
    {
      id: "workspace.write",
      name: "Workspace Write",
      description: "Writes files to the project workspace (requires approval)",
      available: ctx.workspaceReady && ctx.terminalConnected,
      unavailableReason: !ctx.workspaceReady
        ? `Workspace is ${ctx.workspaceStatus}`
        : !ctx.terminalConnected
          ? "Terminal is disconnected"
          : undefined,
    },
    {
      id: "weather.current",
      name: "Weather",
      description: "Fetches current weather for a location",
      available: true, // Weather tool uses open-meteo (no API key needed)
    },
    {
      id: "web.search",
      name: "Web Search",
      description: "Searches the web for current information",
      available: false,
      unavailableReason: "No handler implemented",
    },
    {
      id: "image.generate",
      name: "Image Generation",
      description: "Generates images from text descriptions",
      available: true, // Handler will be wired in next step
    },
    {
      id: "audio.generate",
      name: "Audio Generation",
      description: "Generates audio/music from text descriptions",
      available: false,
      unavailableReason: "No handler implemented",
    },
  ];

  const manifestBlock = buildManifestBlock(tools);
  return { tools, manifestBlock };
}

function buildManifestBlock(tools: ToolCapability[]): string {
  const available = tools.filter((t) => t.available);
  const unavailable = tools.filter((t) => !t.available);

  const lines: string[] = [
    "TOOL CAPABILITY MANIFEST (do NOT advertise capabilities that are not listed here as available):",
    "",
    "Available tools:",
  ];

  for (const tool of available) {
    lines.push(`  - ${tool.name}: ${tool.description}`);
  }

  if (unavailable.length > 0) {
    lines.push("");
    lines.push("Unavailable tools (do NOT claim to use these — explain the exact reason if asked):");
    for (const tool of unavailable) {
      lines.push(`  - ${tool.name}: ${tool.unavailableReason || "Not available"}`);
    }
  }

  lines.push("");
  lines.push("RULES:");
  lines.push("- Only claim to use tools listed above as 'Available'.");
  lines.push("- If a tool is unavailable and the user asks about it, state the exact unavailable reason.");
  lines.push("- Do NOT give generic 'I don't have access' responses — name the specific tool and the specific reason.");
  lines.push("- When a question depends on live data (weather, project status, terminal), you MUST call the tool before answering.");

  return lines.join("\n");
}

// ─── Runtime Context Block ────────────────────────────────────────

/**
 * Build a structured runtime context block for the system prompt.
 * This is the GROUND TRUTH that LiTT must reference when answering
 * questions about project state.
 */
export function buildRuntimeContextBlock(ctx: RuntimeContextSnapshot): string {
  const lines: string[] = [
    "RUNTIME CONTEXT (server-authoritative — use these values when answering questions about project state):",
    "",
    `Project: ${ctx.projectName || "No project selected"}`,
    `Project ID: ${ctx.projectId || "none"}`,
    "",
    "Repository:",
    `  Connected: ${ctx.repositoryConnected ? "yes" : "no"}`,
    `  Name: ${ctx.repositoryName || "none"}`,
    `  Branch: ${ctx.activeBranch || "none"}`,
    "",
    "Workspace:",
    `  Status: ${ctx.workspaceStatus || "unknown"}`,
    `  Ready: ${ctx.workspaceReady ? "yes" : "no"}`,
    "",
    "Terminal:",
    `  Connected: ${ctx.terminalConnected ? "yes" : "no"}`,
    `  Status: ${ctx.terminalStatus || "unknown"}`,
    `  Session ID: ${ctx.terminalSessionId || "none"}`,
    "",
    "Deployment:",
    `  Status: ${ctx.deploymentStatus || "no deployment information"}`,
    `  URL: ${ctx.deploymentUrl || "none"}`,
    "",
    "Approval:",
    `  Write surface available: ${ctx.writeAccess ? "yes" : "no"}`,
    `  Approval required: yes (policy — writes always require explicit user approval)`,
    "",
    "Model:",
    `  Selected: ${ctx.selectedModelLabel || "auto"}`,
    `  Model ID: ${ctx.selectedModelId || "auto"}`,
    "",
    "Agent:",
    `  Mode: ${ctx.activeAgentMode}`,
    `  Slug: ${ctx.activeAgentSlug}`,
    "",
    ...(ctx.brainBridge
      ? [
          "",
          "Brain Gateway (local Ollama bridge):",
          `  Status: ${ctx.brainBridge.status}`,
          `  Model: ${ctx.brainBridge.model}`,
          `  Concurrency: ${ctx.brainBridge.concurrency}`,
          `  Enabled lanes: ${ctx.brainBridge.lanes.filter((lane) => lane.enabled).map((lane) => lane.lane).join(", ") || "none"}`,
          `  Gated lanes: ${ctx.brainBridge.lanes.filter((lane) => !lane.enabled).map((lane) => lane.lane).join(", ") || "none"}`,
          `  Detail: ${ctx.brainBridge.detail}`,
          "  Authority: inference only — no execution, deploy or spend authority.",
        ]
      : []),
    "Mobile Application:",
    "  Path: packages/litt-companion",
    "  Framework: Expo React Native (SDK 57, RN 0.86)",
    "  Router: Expo Router",
    "  Primary platform: Android",
    "  Backend: https://litlabs.net",
    "  Validation command: pnpm mobile:check",
    "  Config: packages/litt-companion/litt-mobile.config.json",
    "  Instructions: packages/litt-companion/LITT_MOBILE.md",
  ];

  if (ctx.recentHealthResults.length > 0) {
    lines.push("");
    lines.push("Recent Health Checks:");
    for (const check of ctx.recentHealthResults) {
      lines.push(`  ${check.check}: ${check.status} — ${check.message}`);
    }
  }

  lines.push("");
  lines.push("CRITICAL RULES:");
  lines.push("- When asked 'where do things stand' or 'project status', report the EXACT values above.");
  lines.push("- Do NOT give vague or generic answers when specific data is available here.");
  lines.push("- If terminal is disconnected, say 'terminal is disconnected' — do not say 'terminal may not be available'.");
  lines.push("- If repository is connected, state the exact repository name and branch.");
  lines.push("- If write access requires approval, say 'write operations require approval'.");
  if (ctx.brainBridge) {
    lines.push(
      "- Report the Brain Gateway exactly as listed above; never claim it is available when unconfigured, offline or degraded.",
    );
  }

  return lines.join("\n");
}

// ─── Project Status Answer Generator ──────────────────────────────

/**
 * Generate a deterministic project status answer from the runtime context.
 * This is used when intent is "project_status" — the answer comes directly
 * from the context, NOT from the LLM. This guarantees accuracy.
 */
export function generateProjectStatusAnswer(ctx: RuntimeContextSnapshot): string {
  const parts: string[] = [];

  // Repository
  if (ctx.repositoryConnected && ctx.repositoryName) {
    parts.push(`Your repository ${ctx.repositoryName} is connected on branch ${ctx.activeBranch || "main"}.`);
  } else {
    parts.push("No GitHub repository is connected. The project uses LiTT-managed source with its own Git history — GitHub is optional.");
  }

  // Workspace
  if (ctx.workspaceReady) {
    parts.push("The workspace is available and chat is working.");
  } else {
    parts.push(`The workspace is ${ctx.workspaceStatus || "not ready"}.`);
  }

  // Terminal — separate from workspace and approval
  if (ctx.terminalConnected) {
    parts.push("The terminal is connected and ready for commands.");
  } else {
    parts.push("The terminal is currently disconnected. Commands, builds, and terminal-based changes are unavailable.");
  }

  // Approval — reported as a policy, NOT derived from terminal or workspace failure
  parts.push("Write operations require your approval.");

  // Deployment
  if (ctx.deploymentStatus) {
    parts.push(`Deployment status: ${ctx.deploymentStatus}.`);
  } else {
    parts.push("No deployment status is currently shown.");
  }

  // Model
  if (ctx.selectedModelLabel) {
    parts.push(`Active model: ${ctx.selectedModelLabel}.`);
  }

  return parts.join(" ");
}

// ─── Unavailable Tool Error Messages ──────────────────────────────

/**
 * Generate a precise error message for an unavailable tool.
 * Never gives generic "I don't have access" — always names the exact dependency.
 */
export function explainUnavailableTool(toolId: string, ctx: RuntimeContextSnapshot): string {
  switch (toolId) {
    case "terminal.execute":
    case "terminal.status":
      if (!ctx.terminalConnected) {
        return "The terminal is disconnected. Please connect the terminal to execute commands.";
      }
      return "Terminal execution is available. Read-only commands run automatically; mutation commands require approval.";

    case "workspace.write":
      if (!ctx.workspaceReady) {
        return `The workspace is ${ctx.workspaceStatus}. Wait for workspace provisioning to complete.`;
      }
      if (!ctx.terminalConnected) {
        return "The terminal is disconnected. Connect the terminal to write to the workspace.";
      }
      return `Tool '${toolId}' is not available.`;

    case "repository.info":
      if (!ctx.repositoryConnected) {
        return "No GitHub repository is connected. This does not block editing, running or previewing the project — its source is LiTT-managed with its own Git history. Connect GitHub only to publish.";
      }
      return "Repository is connected but encountered an error.";

    case "files.write":
    case "files.read":
    case "files.list":
      if (!ctx.projectId) {
        return "No active project is selected. Select a project first.";
      }
      return "File operations are available for this project.";

    case "deployment.status":
      return "No deployment information is available. Deploy from the Deployments page.";

    case "weather.current":
      return "Weather tool is not configured. It requires a location — provide a city name.";

    case "web.search":
      return "Web search is not configured.";

    case "github.permission":
      return "GitHub permission is missing. Reconnect your GitHub account with the required scopes.";

    default:
      return `Tool '${toolId}' is not available.`;
  }
}
