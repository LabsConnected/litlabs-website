#!/usr/bin/env node
/**
 * LiTT CLI — AI operating system for your terminal.
 *
 * Two user surfaces share one canonical RuntimeSession:
 *   1. Ink/PowerShell operator cockpit  — bare `litt` / `litt shell` / `litt cockpit` / `litt tui`
 *   2. Desktop/Tauri GUI application    — `litt desktop`
 *
 * Bare `litt` stays inside the current terminal and renders the Ink cockpit.
 * It never opens a GUI window. Both surfaces connect to the same shared
 * RuntimeSession / RuntimeStore / AgentLoop — one brain, one truth.
 *
 * Commands:
 *   litt            — Launch the Ink operator cockpit (default)
 *   litt shell      — Explicit alias for the Ink cockpit
 *   litt cockpit    — Alias for the Ink cockpit
 *   litt tui        — Alias for the Ink cockpit
 *   litt desktop    — Launch the Desktop/Tauri GUI application
 *   litt doctor     — Check system health (Node, Git, pnpm, network, auth)
 *   litt version    — Show CLI version
 *   litt status     — Show project + git status (via @litt/agent-core)
 *   litt diff       — Show git diff (via @litt/agent-core)
 *   litt check      — Run typecheck (via @litt/agent-core)
 *   litt test       — Run tests (via @litt/agent-core)
 *   litt build      — Run build (via @litt/agent-core)
 *   litt run        — Run arbitrary command through hardened CommandExecutor
 *   litt inspect    — Deep repo inspection (framework, scripts, deploy)
 *   litt ask        — Ask LiTT a question about your project
 *   litt explain    — Pipe errors/diffs and get actionable advice
 *   litt production doctor  — Verify all production gates
 *   litt production finish  — Orchestrate remaining production gates
 *   litt stripe doctor      — Stripe-specific diagnostics
 *   litt stripe repair      — Fix Stripe configuration issues
 *   litt stripe sandbox     — Real Stripe TEST-mode E2E (never live)
 *   litt deploy verify      — Watch deploy + verify production health
 *   litt studio acceptance  — Pre-flight + owner browser acceptance
 *
 *   (legacy hyphen aliases also work: litt production-doctor, etc.)
 *
 * Options:
 *   --remote       Dispatch through terminal-server's canonical CommandRouter
 *                  (shares the same RuntimeStore as Studio Web — same runId)
 *   --mode <mode>  Permission mode: plan, act, or auto (default: act)
 *   --tui          Redundant — bare `litt` already launches the cockpit (kept for compat)
 */

// Compile cache MUST be evaluated before any other import — see lib/compile-cache.ts.
import "./lib/compile-cache.js";
// Heavy modules (remote → socket.io, auth-session → keyring, runtime-session
// → agent-core, local-lane → network probe, every command module) are
// imported lazily at their single call site below — a bare `litt` launch
// must not pay for them.
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { createAskOutput, parseAskArgs } from "./lib/ask-output.js";
import { isFastDeterministicQuestion, tryFastAnswer } from "./lib/fast-deterministic.js";
import { resolveActiveProject } from "./lib/active-project.js";
import { detectProject, ok, fail, header, c, resolveProjectCwd } from "./lib/utils.js";
import { CLI_VERSION } from "./lib/version.js";
import { resolveDispatch } from "./lib/dispatch.js";
import type { RuntimeSession } from "./lib/runtime-session.js";
import { perfMark } from "./lib/perf.js";

// Lazy-loaded commands that pull in heavy dependencies (Ink/React).
// These are only imported when the user actually runs them, so
// `litt doctor` / `litt run` / etc. don't need Ink installed.
/**
 * Dispatch context — parsed CLI flags that every command surface must
 * honor. `mode` is the --mode <plan|act|auto> value from dispatch; it
 * is the explicit launch mode and takes precedence over every default.
 */
export interface CommandContext {
  mode: "plan" | "act" | "auto";
}
type CommandHandler = (args: string[], session?: RuntimeSession, context?: CommandContext) => Promise<number>;
const lazyCockpit = async (): Promise<CommandHandler> => {
  perfMark("main:cockpit-import-start");
  const mod = await import("./commands/cockpit.js");
  perfMark("main:cockpit-import-done");
  return mod.cockpitCommand;
};

const VERSION = CLI_VERSION;

/**
 * Load KEY=VALUE env files from ~/.config/litt/ (Termux/Android layout)
 * into process.env — only for variables not already set, so explicit
 * shell exports and per-invocation overrides always win.
 *
 * Why this exists: on Android the canonical launcher sources
 * ~/.config/litt/env + termux.env, but direct `node dist/index.js`
 * invocations (scripts, ssh, cron) bypass the shell init and hit
 * "Authentication required" even though credentials are configured.
 * Values are never printed or logged; the file stays on-device.
 */
function loadConfigEnvFiles(): void {
  try {
    const dir = join(homedir(), ".config", "litt");
    for (const name of ["env", "termux.env"]) {
      const file = join(dir, name);
      if (!existsSync(file)) continue;
      for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
        const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
        if (!m) continue;
        const key = m[1]!;
        if (process.env[key] !== undefined) continue;
        let value = m[2]!.trim();
        if (
          value.length >= 2 &&
          ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'")))
        ) {
          value = value.slice(1, -1);
        }
        process.env[key] = value;
      }
    }
    applyOllamaRoutingFile(dir);
  } catch {
    // Env loading must never break startup.
  }
}

/**
 * Replicate ~/.config/litt/ollama-routing.sh for non-shell launches.
 *
 * The shell script is the interactive path's source of truth: it exports
 * LITT_PC_OLLAMA / LITT_PHONE_OLLAMA endpoints, reads the `ollama-mode`
 * file ("pc" | "standalone"), and sets LITT_OLLAMA_URL + OLLAMA_HOST +
 * OLLAMA_ROUTE_ORDER accordingly. Direct `node dist/index.js` runs never
 * execute it, so the local-model probe falls back to localhost and every
 * model-requiring command fails on the phone. This applies the same
 * contract — only for variables not already set.
 */
function applyOllamaRoutingFile(dir: string): void {
  const routingFile = join(dir, "ollama-routing.sh");
  if (!existsSync(routingFile)) return;
  const src = readFileSync(routingFile, "utf8");
  const endpoint = (name: string): string | null => {
    const m = src.match(new RegExp(`export\\s+${name}=["']?([^"'\\s]+)["']?`));
    return m?.[1] ?? null;
  };
  const pc = endpoint("LITT_PC_OLLAMA");
  const phone = endpoint("LITT_PHONE_OLLAMA");
  if (!pc && !phone) return;
  let mode = "pc";
  try {
    mode = readFileSync(join(dir, "ollama-mode"), "utf8").trim() || "pc";
  } catch { /* default pc */ }
  const selected = mode === "standalone" ? phone ?? pc : pc ?? phone;
  if (!selected) return;
  const routeOrder = mode === "standalone" ? "local" : "tailscale,lan";
  if (process.env.LITT_OLLAMA_URL === undefined) process.env.LITT_OLLAMA_URL = selected;
  if (process.env.OLLAMA_HOST === undefined) process.env.OLLAMA_HOST = selected;
  if (process.env.OLLAMA_ROUTE_ORDER === undefined) process.env.OLLAMA_ROUTE_ORDER = routeOrder;
  // The model pin lives in the same script, one per mode branch. Without
  // it a non-shell run (ssh, bridge, cron) silently fell back to the
  // built-in default while an interactive shell used the operator's pin —
  // observed: the same phone asked the PC for litt-builder:8k over ssh
  // (wrong arithmetic) and litt-coder:8k from a shell (right). Apply the
  // pin for the branch that this mode actually selects.
  if (process.env.LITT_MODEL === undefined) {
    const elseAt = src.search(/^\s*else\s*$/m);
    const branch = elseAt > 0
      ? (mode === "standalone" ? src.slice(0, elseAt) : src.slice(elseAt))
      : src;
    const modelPin = branch.match(/export\s+LITT_MODEL=["']?([^"'\s]+)["']?/)?.[1];
    if (modelPin) process.env.LITT_MODEL = modelPin;
  }
}

/**
 * Commands that can be dispatched remotely through terminal-server.
 *
 * This is a deliberately curated subset of the server's command
 * registry (see terminal-server/command-registry.ts). Commands that
 * require local resources (doctor probes the local machine, run streams
 * a local PTY, ask/explain hit the LLM directly) are NOT remoteable.
 *
 * The server is the source of truth: if a command is sent remotely that
 * the server doesn't support, the server returns a typed
 * `unknown_command` error (see RemoteCommandError) and the CLI reports
 * it cleanly — never a crash, never undefined dereferencing.
 */
const REMOTEABLE_COMMANDS = new Set([
  "status",
  "diff",
  "check",
  "test",
  "build",
  "desktop",
  // Brain/system commands that the server registry supports and that
  // make sense to dispatch remotely (no local-only resources).
  "git",
  "ask",
  "do",
  "web",
  "model",
  "doctor",
  "studio",
  "local",
  "help",
]);

/** Commands that use the RuntimeSession (shared runtime truth). */
const SESSION_COMMANDS = new Set(["status", "diff", "check", "test", "build", "run", "ask", "repair"]);

/**
 * Command registry — every handler is a lazy importer so a bare `litt`
 * launch never pays to parse/compile command modules it didn't invoke.
 * The invoked command pays one dynamic import (~1-50ms warm) instead of
 * ~30 modules up front. Compile cache makes re-imports near-free.
 */
const lazy = (loader: () => Promise<unknown>, exportName: string): CommandHandler =>
  async (args, session, mode) =>
    ((await loader()) as Record<string, CommandHandler>)[exportName](args, session, mode);

const COMMANDS: Record<string, CommandHandler> = {
  doctor: lazy(() => import("./commands/doctor.js"), "doctorCommand"),
  version: lazy(() => import("./commands/version.js"), "versionCommand"),
  status: lazy(() => import("./commands/status.js"), "statusCommand"),
  diff: lazy(() => import("./commands/diff.js"), "diffCommand"),
  check: lazy(() => import("./commands/check.js"), "checkCommand"),
  test: lazy(() => import("./commands/test.js"), "testCommand"),
  build: lazy(() => import("./commands/build.js"), "buildCommand"),
  run: lazy(() => import("./commands/run.js"), "runCommand"),
  runs: lazy(() => import("./commands/runs.js"), "runsCommand"),
  inspect: lazy(() => import("./commands/inspect.js"), "inspectCommand"),
  ask: lazy(() => import("./commands/ask.js"), "askCommand"),
  repair: lazy(() => import("./commands/repair.js"), "repairCommand"),
  mission: lazy(() => import("./commands/mission.js"), "missionCommand"),
  explain: lazy(() => import("./commands/explain.js"), "explainCommand"),
  desktop: lazy(() => import("./commands/desktop.js"), "desktopCommand"),
  login: lazy(() => import("./commands/login.js"), "loginCommand"),
  logout: lazy(() => import("./commands/logout.js"), "logoutCommand"),
  whoami: lazy(() => import("./commands/whoami.js"), "whoamiCommand"),
  devices: lazy(() => import("./commands/devices.js"), "devicesCommand"),
  workspace: lazy(() => import("./commands/workspace.js"), "workspaceCommand"),
  "workspace-hygiene": lazy(() => import("./commands/workspace-hygiene.js"), "workspaceHygieneCommand"),
  services: lazy(() => import("./commands/services.js"), "servicesCommand"),
  mcp: lazy(() => import("./commands/mcp.js"), "mcpCommand"),
  // Production operator commands
  "production-doctor": lazy(() => import("./commands/production-doctor.js"), "productionDoctorCommand"),
  "production-finish": lazy(() => import("./commands/production-finish.js"), "productionFinishCommand"),
  "stripe-doctor": lazy(() => import("./commands/stripe-doctor.js"), "stripeDoctorCommand"),
  "stripe-repair": lazy(() => import("./commands/stripe-repair.js"), "stripeRepairCommand"),
  "stripe-sandbox": lazy(() => import("./commands/stripe-sandbox.js"), "stripeSandboxCommand"),
  "deploy-verify": lazy(() => import("./commands/deploy-verify.js"), "deployVerifyCommand"),
  "studio-acceptance": lazy(() => import("./commands/studio-acceptance.js"), "studioAcceptanceCommand"),
  // NEXUS resource manager (live process inspection, KEEP/STOP/ON-DEMAND)
  nexus: lazy(() => import("./commands/nexus.js"), "nexusCommand"),
  // PC performance controller (nested: litt pc status / perf / tasks)
  "pc-status": lazy(() => import("./commands/pc-status.js"), "pcStatusCommand"),
  "pc-perf": lazy(() => import("./commands/pc-perf.js"), "pcPerfCommand"),
  "pc-tasks": lazy(() => import("./commands/pc-tasks.js"), "pcTasksCommand"),
  // cockpit / shell / tui are lazy-loaded below (heavy Ink/React dependency)
};

/**
 * Nested command groups — maps a group word to its subcommands.
 *   litt production doctor  →  production-doctor
 *   litt production finish  →  production-finish
 *   litt stripe doctor      →  stripe-doctor
 *   litt stripe repair      →  stripe-repair
 *   litt stripe sandbox     →  stripe-sandbox
 *   litt deploy verify      →  deploy-verify
 *   litt studio acceptance  →  studio-acceptance
 *
 * Backward-compatible hyphen aliases (litt production-doctor) remain
 * registered in COMMANDS above and continue to work.
 */
const NESTED_COMMANDS: Record<string, Record<string, string>> = {
  production: {
    doctor: "production-doctor",
    finish: "production-finish",
  },
  stripe: {
    doctor: "stripe-doctor",
    repair: "stripe-repair",
    sandbox: "stripe-sandbox",
  },
  deploy: {
    verify: "deploy-verify",
  },
  studio: {
    acceptance: "studio-acceptance",
  },
  pc: {
    status: "pc-status",
    perf: "pc-perf",
    tasks: "pc-tasks",
  },
};

/** All valid nested group names (for help routing). */
const NESTED_GROUPS = new Set(Object.keys(NESTED_COMMANDS));

/** Commands that require lazy loading (heavy deps like Ink/React).
 *  `shell` is an explicit alias for the same Ink cockpit as bare `litt`. */
const LAZY_COMMANDS = new Set(["cockpit", "shell", "tui"]);

/**
 * Commands allowed while signed out (no valid user session).
 *
 * These commands don't require authentication:
 *   login    — the auth flow itself
 *   logout   — clearing credentials (no-op if already signed out)
 *   whoami   — shows "not signed in" when signed out
 *   doctor   — system health check (doesn't require auth)
 *   version  — version info
 *   help     — help text
 *
 * Everything else — including the interactive cockpit — requires a
 * valid user session. The auth gate enforces this before dispatching.
 *
 * EXCEPTION: LITT_LOCAL_MODE=1 explicitly opts into local-only execution.
 * In that mode the cockpit may launch without auth — the user gets
 * /local, the machine lane, slash commands, and local tools, but NO
 * remote model, NO cloud agents, NO Railway execution. Remote/cloud
 * features remain auth-gated at the provider level (resolveModelProvider
 * and awaitRemoteReady enforce this at call time, not at the gate).
 */
const LOGGED_OUT_ALLOWED = new Set(["login", "logout", "whoami", "workspace", "workspace-hygiene", "services", "mcp", "doctor", "version", "help", "runs", "repair", "production-doctor", "production-finish", "stripe-doctor", "stripe-repair", "stripe-sandbox", "deploy-verify", "studio-acceptance", "production", "stripe", "deploy", "studio", "pc", "pc-status", "pc-perf", "pc-tasks", "nexus", "mission"]);

/**
 * LITT_LOCAL_ONLY=1 or LITT_LOCAL_MODE=1 lets the cockpit launch
 * without authentication. This is the explicit local-only opt-in:
 * the user gets local tool execution (machine lane, /local, slash
 * commands, git, adb, etc.) but cannot use remote model inference,
 * cloud agents, or Railway execution without signing in.
 *
 * LITT_LOCAL_ONLY is the canonical env var for emergency/offline mode.
 * LITT_LOCAL_MODE is kept as legacy compat (same behavior).
 *
 * Additionally, the DEFAULT execution target is now LOCAL — so the
 * cockpit can launch without auth even without these env vars, as long
 * as the user doesn't try to use remote/model features. The auth gate
 * allows the cockpit through when the target override is "local" (from
 * --local flag or default).
 */
function isLocalOnlyMode(): boolean {
  return process.env.LITT_LOCAL_ONLY === "1" || process.env.LITT_LOCAL_MODE === "1";
}

/**
 * Whether the cockpit is launching with LOCAL as the execution target.
 * This includes: --local flag, LITT_TARGET_OVERRIDE=local, default (no
 * flag). When true, the cockpit can launch without auth — local tools
 * work, but model/remote features need auth (enforced by the capability
 * gate in the controller, not at the auth gate).
 */
function isLocalTarget(): boolean {
  const override = process.env.LITT_TARGET_OVERRIDE;
  if (override === "remote") return false;
  if (override === "local") return true;
  // No explicit override: default is LOCAL (unless LITT_LOCAL_ONLY/MODE)
  return true;
}

/** Cockpit commands (bare `litt`, `litt shell`, `litt cockpit`, `litt tui`). */
const COCKPIT_COMMANDS = new Set(["cockpit", "shell", "tui"]);

/**
 * Pure auth-gate decision — extracted for testability.
 *
 * Returns true if the command requires authentication (i.e. the auth
 * gate should engage and check isSignedIn). Returns false if the
 * command is allowed without auth.
 *
 * Parameters:
 *   command       — the resolved command name
 *   hasByokKey    — whether a BYOK provider key is present
 *   localOnly     — whether LITT_LOCAL_ONLY/MODE=1 is set (emergency mode)
 *   localTarget   — whether the execution target is LOCAL (default or --local)
 *   clerkToken    — whether LITT_CLERK_TOKEN is set (test bypass)
 *
 * The gate engages (returns true) when:
 *   - the command is NOT in the logged-out allow-list, AND
 *   - the command is NOT a BYOK-allowed command with a BYOK key, AND
 *   - the command is NOT a cockpit command with a local target, AND
 *   - LITT_CLERK_TOKEN is not set
 *
 * The cockpit can launch without auth when the execution target is LOCAL
 * (which is now the DEFAULT). The user gets local execution without auth.
 * Remote/cloud features remain auth-gated at the provider level
 * (resolveModelProvider and awaitRemoteReady enforce this at call time,
 * not at the gate) and by the capability gate in the controller.
 */
export function requiresAuth(
  command: string,
  hasByokKey: boolean,
  localOnly: boolean,
  localTarget: boolean,
  clerkToken: boolean,
  hasLocalProvider = false,
): boolean {
  // Cockpit commands bypass the auth gate when the target is LOCAL.
  // This includes: default (no flag), --local, LITT_LOCAL_ONLY, LITT_LOCAL_MODE.
  // The capability gate in the controller handles blocking model/remote
  // paths when signed out — the auth gate just decides whether to
  // check isSignedIn at all.
  const cockpitLocalBypass = COCKPIT_COMMANDS.has(command) && (localOnly || localTarget);

  // A verified local model is credentialless. Only ASK receives this bypass,
  // and only while targeting LOCAL. Merely selecting local mode is not enough:
  // main() must prove the daemon is reachable and has an installed model.
  const localModelBypass =
    command === "ask" &&
    localTarget &&
    hasLocalProvider;

  return (
    !LOGGED_OUT_ALLOWED.has(command) &&
    !(BYOK_ALLOWED.has(command) && hasByokKey) &&
    !cockpitLocalBypass &&
    !localModelBypass &&
    !clerkToken
  );
}

/**
 * Commands allowed without auth when a BYOK provider key is present.
 * These commands use the user's own API key (Groq, OpenAI, etc.) and
 * don't need Clerk-managed server keys.
 */
const BYOK_ALLOWED = new Set(["ask", "explain", "status", "diff", "inspect", "check", "test", "build", "run"]);

function hasByokKey(): boolean {
  return !!(
    process.env.GROQ_API_KEY ||
    process.env.OPENAI_API_KEY ||
    process.env.OPENROUTER_API_KEY ||
    process.env.ANTHROPIC_API_KEY ||
    process.env.DEEPSEEK_API_KEY ||
    process.env.MISTRAL_API_KEY ||
    process.env.OLLAMA_BASE_URL ||
    process.env.OLLAMA_HOST_PC
  );
}

async function main(): Promise<number> {
  perfMark("main:entry");
  loadConfigEnvFiles();
  // Engine check — LiTT CLI requires Node 22+
  const major = parseInt(process.version.slice(1), 10);
  if (major < 22) {
    console.error(`${c.red}LiTT CLI requires Node.js 22 or later.${c.reset}`);
    console.error(`${c.dim}You are running Node ${process.version}.${c.reset}`);
    console.error(`${c.dim}Upgrade: https://nodejs.org/${c.reset}`);
    return 1;
  }

  // ─── TEMPORARY STARTUP DIAGNOSTIC (provider-routing trace) ───────
  // Proves which code is actually executing: package path, version, and
  // git commit SHA. Gated by LITT_DIAG=1 — quiet by default in production.
  if (process.env.LITT_DIAG === "1") {
    try {
      const { execSync } = await import("node:child_process");
      const { fileURLToPath } = await import("node:url");
      const { dirname, resolve } = await import("node:path");
      const here = dirname(fileURLToPath(import.meta.url));
      const pkgRoot = resolve(here, "..");
      let sha = "unknown";
      try {
        sha = execSync("git rev-parse HEAD", { cwd: pkgRoot, encoding: "utf8" }).trim();
      } catch { /* not a git repo or git missing */ }
      let pkgVersion = "unknown";
      try {
        const pkgJson = await import(resolve(pkgRoot, "package.json"), { with: { type: "json" } });
        pkgVersion = pkgJson.default?.version ?? pkgJson.version ?? "unknown";
      } catch { /* package.json unreadable */ }
      process.stderr.write(
        `[litt-diag] executing package: ${pkgRoot}\n` +
        `[litt-diag] version: ${pkgVersion}  commit: ${sha}\n` +
        `[litt-diag] OPENAI_API_KEY set: ${!!process.env.OPENAI_API_KEY}  OPENROUTER_API_KEY set: ${!!process.env.OPENROUTER_API_KEY}\n`,
      );
    } catch { /* diagnostic must never break startup */ }
  }

  const args = process.argv.slice(2);

  // Resolve dispatch through the single shared routing module.
  // This is the canonical routing contract:
  //   litt             → cockpit (Ink, current terminal)
  //   litt shell       → cockpit (Ink, explicit alias)
  //   litt desktop     → desktop (Tauri GUI)
  // Both surfaces share one RuntimeSession — one brain, one truth.
  const dispatch = resolveDispatch(args);

  if (dispatch.isHelp) {
    printHelp();
    return 0;
  }

  if (dispatch.isVersion) {
    console.log(`litt ${VERSION}`);
    return 0;
  }

  let command = dispatch.command!;
  let rest = dispatch.rest;
  const mode = dispatch.mode;
  const askArgs = command === "ask" ? parseAskArgs(rest) : undefined;
  const structuredAsk = askArgs && askArgs.format !== "text" ? askArgs : undefined;
  // Arithmetic, clock and capability questions are answered from local
  // deterministic data. Resolve that BEFORE the provider probe, the
  // service-start path and the auth gate: when Ollama was down, the probe's
  // ensureAutoServices() started it and waited for health (~20s) even though
  // the calculator never needed a model.
  const modelFreeAsk = Boolean(askArgs && isFastDeterministicQuestion(askArgs.question));
  // Pure arithmetic and clock questions are answered before auth, probes,
  // sessions or the ask handler are loaded. This is the difference between
  // ~0.35s and paying for the entire agent module graph.
  if (command === "ask" && !dispatch.useRemote && askArgs?.question) {
    const fast = tryFastAnswer(askArgs.question);
    if (fast !== null) {
      const out = createAskOutput(askArgs.format);
      if (out.structured) {
        out.event("utility.lookup", { kind: "fast-local", toolsUsed: [], durationMs: 0 });
        return out.finish(0, "complete", {
          content: fast,
          rounds: 0,
          durationMs: 0,
          usage: { total_tokens: 0, available: true },
          provider: "utility-lane",
          model: "utility-lane",
          toolCalls: [],
          filesChanged: [],
        });
      }
      console.log(`${c.dim}Direct lookup (local) — no model call${c.reset}`);
      console.log(fast);
      return 0;
    }
  }
  if (structuredAsk?.conflict || (structuredAsk && !structuredAsk.question)) {
    const { askCommand } = await import("./commands/ask.js");
    return askCommand(rest);
  }
  if (structuredAsk && dispatch.useRemote) {
    const message = "Structured ask output is available for the local CLI host.";
    console.error(message);
    return createAskOutput(structuredAsk.format).finish(1, "error", { message });
  }

  // ─── Nested command resolution ──────────────────────────────────
  // Maps two-word commands to their canonical hyphenated handler:
  //   litt production doctor  →  COMMANDS["production-doctor"]
  //   litt stripe sandbox     →  COMMANDS["stripe-sandbox"]
  //   litt deploy verify      →  COMMANDS["deploy-verify"]
  //   litt studio acceptance  →  COMMANDS["studio-acceptance"]
  //
  // Also handles --help for nested groups:
  //   litt production --help  →  printProductionHelp()
  //   litt stripe --help      →  printStripeHelp()
  //
  // CRITICAL: --help MUST NEVER execute a command, start a production
  // run, create Stripe resources, run deployment checks, or mutate
  // persisted state.
  if (NESTED_GROUPS.has(command)) {
    const subcommands = NESTED_COMMANDS[command]!;

    // Check for --help / -h in the rest args — show group help, never execute
    if (rest.includes("--help") || rest.includes("-h")) {
      printNestedHelp(command);
      return 0;
    }

    const subcommand = rest[0];
    if (subcommand && subcommands[subcommand]) {
      // Rewrite to the canonical hyphenated command name
      command = subcommands[subcommand]!;
      rest = rest.slice(1);
    } else if (!subcommand) {
      // `litt production` with no subcommand — show group help
      printNestedHelp(command);
      return 0;
    } else {
      // Unknown subcommand
      console.error(`Unknown ${command} subcommand: ${subcommand}`);
      console.error(`Run 'litt ${command} --help' for available subcommands.`);
      return 1;
    }
  } else if (rest.includes("--help") || rest.includes("-h")) {
    // `litt <command> --help` — show main help, never execute
    printHelp();
    return 0;
  }

  // ─── Execution target override ──────────────────────────────────
  // --local / --remote flags set the initial execution target for the
  // cockpit. Promote to LITT_TARGET_OVERRIDE so resolveExecutionTarget()
  // in the cockpit picks it up. This is the highest-priority source:
  //   CLI flag > LITT_LOCAL_ONLY > LITT_LOCAL_MODE > default LOCAL
  if (dispatch.targetOverride) {
    process.env.LITT_TARGET_OVERRIDE = dispatch.targetOverride;
  }

  // ─── Project cwd override ───────────────────────────────────────
  // `--cwd <path>` lets a launcher that must chdir into the LiTT install
  // dir before exec'ing node pass the caller's real working directory.
  // Promote it to LITT_CWD so every code path (lazy-loaded cockpit,
  // session commands, detectProject) resolves the same project root via
  // resolveProjectCwd(). Without this, a Termux launcher that does
  // `cd ~/litt && node ...` makes LiTT inspect its own runtime copy.
  if (dispatch.cwd) {
    process.env.LITT_CWD = dispatch.cwd;
  }

  // Fail fast on an explicit workspace override that doesn't resolve:
  // --cwd flag or LITT_CWD env naming a missing/non-directory path is a
  // hard error — never silently fall back to an unrelated directory.
  if (process.env.LITT_CWD) {
    try {
      resolveProjectCwd(dispatch.cwd);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`${c.red}Error:${c.reset} ${message}`);
      return 1;
    }
  }

  // ─── Auth gate ──────────────────────────────────────────────────
  // Commands that require a valid user session are blocked when signed
  // out. Only login, logout, whoami, doctor, version, and help work
  // without authentication. The interactive cockpit (bare `litt`,
  // `litt shell`, `litt cockpit`, `litt tui`) and all runtime/project
  // commands require authentication.
  //
  // EXCEPTION: LITT_LOCAL_MODE=1 allows the cockpit to launch without
  // auth — the user explicitly opts into local-only execution. They get
  // /local, the machine lane, slash commands, and local tools, but NO
  // remote model, NO cloud agents, NO Railway. Remote/cloud features
  // remain auth-gated at the provider level (resolveModelProvider and
  // awaitRemoteReady enforce this at call time).
  //
  // LITT_CLERK_TOKEN (temporary acceptance-test mechanism) bypasses the
  // gate — it's kept only so existing automated tests don't break.
  //
  // The CLI ships safe production defaults for the Clerk issuer, OAuth
  // client_id, and terminal-server URL. Auth is ALWAYS configured for a
  // normal installed CLI — env overrides are for dev/staging/testing
  // only. The gate therefore ALWAYS engages (except for LITT_LOCAL_MODE,
  // LITT_CLERK_TOKEN test bypass, and the logged-out/BYOK allow-lists).
  // Absence of env overrides must NOT disable mandatory authentication.
  const isCockpitCommand = command === "cockpit" || command === "shell" || command === "tui";
  const byokKeyPresent = hasByokKey();
  const localTarget = isLocalTarget();

  // ASK can operate completely credential-free when a real local model lane
  // exists. Probe only when needed; cockpit and remote commands do not pay
  // for this localhost request.
  perfMark("main:before-local-probe");
  let localProviderAvailable =
    command === "ask" &&
    !modelFreeAsk &&
    localTarget &&
    !byokKeyPresent
      ? (await (await import("./lib/local-lane.js")).probeLocalLane()).available
      : false;
  perfMark("main:after-local-probe");

  // Local lane down on a machine that HAS the dependency: give the shared
  // service manager one silent, deduplicated chance to start it, then
  // re-probe. Never blocks when services are already healthy (the ensure
  // probe reuses them), never opens windows, never spawns duplicates.
  if (!modelFreeAsk && !localProviderAvailable && command === "ask" && localTarget && !byokKeyPresent) {
    try {
      const { ensureAutoServices } = await import("./lib/services/index.js");
      const ensured = await ensureAutoServices();
      if (ensured.some((r) => r.state === "started")) {
        const { probeLocalLane, resetLocalLaneCache } = await import("./lib/local-lane.js");
        resetLocalLaneCache();
        localProviderAvailable = (await probeLocalLane({ force: true })).available;
      }
    } catch {
      // Service ensure is best-effort — the lane simply stays unavailable.
    }
  }

  if (
    requiresAuth(
      command,
      byokKeyPresent,
      isLocalOnlyMode(),
      localTarget,
      !!process.env.LITT_CLERK_TOKEN,
      localProviderAvailable,
    )
  ) {
    const { getAuthSession } = await import("./lib/auth/auth-session.js");
    const authSession = getAuthSession();
    const signedIn = await authSession.isSignedIn();

    if (!signedIn) {
      // Non-interactive commands: print a clear message and exit
      if (command !== "cockpit" && command !== "shell" && command !== "tui") {
        console.error(`${c.red}✗${c.reset} Authentication required.`);
        console.error(`${c.dim}  Run 'litt login' to sign in, then try again.${c.reset}`);
        if (structuredAsk) {
          return createAskOutput(structuredAsk.format).finish(1, "error", { message: "Authentication required." });
        }
        return 1;
      }

      // Interactive cockpit: render the sign-in-required screen
      const authState = await authSession.getAuthState();
      const { render } = await import("ink");
      const React = await import("react");
      const { SignInRequired } = await import("./ink/sign-in-required.js");
      const { CockpitErrorBoundary } = await import("./ink/cockpit-error-boundary.js");

      // Check TTY — Ink requires raw mode on stdin
      if (!process.stdin.isTTY) {
        console.error(`${c.red}✗${c.reset} Not signed in.`);
        console.error(`${c.dim}  Run 'litt login' to sign in.${c.reset}`);
        if (authState.error) {
          console.error(`${c.dim}  ${authState.error}${c.reset}`);
        }
        return 1;
      }

      // Same guarantee as the cockpit: this screen puts the terminal in
      // raw mode, so every exit path must hand it back clean.
      const { installTerminalTeardown, restoreTerminal, markAlternateScreenEntered } = await import(
        "./lib/terminal-teardown.js"
      );
      const disposeTeardown = installTerminalTeardown();

      // Same full-screen ownership as the cockpit — sign-in renders in the
      // alternate screen so it never pollutes shell scrollback.
      if (process.stdout.isTTY) markAlternateScreenEntered();
      const { waitUntilExit } = render(
        React.createElement(CockpitErrorBoundary, null,
          React.createElement(SignInRequired, {
            error: authState.error,
            // The gate only runs when auth is configured, so login is always
            // an available action on this screen.
            configAvailable: true,
          }),
        ),
        { alternateScreen: true },
      );
      try {
        await waitUntilExit();
      } finally {
        restoreTerminal();
        disposeTeardown();
      }
      return 0;
    }
  }

  // --remote: dispatch through terminal-server's canonical CommandRouter.
  // Routed via executeCommand() so the fail-closed guarantee lives in ONE
  // tested function rather than being re-asserted here by hand. On any
  // remote failure this returns without ever reaching the local handler
  // resolution below.
  // For cockpit surfaces, --remote selects where the MODEL executes.
  // It must NOT enter the legacy one-shot remote-command dispatcher.
  // Non-cockpit commands such as `litt status --remote` still use that path.
  if (dispatch.useRemote && !isCockpitCommand) {
    // For `do --remote "echo hello"`, the shell passes one quoted string
    // as a single arg. The server expects a structured argv array
    // (["echo", "hello"]). Use a proper shell tokenizer that respects
    // quotes and escaping — NOT split(/\s+/) which breaks on quoted
    // args containing spaces.
    let remoteArgs = rest;
    if (command === "do" && rest.length === 1) {
      const { tokenizeShellArgs } = await import("./lib/shell-args.js");
      const result = tokenizeShellArgs(rest[0]);
      if (result.error) {
        console.error(`${c.red}✗${c.reset} Invalid shell arguments: ${result.error}`);
        return 1;
      }
      if (result.tokens.length > 0) {
        remoteArgs = result.tokens;
      }
    }
    const { executeCommand } = await import("./lib/command-execution.js");
    const outcome = await executeCommand(command, {
      useRemote: true,
      isRemoteable: (cmd) => REMOTEABLE_COMMANDS.has(cmd),
      remoteExecutor: () => runRemote(command, remoteArgs, mode, dispatch.workspaceId),
      // Unreachable by contract when useRemote is true. If this ever runs,
      // the fail-closed guarantee has been broken and we want a loud crash
      // rather than a silent relocation of the user's command.
      localExecutor: () => {
        throw new Error(
          "fail-closed violation: local executor reached on the --remote path",
        );
      },
      onError: (msg) => {
        console.error(`${c.red}✗${c.reset} ${msg}`);
        if (msg.includes("--remote is not supported")) {
          console.error(`${c.dim}  Supported: ${[...REMOTEABLE_COMMANDS].join(", ")}${c.reset}`);
        }
      },
    });
    return outcome.exitCode;
  }

  // Resolve handler — lazy-load heavy commands (Ink/React) on demand
  let handler: CommandHandler | undefined;
  if (LAZY_COMMANDS.has(command)) {
    handler = await lazyCockpit();
  } else {
    handler = COMMANDS[command];
  }
  if (!handler) {
    console.error(`Unknown command: ${command}`);
    console.error("Run 'litt --help' for available commands.");
    return 1;
  }

  // Create a shared RuntimeSession for session commands.
  // Use the resolved project cwd (--cwd flag > LITT_CWD env > process.cwd())
  // then walk upward for the real root — so a launcher that chdir'd into
  // the LiTT install dir can still point LiTT at the caller's real repo.
  // If no project is found in cwd, run the canonical resolution pipeline
  // (recent → picker → discovery → scaffold) so `litt ask` / `litt build`
  // etc. recover instead of dying on "No package.json found".
  let session: RuntimeSession | undefined;
  if (SESSION_COMMANDS.has(command) && !modelFreeAsk) {
    const startCwd = resolveProjectCwd(dispatch.cwd);
    // detectProject shells out to git (branch/sha/remote/status) — calling
    // it three times here tripled that cost on every session command.
    //
    // Measured (LITT_PERF=1 bisection, 2026-12-08): this call costs
    // ~150-160ms on Windows (four git subprocess spawns) and this call
    // site only reads rootDir/hasPackageJson/isSelfInstall below — the
    // git fields are unused HERE. A skipGit variant was tried and
    // reverted: ask.ts's own later detectProject() call on the same dir
    // genuinely needs the full git info, and detectProjectCache (TTL
    // below) already serves it that result for free from THIS call.
    // Splitting the two calls onto separate cache keys just moved the
    // same unavoidable ~150ms cost onto ask.ts instead of removing it —
    // confirmed by a real before/after measurement showing no net change.
    perfMark("main:before-detect");
    const detected = detectProject(startCwd);
    perfMark("main:after-detect");
    let projectRoot = detected.rootDir;
    if (!structuredAsk && (!detected.hasPackageJson || detected.isSelfInstall)) {
      // A picker cannot be answered without a TTY (--json/--jsonl, --yes
      // over ssh, bridge/cron callers). Running it anyway printed a wall of
      // unrelated "available projects" and then failed the command; those
      // runs resolve non-interactively instead.
      const canPrompt = Boolean(process.stdin.isTTY && process.stdout.isTTY);
      const resolved = await resolveActiveProject({ cwd: startCwd, nonInteractive: !canPrompt });
      if (resolved) {
        projectRoot = resolved.project.rootDir;
      }
    }
    perfMark("main:before-create-session");
    const { createRuntimeSession } = await import("./lib/runtime-session.js");
    session = createRuntimeSession({ cwd: projectRoot, mode });
    perfMark("main:after-create-session");
    // Install Ctrl+C handler for all session commands
    if (command !== "ask") session.installSigintHandler();
  }

  perfMark("main:before-handler");
  try {
    return await handler(rest, session, { mode });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`${c.red}Error:${c.reset} ${message}`);

    // Provide helpful hints for common errors
    if (message.includes("OPENROUTER_API_KEY")) {
      console.error(`${c.dim}  Run 'litt login' to use LiTT with managed keys (no API key needed).${c.reset}`);
      console.error(`${c.dim}  Or set your own key:  set OPENROUTER_API_KEY=sk-or-v1-...${c.reset}`);
    } else if (message.includes("Clerk token")) {
      console.error(`${c.dim}  --remote requires authentication. Run 'litt login'.${c.reset}`);
    } else if (message.includes("ENOENT") || message.includes("not found")) {
      console.error(`${c.dim}  The command was not found. Check that it's installed and in your PATH.${c.reset}`);
    }

    // Show stack trace only with --debug
    if (process.env.LITT_DEBUG === "1" && error instanceof Error && error.stack) {
      console.error(`${c.dim}\n${error.stack}${c.reset}`);
    }
    return 1;
  }
}

/**
 * Dispatch a command through terminal-server's canonical command
 * dispatcher. The same dispatcher that Studio Web uses — so CLI and
 * Studio share the same RuntimeStore, same runId, same Socket.IO
 * broadcasts.
 *
 * Protocol: sends a RemoteCommandRequest (structured argv preserved
 * end-to-end) and decodes a RemoteCommandResponse (single-level
 * `result` ToolResult — no triple-deref). Typed errors are branched
 * on `error.code` instead of string-matching.
 */
async function runRemote(
  command: string,
  args: string[],
  mode: "plan" | "act" | "auto" = "act",
  workspaceId?: string,
): Promise<number> {
  header(`${command} (remote)`);
  const { dispatchRemote, isRemoteError, hasRemoteResult } = await import("./lib/remote.js");
  const { isRemoteUnavailable } = await import("./lib/remote-unavailable.js");
  try {
    // Remote commands execute on terminal-server's filesystem. We do NOT
    // pass the local project root because the server authorizes cwd against
    // its own user workspace root. The server will use its configured
    // user workspace root when no cwd is supplied.
    const response = await dispatchRemote(command, args, {
      mode,
      workspaceId,
    });

    // Protocol-level error (unknown command, gateway denial, etc.)
    if (isRemoteError(response)) {
      const err = response.error;
      fail(`${err.code}: ${err.message}`);
      if (err.code === "unknown_command" && err.availableCommands?.length) {
        console.error(`${c.dim}  Available: ${err.availableCommands.join(", ")}${c.reset}`);
      }
      console.log(`${c.gray}runId: ${response.runId}${c.reset}`);
      return 1;
    }

    // Command-level failure (e.g. build exited non-zero)
    if (!response.ok || !hasRemoteResult(response)) {
      fail(response.result?.message ?? `Remote command failed (kind=${response.kind})`);
      const stderr = response.result?.data?.stderr as string | undefined;
      if (stderr) console.log(`${c.gray}${stderr}${c.reset}`);
      console.log(`${c.gray}runId: ${response.runId}${c.reset}`);
      return 1;
    }

    ok(response.result.message);
    const stdout = response.result.data?.stdout as string | undefined;
    if (stdout) console.log(`${c.gray}${stdout}${c.reset}`);

    // Show runId for cross-surface verification — this is the ACTUAL
    // runtime execution runId, not a second identity minted by the bridge.
    console.log(`${c.gray}runId: ${response.runId}${c.reset}`);
    return 0;
  } catch (error) {
    // Re-throw typed remote failures so executeCommand() classifies them
    // and reports the reason. Nothing here re-routes to local execution.
    if (isRemoteUnavailable(error)) throw error;
    fail(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/**
 * Print help for a nested command group (production, stripe, deploy, studio).
 * CRITICAL: This function only prints text — it NEVER executes a command,
 * starts a production run, creates Stripe resources, or mutates state.
 */
function printNestedHelp(group: string): void {
  const subcommands = NESTED_COMMANDS[group];
  if (!subcommands) {
    printHelp();
    return;
  }

  const entries = Object.entries(subcommands);
  const maxSub = Math.max(...entries.map(([sub]) => sub.length));

  const descriptions: Record<string, string> = {
    "production-doctor": "Verify all production gates",
    "production-finish": "Orchestrate remaining production gates",
    "stripe-doctor": "Stripe-specific diagnostics",
    "stripe-repair": "Fix Stripe configuration issues",
    "stripe-sandbox": "Real Stripe TEST-mode E2E (never live)",
    "deploy-verify": "Watch deploy + verify production health",
    "studio-acceptance": "Pre-flight + owner browser acceptance",
    "pc-status": "Workstation health snapshot (RAM/CPU/GPU/AI/Dex)",
    "pc-perf": "Switch performance mode: light | dev | max",
    "pc-tasks": "Scheduled-task health: state, results, live process truth",
  };

  const taglines: Record<string, string> = {
    production: "production operator",
    stripe: "production operator",
    deploy: "production operator",
    studio: "production operator",
    pc: "workstation performance",
  };

  console.log(`
LiTT ${group} — ${taglines[group] ?? "command group"}

Usage: litt ${group} <subcommand> [options]

Subcommands:
${entries.map(([sub, canonical]) => `  ${sub.padEnd(maxSub)}  ${descriptions[canonical] ?? ""}`).join("\n")}

Options:
  -h, --help     Show this help
  --resume <id>  Resume a paused production run (production finish only)

Examples:
  litt ${group} --help
${entries.map(([sub]) => `  litt ${group} ${sub}`).join("\n")}
`);
}

function printHelp(): void {
  console.log(`
LiTT CLI v${VERSION} — AI operating system for your terminal

Usage: litt [command] [options]

  Bare 'litt' launches the Ink operator cockpit inside the current terminal.
  Use 'litt desktop' to open the Desktop/Tauri GUI surface.
  Both surfaces share one canonical RuntimeSession — same brain, same truth.

Commands:
  (default)  Launch the LiTT shell in the current terminal
  shell      Explicit alias for the LiTT shell (same as bare 'litt')
  shell --window  Open LiTT in a dedicated terminal window (Windows Terminal)
  cockpit    Alias for the LiTT shell
  tui        Alias for the LiTT shell
  desktop    Launch the LiTT Desktop (Tauri) GUI application
  login      Sign in via Clerk OAuth (browser-based PKCE flow)
  logout     Sign out and clear local credentials
  whoami     Show the current authenticated identity
  devices    Registered PC/phone health: connection, execution, filesystem, inference
  workspace  List, select, or show your remote workspace
  workspace-hygiene  Safe archival of untracked top-level entries (never deletes)
  services   Inspect local services (Ollama, bridge) — status / ensure
  doctor     Check system health (Node, Git, pnpm, network, auth)
  version    Show CLI version
  status     Show project + git status (via @litt/agent-core)
  diff       Show git diff (via @litt/agent-core)
  check      Run typecheck (via @litt/agent-core)
  test       Run tests (via @litt/agent-core)
  build      Run build (via @litt/agent-core)
  run        Run arbitrary command through hardened CommandExecutor (streaming + cancel)
             Also: litt run <id> | litt run result <id> | litt run logs <id>
  runs       List recent persisted runs (P0-5 result recovery)
  inspect    Deep repo inspection (framework, scripts, deploy)
  ask        Ask LiTT a question about your project
  repair     Reproduce, repair, and independently verify a CLI failure
  explain    Pipe errors/diffs and get actionable advice

Production operator commands:
  litt production doctor     Verify all production gates
  litt production finish     Orchestrate remaining production gates
  litt stripe doctor         Stripe-specific diagnostics
  litt stripe repair         Fix Stripe configuration issues
  litt stripe sandbox        Real Stripe TEST-mode E2E (never live)
  litt deploy verify         Watch deploy + verify production health
  litt studio acceptance     Pre-flight + owner browser acceptance

Workstation performance:
  litt nexus                 Resource manager: KEEP / STOP / ON-DEMAND + why
  litt nexus manage          Interactive controls (no background worker)
  litt nexus startup         Startup apps: unnecessary / review / keep
  litt nexus stop <pid>      Graceful stop after confirmation (--force to hard-kill)
  litt nexus restart <pid>   Restart a running process, or start a stopped one
  litt pc status             Workstation health snapshot (RAM/CPU/GPU/AI/Dex)
  litt pc perf <mode>        Switch mode: light | dev | max (--dry-run, --yes, --preload)
  litt pc tasks              Scheduled-task health: state, results, live process truth

  (legacy hyphen aliases also work: litt production-doctor, etc.)

Options:
  -h, --help     Show this help
  -v, --version  Show version
  --remote       Dispatch through terminal-server (shared RuntimeStore with Studio)
  --mode <mode>  Permission mode: plan, act, or auto (default: act)
  --cwd <path>   Project working directory (use when a launcher chdir'd elsewhere)
  --workspace <id>  Workspace ID for --remote (selects which project workspace to use)
  --browser <name>  Browser to use for auth login (e.g. chrome, brave, edge)
  --tui          Redundant — bare 'litt' already launches the cockpit (kept for compat)

Examples:
  litt                     (Ink cockpit in current terminal)
  litt shell               (explicit alias for the Ink cockpit)
  litt desktop             (launch Desktop GUI app)
  litt doctor
  litt status
  litt diff
  litt diff --staged
  litt check
  litt test
  litt build
  litt build --remote    (Studio sees the same run)
  litt run echo hello    (streaming + Ctrl+C cancel)
  litt run pnpm test --mode auto
  litt cockpit check     (dispatch check via cockpit)
  litt inspect
  echo "TypeError: Cannot read property 'x' of undefined" | litt explain
  litt ask "How do I fix the TypeScript error in src/app/page.tsx?"
  litt ask --json "Summarize this project"
  litt ask --jsonl "Inspect the project status"
`);
}

main().then((code) => {
  process.exit(code);
});
