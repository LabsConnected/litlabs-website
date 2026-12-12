/**
 * MACHINE LANE — deterministic local command execution without a model.
 *
 * WHY THIS EXISTS
 * ---------------
 * The cockpit's default execution target is REMOTE: the MODEL inference
 * is proxied through terminal-server, and tool calls returned by the
 * model execute locally. When terminal-server is unreachable, the model
 * never responds — `awaitRemoteReady()` throws after 15s and the whole
 * mission dies, even for requests that only need LOCAL read-only
 * commands like `where.exe adb` or `adb devices -l`.
 *
 * This lane sits alongside LOCAL/READ/MISSION/CHAT and handles EXPLICIT
 * local command execution requests deterministically:
 *
 *   - a `/local <command...>` slash command (single or multi-line), OR
 *   - natural language that combines a local-execution intent
 *     ("execute locally", "do not use REMOTE", "run locally") with an
 *     explicit command list (a "Run:" block or bare command lines).
 *
 * It does NOT:
 *   - contact the remote model server (no `awaitRemoteReady`, no
 *     `resolveModelProvider`, no synthesis call)
 *   - create a Mission or invoke the planner / VerificationGate
 *   - fabricate results — every command runs through the canonical
 *     ExecutionGateway → `project.run` → `runCommand`, which classifies
 *     risk, enforces PLAN/ACT mode, filters env, and redacts secrets
 *   - claim remote hardware is visible locally (USB/ADB requests resolve
 *     to LOCAL; a request for remote-only resources does not match this
 *     lane and falls through to the normal path, which fails correctly
 *     when remote is down)
 *
 * Truthfulness:
 *   - every result carries its execution locus (LOCAL)
 *   - missing tools report as missing (exit code / "not found"), never
 *     as "available" by inference
 *   - the canonical `classifyCommand` decides risk class — this lane
 *     does not invent a competing risk model
 *
 * Reuses (does NOT duplicate):
 *   - `classifyCommand` / `normalizeCommand` from @litt/agent-core
 *   - `redactSecrets` (applied inside runCommand, defense-in-depth)
 *   - the ExecutionGateway + ToolRegistry `project.run` tool
 */

import { classifyCommand, normalizeCommand, type ToolResult } from "@litt/agent-core";

// ─── Types ─────────────────────────────────────────────────────────

/** Where the command executes. The machine lane is always LOCAL. */
export type ExecutionLocus = "local" | "remote" | "companion" | "unknown";

/** A single parsed local command to execute. */
export interface MachineCommand {
  /** Executable name (e.g. "where.exe", "adb", "git"). */
  command: string;
  /** Structured arguments — never a concatenated shell string. */
  args: string[];
  /** The raw line as the user wrote it (for display). */
  raw: string;
}

/** A matched machine-lane request. */
export interface MachineMatch {
  /** The parsed commands to execute locally. */
  commands: MachineCommand[];
  /** Human-readable summary of what was matched. */
  summary: string;
  /** The execution locus for every command in this match (always "local"). */
  locus: ExecutionLocus;
  /**
   * The request declared read-only intent ("read only", "do not modify
   * anything", or a system diagnostic). The lane then enforces the strict
   * read-only allowlist — any command with a write side effect is refused
   * before the gateway sees it.
   */
  readOnly?: boolean;
}

/** Result of a single machine command execution. */
export interface MachineCommandResult {
  command: MachineCommand;
  result: ToolResult;
  ms: number;
  locus: ExecutionLocus;
  /** Human label of the machine that ran it ("Windows PC", "Android
   *  phone"). "LOCAL" alone is ambiguous once a phone can also drive the
   *  PC: the same word described two different filesystems. */
  device?: string;
}

// ─── Intent detection ──────────────────────────────────────────────

/**
 * Phrases that signal the user wants LOCAL execution and is explicitly
 * opting out of REMOTE. Matched case-insensitively as substrings.
 */
const LOCAL_INTENT_PHRASES = [
  "execute locally",
  "run locally",
  // Plural/demonstrative forms are how people actually paste a command
  // list: "Run these locally:" followed by one command per line. Without
  // these the request missed this lane entirely and fell to the mission
  // planner, which is not a local-command executor.
  "run these locally",
  "run this locally",
  "execute these locally",
  "execute this locally",
  "do not use remote",
  "don't use remote",
  "no remote",
  "local only",
  "locally only",
  "use real tools",
  "use real tools only",
];

/**
 * Trailing policy text that is stripped before command extraction so it
 * is not mistaken for a command (e.g. "Do not modify anything.").
 */
const TRAILING_POLICY_PATTERNS = [
  /\bdo not modify( anything)?\b/i,
  /\bdon'?t modify( anything)?\b/i,
  /\bdon'?t change( anything)?\b/i,
  /\bno changes\b/i,
  /\bread only\b/i,
  /\bread-only\b/i,
  /\bshow execution locus\b/i,
  /\bshow (the )?execution locus\b/i,
];

function hasLocalIntent(input: string): boolean {
  const lower = input.toLowerCase();
  return LOCAL_INTENT_PHRASES.some((p) => lower.includes(p));
}

/**
 * True when the request itself declares a read-only posture. Such a
 * request opts into the STRICT read-only allowlist: only commands with no
 * side effects may run, even though the gateway would otherwise permit a
 * mutating command in ACT mode.
 */
export function declaresReadOnly(input: string): boolean {
  return TRAILING_POLICY_PATTERNS.some((p) => p.test(input));
}

// ─── Natural-language system diagnostics ───────────────────────────

/**
 * Hardware/machine nouns. A request naming one of these is about the
 * COMPUTER, not the repository — the fallback planner already classifies
 * such goals as "system" and refuses to plan repository steps for them.
 * The machine lane answers them with real local inspection commands.
 */
const SYSTEM_NOUN_RE =
  /\b(?:pc|computer|laptop|desktop|workstation|machine|system|windows|macos|linux|ubuntu|cpu|processor|memory|ram|hard drive|hdd|ssd|disk|drive space|startup|startup programs|processes|process list|performance|resource monitor|task manager)\b/i;

/**
 * Diagnostic/performance intent. Only these phrasings name inspection —
 * "use my machine to run the tests" names a machine but is not a system
 * diagnostic.
 */
const SYSTEM_DIAGNOSTIC_INTENT_RE =
  /\b(?:diagnos\w*|check\w*|inspect\w*|analy[sz]\w*|assess\w*|benchmark\w*|why\s+(?:is|are|does)|what'?s\s+(?:slowing|making|eating)|slow(?:ing|ness|ed)?\s+down|slow|performance|health|bottleneck|high\s+(?:cpu|memory|disk)|memory\s+usage|disk\s+usage|overheat\w*|freezing|lag(?:ging)?|taking\s+forever)\b/i;

/**
 * Definitional questions about a machine concept ("what is a CPU",
 * "explain what RAM is", "how does a hard drive work") are CHAT, not
 * local execution. They qualify as diagnostics only when they also carry
 * a self-reference ("what is slow on my PC").
 */
const SYSTEM_SELF_REFERENCE_RE =
  /\b(?:my|this|our|the)\s+(?:pc|computer|laptop|desktop|workstation|machine|system|windows|macos|linux|cpu|processor|memory|ram|disk|drive)\b/i;
const DEFINITIONAL_RE =
  /^\s*(?:explain|define|what\s+(?:is|are)|how\s+(?:does|do)|why\s+(?:is|are|does|do))\b/i;

/** Leading mutation verbs — "fix my slow PC" needs the mission path. */
const SYSTEM_MUTATION_LEAD_RE =
  /^\s*(?:fix|repair|clean|cleanup|delete|remove|uninstall|install|update|upgrade|replace|reset|optimize|boost|free)\b/i;

/**
 * Independent research/synthesis intent — "research X", "open three
 * sources", "compare findings", "recommend five improvements", "provide
 * citations". A request that names a diagnostic noun/intent ONLY as one
 * clause inside a larger ask like this is not a pure machine-lane
 * diagnostic: the rest of the ask needs model reasoning and web research,
 * neither of which the machine lane can provide (it never contacts the
 * model). Such requests must fall through to the normal mission path.
 */
// Exported: cross-device-lane.ts's matchDevicePlan() has the identical
// "one clause swallows a compound request" failure mode (reported live
// 2026-12-11 against the interactive cockpit, a SEPARATE lane/classifier
// from this file's matchMachineLane) and reuses this same exclusion
// rather than maintaining a second, independently-drifting copy.
export const RESEARCH_SYNTHESIS_RE =
  /\b(?:research|sources?|citations?|recommend\w*|compare\s+findings|credible\s+sources?|browse\s+(?:the\s+)?web|browse\s+for|web\s+research|active\s+model|execution\s+provider|look\s+into|find\s+documentation|search\s+(?:online|the\s+web))\b/i;

/**
 * True when the natural-language request asks for a LOCAL system
 * diagnostic ("why is my PC slow", "check my computer performance",
 * "diagnose this machine"). These are answerable with real read-only
 * local commands, so they route through the machine lane instead of a
 * model that has no access to the machine and can only guess.
 */
export function isSystemDiagnosticRequest(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed) return false;
  if (SYSTEM_MUTATION_LEAD_RE.test(trimmed)) return false;
  if (RESEARCH_SYNTHESIS_RE.test(trimmed)) return false;
  if (!SYSTEM_NOUN_RE.test(trimmed)) return false;
  if (!SYSTEM_DIAGNOSTIC_INTENT_RE.test(trimmed)) return false;
  if (DEFINITIONAL_RE.test(trimmed) && !SYSTEM_SELF_REFERENCE_RE.test(trimmed)) {
    return false;
  }
  return true;
}

/**
 * Read-only diagnostic commands for the current platform. Every command
 * here only READS machine state — no service changes, no cleanup, no
 * registry writes. Platform is injectable for tests.
 */
export function systemDiagnosticCommands(
  platform: NodeJS.Platform = process.platform,
): MachineCommand[] {
  if (platform === "win32") {
    return [
      { command: "systeminfo", args: [], raw: "systeminfo" },
      { command: "tasklist", args: [], raw: "tasklist" },
    ];
  }
  return [
    { command: "uname", args: ["-a"], raw: "uname -a" },
    { command: "ps", args: ["aux"], raw: "ps aux" },
    { command: "df", args: ["-h"], raw: "df -h" },
  ];
}

// ─── Command parsing ───────────────────────────────────────────────

/**
 * Parse a single command line into { command, args }.
 *
 * Splits on whitespace but respects double-quoted segments so paths
 * containing spaces survive as a single argument. Single quotes are
 * passed through literally (Windows cmd semantics — PowerShell uses
 * single quotes differently and we do not reinterpret them here).
 *
 * Empty lines and comment lines (starting with # or //) are skipped.
 */
export function parseCommandLine(line: string): MachineCommand | null {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("//")) {
    return null;
  }

  const tokens: string[] = [];
  let i = 0;
  while (i < trimmed.length) {
    // skip whitespace
    while (i < trimmed.length && /\s/.test(trimmed[i])) i++;
    if (i >= trimmed.length) break;

    if (trimmed[i] === '"') {
      // double-quoted segment — consume until closing quote
      i++;
      let seg = "";
      while (i < trimmed.length && trimmed[i] !== '"') {
        seg += trimmed[i];
        i++;
      }
      i++; // skip closing quote
      tokens.push(seg);
    } else {
      // bare token — consume until whitespace
      let seg = "";
      while (i < trimmed.length && !/\s/.test(trimmed[i])) {
        seg += trimmed[i];
        i++;
      }
      tokens.push(seg);
    }
  }

  if (tokens.length === 0) return null;
  const [command, ...args] = tokens;
  return { command, args, raw: trimmed };
}

/**
 * Extract command lines from a natural-language request.
 *
 * Recognizes:
 *   - a "Run:" / "run:" / "Run these:" header followed by command lines
 *     (until a blank line or a trailing policy line)
 *   - bare command lines that look like executable invocations when the
 *     request has explicit local intent
 *
 * Returns the parsed commands, or null if no command lines were found.
 */
export function extractCommands(input: string): MachineCommand[] | null {
  // Strip trailing policy lines so "Do not modify anything." is not
  // mistaken for a command. Applied per-line.
  const lines = input.split(/\r?\n/);

  // Find a "Run:" header — commands follow it.
  let startIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*run\s*:?\s*$/i.test(lines[i]) || /^\s*run these\s*:?\s*$/i.test(lines[i])) {
      startIdx = i + 1;
      break;
    }
  }

  let candidateLines: string[];

  if (startIdx >= 0) {
    // Collect lines after the header until a blank line or a trailing
    // policy line. Policy lines that appear AFTER the command block are
    // stripped; command lines are not.
    candidateLines = [];
    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === "") break;
      if (TRAILING_POLICY_PATTERNS.some((p) => p.test(line))) break;
      candidateLines.push(line);
    }
  } else {
    // No "Run:" header — collect lines that look like commands. A line
    // "looks like a command" if its first token contains no sentence
    // punctuation and the line is not prose (heuristic: <= 6 tokens and
    // the first token looks like an executable name — no vowels-only
    // words, no sentence-ending punctuation).
    candidateLines = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      // Skip prose lines (contain sentence punctuation or are long)
      if (/[.!?]$/.test(trimmed) && trimmed.split(/\s+/).length > 2) continue;
      if (trimmed.split(/\s+/).length > 8) continue;
      // Skip lines that are clearly instructions, not commands
      if (/^(do not|don't|please|show|use|run|check|tell|list|verify|no |read)/i.test(trimmed) && !looksLikeCommand(trimmed)) {
        continue;
      }
      if (looksLikeCommand(trimmed)) {
        candidateLines.push(line);
      }
    }
  }

  const commands: MachineCommand[] = [];
  for (const line of candidateLines) {
    const parsed = parseCommandLine(line);
    if (parsed) commands.push(parsed);
  }

  return commands.length > 0 ? commands : null;
}

/**
 * Heuristic: does a line look like an executable invocation rather than
 * prose? True when the first token contains a path separator, a Windows
 * drive letter, an executable extension, OR is a known command-shaped
 * token (lowercase with optional dots/dashes, no spaces).
 */
function looksLikeCommand(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed === "") return false;
  const firstToken = trimmed.split(/\s+/)[0] ?? "";
  if (firstToken === "") return false;

  // Path separator or drive letter → almost certainly a command/path
  if (/[\\/]/.test(firstToken) || /^[a-zA-Z]:/.test(firstToken)) return true;
  // Executable extension
  if (/\.(exe|cmd|bat|ps1|com|sh|py)$/i.test(firstToken)) return true;
  // Known command verbs that are also executable names
  const known = new Set([
    "git", "node", "npm", "npx", "pnpm", "pnpx", "yarn", "python", "python3",
    "pip", "powershell", "pwsh", "cmd", "adb", "fastboot", "docker", "railway",
    "gh", "cloudflared", "ffmpeg", "winget", "choco", "scoop", "curl", "ssh",
    "rg", "where", "which", "type", "cat", "ls", "dir", "echo", "head", "tail",
    "wc", "find", "grep", "whoami", "hostname", "uname", "pwd", "env", "printenv",
    "tsc", "eslint", "prettier", "vitest", "jest", "tsx",
    // Windows service / network inspection. `sc query <svc>` is a plain
    // diagnostic; without it here the line was not even recognized as a
    // command, so a pasted "sc query sshd" silently disappeared from the
    // request instead of being run or explicitly refused.
    "sc", "tailscale", "systeminfo", "tasklist", "ipconfig", "netstat", "net",
  ]);
  if (known.has(firstToken.toLowerCase())) return true;
  // get-/stop-/start- PowerShell cmdlet shape
  if (/^(get|set|new|remove|stop|start|restart|invoke|test|select|measure|update|out|where|sort|compare|convert|write|read|add|clear|disable|enable|export|import|wait|watch|resume|suspend)-/i.test(firstToken)) {
    return true;
  }
  return false;
}

// ─── Matching ──────────────────────────────────────────────────────

/**
 * Try to match `input` as an explicit local command execution request.
 *
 * Returns a MachineMatch when:
 *   - the input is a `/local` slash command with at least one command, OR
 *   - the input has explicit local-execution intent AND contains at
 *     least one parseable command line.
 *
 * Returns null otherwise (the controller falls through to the normal
 * READ/MISSION/CHAT path, which may contact the remote model server).
 */
/**
 * Collapse byte-identical commands into their first occurrence.
 *
 * A request that lists the same command twice would otherwise EXECUTE it
 * twice through the gateway — two real process runs, two approval prompts
 * for a mutating call, and duplicate output in the transcript. The lane
 * has no new evidence to gain from a repeat, so the repeat is dropped
 * before dispatch (the same rule the agent loop applies to repeated tool
 * calls). Comparison is on the normalized executable + structured argv,
 * never the raw line, so `git status` and `git   status` are one command.
 */
export function dedupeCommands(commands: MachineCommand[]): {
  commands: MachineCommand[];
  dropped: number;
} {
  const seen = new Set<string>();
  const kept: MachineCommand[] = [];
  for (const command of commands) {
    const key = `${normalizeCommand(command.command)}::${JSON.stringify(command.args)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(command);
  }
  return { commands: kept, dropped: commands.length - kept.length };
}

/** Build the standard machine-lane summary for a deduplicated command list. */
function summarizeCommands(commandList: MachineCommand[], dropped: number): string {
  const base = commandList.length === 1
    ? `LOCAL · ${commandList[0].raw}`
    : `LOCAL · ${commandList.length} commands`;
  return dropped > 0 ? `${base} · ${dropped} duplicate(s) skipped` : base;
}

export function matchMachineLane(input: string): MachineMatch | null {
  // ─── /local slash command ───────────────────────────────────────
  if (input.startsWith("/local ") || input === "/local") {
    const body = input.slice("/local".length).trim();
    if (body === "") return null;
    // /local supports multi-line: each line is a separate command.
    const parsed: MachineCommand[] = [];
    for (const line of body.split(/\r?\n/)) {
      const command = parseCommandLine(line);
      if (command) parsed.push(command);
    }
    if (parsed.length === 0) return null;
    const { commands, dropped } = dedupeCommands(parsed);
    return {
      commands,
      summary: summarizeCommands(commands, dropped),
      locus: "local",
    };
  }

  // ─── Natural-language system diagnostic ─────────────────────────
  // "Why is my PC slow" / "check my computer performance" / "diagnose
  // this machine" are answerable with real local inspection — a model has
  // no access to the machine and can only invent numbers. Route them
  // through this lane with read-only commands.
  if (isSystemDiagnosticRequest(input)) {
    const commands = systemDiagnosticCommands();
    return {
      commands,
      summary: `LOCAL · system diagnostic (${commands.length} read-only commands)`,
      locus: "local",
      readOnly: true,
    };
  }

  // ─── Natural language with explicit local intent ────────────────
  if (!hasLocalIntent(input)) return null;
  const extracted = extractCommands(input);
  if (!extracted || extracted.length === 0) return null;
  const { commands, dropped } = dedupeCommands(extracted);

  return {
    commands,
    summary: summarizeCommands(commands, dropped),
    locus: "local",
    readOnly: declaresReadOnly(input) || undefined,
  };
}

// ─── Risk pre-check ────────────────────────────────────────────────

/**
 * Pre-classify a command using the canonical risk model.
 *
 * The gateway's `project.run` → `runCommand` performs the authoritative
 * classification and mode/approval enforcement. This pre-check lets the
 * machine lane reject DESTRUCTIVE commands up front (the user asked for
 * read-only local inspection) and report the locus + risk class in the
 * activity feed BEFORE execution.
 *
 * Returns the RiskAssessment from `classifyCommand`.
 */
export function classifyMachineCommand(command: MachineCommand) {
  return classifyCommand(command.command, command.args);
}

/**
 * Commands that are always destructive and must NOT run through the
 * machine lane without explicit, specific user intent — even in ACT
 * mode. The machine lane is for read-only local inspection; destructive
 * operations belong on the mission path with full approval UX.
 */
const DESTRUCTIVE_NORMALIZED = new Set([
  "rm", "rmdir", "del", "format", "shutdown", "reboot", "mkfs", "dd",
  "kill", "killall", "taskkill",
]);

/**
 * fastboot subcommands that are device-destructive. Everything else
 * (devices, getvar, oem get-security-state, etc.) is read-only discovery.
 */
const FASTBOOT_DESTRUCTIVE_SUBS = new Set([
  "flash", "erase", "format", "wipe", "reboot-bootloader",
]);

// ─── Strict read-only enforcement ──────────────────────────────────

/**
 * Executables that only READ local state. Commands not on this list are
 * refused when the request itself declared read-only intent — the lane
 * then guarantees "nothing was changed" instead of trusting the gateway's
 * ACT-mode approval policy for a request that explicitly asked for none.
 */
const READ_ONLY_BINARIES = new Set([
  "where", "where.exe", "which", "type", "cat", "ls", "dir", "head", "tail",
  "wc", "grep", "rg", "find", "findstr", "pwd", "whoami", "hostname",
  "uname", "df", "du", "ps", "tasklist", "systeminfo", "lsof", "netstat",
  "ipconfig", "ifconfig", "echo", "printenv", "env", "test", "stat",
  "npm", "pnpm", "yarn", "node", "python", "python3", "pip", "git", "adb",
  "fastboot", "docker", "sc", "tailscale",
]);

/**
 * `sc <sub>` subcommands that only READ service state. `sc query` is the
 * Windows way to ask "is this service installed / running" — a pure
 * diagnostic. Everything else (start, stop, create, delete, config) is a
 * system modification and stays off the read-only list.
 */
const SC_READ_SUBCOMMANDS = new Set([
  "query", "queryex", "qc", "qdescription", "getdisplayname", "getkeyname",
]);

/**
 * `tailscale <sub>` subcommands that only READ node/network state.
 * `up`, `down`, `set`, `logout`, `serve`, `file` all change the node and
 * are never read-only.
 */
const TAILSCALE_READ_SUBCOMMANDS = new Set(["status", "ip", "version", "netcheck"]);

/**
 * PowerShell cmdlet verbs that only READ state. Everything else — Set-,
 * New-, Remove-, Start-, Stop-, Restart-, Invoke-, Register-, … — changes
 * the machine and is never read-only.
 */
const PS_READ_ONLY_VERBS = new Set([
  "get", "test", "select", "measure", "where", "resolve", "split", "join",
  "compare", "convertto", "convertfrom", "format", "sort", "group", "find",
  "show", "out",
]);

/**
 * Characters that turn a single cmdlet into a script. A semicolon, pipe,
 * call operator, subexpression or brace can chain an arbitrary mutation
 * onto an apparently harmless `Get-`, so any of them disqualifies the
 * invocation from the read-only allowlist.
 */
const PS_SCRIPT_UNSAFE_RE = /[;|&<>`{}]|\$\(/;

/**
 * True when a PowerShell invocation runs exactly ONE read-only cmdlet.
 *
 * The machine lane cannot prove an arbitrary script safe, but it CAN
 * prove `powershell -NoProfile -Command "Get-Service sshd"` safe: one
 * cmdlet, a read verb, no chaining. This keeps the idiomatic Windows
 * diagnostics usable without opening a hole where
 * `Get-Service x; Remove-Item y` passes as read-only.
 */
export function isReadOnlyPowerShellInvocation(args: string[]): boolean {
  const flagIdx = args.findIndex((a) => /^-(?:command|c)$/i.test(a));
  if (flagIdx < 0) return false;
  const rest = args.slice(flagIdx + 1);
  if (rest.length === 0) return false;
  const script = rest.join(" ").trim().replace(/^["']|["']$/g, "").trim();
  if (!script || PS_SCRIPT_UNSAFE_RE.test(script)) return false;
  // The FIRST token must be a bare `Verb-Noun` cmdlet; its parameters are
  // arguments, not new statements (chaining characters were already
  // rejected above). A path- or module-qualified cmdlet is out of scope.
  const firstToken = script.split(/\s+/)[0] ?? "";
  const match = /^([A-Za-z]+)-[A-Za-z][\w-]*$/.exec(firstToken);
  if (!match) return false;
  return PS_READ_ONLY_VERBS.has(match[1].toLowerCase());
}

/** `git <sub>` subcommands that never modify the repository. */
const GIT_READ_SUBCOMMANDS = new Set([
  "status", "log", "diff", "show", "rev-parse", "branch", "remote", "tag",
  "describe", "ls-files", "ls-tree", "cat-file", "blame", "shortlog",
  "grep", "config", "--version", "-v", "--exec-path", "--show-toplevel",
  "--git-dir", "--is-inside-work-tree",
]);

/** `adb <sub>` subcommands that never modify the device or host. */
const ADB_READ_SUBCOMMANDS = new Set([
  "devices", "get-state", "get-serialno", "get-devpath", "getprop", "version",
  "wait-for-device", "help",
]);

/** `fastboot <sub>` subcommands that never modify the device. */
const FASTBOOT_READ_SUBCOMMANDS = new Set(["devices", "getvar", "help"]);

/** Package-manager subcommands that only list/verify installed state. */
const PKG_MANAGER_READ_SUBCOMMANDS = new Set([
  "--version", "-v", "ls", "list", "why", "outdated", "view", "info", "config", "root", "bin",
]);

const PKG_MANAGERS = new Set(["npm", "pnpm", "yarn"]);

/**
 * True when the command can only READ local state: no writes, no service
 * changes, no installs, no process termination. Unknown executables are
 * NOT read-only (fail closed) — a read-only request must never run an
 * arbitrary program whose side effects the lane cannot bound.
 *
 * Subcommands are checked where the binary itself is multi-purpose:
 *   - `git status` read / `git checkout` not
 *   - `git branch` read / `git branch -D` not
 *   - `adb devices` read / `adb install` not
 *   - `npm ls` read / `npm install` not
 */
/** Global git options that consume the NEXT token as their value. */
const GIT_OPTS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);

/**
 * Split `git` arguments into (subcommand, rest), skipping GLOBAL options.
 *
 * `git -C <path> status` is a read-only command whose first token is `-C`.
 * Reading args[0] as the subcommand classified it as unknown and refused
 * EVERY device workspace inspection — the cross-device lane could only
 * describe a repository it was never allowed to read. Global options are
 * consumed exactly as git consumes them (with their value), so `-C` can
 * never smuggle a different subcommand into the check.
 */
function gitSubcommand(args: string[]): { sub: string; rest: string[] } | null {
  let i = 0;
  while (i < args.length) {
    const token = args[i]!;
    const lower = token.toLowerCase();
    if (GIT_OPTS_WITH_VALUE.has(lower)) { i += 2; continue; }
    if (lower.startsWith("--git-dir=") || lower.startsWith("--work-tree=") || lower.startsWith("--namespace=") || lower.startsWith("--exec-path=")) { i += 1; continue; }
    if (lower === "--no-pager" || lower === "--paginate" || lower === "-p" || lower === "--literal-pathspecs") { i += 1; continue; }
    if (token.startsWith("-")) {
      // A whole-invocation flag (`git --version`) is itself the command.
      return GIT_READ_SUBCOMMANDS.has(lower) ? { sub: lower, rest: args.slice(i + 1) } : null;
    }
    return { sub: token.toLowerCase(), rest: args.slice(i + 1) };
  }
  return null;
}

export function isReadOnlyCommand(command: MachineCommand): boolean {
  const cmd = normalizeCommand(command.command);
  const args = command.args.map((a) => a.toLowerCase());
  const sub = args[0] ?? "";

  if (cmd === "git") {
    const parsed = gitSubcommand(command.args);
    if (!parsed) return false; // bare `git` prints usage; treat as non-read
    const gitSub = parsed.sub;
    const rest = parsed.rest.map((a) => a.toLowerCase());
    if (!GIT_READ_SUBCOMMANDS.has(gitSub)) return false;
    // `branch`/`remote`/`tag`/`config` can mutate with flags or a write arg.
    if (gitSub === "branch") return !rest.some((a) => /^-[dDcCmM]$|^--(?:delete|move|copy|set-upstream)/.test(a));
    if (gitSub === "remote") return !rest.some((a) => ["add", "remove", "rm", "set-url", "rename", "prune"].includes(a));
    if (gitSub === "tag") return rest.length === 0 || rest.some((a) => a === "-l" || a === "--list");
    if (gitSub === "config") return rest.some((a) => ["--get", "--get-all", "--list", "-l", "--get-regexp"].includes(a));
    return true;
  }

  if (cmd === "adb") return ADB_READ_SUBCOMMANDS.has(sub);
  if (cmd === "fastboot") return FASTBOOT_READ_SUBCOMMANDS.has(sub);
  if (cmd === "sc") return SC_READ_SUBCOMMANDS.has(sub);
  if (cmd === "tailscale") return TAILSCALE_READ_SUBCOMMANDS.has(sub);
  if (cmd === "powershell" || cmd === "powershell.exe" || cmd === "pwsh" || cmd === "pwsh.exe") {
    return isReadOnlyPowerShellInvocation(args);
  }

  if (PKG_MANAGERS.has(cmd)) {
    // `node --version` / `python --version` are version probes.
    return PKG_MANAGER_READ_SUBCOMMANDS.has(sub);
  }
  if (cmd === "node" || cmd === "python" || cmd === "python3" || cmd === "pip") {
    return sub === "--version" || sub === "-v" || sub === "-V";
  }
  if (cmd === "docker") return sub === "ps" || sub === "images" || sub === "info" || sub === "version";

  return READ_ONLY_BINARIES.has(cmd);
}

/**
 * Why this command must be refused up front, or null when allowed.
 *
 * The machine lane is a read-only local inspection path. Destructive
 * commands (rm, format, fastboot flash, etc.) are refused here — they
 * require the full mission + approval flow, not a deterministic lane.
 * When the request ALSO declared read-only intent, the much stricter
 * allowlist applies: anything that could modify state is refused, not
 * merely the known-destructive set.
 *
 * The gateway still enforces mode/approval for anything that passes.
 */
export function refusalReason(
  command: MachineCommand,
  opts?: { readOnly?: boolean },
): string | null {
  const cmd = normalizeCommand(command.command);
  if (DESTRUCTIVE_NORMALIZED.has(cmd)) {
    return `destructive command (${cmd}) not allowed in the local machine lane`;
  }
  if (cmd === "fastboot" && command.args.length > 0) {
    const sub = command.args[0].toLowerCase();
    if (FASTBOOT_DESTRUCTIVE_SUBS.has(sub)) {
      return `device-destructive fastboot ${sub} not allowed in the local machine lane`;
    }
  }
  if (opts?.readOnly && !isReadOnlyCommand(command)) {
    return `read-only request refused "${command.raw}" — it can modify system state (not a read-only command)`;
  }
  return null;
}

/**
 * Should this command be refused by the machine lane up front?
 *
 * Pass `readOnly: true` when the user's request declared read-only intent
 * ("read only", "do not modify anything") — the strict allowlist is then
 * enforced in addition to the always-refused destructive set.
 */
export function shouldRefuseUpFront(
  command: MachineCommand,
  opts?: { readOnly?: boolean },
): boolean {
  return refusalReason(command, opts) !== null;
}

/**
 * Rebuild a MachineCommand from `project.run` inputs.
 *
 * The gateway hands the approval callback the raw request inputs; the lane
 * needs the same { command, args } shape the refusal checks use so it can
 * judge the EXACT command being approved instead of the whole request.
 * Returns null when no executable was supplied — never a partial command.
 */
export function commandFromInputs(
  inputs: Record<string, unknown> | null | undefined,
): MachineCommand | null {
  const command = inputs?.command;
  if (typeof command !== "string" || command.trim() === "") return null;
  const rawArgs = inputs?.args;
  const args = Array.isArray(rawArgs) ? rawArgs.map((a) => String(a)) : [];
  return {
    command: command.trim(),
    args,
    raw: [command.trim(), ...args].join(" "),
  };
}

/**
 * True when the command is PROVABLY side-effect free: it passes the same
 * strict read-only allowlist the lane refuses on, and is not in the
 * always-destructive set.
 *
 * This is the only class of command the machine lane may execute without
 * a human approval round-trip. The check is deliberately identical to
 * the refusal path — one allowlist, no second opinion — so a command can
 * never be "read-only enough to auto-run" yet "too dangerous to allow".
 * Anything else (mutations, unknown executables, `npm install`, `sc`, a
 * `git checkout`) is NOT provably read-only and still requires a human.
 */
export function isProvablyReadOnly(command: MachineCommand): boolean {
  if (refusalReason(command, { readOnly: true }) !== null) return false;
  return isReadOnlyCommand(command);
}

// ─── Result formatting ─────────────────────────────────────────────

/** How many output rows one command result may take in the CONVERSATION.
 *  `systeminfo`/`tasklist` emit hundreds of lines; pasted whole into the
 *  assistant turn they bury the answer and push the composer's history
 *  out of reach. The activity feed keeps the full text for Ctrl+O. */
export const INLINE_OUTPUT_MAX_LINES = 18;

/**
 * Head+tail clip for command output shown inline. Head keeps the start of
 * the listing (headers, first rows), tail keeps the conclusion, and the
 * omitted count is stated rather than pretending the output was short.
 * Pure — the full text never leaves the caller.
 */
export function clipOutputForInline(text: string, maxLines = INLINE_OUTPUT_MAX_LINES): string {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  if (maxLines <= 0 || lines.length <= maxLines) return normalized;
  const head = Math.max(1, Math.ceil(maxLines * 0.6));
  const tail = Math.max(1, maxLines - head - 1);
  const omitted = lines.length - head - tail;
  return [
    ...lines.slice(0, head),
    `… ${omitted} more line${omitted === 1 ? "" : "s"} hidden · Ctrl+O in the activity feed shows all`,
    ...lines.slice(-tail),
  ].join("\n");
}

/**
 * Format a single command result for the transcript / activity feed.
 * Includes the execution locus so the user can see WHERE it ran.
 *
 * Inline results are clipped to INLINE_OUTPUT_MAX_LINES; pass
 * `{ inline: false }` to keep the complete output (activity fullText).
 */
export function formatMachineResult(
  res: MachineCommandResult,
  opts: { inline?: boolean } = {},
): string {
  const locus = res.device
    ? `${res.locus.toUpperCase()} · ${res.device}`
    : res.locus.toUpperCase();
  const cmd = res.command.raw;
  const clip = (text: string): string =>
    opts.inline === false ? text : clipOutputForInline(text);
  if (res.result.success) {
    const stdout = typeof res.result.data?.stdout === "string"
      ? (res.result.data.stdout as string).trim()
      : "";
    const tail = stdout ? `\n${clip(stdout)}` : "";
    return `${locus} · ${cmd} — exit 0 (${res.ms}ms)${tail}`;
  }
  // Failed / not found — report honestly, never infer availability
  const stderr = typeof res.result.data?.stderr === "string"
    ? (res.result.data.stderr as string).trim()
    : "";
  const tail = stderr ? `\n${clip(stderr)}` : "";
  return `${locus} · ${cmd} — ${res.result.message}${tail}`;
}

/**
 * Format the full machine-lane result (all commands) into a single
 * assistant message. No model synthesis — pure deterministic formatting
 * of the real tool outputs.
 */
export function formatMachineLaneOutput(results: MachineCommandResult[]): string {
  const lines: string[] = [];
  for (const res of results) {
    lines.push(formatMachineResult(res));
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}
