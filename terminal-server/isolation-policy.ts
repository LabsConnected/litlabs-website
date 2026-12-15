/**
 * isolation-policy.ts — fail-closed terminal isolation policy.
 *
 * Pure module: no I/O, no process spawning. Every caller passes in the
 * environment and the Docker probe result, so the policy is trivially
 * testable and cannot be bypassed by an ambient setting.
 *
 * Rules
 * -----
 *   1. A host shell (node-pty directly on the server) is permitted ONLY in
 *      a trusted local environment: see isTrustedLocalEnvironment (explicit
 *      opt-in + loopback bind; NODE_ENV alone is never enough).
 *   2. In production — or on any Railway-hosted service — a host shell is
 *      NEVER permitted. There is deliberately no override variable.
 *   3. In production-like environments, HOST terminal execution fails
 *      closed UNCONDITIONALLY. Docker mode does NOT enable it: Docker
 *      availability is a configuration claim, not proof of isolation, and
 *      no environment variable can override this. Sandbox execution is a
 *      SEPARATE dimension of the verdict (see sandboxExecution below): it
 *      is enabled only by a fresh, green sandbox canary result passed in
 *      programmatically by the caller — never via an env var — and it
 *      NEVER re-enables host execution.
 *   4. In local development, Docker mode is permitted when the Docker
 *      daemon, image and network are present.
 *
 * "docker_enforced" means the server will only start sessions inside the
 * container runtime. It is a configuration/enforcement guarantee, not proof
 * that the container image is escape-proof; that needs runtime validation.
 */

export type TerminalIsolationStatus = "docker_enforced" | "dev_host_shell" | "unsafe";

export interface TerminalIsolationInput {
  /** Normally `process.env`. Injected so tests control it exactly. */
  env: Record<string, string | undefined>;
  /** TERMINAL_USE_DOCKER === "true". */
  useDocker: boolean;
  /** Result of the Docker daemon/image/network probe. */
  dockerAvailable: boolean;
  /** Human-readable probe reason, surfaced in health output. */
  dockerReason?: string;
  /**
   * Optional sandbox verification signal (see
   * {@link TerminalSandboxVerificationInput}). Feeds ONLY the separate
   * sandboxExecution dimension of the verdict; it can never change the
   * host fields above.
   */
  sandbox?: TerminalSandboxVerificationInput;
}

/** Canary states reported by the sandbox verification service. */
export type SandboxVerificationState = "verified" | "failed" | "stale" | "never-run";

/**
 * The sandbox verification signal, passed in programmatically by the
 * caller from the verification service's in-memory canary report. This
 * is the "programmatic check" the header rules always pointed at: the
 * canary result is the ONLY input. No environment variable is read here
 * — in particular LITT_ISOLATION_VERIFIED and friends are local-trust
 * attestations and are never accepted as sandbox proof.
 */
export interface TerminalSandboxVerificationInput {
  /** Sandbox provider name ("e2b", ...); "disabled" or absent = none configured. */
  provider?: string;
  /** State of the latest canary report. */
  state?: SandboxVerificationState;
  /** Convenience mirror of the signal: true only when state is "verified". */
  verified?: boolean;
  /** ISO timestamp the latest canary finished at, or null. */
  checkedAt?: string | null;
  /** ISO timestamp after which a green report stops counting, or null. */
  freshUntil?: string | null;
}

/**
 * The sandbox dimension of the verdict. Deliberately separate from the
 * host fields: `execution: "enabled"` here means commands may run inside
 * the verified sandbox (the HTTP exec route's gate decides per call); it
 * says nothing about host sessions, which stay governed by
 * terminalExecution / mode / status.
 */
export interface TerminalSandboxExecutionVerdict {
  execution: "enabled" | "disabled";
  /** Provider the signal describes ("disabled" when none is configured). */
  provider: string;
  state: SandboxVerificationState | "not-configured";
  checkedAt: string | null;
  freshUntil: string | null;
  reason: string;
}

export interface TerminalIsolationVerdict {
  /** Whether new terminal sessions may be created right now. */
  terminalExecution: "enabled" | "disabled";
  /** How sessions would run when enabled. */
  mode: "docker" | "host" | "none";
  status: TerminalIsolationStatus;
  /** True when the environment is production or Railway-hosted. */
  productionLike: boolean;
  reason: string;
  /**
   * Sandbox execution dimension, computed solely from the optional
   * sandbox input. Host consumers (session gate, PTY spawn) must never
   * read this; it exists for health reporting and the web capability
   * layer's sandbox-aware checks.
   */
  sandboxExecution: TerminalSandboxExecutionVerdict;
}

/**
 * Compute the sandbox dimension from the verification signal. Enabled
 * requires BOTH affirmations from the signal (state "verified" AND
 * verified === true), so a caller cannot light this up with a partial
 * or hand-assembled claim.
 */
export function evaluateSandboxExecution(
  sandbox: TerminalSandboxVerificationInput | undefined,
): TerminalSandboxExecutionVerdict {
  const provider =
    sandbox?.provider && sandbox.provider.length > 0 ? sandbox.provider : "disabled";
  if (provider === "disabled") {
    return {
      execution: "disabled",
      provider,
      state: "not-configured",
      checkedAt: null,
      freshUntil: null,
      reason: "No sandbox provider is configured; sandbox execution is unavailable.",
    };
  }
  const state: SandboxVerificationState = sandbox?.state ?? "never-run";
  const checkedAt = sandbox?.checkedAt ?? null;
  const freshUntil = sandbox?.freshUntil ?? null;
  if (state === "verified" && sandbox?.verified === true) {
    return {
      execution: "enabled",
      provider,
      state,
      checkedAt,
      freshUntil,
      reason:
        `Sandbox execution is verified for provider "${provider}" by a fresh, green canary. ` +
        "Host execution is unaffected and stays governed by the host verdict.",
    };
  }
  return {
    execution: "disabled",
    provider,
    state,
    checkedAt,
    freshUntil,
    reason: `Sandbox execution is not verified for provider "${provider}" (canary state: ${state}).`,
  };
}

/**
 * Variables Railway injects into every deployed service. Any of them means
 * this process is not a developer's machine, whatever NODE_ENV says.
 */
const RAILWAY_MARKERS = [
  "RAILWAY_ENVIRONMENT_ID",
  "RAILWAY_PROJECT_ID",
  "RAILWAY_SERVICE_ID",
  "RAILWAY_GIT_COMMIT_SHA",
] as const;

/** Other hosting platforms the web app / shared tooling may run on. */
const OTHER_HOSTED_MARKERS = ["VERCEL", "VERCEL_ENV", "VERCEL_URL"] as const;

/**
 * Owner-approved two-key operator opt-in (identical names in
 * src/lib/host-execution-guard.ts). Both must be exactly "true".
 */
export const LOCAL_EXECUTION_OPT_IN_VAR = "LITT_LOCAL_EXECUTION_OPT_IN";
/**
 * Operator ATTESTATION that isolation was verified on this machine. It records
 * a claim; it does not create isolation, and no sandbox-verification
 * infrastructure exists yet. Ignored in production-like environments. Becomes
 * a programmatic check when real sandbox verification lands.
 */
export const ISOLATION_VERIFIED_VAR = "LITT_ISOLATION_VERIFIED";
const OPT_IN_VALUE = "true";

export function isLocalExecutionOptedIn(env: Record<string, string | undefined>): boolean {
  return env[LOCAL_EXECUTION_OPT_IN_VAR] === OPT_IN_VALUE && env[ISOLATION_VERIFIED_VAR] === OPT_IN_VALUE;
}

/**
 * Written by the process entrypoint (never by operators) once the real
 * listening address is resolved. Host execution requires it to be loopback,
 * so a dev server reachable over LAN/tailnet/0.0.0.0 can never run commands
 * for whoever can reach it. Absent => unknown => denied.
 */
export const RESOLVED_BIND_HOST = "LITT_RESOLVED_BIND_HOST";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

export function isLoopbackHost(host: string | undefined): boolean {
  return host !== undefined && LOOPBACK_HOSTS.has(host);
}

/**
 * DEFAULT-DENY. Execution on this host is a trusted-local-developer feature
 * and is permitted only when ALL of these positively hold:
 *   1. NODE_ENV is exactly "development" or "test"
 *   2. no Railway/Vercel marker is present
 *   3. the two-key opt-in: LITT_LOCAL_EXECUTION_OPT_IN=true AND
 *      LITT_ISOLATION_VERIFIED=true (exact values; an attestation, not proof)
 *   4. the server is bound to loopback (LITT_RESOLVED_BIND_HOST)
 * Missing markers, missing NODE_ENV, a missing opt-in or an unknown bind
 * address can never make untrusted execution permissible.
 */
export function isTrustedLocalEnvironment(env: Record<string, string | undefined>): boolean {
  if (env.NODE_ENV !== "development" && env.NODE_ENV !== "test") return false;
  if ([...RAILWAY_MARKERS, ...OTHER_HOSTED_MARKERS].some((key) => Boolean(env[key]))) return false;
  if (!isLocalExecutionOptedIn(env)) return false;
  return isLoopbackHost(env[RESOLVED_BIND_HOST]);
}

/**
 * Complement of isTrustedLocalEnvironment: anything not provably a trusted
 * local environment is treated as production-like. (Name kept for callers.)
 */
export function isProductionLike(env: Record<string, string | undefined>): boolean {
  return !isTrustedLocalEnvironment(env);
}

const PROXY_HEADERS = [
  "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port",
  "forwarded", "x-real-ip", "cf-connecting-ip", "cf-ray", "true-client-ip", "via",
] as const;

function hostnameOf(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith("[")) return h.slice(1, h.indexOf("]"));
  return h.split(":")[0];
}

/**
 * True when a request cannot be shown to be a direct request to a loopback
 * listener (proxy/tunnel headers present, or Host missing / not loopback).
 * Binding to loopback does not make a request trusted: ngrok, Cloudflare
 * Tunnel, nginx or Tailscale Funnel forward untrusted traffic to 127.0.0.1.
 */
export const TAILNET_TERMINAL_HOSTS_VAR = "LITT_TAILNET_TERMINAL_HOSTS";

/** Exact tailnet hosts the owner approved for phone+PC CLI (Larry, 2026-12-13). */
export function tailnetTerminalHosts(env: Record<string, string | undefined> = process.env): Set<string> {
  return new Set((env[TAILNET_TERMINAL_HOSTS_VAR] ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
}

function isTailnetIp(ip: string): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip.trim());
  if (!m) return ip.trim() === "::1";
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || (a === 100 && b >= 64 && b <= 127); // loopback or Tailscale CGNAT 100.64/10
}

export function isUntrustedLocalRequest(
  headers: Record<string, string | string[] | undefined>,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const get = (n: string) => {
    const v = headers[n];
    return Array.isArray(v) ? v[0] : v;
  };
  const host = get("host");
  if (!host) return true;
  const hostname = hostnameOf(host);
  if (LOOPBACK_HOSTS.has(hostname)) {
    return PROXY_HEADERS.some((h) => get(h) !== undefined);
  }
  // Owner-approved tailnet route only: exact host allowlist, no CDN/tunnel
  // headers, and any forwarded client must itself be a tailnet/loopback IP.
  // Token + owner gates downstream are unchanged.
  if (!tailnetTerminalHosts(env).has(hostname) && !hostname.endsWith(".ts.net")) return true;
  if (["cf-connecting-ip", "cf-ray", "true-client-ip", "via"].some((h) => get(h) !== undefined)) return true;
  const forwardedFor = get("x-forwarded-for") ?? get("x-real-ip");
  if (forwardedFor && !forwardedFor.split(",").every((ip) => isTailnetIp(ip))) return true;
  const forwardedHost = get("x-forwarded-host");
  if (forwardedHost && hostnameOf(forwardedHost) !== hostname) return true;
  return false;
}

export function evaluateTerminalIsolation(input: TerminalIsolationInput): TerminalIsolationVerdict {
  const productionLike = isProductionLike(input.env);
  // The sandbox dimension is computed from the canary signal alone and is
  // attached to every verdict shape. It NEVER feeds back into the host
  // fields below: a verified sandbox does not make host execution safe,
  // and host state does not make a sandbox verified.
  const sandboxExecution = evaluateSandboxExecution(input.sandbox);

  // Production-like environments fail closed UNCONDITIONALLY. Docker mode
  // does not enable execution: Docker availability is a configuration claim,
  // not proof of isolation, and no environment variable can override this.
  // This branch governs HOST execution only; the sandbox dimension above
  // is reported separately and does not soften it.
  if (productionLike) {
    return {
      terminalExecution: "disabled",
      mode: "none",
      status: "unsafe",
      productionLike,
      reason:
        "Terminal execution is disabled: this is not a trusted local environment " +
        "(requires NODE_ENV=development|test, no hosted markers, " +
        `${LOCAL_EXECUTION_OPT_IN_VAR}=true, ${ISOLATION_VERIFIED_VAR}=true and a loopback bind) and no verified sandbox ` +
        "isolation exists. Failing closed unconditionally; no override is available.",
      sandboxExecution,
    };
  }

  if (input.useDocker) {
    if (input.dockerAvailable) {
      return {
        terminalExecution: "enabled",
        mode: "docker",
        status: "docker_enforced",
        productionLike,
        reason: "Docker mode enforced; daemon, image and network are present",
        sandboxExecution,
      };
    }
    return {
      terminalExecution: "disabled",
      mode: "none",
      status: "unsafe",
      productionLike,
      reason: `Docker mode requested but unavailable: ${input.dockerReason ?? "unknown"}`,
      sandboxExecution,
    };
  }

  return {
    terminalExecution: "enabled",
    mode: "host",
    status: "dev_host_shell",
    productionLike,
    reason: "Trusted local development host shell (explicit opt-in, loopback bind); no isolation",
    sandboxExecution,
  };
}

export class TerminalIsolationError extends Error {
  readonly code = "TERMINAL_ISOLATION_UNAVAILABLE";
  constructor(message: string) {
    super(message);
    this.name = "TerminalIsolationError";
  }
}

/**
 * Last-line guard for the code that actually spawns shells. Throws when a
 * terminal session is requested in a production-like environment, regardless
 * of Docker mode or any environment variable.
 *
 * Production execution fails closed UNCONDITIONALLY. Docker availability is
 * a configuration claim, not proof of isolation. There is deliberately no
 * override variable — not TERMINAL_VERIFIED_ISOLATION, not TERMINAL_USE_DOCKER,
 * not anything else. When independently verified sandbox isolation exists,
 * this function will be updated to check for it explicitly.
 */
export function assertHostShellPermitted(
  env: Record<string, string | undefined>,
  _useDocker: boolean,
): void {
  if (isProductionLike(env)) {
    throw new TerminalIsolationError(
      "Terminal unavailable: execution is disabled in production; " +
        "no verified sandbox isolation exists. Failing closed unconditionally.",
    );
  }
}

// ─── Non-interactive host execution ────────────────────────────────
//
// The interactive terminal has a Docker backend (see pty-session-manager).
// Every OTHER execution path in terminal-server — slash-command shells, the
// canonical ShellExecutor, workspace exec, preview dev servers, dependency
// installs, git operations — runs a child process directly on the host and
// has NO sandbox backend. Docker mode therefore does NOT make them safe, so
// unlike assertHostShellPermitted() this guard ignores TERMINAL_USE_DOCKER:
// in a production-like environment these paths are closed until a verified
// sandbox executor exists. There is no override variable.

export class HostExecutionBlockedError extends TerminalIsolationError {
  readonly surface: string;
  readonly hostExecCode = "HOST_EXECUTION_DISABLED" as const;
  constructor(surface: string) {
    super(`Host execution is disabled in production (${surface}); a verified sandbox is required`);
    this.name = "HostExecutionBlockedError";
    this.surface = surface;
  }
}

/** True when child processes may run directly on this host (local dev only). */
export function isHostExecutionPermitted(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return !isProductionLike(env);
}

/** Throws HostExecutionBlockedError in production-like environments. */
export function assertHostExecutionPermitted(
  surface: string,
  env: Record<string, string | undefined> = process.env,
): void {
  if (!isHostExecutionPermitted(env)) throw new HostExecutionBlockedError(surface);
}

/** Methods that only stop work and never start a process stay callable. */
const SAFE_SHELL_METHODS = new Set(["cancel", "kill", "dispose", "abort", "close"]);

/**
 * Wraps a ShellExecutor-like object so every method that could start a
 * process re-checks the policy at call time. Used for the canonical
 * executor and the command-router executor without touching their types.
 */
export function guardShellExecutor<T extends object>(shell: T, surface: string): T {
  return new Proxy(shell, {
    get(target, prop) {
      const value = Reflect.get(target, prop); // target as receiver: keeps #private/getters working
      if (typeof value !== "function" || typeof prop !== "string" || SAFE_SHELL_METHODS.has(prop)) {
        return value;
      }
      return (...args: unknown[]) => {
        assertHostExecutionPermitted(`${surface}.${prop}`);
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}
