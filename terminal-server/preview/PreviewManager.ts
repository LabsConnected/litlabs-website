/**
 * PreviewManager — owns one preview runtime per workspace.
 *
 * Lifecycle:
 *   stopped → starting → ready → (stopped | failed | restarting)
 *
 * On `start()`:
 *   1. Detect framework from package.json / files in workspace root
 *   2. Resolve the package manager executable (pnpm/npm/yarn) — fail with a
 *      typed error if it is genuinely unavailable, never surface a bare
 *      exit 127 as a generic crash.
 *   3. Allocate a free internal port
 *   4. Spawn the dev server bound to 0.0.0.0:<port> with a robust,
 *      non-interactive PATH (no .bashrc / .profile / NVM init required)
 *   5. Probe http://127.0.0.1:<port> until healthy
 *   6. Only then set status = "ready"
 *
 * The child process stdout/stderr is captured into a ring buffer
 * for the logs endpoint.
 */

import { execFile, spawn, type ChildProcess } from "child_process";
import { createHash } from "crypto";
import { existsSync, readFileSync, statSync } from "fs";
import { createServer as createTcpServer } from "net";
import { delimiter as PATH_DELIMITER, dirname, join, resolve } from "path";
import { promisify } from "util";
import { parse as parseDotenv } from "dotenv";
import { getWorkspace, type WorkspaceDescriptor } from "../workspace/WorkspaceManager";
import { resolveBindHost } from "../network-bind";
import { assertHostExecutionPermitted } from "../isolation-policy";
import {
  startSandboxPreview,
  stopSandboxPreview,
  verifySandboxPreviewHealth,
  buildSandboxTravelingEnv,
  SANDBOX_PREVIEW_PORT,
  HEALTH_PROBE_TIMEOUT_MS as SANDBOX_HEALTH_PROBE_TIMEOUT_MS,
  type SandboxPreviewSupport,
} from "./sandbox-runtime";
import {
  createPreviewVerifySweeper,
  type PreviewVerifySweeper,
  type PreviewVerifySweepSession,
} from "./preview-verify-sweeper";
import {
  countProjectFiles,
  nextProductionBuildCommand,
  nextProductionStartCommand,
  resolvePreviewServeMode,
  PREVIEW_PROD_BUILD_FILE_THRESHOLD,
  PREVIEW_PROD_HEALTH_PROBE_TIMEOUT_MS,
  SANDBOX_PREVIEW_BUILD_TIMEOUT_MS,
  type PreviewServeMode,
} from "./serve-mode";
import { SANDBOX_INSTALL_TIMEOUT_MS } from "../sandbox/install-stamp";

/**
 * Environment variables that may be inherited from the terminal server.
 * Workspace-specific configuration is loaded separately from the workspace.
 */
export const PREVIEW_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TZ",
  "NODE_ENV",
  "DEBUG",
  "LOG_LEVEL",
  "SystemRoot",
  "ComSpec",
  "TEMP",
  "TMP",
] as const;

export function buildPreviewEnv(
  projectEnv: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of PREVIEW_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, projectEnv);
  return env;
}

function loadWorkspaceEnv(root: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const filename of [".env", ".env.local"]) {
    const path = join(root, filename);
    if (!existsSync(path)) continue;
    try {
      Object.assign(env, parseDotenv(readFileSync(path)));
    } catch {
      // Workspace startup will surface invalid configuration through its normal diagnostics.
    }
  }
  return env;
}

const execFileAsync = promisify(execFile);

/**
 * Preview children mirror the parent terminal-server's own resolved bind
 * host (Railway → "::" dual-stack, --tailscale/--lan → explicit, else
 * 127.0.0.1) —
 * see ../network-bind.ts. Called at each use site (not cached at module
 * load) so a --tailscale failure surfaces as a normal preview-start error
 * through this file's existing error handling, rather than crashing the
 * whole process during module import — server.ts's own startup guard is
 * what aborts the process for that case; this is a defensive second layer.
 */
function previewBindHost(): string {
  return resolveBindHost().host;
}

export type PreviewStatus = "stopped" | "starting" | "ready" | "failed" | "restarting";

/**
 * Where the proxy sends preview traffic (Phase 2 lifecycle, design
 * note §3.2). In-memory only: the sandbox variant carries the
 * provider origin and traffic-token header, which must never be
 * persisted, logged, or included in any response — getPreviewStatus
 * keeps returning port + status only. Absent = host (pre-Phase-2
 * runtimes constructed before this field existed).
 */
export type PreviewUpstream =
  | { kind: "host"; port: number }
  | {
      kind: "sandbox";
      sandboxId: string;
      origin: string;
      headers: Record<string, string>;
      /**
       * Round 14: when the provider endpoint behind `origin` lapses
       * (epoch ms, from PreviewEndpoint.expiresAt at mint time). The
       * endpoint is minted once at start; before this field existed
       * the expiry was recorded on the endpoint and never read by
       * anyone, so a dead public address was undetectable and
       * unrepairable. The live verify (sandbox-runtime.ts) treats a
       * lapsed/near-lapsed endpoint as grounds to re-expose the port
       * and swap this upstream. Optional: runtimes created before
       * this field existed read as undefined = no expiry known.
       */
      expiresAt?: number | null;
    };

export interface PreviewRuntime {
  workspaceId: string;
  userId: string;
  projectId: string;
  process: ChildProcess | null;
  port: number;
  framework: string;
  command: string;
  status: PreviewStatus;
  startedAt: number | null;
  lastHealthCheck: number | null;
  error: string | null;
  errorCode: PreviewErrorCode | null;
  logs: string[];
  /**
   * Fingerprint of the resolved Clerk project env this runtime started
   * with (see fingerprintProjectEnv). Used to restart only when the env
   * actually changed. Null for runtimes created before this field existed.
   */
  clerkEnvFingerprint: string | null;
  /**
   * The Clerk subset of projectEnv passed at start (extractClerkEnv).
   * Persisted so an explicit restart re-resolves the same project env
   * instead of silently dropping it.
   */
  clerkProjectEnv: Record<string, string> | null;
  /**
   * Proxy upstream (Phase 2 lifecycle). Host runtimes carry
   * `{ kind: "host", port }`; sandbox runtimes carry the provider
   * origin + traffic-token header. Never serialized into a response.
   */
  upstream?: PreviewUpstream;
  /**
   * Round 13: consecutive failed live-verify probes against a ready
   * sandbox runtime (verifySandboxPreviewHealth). A single failed
   * probe is not evidence of a crash — the verify requires sustained
   * failure across a window AND a dead preview pid before flipping a
   * ready runtime to failed. Reset on every healthy probe. Optional:
   * runtimes created before this field existed read as undefined,
   * which the verify treats as no failures recorded.
   */
  healthFailureCount?: number;
  /** Timestamp of the first failure in the current verify window. */
  healthFailureSince?: number | null;
  /**
   * Round 15 (C1): consecutive live-verify rounds whose liveness
   * check itself was UNREADABLE (verifySandboxPreviewHealth). An
   * unreadable verdict is not evidence of death and never counts
   * toward conviction — but a thermometer that stays broken is
   * itself surfaced in the log after a few rounds. Reset whenever a
   * round produces a readable verdict or a healthy probe.
   */
  healthLivenessUnreadableCount?: number;
  /**
   * Round 16 (C2): consecutive live-verify rounds whose EXTERNAL
   * probe failed generically (verifySandboxPreviewHealth). Unlike
   * healthFailureCount, this accounting is NOT reset by alive or
   * unreadable verdict rounds — a dead preview address fails every
   * round while the server stays alive, and that sustained external
   * failure is exactly the recreation trigger's evidence. Reset
   * only by a genuinely healthy probe (or at a recreation launch,
   * so the fresh address earns its own window).
   */
  healthExternalFailureCount?: number;
  /** Timestamp of the first external failure in the current window. */
  healthExternalFailureSince?: number | null;
  /**
   * Round 16 (C2): sandbox recreations performed for this runtime
   * (verifySandboxPreviewHealth's gated repair for a verifiably
   * dead preview address). Capped per session — see
   * PREVIEW_RECREATION_MAX_PER_SESSION in sandbox-runtime.ts.
   */
  healthRecreationCount?: number;
  /** Timestamp of the last recreation launch (cooldown gate). */
  healthLastRecreationAt?: number | null;
  /** A recreation is currently in flight (detached from the verify). */
  healthRecreationInFlight?: boolean;
  /**
   * The package manager the sandbox start resolved, recorded by
   * startSandboxPreview so a recreation re-runs the start with the
   * same manager instead of re-deriving it.
   */
  packageManager?: string;
  /**
   * How the sandbox serves this project (serve-mode.ts): "dev"
   * (the framework's dev server) or "production-build" (a
   * production build served by `next start` — large Next.js
   * projects whose dev server starves the sandbox). Resolved by
   * the sandbox branch at start and recorded here so a recreation
   * re-runs the start with the same serve mode instead of
   * re-deriving it. Optional: runtimes created before this field
   * existed read as undefined, which every consumer treats as
   * "dev".
   */
  serveMode?: PreviewServeMode;
  /**
   * The production build command for serveMode
   * "production-build" (the project's declared build script via
   * `<pm> run build`, or `<pm> exec next build` when it declares
   * none), recorded with the serve mode so a recreation rebuilds
   * before it re-serves. Null in dev mode.
   */
  buildCommand?: string | null;
}

interface PreviewStartInput {
  workspaceId: string;
  userId: string;
  framework?: string;
  command?: string;
  packageManager?: string;
  /**
   * Project-configured environment (e.g. Clerk keys resolved from the
   * project's secret store by the web app). Only the Clerk subset is
   * ever extracted — see extractClerkEnv. Merged BELOW workspace
   * .env/.env.local, which keep Next.js dev precedence.
   */
  projectEnv?: Record<string, string>;
  /**
   * Bypass the reuse-a-healthy-runtime optimization and always tear
   * down + restart. Used by explicit restart (the user asked for a
   * fresh dev server, not a no-op).
   */
  forceRestart?: boolean;
}

/**
 * Typed preview error codes. These map runtime failures to actionable
 * states instead of surfacing a meaningless "Preview unavailable".
 */
export type PreviewErrorCode =
  | "preview_package_manager_missing"
  | "preview_command_not_found"
  | "preview_dev_server_failed"
  | "preview_workspace_not_found"
  | "preview_port_never_ready"
  | "preview_address_unreachable"
  | "preview_spawn_error"
  | "preview_no_free_port"
  | "preview_port_conflict"
  | "preview_no_dev_command"
  | "preview_dependency_install_failed"
  | "preview_build_failed"
  | "preview_root_route_missing"
  | "preview_clerk_config_error"
  | "preview_auth_config_error";

export class PreviewError extends Error {
  readonly code: PreviewErrorCode;
  readonly diagnostic: PreviewDiagnostic;
  constructor(code: PreviewErrorCode, message: string, diagnostic: Partial<PreviewDiagnostic> = {}) {
    super(message);
    this.name = "PreviewError";
    this.code = code;
    this.diagnostic = {
      command: diagnostic.command ?? null,
      cwd: diagnostic.cwd ?? null,
      exitCode: diagnostic.exitCode ?? null,
      packageManager: diagnostic.packageManager ?? null,
      pathSearched: diagnostic.pathSearched ?? null,
      runtimeNodePath: diagnostic.runtimeNodePath ?? null,
      suggestedRemediation: diagnostic.suggestedRemediation ?? null,
      ...diagnostic,
    } as PreviewDiagnostic;
  }
}

export interface PreviewDiagnostic {
  command: string | null;
  cwd: string | null;
  exitCode: number | null;
  packageManager: string | null;
  pathSearched: string | null;
  runtimeNodePath: string | null;
  suggestedRemediation: string | null;
  [key: string]: unknown;
}

const MAX_LOG_LINES = 500;
const HEALTH_PROBE_INTERVAL_MS = 1000;
const HEALTH_PROBE_TIMEOUT_MS = 60_000; // 60s to start
const PORT_RANGE_START = 4100;
const PORT_RANGE_END = 4200;

const runtimes = new Map<string, PreviewRuntime>();

// ─── Port allocation ───────────────────────────────────────────────

const usedPorts = new Set<number>();

/** True when nothing is bound to `port` on `host` right now. */
export function isPortFree(port: number, host: string): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const test = createTcpServer();
    test.once("error", () => resolvePromise(false));
    test.once("listening", () => {
      test.close(() => resolvePromise(true));
    });
    test.listen(port, host);
  });
}

/**
 * Poll until `port` accepts a bind on `host` — i.e. no process owns it —
 * up to timeoutMs. Returns false while still occupied.
 */
async function waitForPortFree(
  port: number,
  host: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isPortFree(port, host)) return true;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
  }
  return isPortFree(port, host);
}

/**
 * Allocate a preview port that is actually bindable — not merely absent
 * from the in-process usedPorts set.
 *
 * The old allocator trusted usedPorts alone: after a terminal-server
 * restart the set is empty while orphaned dev servers still hold
 * 4100-4200. `next dev --port <p>` then auto-increments ("Port 4100 is
 * in use, trying 4101") and the runtime kept pointing at the squatter —
 * the health probe and the iframe proxy both talked to the wrong
 * process, which is how a dead port could read "Preview ready" while
 * serving "Cannot GET /".
 */
export async function allocateFreePort(): Promise<number> {
  const bindHost = previewBindHost();
  for (let port = PORT_RANGE_START; port <= PORT_RANGE_END; port++) {
    if (usedPorts.has(port)) continue;
    // The child binds `bindHost`; the probe and proxy reach the server
    // via 127.0.0.1. A squatter on either interface makes the port
    // unsafe to hand out — skip it.
    if (!(await isPortFree(port, bindHost))) continue;
    if (bindHost !== "127.0.0.1" && !(await isPortFree(port, "127.0.0.1"))) continue;
    usedPorts.add(port);
    return port;
  }
  throw new PreviewError(
    "preview_no_free_port",
    `No free preview ports available in range ${PORT_RANGE_START}-${PORT_RANGE_END}`,
  );
}

function releasePort(port: number): void {
  usedPorts.delete(port);
}

/**
 * Extract the port a dev server actually bound from one output line.
 * Covers the two truthful announcements:
 *   Next.js : "⚠ Port 4100 is in use, trying 4101 instead."
 *   Next/Vite/…: "- Local:   http://localhost:4101" / "➜  Local:  http://127.0.0.1:5174/"
 * Returns null when the line carries no bound-port information.
 */
export function detectBoundPort(line: string): number | null {
  const trying = /port\s+\d+\s+is\s+in\s+use,?\s+trying\s+(\d{2,5})/i.exec(line);
  if (trying) return Number(trying[1]);
  // Host may be a name, IPv4, or bracketed IPv6 — the port is the last
  // ":digits" before the path/end.
  const local = /\bLocal:\s+https?:\/\/[\w.\-[\]:]+:(\d{2,5})(?:[/?]|$)/i.exec(line);
  if (local) return Number(local[1]);
  return null;
}

/**
 * Retarget the runtime when the dev server announces a bound port
 * different from the allocated one — `next dev` auto-increments on
 * EADDRINUSE instead of failing. Keeping runtime.port on the squatter
 * would route the probe and the iframe proxy to the wrong process.
 *
 * If the announced port is already allocated to another preview, the
 * child landed on a foreign dev server — adopting it would serve
 * another workspace's app (tenant crossover), so fail instead.
 */
export function adoptBoundPort(runtime: PreviewRuntime, bound: number): void {
  if (bound === runtime.port) return;
  if (bound < 1024 || bound > 65535) return;
  if (runtime.status !== "starting" && runtime.status !== "ready") return;
  if (usedPorts.has(bound)) {
    runtime.status = "failed";
    runtime.errorCode = "preview_port_conflict";
    runtime.error =
      `Dev server bound port ${bound}, which is already allocated to ` +
      "another preview runtime. Restart preview to allocate a fresh port.";
    pushLog(runtime, `[preview] Port conflict — dev server bound ${bound}, already allocated to another workspace`);
    return;
  }
  pushLog(
    runtime,
    `[preview] Allocated port ${runtime.port} was taken — dev server ` +
      `actually bound ${bound}; retargeting runtime and proxy`,
  );
  releasePort(runtime.port);
  usedPorts.add(bound);
  runtime.port = bound;
}

// ─── Robust PATH construction ──────────────────────────────────────
//
// A Railway service is non-interactive: there is no .bashrc, .profile, or
// NVM initialization. The child process PATH must be constructed from
// known runtime locations so that node/pnpm/npm are always discoverable.
//
// Order (prepended, deduplicated, empty entries ignored):
//   1. NODE_BIN_DIR override (optional — validated to exist)
//   2. Directory containing process.execPath (the running Node's bin dir)
//   3. Project-local node_modules/.bin (workspace dev binaries)
//   4. Existing process.env.PATH (preserved, never replaced)

/**
 * Build a robust PATH for a preview child process. Never replaces the
 * existing PATH — prepends known-good directories and deduplicates.
 */
export function buildChildPath(root: string): string {
  const entries: string[] = [];

  // 1. NODE_BIN_DIR override (optional). Validate it exists; never
  //    silently prepend a dead path.
  const nodeBinDir = process.env.NODE_BIN_DIR;
  if (nodeBinDir) {
    try {
      if (existsSync(nodeBinDir) && statSync(nodeBinDir).isDirectory()) {
        entries.push(resolve(nodeBinDir));
      }
    } catch {
      // dead path — skip
    }
  }

  // 2. Directory containing the running Node executable. This is where
  //    corepack-managed pnpm/npm shims live on a node:22 image.
  const runtimeNodeDir = dirname(process.execPath);
  entries.push(runtimeNodeDir);

  // 3. Project-local node_modules/.bin — workspace dev binaries.
  const projectBin = join(root, "node_modules", ".bin");
  entries.push(projectBin);

  // 4. Existing PATH — preserved, never replaced.
  const existingPath = process.env.PATH ?? "";
  if (existingPath) {
    entries.push(...existingPath.split(PATH_DELIMITER).filter(Boolean));
  }

  // Deduplicate (preserve first occurrence order), drop empties.
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const e of entries) {
    const norm = e.replace(/\/+$/, "");
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      deduped.push(norm);
    }
  }
  return deduped.join(PATH_DELIMITER);
}

// ─── Package manager resolution ────────────────────────────────────

interface ResolvedPackageManager {
  /** The executable to spawn (e.g. "pnpm", "/usr/local/bin/pnpm"). */
  executable: string;
  /** True if the executable was found on PATH. */
  found: boolean;
  /** The PATH that was searched. */
  pathSearched: string;
}

/**
 * Resolve the package manager executable for a workspace. Does NOT assume
 * pnpm exists — verifies it is discoverable on the constructed PATH.
 *
 * Resolution order for pnpm:
 *   1. Direct `pnpm` on PATH (corepack shim on node images)
 *   2. corepack pnpm shim via `corepack pnpm`
 *
 * For npm/yarn: direct lookup on PATH.
 */
export function resolvePackageManager(
  pm: string,
  root: string,
): ResolvedPackageManager {
  const childPath = buildChildPath(root);
  const isWin = process.platform === "win32";

  // Try direct lookup of the package manager on the constructed PATH.
  const direct = lookupExecutable(pm, childPath, isWin);
  if (direct) {
    return { executable: pm, found: true, pathSearched: childPath };
  }

  // For pnpm, try the corepack shim as a fallback.
  if (pm === "pnpm") {
    const corepack = lookupExecutable("corepack", childPath, isWin);
    if (corepack) {
      return { executable: "corepack", found: true, pathSearched: childPath };
    }
  }

  return { executable: pm, found: false, pathSearched: childPath };
}

/**
 * Check whether an executable exists on a given PATH-style string.
 * Returns the resolved path if found, null otherwise.
 */
function lookupExecutable(name: string, pathStr: string, isWin: boolean): string | null {
  const dirs = pathStr.split(PATH_DELIMITER).filter(Boolean);
  const candidates = isWin
    ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name]
    : [name];
  for (const dir of dirs) {
    for (const cand of candidates) {
      const full = join(dir, cand);
      try {
        if (existsSync(full)) {
          // On Windows, .cmd/.bat are fine. On Unix, check executable bit.
          if (!isWin) {
            const st = statSync(full);
            if (!(st.mode & 0o111)) continue; // not executable
          }
          return full;
        }
      } catch {
        // ignore
      }
    }
  }
  return null;
}

function redactDiagnosticText(value: unknown): string {
  return String(value ?? "")
    .replace(/(token|secret|password|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
    .slice(-4000);
}

// ─── Clerk configuration validation ────────────────────────────────
//
// The preview runtime must not inherit the terminal-server's process.env.
// A stale, rotated, or malformed terminal-server CLERK_SECRET_KEY can make
// the preview's Clerk middleware crash with a 500.
//
// Workspace .env files are loaded explicitly into the isolated preview env so
// Next.js does not accidentally prefer a terminal-server value.
//
// These validators run BEFORE spawning the dev server so we surface a
// truthful, deterministic configuration error instead of a generic
// 60-second "Dev server did not become healthy" timeout.

interface ClerkValidationResult {
  ok: boolean;
  reason: string | null;
  /** Whether the workspace project uses Clerk at all. */
  usesClerk: boolean;
}

/**
 * Detect whether the workspace project uses Clerk by checking package.json
 * for @clerk/nextjs, @clerk/backend, or @clerk/clerk-sdk-node.
 */
function workspaceUsesClerk(root: string): boolean {
  const pkgJsonPath = join(root, "package.json");
  if (!existsSync(pkgJsonPath)) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf-8"));
    const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
    return Boolean(
      deps["@clerk/nextjs"] ||
      deps["@clerk/backend"] ||
      deps["@clerk/clerk-sdk-node"] ||
      deps["@clerk/remix"],
    );
  } catch {
    return false;
  }
}

/**
 * Clean an env value: trim whitespace, newlines, and surrounding quotes
 * that can sneak in from copy-paste or Railway variable editing.
 */
function cleanEnvValue(value: string | undefined): string {
  if (!value) return "";
  let v = value.trim();
  // Strip surrounding quotes (single or double)
  if (
    (v.startsWith('"') && v.endsWith('"')) ||
    (v.startsWith("'") && v.endsWith("'"))
  ) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

/**
 * Compute a short SHA-256 fingerprint of a secret for safe logging.
 * Never log the full key value.
 */
function fingerprintSecret(value: string): string {
  if (!value) return "none";
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

/**
 * Validate the Clerk configuration that will reach the preview runtime.
 *
 * Checks:
 *   1. If the workspace uses Clerk, CLERK_SECRET_KEY must be present.
 *   2. CLERK_SECRET_KEY must start with sk_test_ or sk_live_ (not pk_).
 *   3. CLERK_SECRET_KEY must not equal the publishable key.
 *   4. NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY (or CLERK_PUBLISHABLE_KEY fallback)
 *      must be present.
 *   5. Values are cleaned of whitespace/newlines/quotes.
 *
 * Returns a validation result with `ok` and a human-readable `reason`.
 * Also returns `usesClerk` so the caller can skip validation for non-Clerk
 * projects.
 */
export function validateClerkConfig(
  env: Record<string, string>,
  root: string,
): ClerkValidationResult {
  const usesClerk = workspaceUsesClerk(root);
  if (!usesClerk) {
    return { ok: true, reason: null, usesClerk: false };
  }

  const secretKey = cleanEnvValue(env.CLERK_SECRET_KEY);
  const publishableKey = cleanEnvValue(
    env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ?? env.CLERK_PUBLISHABLE_KEY,
  );

  if (!secretKey) {
    return {
      ok: false,
      reason:
        "CLERK_SECRET_KEY is missing. The workspace uses @clerk/nextjs but " +
        "no secret key was found in the preview runtime environment. " +
        "Add it to the workspace .env.local or configure it in the preview env.",
      usesClerk: true,
    };
  }

  if (!secretKey.startsWith("sk_test_") && !secretKey.startsWith("sk_live_")) {
    // Check if it's a publishable key accidentally in the secret slot
    if (secretKey.startsWith("pk_test_") || secretKey.startsWith("pk_live_")) {
      return {
        ok: false,
        reason:
          "CLERK_SECRET_KEY contains a publishable key (pk_*) instead of a " +
          "secret key (sk_*). Swap the values — the secret key must start " +
          "with sk_test_ or sk_live_.",
        usesClerk: true,
      };
    }
    return {
      ok: false,
      reason:
        `CLERK_SECRET_KEY has an unexpected prefix "${secretKey.slice(0, 8)}". ` +
        "Clerk secret keys must start with sk_test_ or sk_live_.",
      usesClerk: true,
    };
  }

  if (publishableKey && secretKey === publishableKey) {
    return {
      ok: false,
      reason:
        "CLERK_SECRET_KEY and NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY are " +
        "identical. The secret key and publishable key must be different " +
        "values from the same Clerk instance.",
      usesClerk: true,
    };
  }

  if (!publishableKey) {
    return {
      ok: false,
      reason:
        "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY is missing. The workspace uses " +
        "@clerk/nextjs which requires NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY " +
        "(or CLERK_PUBLISHABLE_KEY as fallback) in the preview environment.",
      usesClerk: true,
    };
  }

  if (
    !publishableKey.startsWith("pk_test_") &&
    !publishableKey.startsWith("pk_live_")
  ) {
    return {
      ok: false,
      reason:
        `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY has an unexpected prefix ` +
        `"${publishableKey.slice(0, 8)}". Clerk publishable keys must ` +
        "start with pk_test_ or pk_live_.",
      usesClerk: true,
    };
  }

  // Check for test/live mismatch (test secret + live publishable or vice versa)
  const secretIsLive = secretKey.startsWith("sk_live_");
  const publishableIsLive = publishableKey.startsWith("pk_live_");
  if (secretIsLive !== publishableIsLive) {
    return {
      ok: false,
      reason:
        `Clerk key environment mismatch: CLERK_SECRET_KEY is ` +
        `${secretIsLive ? "live" : "test"} but ` +
        `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY is ` +
        `${publishableIsLive ? "live" : "test"}. Both keys must be ` +
        "from the same Clerk environment (both test or both live).",
      usesClerk: true,
    };
  }

  return { ok: true, reason: null, usesClerk: true };
}

/**
 * Build a redacted fingerprint of the Clerk env for safe logging.
 * Never includes the full key value — only prefix + length + hash.
 */
export function fingerprintClerkEnv(
  env: Record<string, string>,
): Record<string, unknown> {
  const secret = cleanEnvValue(env.CLERK_SECRET_KEY);
  const publishable = cleanEnvValue(
    env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ?? env.CLERK_PUBLISHABLE_KEY,
  );
  return {
    CLERK_SECRET_KEY: {
      present: Boolean(secret),
      prefix: secret ? secret.slice(0, 8) : null,
      length: secret.length,
      fingerprint: fingerprintSecret(secret),
    },
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: {
      present: Boolean(publishable),
      prefix: publishable ? publishable.slice(0, 8) : null,
      length: publishable.length,
      fingerprint: fingerprintSecret(publishable),
    },
  };
}

// ─── Project env resolution (Clerk) ────────────────────────────────
//
// Since PR #444 the preview child inherits ONLY the allowlisted container
// vars plus the workspace's own .env/.env.local. That isolation is
// deliberate (a user workspace must never inherit the terminal server's
// production secrets), but it leaves Clerk workspaces with no way to get
// their own keys when the container clone has no .env.local.
//
// The web app resolves the project's configured Clerk keys from its
// secret store and passes them as `projectEnv` on preview start. Only
// the Clerk subset is ever extracted — everything else stays out of the
// child process. Merge precedence (lowest → highest):
//   container allowlist < project secrets < workspace .env < .env.local
// which mirrors Next.js dev semantics: local files win.

/**
 * Extract the Clerk subset from an arbitrary env map (e.g. decrypted
 * project secrets). Maps CLERK_PUBLISHABLE_KEY to
 * NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY when the latter is absent, cleans
 * values, and drops empties. Never includes non-Clerk keys.
 */
export function extractClerkEnv(
  source: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  const secret = cleanEnvValue(source.CLERK_SECRET_KEY);
  if (secret) out.CLERK_SECRET_KEY = secret;
  const publishable = cleanEnvValue(
    source.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ?? source.CLERK_PUBLISHABLE_KEY,
  );
  if (publishable) out.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = publishable;
  return out;
}

/**
 * Resolve the project-level env for a preview spawn: project secrets
 * first, then the workspace's own .env/.env.local on top.
 *
 * An empty (or whitespace-only) value in the workspace files is a
 * placeholder, not an intentional unset — it must never clobber a real
 * project secret. A non-empty workspace value still wins, preserving the
 * documented precedence (project secrets < .env < .env.local).
 */
export function resolvePreviewProjectEnv(
  projectEnv: Record<string, string> | undefined,
  workspaceRoot: string,
): Record<string, string> {
  const merged: Record<string, string> = {
    ...extractClerkEnv(projectEnv ?? {}),
  };
  for (const [key, value] of Object.entries(loadWorkspaceEnv(workspaceRoot))) {
    if (cleanEnvValue(value) === "" && key in merged) continue;
    merged[key] = value;
  }
  return merged;
}

/**
 * Stable fingerprint of the resolved Clerk project env, for change
 * detection. Safe to log — it's a hash, never the values.
 */
export function fingerprintProjectEnv(env: Record<string, string>): string {
  const subset = extractClerkEnv(env);
  const keys = Object.keys(subset).sort();
  if (keys.length === 0) return "none";
  return createHash("sha256")
    .update(keys.map((k) => `${k}=${subset[k]}`).join("\n"))
    .digest("hex")
    .slice(0, 16);
}

/**
 * Decide whether an existing preview runtime can be reused instead of
 * torn down and restarted. Only when it is healthy (ready/starting),
 * its process is still alive, and the resolved Clerk env is
 * byte-identical to what it started with. A null stored fingerprint
 * (pre-upgrade runtime) never matches — it takes the full restart path.
 */
export function shouldReuseRuntime(
  existing: Pick<PreviewRuntime, "status" | "clerkEnvFingerprint" | "process">,
  newFingerprint: string,
): boolean {
  if (!existing.clerkEnvFingerprint) return false;
  if (existing.status !== "ready" && existing.status !== "starting") return false;
  const proc = existing.process;
  if (!proc || proc.exitCode !== null || proc.killed) return false;
  return existing.clerkEnvFingerprint === newFingerprint;
}

async function installWorkspaceDependencies(
  root: string,
  packageManager: string,
  executable: string,
): Promise<void> {  if (!existsSync(join(root, "package.json")) || packageManager === "npx") return;

  const args = executable === "corepack"
    ? ["pnpm", "install", "--prefer-offline"]
    : ["install", "--prefer-offline"];
  if (packageManager === "pnpm" && existsSync(join(root, "pnpm-lock.yaml"))) {
    args.push("--frozen-lockfile");
  }

  const childPath = buildChildPath(root);
  const nodeBinDir = process.env.NODE_BIN_DIR?.trim();
  const env: Record<string, string> = {
    ...buildPreviewEnv(loadWorkspaceEnv(root)),
    PATH: nodeBinDir ? `${nodeBinDir}${PATH_DELIMITER}${childPath}` : childPath,
    NODE_ENV: "development",
    NPM_CONFIG_IGNORE_WORKSPACE_ROOT_CHECK: "true",
  };

  const resolvedExecutable = lookupExecutable(executable, childPath, process.platform === "win32") ?? executable;
  assertHostExecutionPermitted("preview.install");
  try {
    await execFileAsync(resolvedExecutable, args, {
      cwd: root,
      env,
      timeout: 300_000,
      maxBuffer: 8 * 1024 * 1024,
      shell: process.platform === "win32"
        ? (process.env.ComSpec ?? process.env.COMSPEC ?? `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\cmd.exe`)
        : false,
    });
  } catch (error) {
    const failure = error as { code?: number | string; message?: string; stdout?: string; stderr?: string };
    const command = `${resolvedExecutable} ${args.join(" ")}`;
    const stderr = redactDiagnosticText(failure.stderr);
    const stdout = redactDiagnosticText(failure.stdout);
    const failureMessage = redactDiagnosticText(failure.message);
    const exitCode = typeof failure.code === "number" ? failure.code : null;
    throw new PreviewError(
      "preview_dependency_install_failed",
      `Dependency install failed${exitCode === null ? "" : ` (exit ${exitCode})`}: ${stderr || stdout || failureMessage || "unknown error"}`,
      {
        command,
        cwd: root,
        packageManager,
        exitCode,
        stderr,
        stdout,
        suggestedRemediation: "Repair the workspace dependency store and retry preview startup.",
      },
    );
  }
}

// ─── Framework detection ───────────────────────────────────────────

interface FrameworkInfo {
  framework: string;
  command: string;
  packageManager: string;
  /**
   * The project's declared `scripts.build`, when package.json has
   * one. Read by detection so the production-build serve mode can
   * run the project's own build chain (serve-mode.ts); null when
   * the project declares none (or detection was caller-supplied).
   */
  buildScript: string | null;
}

function detectFramework(root: string): FrameworkInfo {
  const pkgJsonPath = join(root, "package.json");
  const hasPkgJson = existsSync(pkgJsonPath);
  const hasNextConfig =
    existsSync(join(root, "next.config.ts")) ||
    existsSync(join(root, "next.config.js")) ||
    existsSync(join(root, "next.config.mjs"));
  const hasViteConfig =
    existsSync(join(root, "vite.config.ts")) ||
    existsSync(join(root, "vite.config.js"));
  const hasIndexHtml = existsSync(join(root, "index.html"));

  let packageManager = "pnpm";
  if (existsSync(join(root, "pnpm-lock.yaml"))) packageManager = "pnpm";
  else if (existsSync(join(root, "yarn.lock"))) packageManager = "yarn";
  else if (existsSync(join(root, "package-lock.json"))) packageManager = "npm";

  // Read package.json scripts for dev command
  let devScript: string | null = null;
  let buildScript: string | null = null;
  let declaredPm: string | null = null;
  if (hasPkgJson) {
    try {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf-8"));
      devScript = pkg?.scripts?.dev ?? null;
      buildScript =
        typeof pkg?.scripts?.build === "string" ? pkg.scripts.build : null;
      // packageManager field (e.g. "pnpm@9.15.0") takes precedence
      if (typeof pkg?.packageManager === "string") {
        const m = pkg.packageManager.match(/^([a-z]+)/i);
        if (m) declaredPm = m[1].toLowerCase();
      }
    } catch {
      // ignore parse errors
    }
  }
  if (declaredPm) packageManager = declaredPm;

  if (hasNextConfig || (hasPkgJson && devScript?.includes("next dev"))) {
    // Run `next dev` directly with the allocated port via $PORT placeholder.
    // We bypass the project's dev script because it may hardcode a port
    // (e.g. "next dev --turbo -p 3001") which would conflict with the
    // PreviewManager's allocated port. Using `--port $PORT` ensures the
    // preview always binds to the port we probe for health checks.
    // `--turbopack` is added explicitly to match the default Next.js 16 dev
    // experience; older Next.js versions ignore unknown flags gracefully.
    const nextBin = `${packageManager} exec next`;
    return {
      framework: "nextjs",
      command: `${nextBin} dev --port $PORT --hostname ${previewBindHost()}`,
      packageManager,
      buildScript,
    };
  }

  if (hasViteConfig || (hasPkgJson && devScript?.includes("vite"))) {
    return { framework: "vite", command: `${packageManager} dev`, packageManager, buildScript };
  }

  if (hasIndexHtml && !hasPkgJson) {
    return { framework: "static", command: "npx --yes serve -s . -l $PORT", packageManager: "npx", buildScript };
  }

  if (hasPkgJson && devScript) {
    return { framework: "node", command: `${packageManager} dev`, packageManager, buildScript };
  }

  // Fallback: static server if index.html exists
  if (hasIndexHtml) {
    return { framework: "static", command: "npx --yes serve -s . -l $PORT", packageManager: "npx", buildScript };
  }

  return { framework: "unknown", command: "", packageManager, buildScript };
}

// ─── Health probing ────────────────────────────────────────────────

/**
 * Result of a health probe. Distinguishes:
 *   - healthy: server is running and responding
 *   - auth_config_error: server booted but Clerk/auth config is broken (500)
 *   - not_ready: server not responding yet
 */
interface HealthProbeResult {
  healthy: boolean;
  /** If the server returned a 500 with auth-related error text. */
  authConfigError: boolean;
  /** The HTTP status code if the server responded. */
  status: number | null;
  /** Snippet of the response body if status >= 400 (redacted). */
  bodySnippet: string | null;
  /** The process answered, but the preview entry route returned 404. */
  rootRouteMissing: boolean;
}

export async function probeHealth(
  port: number | (() => number),
  timeoutMs: number,
): Promise<HealthProbeResult> {
  // Accept a resolver so the probe follows a port the dev server moved
  // to (adoptBoundPort) instead of polling the squatter that took the
  // allocated port.
  const currentPort = () => (typeof port === "function" ? port() : port);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`http://127.0.0.1:${currentPort()}/`, {
        signal: AbortSignal.timeout(3000),
      });
      if (resp.ok) {
        return { healthy: true, authConfigError: false, status: resp.status, bodySnippet: null, rootRouteMissing: false };
      }
      if (resp.status === 404) {
        // A running process is not a usable website preview when its root
        // route is missing. This is the source of the visible "Cannot GET /"
        // state; keep it truthful instead of marking the runtime ready.
        return {
          healthy: false,
          authConfigError: false,
          status: resp.status,
          bodySnippet: "The preview server returned 404 for /. A website preview must serve its entry route at /.",
          rootRouteMissing: true,
        };
      }
      // 5xx — server booted but something is broken. Capture the body
      // to detect Clerk/auth config errors vs. generic server errors.
      if (resp.status >= 500) {
        const body = await resp.text().catch(() => "");
        const bodySnippet = redactDiagnosticText(body.slice(0, 2000));
        const isAuthError = detectAuthConfigError(body);
        if (isAuthError) {
          return {
            healthy: false,
            authConfigError: true,
            status: resp.status,
            bodySnippet,
            rootRouteMissing: false,
          };
        }
      }
    } catch {
      // Not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, HEALTH_PROBE_INTERVAL_MS));
  }
  return { healthy: false, authConfigError: false, status: null, bodySnippet: null, rootRouteMissing: false };
}

/**
 * Detect whether an error response body indicates an authentication
 * configuration failure (Clerk, Auth.js, etc.) rather than a generic
 * server crash. This lets the health check surface a truthful
 * "auth config broken" error instead of a generic timeout.
 */
function detectAuthConfigError(body: string): boolean {
  const lower = body.toLowerCase();
  // Clerk-specific error patterns
  if (lower.includes("clerk") && lower.includes("secret")) return true;
  if (lower.includes("secret-key-invalid")) return true;
  if (lower.includes("handshake token verification failed")) return true;
  if (lower.includes("clerk_secret_key")) return true;
  if (lower.includes("publishable key") && lower.includes("clerk")) return true;
  // Generic auth config patterns
  if (lower.includes("auth") && lower.includes("config")) return true;
  if (lower.includes("missing") && lower.includes("secret") && lower.includes("key")) return true;
  return false;
}

// ─── Log buffer ────────────────────────────────────────────────────

function pushLog(runtime: PreviewRuntime, line: string): void {
  runtime.logs.push(line);
  if (runtime.logs.length > MAX_LOG_LINES) {
    runtime.logs.splice(0, runtime.logs.length - MAX_LOG_LINES);
  }
  // Round 15 (C5): mirror the preview machinery's own verdict lines
  // to the terminal service's stdout, so they survive in the service
  // logs (Railway) across restarts. Until now every [preview] line —
  // including the live verify's per-round reasoning — lived only in
  // this per-runtime memory ring and died with the runtime object,
  // which starved the round-13/14/15 diagnoses of exactly the
  // evidence that would have settled them. Only [preview]-prefixed
  // lines are mirrored: the dev server's own output (pushed raw and
  // as [stderr]) stays ring-only, so stdout gains the verdicts
  // without inheriting the guest's noise.
  if (line.startsWith("[preview]")) {
    console.info(line);
  }
}

/** pushLog for the sandbox preview branch (sandbox-runtime.ts). */
export function pushPreviewLog(runtime: PreviewRuntime, line: string): void {
  pushLog(runtime, line);
}

// ─── Sandbox preview support (Phase 2 lifecycle) ────────────────────
//
// Registered once at server boot with the workspace executor + the
// sandbox provider. Null (the default, and every pre-Phase-2
// deployment) means the sandbox branch can never be taken and every
// preview behaves exactly as before.

let sandboxPreviewSupport: SandboxPreviewSupport | null = null;

export function registerSandboxPreviewSupport(
  support: SandboxPreviewSupport | null,
): void {
  sandboxPreviewSupport = support;
}

/**
 * The proxy's upstream for a workspace (internal, same-process only).
 * The sandbox variant carries the provider origin + traffic token —
 * this value must never be serialized into a response or a log.
 */
export function getPreviewUpstream(workspaceId: string): PreviewUpstream | undefined {
  return runtimes.get(workspaceId)?.upstream;
}

/**
 * Extend a sandbox preview's provider session (called by the proxy
 * while traffic flows, throttled there). Fire-and-forget: a failed
 * extension never fails a preview request.
 */
export function extendSandboxUpstreamSession(
  upstream: Extract<PreviewUpstream, { kind: "sandbox" }>,
  timeoutMs: number,
): void {
  const provider = sandboxPreviewSupport?.provider;
  if (!provider?.extendTimeout) return;
  void provider.extendTimeout(upstream.sandboxId, timeoutMs).catch(() => {});
}

/**
 * Format process output for a failure diagnostic without cutting an error
 * through the middle of a line. The runtime log is already a bounded ring;
 * keep a useful tail of complete, individually-redacted lines from both
 * stdout and stderr.
 */
export function formatPreviewDiagnostic(logs: readonly string[]): string {
  const maxLines = 200;
  const maxChars = 16_000;
  const lines = logs
    .slice(-maxLines)
    .map((line) => redactDiagnosticText(line))
    .filter(Boolean);

  const selected: string[] = [];
  let chars = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    const nextChars = chars + line.length + (selected.length > 0 ? 1 : 0);
    if (nextChars > maxChars) break;
    selected.unshift(line);
    chars = nextChars;
  }
  return selected.join("\n");
}

// ─── Public API ────────────────────────────────────────────────────

export function getPreview(workspaceId: string): PreviewRuntime | undefined {
  return runtimes.get(workspaceId);
}

export function getPreviewStatus(workspaceId: string): {
  status: PreviewStatus;
  port: number | null;
  framework: string | null;
  command: string | null;
  startedAt: number | null;
  lastHealthCheck: number | null;
  error: string | null;
  errorCode: PreviewErrorCode | null;
  serveMode: PreviewServeMode | null;
  logs: string[];
} {
  const rt = runtimes.get(workspaceId);
  if (!rt) {
    return {
      status: "stopped",
      port: null,
      framework: null,
      command: null,
      startedAt: null,
      lastHealthCheck: null,
      error: null,
      errorCode: null,
      serveMode: null,
      logs: [],
    };
  }
  return {
    status: rt.status,
    port: rt.port,
    framework: rt.framework,
    command: rt.command,
    startedAt: rt.startedAt,
    lastHealthCheck: rt.lastHealthCheck,
    error: rt.error,
    errorCode: rt.errorCode,
    serveMode: rt.serveMode ?? "dev",
    logs: [...rt.logs],
  };
}

export function getPreviewLogs(workspaceId: string, lines = 100): string[] {
  const rt = runtimes.get(workspaceId);
  if (!rt) return [];
  return rt.logs.slice(-lines);
}

/**
 * The sandbox branch of startPreview (design note §3.3). Project
 * facts come from the volume, exactly as the host path reads them;
 * everything execution-shaped happens inside the sandbox via
 * sandbox-runtime.ts. Error surfaces mirror the host path's typed
 * PreviewErrors so callers cannot tell the branches apart except by
 * behavior.
 */
async function startSandboxPreviewBranch(
  support: SandboxPreviewSupport,
  args: {
    input: PreviewStartInput;
    ws: WorkspaceDescriptor;
    projectEnv: Record<string, string>;
    newFingerprint: string;
    storedClerkEnv: Record<string, string> | null;
  },
): Promise<PreviewRuntime> {
  const { input, ws } = args;
  const workspaceId = input.workspaceId;

  // Framework/command detection runs BEFORE the reuse check below:
  // the serve-mode resolution (serve-mode.ts) depends on it, and
  // reuse must not hand back a runtime serving in the wrong mode.
  // Detection is read-only volume facts, so hoisting it changes no
  // behavior for the paths that used to detect after the check.
  // A caller-supplied framework+command is respected verbatim —
  // the serve-mode rule only ever rewrites the command THIS
  // detection produced.
  const callerSuppliedCommand = Boolean(input.framework && input.command);
  const detected =
    input.framework && input.command
      ? {
          framework: input.framework,
          command: input.command,
          packageManager: input.packageManager ?? "pnpm",
          buildScript: null,
        }
      : detectFramework(ws.root);

  // Serve mode (serve-mode.ts): a large Next.js project is served
  // from a production build (`next build` + `next start`) instead
  // of `next dev`, whose compile/watch load starves the sandbox
  // (live proof 2026-11-19: renders, then unreachable at +2–3 min
  // while the dev process lives). The decision is logged into the
  // runtime's preserved logs, where the user can see both the mode
  // and its trade-off (edits need a preview restart to appear).
  let serveMode: PreviewServeMode = "dev";
  let buildCommand: string | null = null;
  let serveDecisionLog: string | null = null;
  if (!callerSuppliedCommand && detected.framework === "nextjs") {
    const fileCount = countProjectFiles(ws.root);
    serveMode = resolvePreviewServeMode(detected.framework, fileCount);
    if (serveMode === "production-build") {
      buildCommand = nextProductionBuildCommand(
        detected.packageManager,
        detected.buildScript,
      );
      detected.command = nextProductionStartCommand(
        detected.packageManager,
        previewBindHost(),
      );
      serveDecisionLog =
        `[preview] Large Next.js project (${fileCount} files, threshold ` +
        `${PREVIEW_PROD_BUILD_FILE_THRESHOLD}) — preview will run a production ` +
        `build and serve it with next start instead of next dev; edits need a ` +
        `preview restart to appear`;
    }
  }
  const actualCommand = detected.command
    ? detected.command.replace("$PORT", String(SANDBOX_PREVIEW_PORT))
    : detected.command;

  // Reuse a healthy sandbox runtime whose resolved env is unchanged
  // (the host path's shouldReuseRuntime keys on a live child process;
  // a sandbox runtime's liveness is its ready status + upstream).
  const existing = runtimes.get(workspaceId);
  const preservedLogs = existing?.logs ?? [];
  const branchLogs = serveDecisionLog
    ? [...preservedLogs, serveDecisionLog]
    : preservedLogs;
  const configMatches =
    !existing ||
    ((input.framework === undefined || input.framework === existing.framework) &&
      (input.command === undefined || input.command === existing.command));
  // A runtime serving in a different mode than this start resolves
  // is not reusable either: a project that crossed the size
  // threshold since its dev-mode start must come back as a
  // production build, not be handed its starving dev server again.
  // Runtimes from before the field existed read as "dev".
  const serveModeMatches = !existing || (existing.serveMode ?? "dev") === serveMode;
  // A `starting` runtime is reusable only while its start could
  // still legitimately be in flight: younger than the sandbox
  // health-probe window. An older `starting` runtime is wedged —
  // the probe that could resolve its state launches only after the
  // blocked first start returns, so it can never leave `starting`
  // on its own — and returning it verbatim poisons every later
  // start for the workspace (live failure 2026-11-15: the retry
  // produced zero sandbox activity because it was handed the first
  // attempt's stuck runtime). Fall through instead: the teardown
  // below stops it and a fresh runtime starts.
  // The freshness window is sized by the EXISTING runtime's serve
  // mode (health-fix, 2026-11-19): a production-build start
  // legitimately sits in `starting` through install (≤900 s) +
  // build (≤900 s) + its health window (300 s), so the dev-sized
  // probe window judged healthy in-flight production starts wedged
  // and tore them down. Dev/static keep the existing window.
  const startingFreshWindowMs =
    (existing?.serveMode ?? "dev") === "production-build"
      ? SANDBOX_INSTALL_TIMEOUT_MS +
        SANDBOX_PREVIEW_BUILD_TIMEOUT_MS +
        PREVIEW_PROD_HEALTH_PROBE_TIMEOUT_MS
      : SANDBOX_HEALTH_PROBE_TIMEOUT_MS;
  const startingIsFresh =
    existing?.status === "starting" &&
    existing.startedAt !== null &&
    Date.now() - existing.startedAt < startingFreshWindowMs;
  if (
    !input.forceRestart &&
    existing &&
    configMatches &&
    serveModeMatches &&
    existing.upstream?.kind === "sandbox" &&
    (existing.status === "ready" || startingIsFresh) &&
    existing.clerkEnvFingerprint === args.newFingerprint
  ) {
    return existing;
  }
  if (existing) {
    await stopPreviewAndWait(workspaceId);
  }

  if (!detected.command) {
    throw new PreviewError(
      "preview_no_dev_command",
      `Cannot determine dev command for framework: ${detected.framework}`,
      { cwd: ws.root, packageManager: detected.packageManager },
    );
  }

  // Clerk validation over the fully resolved env, as on the host
  // path — a broken project config surfaces truthfully here instead
  // of as a 60-second sandbox probe timeout.
  const validationEnv: Record<string, string> = {
    ...buildPreviewEnv(args.projectEnv),
    PORT: String(SANDBOX_PREVIEW_PORT),
    HOSTNAME: "0.0.0.0",
    NODE_ENV: "development",
  };
  if (
    !validationEnv.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY &&
    validationEnv.CLERK_PUBLISHABLE_KEY
  ) {
    validationEnv.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = cleanEnvValue(
      validationEnv.CLERK_PUBLISHABLE_KEY,
    );
  }
  const clerkValidation = validateClerkConfig(validationEnv, ws.root);
  if (!clerkValidation.ok) {
    const err = new PreviewError(
      "preview_clerk_config_error",
      clerkValidation.reason ?? "Clerk configuration is invalid",
      {
        cwd: ws.root,
        suggestedRemediation:
          "Provide both keys for this project — via its Studio project " +
          "secrets, the workspace .env.local, or the terminal-server " +
          "Railway env. Check that CLERK_SECRET_KEY starts with sk_test_ " +
          "or sk_live_, NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY starts with " +
          "pk_test_ or pk_live_, both are from the same Clerk environment, " +
          "and neither has whitespace or quotes.",
      },
    );
    const failedRuntime: PreviewRuntime = {
      workspaceId,
      userId: input.userId,
      projectId: ws.projectId,
      process: null,
      port: SANDBOX_PREVIEW_PORT,
      framework: detected.framework,
      command: actualCommand,
      status: "failed",
      startedAt: Date.now(),
      lastHealthCheck: null,
      clerkEnvFingerprint: args.newFingerprint,
      clerkProjectEnv: args.storedClerkEnv,
      error: err.message,
      errorCode: err.code,
      serveMode,
      buildCommand,
      logs: [
        ...branchLogs,
        `[preview] Clerk configuration error: ${err.message}`,
      ],
    };
    runtimes.set(workspaceId, failedRuntime);
    throw err;
  }

  const runtime: PreviewRuntime = {
    workspaceId,
    userId: input.userId,
    projectId: ws.projectId,
    process: null,
    port: SANDBOX_PREVIEW_PORT,
    framework: detected.framework,
    command: actualCommand,
    status: "starting",
    startedAt: Date.now(),
    lastHealthCheck: null,
    clerkEnvFingerprint: args.newFingerprint,
    clerkProjectEnv: args.storedClerkEnv,
    error: null,
    errorCode: null,
    serveMode,
    buildCommand,
    logs: [...branchLogs],
  };
  runtimes.set(workspaceId, runtime);
  notifyPreviewStartRegistered(workspaceId);

  try {
    return await startSandboxPreview({
      support,
      runtime,
      ws,
      framework: detected.framework,
      command: actualCommand,
      packageManager: detected.packageManager,
      serveMode,
      buildCommand,
      travelingEnv: buildSandboxTravelingEnv(input.projectEnv),
    });
  } catch (err) {
    if (runtime.status === "starting") {
      runtime.status = "failed";
      runtime.errorCode = "preview_dev_server_failed";
      runtime.error = err instanceof Error ? err.message : String(err);
    }
    throw err;
  }
}

export async function startPreview(input: PreviewStartInput): Promise<PreviewRuntime> {
  const { workspaceId, userId } = input;

  // Sandbox dispatch (Phase 2 lifecycle, design note §3.3): when the
  // workspace executor is available for this user, the dev server
  // runs inside the workspace's sandbox — nothing executes on the
  // host, so the host-execution guard below does not apply. The
  // dispatch sits at the first of the three guard sites (start,
  // install, spawn); the sandbox branch returns before the other two.
  const support = sandboxPreviewSupport;
  const sandboxAvailable = support?.executor.isAvailableFor(userId) ?? false;

  // Preview runs workspace-defined commands (`bash -c <command>`, package
  // lifecycle scripts) directly on the host. Closed in production until a
  // verified sandbox exists; checked before any state is touched.
  if (!sandboxAvailable) {
    assertHostExecutionPermitted("preview.start");
  }

  // Verify workspace ownership
  const ws = getWorkspace(workspaceId);
  if (!ws) {
    throw new PreviewError(
      "preview_workspace_not_found",
      `Workspace not found: ${workspaceId}`,
      { cwd: null },
    );
  }
  if (ws.userId !== userId) throw new Error("Forbidden");
  if (!ws.ready) throw new Error("Workspace not ready");

  // Resolve the project env BEFORE touching any existing runtime, so a
  // healthy runtime whose env is unchanged can be reused instead of
  // torn down. Precedence: project secrets < .env < .env.local.
  const clerkProjectEnv = extractClerkEnv(input.projectEnv ?? {});
  const projectEnv = resolvePreviewProjectEnv(input.projectEnv, ws.root);
  const newFingerprint = fingerprintProjectEnv(projectEnv);
  const storedClerkEnv =
    Object.keys(clerkProjectEnv).length > 0 ? clerkProjectEnv : null;

  if (sandboxAvailable && support) {
    return startSandboxPreviewBranch(support, {
      input,
      ws,
      projectEnv,
      newFingerprint,
      storedClerkEnv,
    });
  }

  // Stop existing runtime if any — wait for the process to exit so
  // the port is released before we try to rebind. A healthy runtime
  // whose resolved env is unchanged is reused as-is (no disruptive
  // restart) — unless the caller forced a restart or the requested
  // framework/command differs from what is running. Anything else
  // takes the full stop + start path.
  const existing = runtimes.get(workspaceId);
  const preservedLogs = existing?.logs ?? [];
  const configMatches =
    !existing ||
    ((input.framework === undefined || input.framework === existing.framework) &&
      (input.command === undefined || input.command === existing.command));
  if (
    !input.forceRestart &&
    existing &&
    configMatches &&
    shouldReuseRuntime(existing, newFingerprint)
  ) {
    return existing;
  }
  if (existing) {
    await stopPreviewAndWait(workspaceId);
  }

  // Detect framework
  const detected = input.framework && input.command
    ? {
        framework: input.framework,
        command: input.command,
        packageManager: input.packageManager ?? "pnpm",
        buildScript: null,
      }
    : detectFramework(ws.root);

  if (!detected.command) {
    const err = new PreviewError(
      "preview_no_dev_command",
      `Cannot determine dev command for framework: ${detected.framework}`,
      { cwd: ws.root, packageManager: detected.packageManager },
    );
    throw err;
  }

  // Resolve the package manager BEFORE spawning. If it is genuinely
  // unavailable, fail with a typed error — never surface a bare exit 127.
  let resolvedPackageManager: ResolvedPackageManager | null = null;
  if (detected.packageManager !== "npx") {
    const resolved = resolvePackageManager(detected.packageManager, ws.root);
    if (!resolved.found) {
      const err = new PreviewError(
        "preview_package_manager_missing",
        `Package manager "${detected.packageManager}" not found on PATH. ` +
          `The terminal-server image must have it installed (corepack for pnpm).`,
        {
          packageManager: detected.packageManager,
          pathSearched: resolved.pathSearched,
          runtimeNodePath: process.execPath,
          cwd: ws.root,
          suggestedRemediation:
            "Ensure the Dockerfile runner stage runs `corepack enable && corepack prepare pnpm@9.15.0 --activate`, " +
            "or set NODE_BIN_DIR to a directory containing the package manager.",
        },
      );
      // Record a failed runtime so the status endpoint can report it.
      const port = await allocateFreePort();
      const runtime: PreviewRuntime = {
        workspaceId,
        userId,
        projectId: ws.projectId,
        process: null,
        port,
        framework: detected.framework,
        command: detected.command,
        status: "failed",
        startedAt: Date.now(),
        lastHealthCheck: null,
        clerkEnvFingerprint: newFingerprint,
        clerkProjectEnv: storedClerkEnv,
        upstream: { kind: "host", port },
        error: err.message,
        errorCode: err.code,
        logs: [
          `[preview] Package manager "${detected.packageManager}" not found on PATH`,
          `[preview] PATH searched: ${resolved.pathSearched}`,
          `[preview] Runtime Node: ${process.execPath}`,
          `[preview] Suggested: ${err.diagnostic.suggestedRemediation}`,
        ],
      };
      runtimes.set(workspaceId, runtime);
      releasePort(port);
      throw err;
    }
    resolvedPackageManager = resolved;
  }

  const port = await allocateFreePort();

  // Build the actual command, replacing $PORT with the allocated port
  const actualCommand = detected.command.replace("$PORT", String(port));

  // Construct a robust, non-interactive PATH. The child must not depend on
  // .bashrc / .profile / NVM init — a Railway service is non-interactive.
  const childPath = buildChildPath(ws.root);

  // Bind host follows the parent terminal-server's own resolved policy —
  // see previewBindHost() / ../network-bind.ts.
  // Project env (project secrets, then workspace .env/.env.local) is
  // merged over the allowlisted container vars — never the reverse.
  const env: Record<string, string> = {
    ...buildPreviewEnv(projectEnv),
    PATH: childPath,
    PORT: String(port),
    HOSTNAME: previewBindHost(),
    // Override NODE_ENV=production (inherited from Railway) to development
    // for the dev server. Next.js warns about non-standard NODE_ENV values
    // and pnpm skips devDependencies when NODE_ENV=production.
    NODE_ENV: "development",
    // Allow pnpm to add deps to the workspace root if Next.js auto-installs
    // TypeScript deps during dev server startup. Without this, pnpm rejects
    // the auto-install with ERR_PNPM_ADDING_TO_ROOT.
    NPM_CONFIG_IGNORE_WORKSPACE_ROOT_CHECK: "true",
  };

  // Service users on Railway often lack nvm-installed Node/pnpm in PATH.
  // Prepend the Node bin directory so package manager binaries are found.
  const nodeBinDir = process.env.NODE_BIN_DIR?.trim();
  if (nodeBinDir) {
    env.PATH = `${nodeBinDir}${env.PATH ? ":" + env.PATH : ""}`;
  }

  // For Next.js, set PORT and HOSTNAME
  if (detected.framework === "nextjs") {
    env.PORT = String(port);
    env.HOSTNAME = previewBindHost();
  }

  // ─── Clerk env normalization ──────────────────────────────────────
  // The terminal-server may have CLERK_PUBLISHABLE_KEY but not
  // NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY (the var name @clerk/nextjs
  // expects). Map it so the preview runtime gets the right var.
  // Also clean whitespace/newlines/quotes that sneak in from Railway
  // variable editing or copy-paste.
  if (
    !env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY &&
    env.CLERK_PUBLISHABLE_KEY
  ) {
    env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = cleanEnvValue(env.CLERK_PUBLISHABLE_KEY);
  }
  if (env.CLERK_SECRET_KEY) {
    env.CLERK_SECRET_KEY = cleanEnvValue(env.CLERK_SECRET_KEY);
  }
  if (env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY) {
    env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = cleanEnvValue(env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY);
  }

  // ─── Clerk config validation ─────────────────────────────────────
  // Validate BEFORE spawning so we surface a truthful configuration
  // error instead of a 60-second timeout masking a Clerk 500.
  const clerkValidation = validateClerkConfig(env, ws.root);
  if (!clerkValidation.ok) {
    const err = new PreviewError(
      "preview_clerk_config_error",
      clerkValidation.reason ?? "Clerk configuration is invalid",
      {
        cwd: ws.root,
        suggestedRemediation:
          "Provide both keys for this project — via its Studio project " +
          "secrets, the workspace .env.local, or the terminal-server " +
          "Railway env. Check that CLERK_SECRET_KEY starts with sk_test_ " +
          "or sk_live_, NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY starts with " +
          "pk_test_ or pk_live_, both are from the same Clerk environment, " +
          "and neither has whitespace or quotes.",
      },
    );
    const failedPort = await allocateFreePort();
    const fingerprint = fingerprintClerkEnv(env);
    const failedRuntime: PreviewRuntime = {
      workspaceId,
      userId,
      projectId: ws.projectId,
      process: null,
      port: failedPort,
      framework: detected.framework,
      command: actualCommand,
      status: "failed",
      startedAt: Date.now(),
      lastHealthCheck: null,
      clerkEnvFingerprint: newFingerprint,
      clerkProjectEnv: storedClerkEnv,
      upstream: { kind: "host", port: failedPort },
      error: err.message,
      errorCode: err.code,
      logs: [
        ...preservedLogs,
        `[preview] Clerk configuration error: ${err.message}`,
        `[preview] Clerk env fingerprint: ${JSON.stringify(fingerprint)}`,
        `[preview] Suggested: ${err.diagnostic.suggestedRemediation}`,
      ],
    };
    runtimes.set(workspaceId, failedRuntime);
    releasePort(failedPort);
    throw err;
  }

  const runtime: PreviewRuntime = {
    workspaceId,
    userId,
    projectId: ws.projectId,
    process: null,
    port,
    framework: detected.framework,
    command: actualCommand,
    status: "starting",
    startedAt: Date.now(),
    lastHealthCheck: null,
    clerkEnvFingerprint: newFingerprint,
    clerkProjectEnv: storedClerkEnv,
    upstream: { kind: "host", port },
    error: null,
    errorCode: null,
    logs: [...preservedLogs],
  };

  runtimes.set(workspaceId, runtime);
  notifyPreviewStartRegistered(workspaceId);

  // Dependency install runs AFTER registration (C3/C4 async start):
  // it is the host path's one legitimately long phase, and with the
  // runtime registered the accepted start has already returned
  // "starting" — callers poll this runtime to its verdict instead of
  // holding one request open for the whole install. A failure flips
  // the registered runtime to failed with the typed code (mirroring
  // the sandbox branch's catch) instead of dying as a bare HTTP
  // error on a request the caller may already have lost.
  if (resolvedPackageManager) {
    try {
      await installWorkspaceDependencies(
        ws.root,
        detected.packageManager,
        resolvedPackageManager.executable,
      );
    } catch (err) {
      if (runtime.status === "starting") {
        runtime.status = "failed";
        runtime.errorCode = "preview_dependency_install_failed";
        runtime.error = err instanceof Error ? err.message : String(err);
        pushLog(runtime, `[preview] Dependency install failed: ${runtime.error}`);
      }
      releasePort(port);
      throw err;
    }
  }

  // A stop (or a superseding start) that landed while the install
  // ran owns this workspace now — never spawn over it.
  if (runtimes.get(workspaceId) !== runtime || runtime.status !== "starting") {
    pushLog(runtime, `[preview] Start superseded during dependency install — not spawning`);
    releasePort(port);
    return runtime;
  }

  // Parse command into shell + args
  const isWin = process.platform === "win32";
  const shell = isWin ? "powershell.exe" : "bash";
  const shellArgs = isWin
    ? ["-NoProfile", "-Command", actualCommand]
    : ["-c", actualCommand];

  pushLog(runtime, `[preview] Starting ${detected.framework} on port ${port}: ${actualCommand}`);
  pushLog(runtime, `[preview] PATH: ${childPath}`);
  pushLog(runtime, `[preview] Runtime Node: ${process.execPath}`);

  // Log a redacted fingerprint of the Clerk env so we can diagnose
  // which key the runtime received without ever logging the full value.
  if (clerkValidation.usesClerk) {
    const fingerprint = fingerprintClerkEnv(env);
    pushLog(runtime, `[preview] Clerk env fingerprint: ${JSON.stringify(fingerprint)}`);
  }

  assertHostExecutionPermitted("preview.spawn");
  const child = spawn(shell, shellArgs, {
    cwd: ws.root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });

  runtime.process = child;

  child.stdout?.on("data", (data: Buffer) => {
    const lines = data.toString("utf-8").split("\n").filter(Boolean);
    for (const line of lines) {
      pushLog(runtime, line);
      // Dev servers that auto-increment on EADDRINUSE (next dev: "Port
      // 4100 is in use, trying 4101") announce the port they actually
      // bound — retarget the runtime so the probe and proxy never point
      // at the squatter on the allocated port.
      const bound = detectBoundPort(line);
      if (bound) adoptBoundPort(runtime, bound);
    }
  });

  child.stderr?.on("data", (data: Buffer) => {
    const lines = data.toString("utf-8").split("\n").filter(Boolean);
    for (const line of lines) {
      pushLog(runtime, `[stderr] ${line}`);
      const bound = detectBoundPort(line);
      if (bound) adoptBoundPort(runtime, bound);
    }
  });

  child.on("exit", (code, signal) => {
    pushLog(runtime, `[preview] Process exited: code=${code} signal=${signal}`);
    if (runtime.status !== "stopped" && runtime.status !== "failed") {
      // Map exit 127 to a typed, actionable error.
      if (code === 127) {
        runtime.errorCode = "preview_command_not_found";
        runtime.error =
          `Command not found (exit 127): "${actualCommand}". ` +
          `The package manager or dev binary is not on the child PATH. ` +
          `PATH: ${childPath}`;
      } else {
        runtime.errorCode = "preview_dev_server_failed";
        const recentOutput = formatPreviewDiagnostic(runtime.logs);
        runtime.error = [
          `Dev server process exited (code=${code}, signal=${signal})`,
          recentOutput ? `Recent output:\n${recentOutput}` : "",
        ].filter(Boolean).join("\n");
      }
      runtime.status = "failed";
    }
    runtime.process = null;
    releasePort(runtime.port);
  });

  child.on("error", (err) => {
    pushLog(runtime, `[preview] Spawn error: ${err.message}`);
    runtime.status = "failed";
    runtime.errorCode = "preview_spawn_error";
    runtime.error = err.message;
    runtime.process = null;
    releasePort(runtime.port);
  });

  // Health probe in background — don't block the response. The resolver
  // follows runtime.port so a dev server that announced a different
  // bound port (auto-increment) is probed where it actually listens.
  probeHealth(() => runtime.port, HEALTH_PROBE_TIMEOUT_MS)
    .then((result) => {
      runtime.lastHealthCheck = Date.now();
      if (result.healthy && runtime.status === "starting") {
        runtime.status = "ready";
        pushLog(runtime, `[preview] Health check passed — ready on port ${runtime.port}`);
      } else if (result.rootRouteMissing && runtime.status === "starting") {
        runtime.status = "failed";
        runtime.errorCode = "preview_root_route_missing";
        runtime.error = [
          "The preview server is running, but GET / returned 404 (Cannot GET /).",
          "The detected dev server does not expose the project entry route at /.",
          "Fix the project's dev command or serve index.html from the root, then restart preview.",
        ].join(" ");
        pushLog(runtime, `[preview] Root route missing (HTTP ${result.status})`);
      } else if (result.authConfigError && runtime.status === "starting") {
        // Server booted but Clerk/auth config is broken — surface the
        // real error, not a generic timeout.
        runtime.status = "failed";
        runtime.errorCode = "preview_auth_config_error";
        runtime.error = [
          `Dev server booted but returned a ${result.status} with an ` +
            "authentication configuration error.",
          result.bodySnippet
            ? `Response body:\n${result.bodySnippet}`
            : "",
          "This is NOT a generic preview failure. The Clerk secret key " +
            "or publishable key is invalid, stale, or mismatched. Check " +
            "the Clerk env fingerprint in the preview logs and update " +
            "the keys in the terminal-server Railway env or workspace " +
            ".env.local.",
        ].filter(Boolean).join("\n");
        pushLog(runtime, `[preview] Auth config error (HTTP ${result.status})`);
        if (result.bodySnippet) {
          pushLog(runtime, `[preview] ${result.bodySnippet.slice(0, 500)}`);
        }
      } else if (!result.healthy && runtime.status === "starting") {
        runtime.status = "failed";
        runtime.errorCode = "preview_port_never_ready";
        runtime.error = `Dev server did not become healthy within ${HEALTH_PROBE_TIMEOUT_MS / 1000}s`;
        pushLog(runtime, `[preview] Health check failed — timeout`);
      }
    })
    .catch(() => {
      if (runtime.status === "starting") {
        runtime.status = "failed";
        runtime.errorCode = "preview_port_never_ready";
        runtime.error = "Health check threw an error";
      }
    });

  return runtime;
}

export function stopPreview(workspaceId: string): void {
  const rt = runtimes.get(workspaceId);
  if (!rt) return;

  // Sandbox branch: no host process or port. The kill is async; the
  // status flips now and the provider call completes in the
  // background (this sync stopper is the cleanup path).
  if (rt.upstream?.kind === "sandbox" && sandboxPreviewSupport) {
    rt.status = "stopped";
    void stopSandboxPreview(sandboxPreviewSupport, rt).catch(() => {});
    return;
  }

  rt.status = "stopped";
  if (rt.process) {
    const proc = rt.process;
    const pid = proc.pid;
    try {
      // Kill the entire process group (negative PID) so child processes
      // (pnpm → next dev) are also terminated.
      if (pid) process.kill(-pid, "SIGTERM");
    } catch {
      try { proc.kill("SIGTERM"); } catch {}
    }
    // Force kill after 5s
    setTimeout(() => {
      try { if (pid) process.kill(-pid, "SIGKILL"); } catch {}
      try { proc.kill("SIGKILL"); } catch {}
    }, 5000);
    rt.process = null;
  }
  releasePort(rt.port);
  pushLog(rt, "[preview] Stopped");
}

/**
 * Stop a preview and wait for the process to actually exit so the port
 * is released. Use this before rebinding to the same port.
 */
export async function stopPreviewAndWait(workspaceId: string): Promise<void> {
  const rt = runtimes.get(workspaceId);
  if (!rt) return;

  // Sandbox branch: kill the detached dev server in the sandbox.
  // No host port exists, so the port-release wait below is skipped.
  if (rt.upstream?.kind === "sandbox" && sandboxPreviewSupport) {
    rt.status = "stopped";
    await stopSandboxPreview(sandboxPreviewSupport, rt).catch(() => {});
    pushLog(rt, "[preview] Stopped (sandbox)");
    return;
  }

  rt.status = "stopped";
  if (rt.process) {
    const proc = rt.process;
    const pid = proc.pid;
    const exitPromise = new Promise<void>((resolve) => {
      proc.once("exit", () => resolve());
      setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch {}
        // Also try killing the process group
        try { if (pid) process.kill(-pid, "SIGKILL"); } catch {}
      }, 5000);
      setTimeout(resolve, 7000);
    });
    try {
      // Kill the entire process group (negative PID) so child processes
      // (pnpm → next dev) are also terminated, not just the shell.
      if (pid) process.kill(-pid, "SIGTERM");
    } catch {
      // Fallback: kill just the process
      try { proc.kill("SIGTERM"); } catch {}
    }
    rt.process = null;
    await exitPromise;
  }
  // The tracked child exiting does not guarantee the port is free — a
  // detached grandchild (pnpm → next dev) can keep it bound, and that
  // squatter would then be re-allocated to the next preview and serve
  // it the wrong app. Wait briefly for the OS to release it; if an
  // orphan survives, allocateFreePort will simply skip this port.
  const port = rt.port;
  if (await waitForPortFree(port, previewBindHost(), 5000)) {
    pushLog(rt, `[preview] Port ${port} released`);
  } else {
    pushLog(rt, `[preview] Port ${port} still bound after stop — an orphaned process may still own it`);
  }
  releasePort(port);
  pushLog(rt, "[preview] Stopped (waited for exit)");
}

// ─── Async start accept (C3/C4) ────────────────────────────────────
// A preview start's synchronous phase legitimately runs for minutes
// (sandbox provision ~298 s; dependency install up to the 900 s
// SANDBOX_INSTALL_TIMEOUT_MS budget), while every budget above this
// module is shorter: the web route's prepare (180 s) and start
// (330 s) calls run serially in front of it, and the Studio panel's
// start POST aborts at 330 s. The 502/524 the panel showed was the
// EXPECTED outcome of a slow-but-healthy start — and when the
// panel's request died it stopped polling, so a start that finished
// a minute later never surfaced.
//
// startPreviewAccepted splits the start at its natural seam: the
// fast, synchronous validation (host-exec guard, workspace
// existence/ownership/readiness, framework + Clerk validation) still
// runs — and still throws — before anything is registered, exactly
// as startPreview does today, so fast failures keep their HTTP error
// semantics. The accept resolves as soon as the "starting" runtime
// is REGISTERED (both branches register before their long phases:
// the sandbox branch before provision/install/launch, the host
// branch before its dependency install); the long phase then
// completes in the background and the runtime itself carries the
// verdict — ready, or failed with the typed error the branch's own
// catch records. Callers poll getPreviewStatus, which was always
// the honest channel. If the flight settles before registration
// (a reuse hit, or a fast validation failure), the accept settles
// with it, result or error alike.

const startAcceptsInFlight = new Map<string, Promise<PreviewRuntime>>();
const startRegistrationWaiters = new Map<string, Set<() => void>>();

/** Called by both start branches the moment a "starting" runtime lands. */
function notifyPreviewStartRegistered(workspaceId: string): void {
  const waiters = startRegistrationWaiters.get(workspaceId);
  if (!waiters) return;
  startRegistrationWaiters.delete(workspaceId);
  for (const resolve of waiters) resolve();
}

function waitForPreviewStartRegistration(workspaceId: string): Promise<void> {
  const existing = runtimes.get(workspaceId);
  if (existing && existing.status === "starting") return Promise.resolve();
  return new Promise<void>((resolve) => {
    const waiters = startRegistrationWaiters.get(workspaceId) ?? new Set<() => void>();
    waiters.add(resolve);
    startRegistrationWaiters.set(workspaceId, waiters);
  });
}

/**
 * Start a preview, resolving as soon as the start is ACCEPTED (the
 * "starting" runtime registered) instead of when it completes.
 * Single-flight per workspace, mirroring verifyPreviewHealth: a
 * second accept while a start is in flight joins the same flight
 * rather than launching a second provision/install. Background
 * completion is logged; a background failure is recorded on the
 * runtime by the start branches themselves, so nothing is swallowed.
 */
export function startPreviewAccepted(input: PreviewStartInput): Promise<PreviewRuntime> {
  const { workspaceId } = input;
  const inFlight = startAcceptsInFlight.get(workspaceId);
  if (inFlight) return inFlight;

  const flight = startPreview(input);
  const accept = Promise.race([
    flight,
    waitForPreviewStartRegistration(workspaceId).then(() => {
      const runtime = runtimes.get(workspaceId);
      if (runtime) return runtime;
      // Registration fired for a runtime that has already been
      // replaced — the flight's own settlement is the truth.
      return flight;
    }),
  ]);
  startAcceptsInFlight.set(workspaceId, accept);
  // The map entry lives until the FLIGHT settles (not the accept):
  // a caller arriving while the background phase still runs joins
  // this accept instead of launching a second start. The handlers
  // also log the background outcome — a late background failure is
  // recorded on the runtime by the start branches themselves, so
  // nothing is swallowed and nothing rejects unhandled.
  flight.then(
    (runtime) => {
      if (startAcceptsInFlight.get(workspaceId) === accept) {
        startAcceptsInFlight.delete(workspaceId);
      }
      console.info(
        `[preview] Background start settled workspace=${workspaceId} status=${runtime.status}`,
      );
    },
    (err: unknown) => {
      if (startAcceptsInFlight.get(workspaceId) === accept) {
        startAcceptsInFlight.delete(workspaceId);
      }
      console.warn(
        `[preview] Background start failed workspace=${workspaceId}: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    },
  );
  return accept;
}

export async function restartPreview(
  workspaceId: string,
  projectEnv?: Record<string, string>,
): Promise<PreviewRuntime> {
  const rt = runtimes.get(workspaceId);
  if (!rt) throw new Error("No preview runtime to restart");

  rt.status = "restarting";
  pushLog(rt, "[preview] Restarting...");

  // Stop current process and wait for it to actually exit so the port
  // is released before we try to rebind. A 1-second delay is not enough
  // for Next.js/Turbopack to release the port — it causes EADDRINUSE.
  await stopPreviewAndWait(workspaceId);

  // Wait for the port to actually be free. The OS may hold the socket
  // in TIME_WAIT even after the process exits — and a detached
  // grandchild can keep it bound indefinitely.
  const port = rt.port;
  if (await waitForPortFree(port, previewBindHost(), 5000)) {
    pushLog(rt, `[preview] Port ${port} is free`);
  } else {
    pushLog(rt, `[preview] Port ${port} never freed up — allocation will skip it if still bound`);
  }

  // Start again with same config. A freshly provided projectEnv wins;
  // otherwise reuse the env this runtime was started with, so an
  // explicit restart never silently drops the resolved Clerk keys.
  // forceRestart bypasses the reuse-a-healthy-runtime optimization —
  // an explicit restart always means a fresh dev server. The start
  // leg goes through the async accept (C3/C4): the stop phase above
  // stays synchronous and bounded, and the fresh start's long phase
  // completes in the background under the new "starting" runtime.
  //
  // Production-build exception (live failure 2026-11-20): a
  // production-build runtime's stored command is the SERVE command
  // (`next start`), not a dev command. Passing framework+command
  // back verbatim marks the start caller-supplied, and the sandbox
  // branch then skips serve-mode resolution entirely — the restart
  // came back serveMode "dev" with no build step, and launched
  // `next start` in a sandbox whose `.next` build is sandbox-local
  // output (never on the volume, and absent in any fresh sandbox or
  // after an interrupted first build): Next died instantly with
  // "Could not find a production build in the '.next' directory"
  // and the probe convicted the guest at the dev-sized 120 s
  // window. For a production-build runtime, omit framework/command
  // so the restart re-runs detection + serve-mode resolution and
  // rebuilds before it re-serves, exactly like a fresh start.
  const productionBuild = (rt.serveMode ?? "dev") === "production-build";
  return startPreviewAccepted({
    workspaceId,
    userId: rt.userId,
    ...(productionBuild
      ? {}
      : { framework: rt.framework, command: rt.command }),
    packageManager: "pnpm",
    projectEnv: projectEnv ?? rt.clerkProjectEnv ?? undefined,
    forceRestart: true,
  });
}

/**
 * Restart the preview ONLY if the resolved project env changed since
 * the runtime started. Returns whether a restart happened.
 *
 * This is the hook for secret rotation: when the project's configured
 * Clerk keys change, the caller re-resolves them and calls this — the
 * preview is recreated with the new env, without a disruptive restart
 * when nothing changed. When no runtime exists, nothing happens and
 * the caller should start one normally.
 */
export async function ensurePreviewEnv(
  workspaceId: string,
  userId: string,
  projectEnv?: Record<string, string>,
): Promise<{ restarted: boolean; runtime: PreviewRuntime | null }> {
  const ws = getWorkspace(workspaceId);
  if (!ws) {
    throw new PreviewError(
      "preview_workspace_not_found",
      `Workspace not found: ${workspaceId}`,
      { cwd: null },
    );
  }
  if (ws.userId !== userId) throw new Error("Forbidden");
  if (!ws.ready) throw new Error("Workspace not ready");

  const existing = runtimes.get(workspaceId);
  if (!existing) return { restarted: false, runtime: null };

  const newFingerprint = fingerprintProjectEnv(
    resolvePreviewProjectEnv(projectEnv, ws.root),
  );
  if (shouldReuseRuntime(existing, newFingerprint)) {
    return { restarted: false, runtime: existing };
  }

  const runtime = await startPreview({ workspaceId, userId, projectEnv });
  return { restarted: true, runtime };
}

/**
 * Verify that a preview runtime is actually alive — the process
 * exists AND HTTP health check passes. Used by GET /preview to
 * avoid trusting stale DB state.
 *
 * Round 16 follow-up: SINGLE-FLIGHT per workspace. Two drivers
 * call this — the Studio panel's status route (server.ts) and the
 * terminal-side verify sweeper — and nothing used to stop them
 * overlapping. Overlapping rounds interleave their awaits, bank
 * parallel counts for what is really one sustained failure
 * window, and race the C2 recreation gate: the 2026-11-18 live
 * proof produced an "attempt 1 of 2" recreation announcement and
 * a "not recreating yet — cooldown" line in the same second, from
 * two rounds that had both passed the gate's in-flight check
 * before either wrote its bookkeeping. Concurrent callers now
 * share the one in-flight round's promise; the first call after
 * it settles starts a fresh round.
 */
const verifyRoundsInFlight = new Map<string, Promise<boolean>>();

export function verifyPreviewHealth(workspaceId: string): Promise<boolean> {
  const inFlight = verifyRoundsInFlight.get(workspaceId);
  if (inFlight) return inFlight;
  const promise = verifyPreviewHealthRound(workspaceId).finally(() => {
    if (verifyRoundsInFlight.get(workspaceId) === promise) {
      verifyRoundsInFlight.delete(workspaceId);
    }
  });
  verifyRoundsInFlight.set(workspaceId, promise);
  return promise;
}

async function verifyPreviewHealthRound(workspaceId: string): Promise<boolean> {
  const rt = runtimes.get(workspaceId);
  // Sandbox branch: no host process exists; health is probed through
  // the upstream instead of 127.0.0.1 (design note §3.3).
  if (rt?.upstream?.kind === "sandbox" && sandboxPreviewSupport) {
    return verifySandboxPreviewHealth(sandboxPreviewSupport, rt);
  }
  if (!rt || !rt.process || rt.status !== "ready") return false;

  try {
    const resp = await fetch(`http://127.0.0.1:${rt.port}/`, {
      signal: AbortSignal.timeout(3000),
    });
    if (resp.ok) {
      rt.lastHealthCheck = Date.now();
      return true;
    }
    if (resp.status === 404) {
      rt.status = "failed";
      rt.errorCode = "preview_root_route_missing";
      rt.error = "The preview server is running, but GET / returned 404 (Cannot GET /). Fix the project's root entry route and restart preview.";
      pushLog(rt, "[preview] Root route missing during live health check (HTTP 404)");
      return false;
    }
    // Detect auth config errors on live health checks too
    if (resp.status >= 500) {
      const body = await resp.text().catch(() => "");
      if (detectAuthConfigError(body)) {
        rt.status = "failed";
        rt.errorCode = "preview_auth_config_error";
        rt.error =
          `Health check detected an authentication configuration error ` +
          `(HTTP ${resp.status}). The Clerk secret key or publishable ` +
          "key is invalid, stale, or mismatched.";
        pushLog(rt, `[preview] Auth config error detected during health check (HTTP ${resp.status})`);
        return false;
      }
    }
  } catch {
    // Process may have died
  }

  // Process is dead — update status
  rt.status = "failed";
  rt.errorCode = "preview_dev_server_failed";
  rt.error = "Health check failed — process may have crashed";
  return false;
}

// ─── Preview verify sweeper (round 16 follow-up) ───────────────────
// The live verify above was driven ONLY by clients polling the
// preview status endpoint (the Studio panel, ~30 s, and only while
// it sat in its local "ready" state). When the panel left that state
// the rounds stopped entirely and C2's external-failure counter
// could freeze below the recreation gate — the 2026-11-18 live proof
// of PR #1040 froze at 3 of 4 rounds with the span long satisfied.
// The sweeper runs the SAME verifyPreviewHealth on a terminal-side
// interval for every ready runtime, so the accounting advances
// whether or not anyone is polling. It adds no verdict logic:
// C2's thresholds, caps, and cooldown are exactly as shipped.
// See preview-verify-sweeper.ts for the tracking model.

function previewVerifySweepSession(
  rt: PreviewRuntime,
): PreviewVerifySweepSession {
  return {
    workspaceId: rt.workspaceId,
    sandboxId: rt.upstream?.kind === "sandbox" ? rt.upstream.sandboxId : null,
    externalFailureCount: rt.healthExternalFailureCount ?? 0,
  };
}

const previewVerifySweeper: PreviewVerifySweeper = createPreviewVerifySweeper({
  // Rounds start only for runtimes currently "ready" — the same
  // condition the status route applies before verifying.
  listSessions: () => {
    const sessions: PreviewVerifySweepSession[] = [];
    for (const rt of runtimes.values()) {
      if (rt.status === "ready") sessions.push(previewVerifySweepSession(rt));
    }
    return sessions;
  },
  // A session "exists" while its runtime is in the registry (this
  // registry never deletes entries; stop flips status instead, and
  // listSessions above is what ends its rounds).
  getSession: (workspaceId) => {
    const rt = runtimes.get(workspaceId);
    return rt ? previewVerifySweepSession(rt) : undefined;
  },
  verify: (workspaceId) => verifyPreviewHealth(workspaceId),
  log: (workspaceId, line) => {
    const rt = runtimes.get(workspaceId);
    // pushLog mirrors [preview] lines to the service stdout (C5), so
    // the round lands in the service logs AND the runtime's own log
    // ring. If the runtime vanished mid-round, keep the line on
    // stdout directly rather than dropping it.
    if (rt) pushLog(rt, line);
    else console.log(line);
  },
});

/** Start the terminal-side preview verify sweeper (server boot). */
export function startPreviewVerifySweeper(): void {
  previewVerifySweeper.start();
}

/** Stop the preview verify sweeper (tests / shutdown). */
export function stopPreviewVerifySweeper(): void {
  previewVerifySweeper.stop();
}

// ─── Proxy-time servability guard (2026-09-18) ──────────────────────
// The public preview proxy (/preview/:workspaceId) is the last mile to
// the user's eyes, but it only checked the IN-MEMORY runtime status
// ("ready" + port) — never whether the backend is still serving the app.
// When the process on the recorded port stopped serving the entry route
// (a stale/wrong server on the port, a crash between the status check
// and the proxy), the iframe showed the backend's white "Cannot GET /"
// while every badge still said "Preview ready".
//
// The proxy now applies the same entry-route invariant the health probe
// uses: a 404 on / at proxy time flips the runtime to failed and serves
// an honest error page — never the raw backend 404.

/**
 * Whether a proxied request path is the preview entry path.
 * Only the entry document determines "the app loads" — asset 404s
 * (/_next/static/..., /favicon.ico, ...) are normal and must never fail
 * the runtime.
 */
export function isPreviewEntryPath(strippedPath: string): boolean {
  const path = strippedPath.split("?")[0].split("#")[0];
  return path === "" || path === "/";
}

/**
 * Decide what the preview proxy should do with a backend response.
 * A 404 on the entry path means the thing on the preview port is not
 * serving the app — the proxy must not forward that as a ready preview.
 */
export function decideProxiedEntryResponse(
  strippedPath: string,
  backendStatus: number,
): "proxy" | "entry_route_missing" {
  if (backendStatus === 404 && isPreviewEntryPath(strippedPath)) {
    return "entry_route_missing";
  }
  return "proxy";
}

/**
 * Flip a preview runtime to failed because the backend 404'd the entry
 * path at proxy time. Mirrors verifyPreviewHealth's rootRouteMissing flip
 * so every surface (status endpoint, UI badge, proxy) converges on the
 * same truth. Returns true when a runtime was flipped.
 */
export function markPreviewRootRouteMissing(workspaceId: string): boolean {
  const rt = runtimes.get(workspaceId);
  if (!rt || rt.status === "failed" || rt.status === "stopped") return false;
  rt.status = "failed";
  rt.errorCode = "preview_root_route_missing";
  rt.error =
    "The preview server is running, but GET / returned 404 (Cannot GET /). Fix the project's root entry route and restart preview.";
  pushLog(rt, "[preview] Entry route 404 at proxy time — runtime marked failed");
  return true;
}

/**
 * Flip a preview runtime to failed because the backend connection failed
 * at proxy time (the process died between the status check and the
 * proxy). Returns true when a runtime was flipped.
 */
export function markPreviewBackendUnreachable(workspaceId: string): boolean {
  const rt = runtimes.get(workspaceId);
  if (!rt || rt.status === "failed" || rt.status === "stopped") return false;
  rt.status = "failed";
  rt.errorCode = "preview_dev_server_failed";
  rt.error =
    "The preview proxy could not reach the dev server — the process may have crashed. Restart preview to try again.";
  pushLog(rt, "[preview] Backend unreachable at proxy time — runtime marked failed");
  return true;
}

export interface PreviewErrorPageOpts {
  heading: string;
  message: string;
  command?: string | null;
  framework?: string | null;
  errorCode?: string | null;
  workspaceId: string;
}

function escapeHtmlAttr(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Honest, self-contained error page for the preview iframe. Served by the
 * proxy when the backend cannot produce the app — the user sees what
 * happened and what to do, never a bare backend 404. Notifies the Studio
 * parent window so the "Preview ready" badge flips without waiting for
 * the next status poll.
 */
export function buildPreviewErrorPage(opts: PreviewErrorPageOpts): string {
  const heading = escapeHtmlAttr(opts.heading);
  const message = escapeHtmlAttr(opts.message);
  const command = escapeHtmlAttr(opts.command ?? "unknown");
  const framework = escapeHtmlAttr(opts.framework ?? "unknown");
  const errorCode = escapeHtmlAttr(opts.errorCode ?? "preview_error");
  const workspaceId = escapeHtmlAttr(opts.workspaceId);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${heading} — LiTT Preview</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         background: #0a0a0b; color: #e4e4e7; font-family: system-ui, -apple-system, sans-serif; }
  .card { max-width: 560px; margin: 24px; padding: 32px; border: 1px solid #27272a; border-radius: 12px;
          background: #111113; }
  h1 { font-size: 20px; margin: 0 0 12px; color: #fafafa; }
  p { font-size: 14px; line-height: 1.6; color: #a1a1aa; margin: 0 0 16px; }
  .meta { font-size: 12px; color: #71717a; border-top: 1px solid #27272a; padding-top: 16px; }
  .meta div { margin: 4px 0; }
  code { background: #1c1c1f; padding: 2px 6px; border-radius: 4px; font-size: 12px; color: #d4d4d8; }
  .dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: #f59e0b; margin-right: 8px; }
</style>
</head>
<body>
  <div class="card">
    <h1><span class="dot"></span>${heading}</h1>
    <p>${message}</p>
    <p>Restart the preview from Studio — if it still fails, check the preview logs for the dev server output.</p>
    <div class="meta">
      <div>Command: <code>${command}</code></div>
      <div>Framework: <code>${framework}</code> &middot; Error: <code>${errorCode}</code></div>
    </div>
  </div>
  <script>
    try {
      window.parent.postMessage(
        { source: "litt-preview", type: "preview-entry-missing", workspaceId: "${workspaceId}" },
        "*"
      );
    } catch (e) { /* parent unreachable — the page itself is the message */ }
  </script>
</body>
</html>`;
}

/**
 * Stop all previews for a given user (used on workspace cleanup).
 */
export function stopAllPreviewsForUser(userId: string): void {
  for (const [workspaceId, rt] of runtimes) {
    if (rt.userId === userId) {
      stopPreview(workspaceId);
    }
  }
}
