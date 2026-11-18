import dotenv from "dotenv";
import path from "path";
import fs from "fs";

// Load .env.local first, then .env
const envLocalPath = path.resolve(process.cwd(), ".env.local");
if (fs.existsSync(envLocalPath)) {
  // override:true — the project's own env files are authoritative for this
  // service's auth material (TERMINAL_AUTH_SECRET etc.). Reloads after an
  // env/secret rotation otherwise keep a stale exported value from a parent
  // shell indefinitely (dotenv never overrides pre-set vars), which
  // silently rejects every token minted from the updated project config.
  dotenv.config({ path: envLocalPath, override: true });
}

const envPath = path.resolve(process.cwd(), ".env");
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath, override: true });
}

import express from "express";
import http from "http";
import cors from "cors";
import { Server } from "socket.io";
import { isAbsolute, relative, resolve } from "path";
import { createHash } from "crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, renameSync } from "fs";
import type { NextFunction, Request, Response } from "express";
import { isBlockedCommand, auditCommand, getAuditLog } from "./security";
import { handleLiTTCodeCommand, streamLiTTMessages, type LiTTEvent } from "./litt-code";
import { streamLiTTOperator } from "./litt-agent";
import { runLiTTOperator, operatorAvailable } from "./litt-operator";
import { handleModelRequest, handleModelCancel, type ModelRequestPayload } from "./model-relay";
import { getBillingClient, type AuthorizationDenialCode } from "./billing";
import { getRunRegistry } from "./run-registry";
import { dispatchMobileCommand } from "./mobile-commands";
import {
  initRuntime,
  runtimeCommandStart,
  runtimeCommandEnd,
  runtimeSetPhase,
  getRuntimeState,
  getExecutionGateway,
} from "./runtime";
import {
  prepareWorkspace,
  prepareManagedWorkspace,
  prepareStaticWorkspace,
  prepareLocalWorkspace,
  setWorkspaceWriteEnabled,
  setWorkspaceExecEnabled,
  setWorkspaceDeviceAccessRevoked,
  getWorkspace,
  listWorkspaces,
  registerSandboxPrepareHandler,
  retryRegistryLoadOnceAtListen,
  shouldServeExistingWorkspace,
  type WorkspaceDescriptor,
} from "./workspace/WorkspaceManager";
import { resolveWorkspacePath as resolveWorkspacePathSecure, validateWritePayload } from "./workspace/WorkspaceSecurity";
import { deleteResolvedPath, mkdirResolvedPath } from "./workspace/FileService";
import { replaceScaffoldingForWrite, SCAFFOLD_DIR_NAME, SCAFFOLD_MANIFEST_NAME } from "./workspace/scaffold";
import {
  SandboxWorkspaceExecutor,
  type ForwardFileChange,
} from "./sandbox/workspace-executor";
import { checkExpectedSha256 } from "./workspace/cas";
import { writeFileAtomic } from "./workspace/atomic-write";
import { localWorkspaceRootIntact } from "./local-paths";
import { consumeEnrollmentNonce, getDeviceIdentity, issueEnrollmentNonce, signDeviceNonce } from "./device-identity";
import { discoverLocalProjects } from "./local-discovery";
import { evaluateWorkspaceRoot } from "./workspace/durability";
import {
  startPreview,
  stopPreview,
  stopPreviewAndWait,
  restartPreview,
  ensurePreviewEnv,
  getPreviewStatus,
  getPreviewLogs,
  verifyPreviewHealth,
  registerSandboxPreviewSupport,
} from "./preview/PreviewManager";

/**
 * Sanitize an untrusted projectEnv payload from the internal API into a
 * small string map. Rejects non-objects, non-string values, suspicious
 * key names, and oversized values. Values are never logged anywhere.
 */
function sanitizeProjectEnv(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== "string") continue;
    if (!/^[A-Z][A-Z0-9_]*$/.test(k)) continue;
    if (v.length > 8192) continue;
    out[k] = v;
    if (Object.keys(out).length >= 50) break;
  }
  return out;
}
import { registerPreviewProxyRoute } from "./preview/proxy";
import { registerWorkspaceRoutes } from "./workspace-routes";
import { dispatchCommand } from "./command-bridge";
import { PtySessionManager, probeHostPty, type PtySessionSnapshot } from "./pty-session-manager";
import { requireInternalServiceAuth, type AuthenticatedRequest } from "./internal-auth";
import { mintTerminalToken, verifyTerminalToken, bearerToken } from "./auth";
import { isTerminalOwner, warnIfOwnerAllowlistUnset } from "./terminal-owner-gate";
import { createSandboxExecStack } from "./sandbox/exec-router";
import {
  assertHostExecutionPermitted,
  evaluateTerminalIsolation,
  isTrustedLocalEnvironment,
  isUntrustedLocalRequest,
} from "./isolation-policy";
import { findOnPath } from "./path-probe";
import { respondIfHostExecBlocked, respondWithDispatch } from "./host-exec-http";

import { fileErrorResponse } from "./file-errors";
import { verifyClerkToken } from "./clerk-verify";
import { resolveBindHost } from "./network-bind";
import type { RemoteCommandRequest } from "@litt/agent-core";

const PORT = Number(process.env.PORT || process.env.TERMINAL_SERVER_PORT || 4001);

// Bind-address policy: Railway → 0.0.0.0, --tailscale → tailnet IP,
// --lan → 0.0.0.0 (explicit), else 127.0.0.1. See ./network-bind.ts.
// A missing Tailscale interface aborts startup here — intentional; never
// silently fall back to a wider bind.
let BIND: ReturnType<typeof resolveBindHost>;
try {
  BIND = resolveBindHost();
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
// Isolation policy requires a loopback bind for any host execution. Written
// here, from the real resolved address, never read from operator input.
process.env.LITT_RESOLVED_BIND_HOST = BIND.host;
const ALLOWED_ORIGINS = [
  ...(process.env.TERMINAL_ALLOWED_ORIGIN || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  // Always allow local development origins
  "http://localhost:3000",
  "http://localhost:3001",
].filter((v, i, arr) => arr.indexOf(v) === i); // dedupe
const WORKSPACE_ROOT = process.env.TERMINAL_WORKSPACE_ROOT || resolve("/tmp/littree-workspaces");
const USE_DOCKER = process.env.TERMINAL_USE_DOCKER === "true";

const MAX_READ_SIZE = 2 * 1024 * 1024;
const MAX_WRITE_SIZE = 1 * 1024 * 1024;
// Binary write cap lives in workspace/WorkspaceSecurity.ts
// (MAX_BINARY_WRITE_SIZE) alongside validateWritePayload.
const MAX_PATH_LENGTH = 4096;

/**
 * Probe whether Docker is actually available — not just whether the env var
 * is set. Checks that the Docker CLI exists, the daemon responds, and (when
 * Docker mode is enabled) the required image and network exist.
 *
 * Result is cached for 30s to avoid spawning `docker` on every health check.
 */
let dockerProbeCache: { value: boolean; reason: string; at: number } | null = null;
const DOCKER_PROBE_TTL_MS = 30_000;

async function probeDockerAvailability(): Promise<{ value: boolean; reason: string }> {
  if (!USE_DOCKER) return { value: false, reason: "TERMINAL_USE_DOCKER is not set to true" };
  if (dockerProbeCache && Date.now() - dockerProbeCache.at < DOCKER_PROBE_TTL_MS) {
    return { value: dockerProbeCache.value, reason: dockerProbeCache.reason };
  }

  const { execFile } = await import("child_process");
  const image = process.env.DOCKER_TERMINAL_IMAGE || "littree-terminal:latest";

  const checkCmd = (args: string[]): Promise<{ ok: boolean; stderr: string }> =>
    new Promise((resolve) => {
      execFile("docker", args, { timeout: 5000 }, (_err, _stdout, stderr) => {
        resolve({ ok: !_err, stderr: (stderr || "").trim() });
      });
    });

  // 1. Is the Docker daemon running?
  const daemon = await checkCmd(["info", "--format", "{{.ServerVersion}}"]);
  if (!daemon.ok) {
    dockerProbeCache = { value: false, reason: "Docker daemon not reachable", at: Date.now() };
    return { value: false, reason: "Docker daemon not reachable" };
  }

  // 2. Does the required image exist?
  const imageCheck = await checkCmd(["image", "inspect", image]);
  if (!imageCheck.ok) {
    dockerProbeCache = { value: false, reason: `Image ${image} not found`, at: Date.now() };
    return { value: false, reason: `Image ${image} not found` };
  }

  // 3. Does the required network exist?
  const networkCheck = await checkCmd(["network", "inspect", "littree-terminal"]);
  if (!networkCheck.ok) {
    dockerProbeCache = { value: false, reason: "Network littree-terminal not found", at: Date.now() };
    return { value: false, reason: "Network littree-terminal not found" };
  }

  dockerProbeCache = { value: true, reason: "ok", at: Date.now() };
  return { value: true, reason: "ok" };
}

/**
 * Current terminal isolation verdict. Terminal sessions are created only
 * when `terminalExecution === "enabled"`; /health reports the same verdict
 * so monitoring sees exactly what the enforcement layer sees.
 */
async function getTerminalIsolationVerdict() {
  const probe = await probeDockerAvailability();
  // The sandbox input is read synchronously from the verification
  // service's in-memory canary report and feeds ONLY the verdict's
  // separate sandboxExecution dimension (health reporting + the web
  // capability layer). The session gate and PTY spawn below read only
  // the host fields, which this signal can never change.
  const signal = sandboxStack.verification.getSignal();
  return evaluateTerminalIsolation({
    env: process.env,
    useDocker: USE_DOCKER,
    dockerAvailable: probe.value,
    dockerReason: probe.reason,
    sandbox: {
      provider: signal.provider,
      state: signal.state,
      verified: signal.verified,
      checkedAt: signal.checkedAt,
      freshUntil: signal.freshUntil,
    },
  });
}

/** The `terminal.sandbox` object published by /health and /health/ready. */
function sandboxHealthSection(isolation: Awaited<ReturnType<typeof getTerminalIsolationVerdict>>) {
  const sandbox = isolation.sandboxExecution;
  return {
    execution: sandbox.execution,
    provider: sandbox.provider,
    state: sandbox.state,
    checkedAt: sandbox.checkedAt,
    freshUntil: sandbox.freshUntil,
    reason: sandbox.reason,
  };
}

{
  const startupVerdict = evaluateTerminalIsolation({
    env: process.env,
    useDocker: USE_DOCKER,
    // Startup cannot await the probe; a Docker-mode server is re-checked on
    // every connection and every health request.
    dockerAvailable: USE_DOCKER,
  });
  if (startupVerdict.terminalExecution === "disabled") {
    console.error(
      "[Terminal] Terminal execution is DISABLED: " + startupVerdict.reason + ". " +
        "Workspace file and checkpoint services are unaffected; services that start host " +
        "processes (workspace prepare, preview, git, command execution) return 503 " +
        "HOST_EXECUTION_DISABLED in production-like environments.",
    );
  }
}

// Enforce workspace-root durability. Managed source on ephemeral
// storage is silently destroyed on every redeploy while the UI reports
// it as durable — production must fail rather than pretend persistence
// exists. Outside production a warning is enough.
const workspaceRootVerdict = evaluateWorkspaceRoot({
  nodeEnv: process.env.NODE_ENV,
  configuredRoot: process.env.TERMINAL_WORKSPACE_ROOT,
  resolvedRoot: WORKSPACE_ROOT,
});
if (!workspaceRootVerdict.ok) {
  console.error(`[Terminal] FATAL: ${workspaceRootVerdict.reason}`);
  process.exit(1);
}
if (workspaceRootVerdict.reason) {
  console.warn(`[Terminal] WARNING: ${workspaceRootVerdict.reason}`);
}

mkdirSync(WORKSPACE_ROOT, { recursive: true });

const app = express();
app.use(cors({ origin: ALLOWED_ORIGINS, credentials: true }));
// Binary asset writes (POST /ws-files/write with encoding=base64) may carry
// up to MAX_BINARY_WRITE_SIZE of decoded media. Everything else stays at 1MB
// so a large body can't be smuggled through an unrelated route.
const jsonParserSmall = express.json({ limit: "1mb" });
const jsonParserLarge = express.json({ limit: "50mb" });
app.use((req, res, next) => {
  const parser = req.path === "/ws-files/write" ? jsonParserLarge : jsonParserSmall;
  parser(req, res, next);
});

// Local host execution is a same-machine developer feature. When the process
// is in trusted-local mode, refuse any request that arrives via a proxy/tunnel
// or with a non-loopback Host: a loopback bind alone does not make a request
// trusted. (In every other mode execution is already closed by policy.)
app.use((req, res, next) => {
  if (isTrustedLocalEnvironment(process.env) && isUntrustedLocalRequest(req.headers)) {
    res.status(403).json({
      error: "Local execution mode only serves direct local requests",
      code: "HOST_EXECUTION_DISABLED",
    });
    return;
  }
  next();
});

const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: ALLOWED_ORIGINS,
    credentials: true,
  },
  pingTimeout: 60000,
  pingInterval: 25000,
});

// ─── Canonical runtime authority ──────────────────────────────────
// One RuntimeStore owns the truth. Socket.IO clients receive a full
// snapshot on connect and incremental updates on every mutation.
// server.ts does NOT create another parallel state object.
initRuntime(io);

// ─── PTY session manager ───────────────────────────────────────────
// Canonical PTY lifecycle: create/input/resize/kill/snapshot with
// idle timeout, absolute lifetime, and max concurrent PTYs per user.
const ptyManager = new PtySessionManager();
ptyManager.startSweeper();

// ─── Sandbox exec stack (Phase 1) ──────────────────────────────────
// Provider + canary verification + gate + router for the ONE routed
// surface (workspace.exec below). With no explicit E2B configuration
// the factory yields the disabled provider and the gate can never
// open, so default deployments behave exactly as before Phase 1.
const sandboxStack = createSandboxExecStack(process.env);

// ─── Sandbox workspace lifecycle (Phase 2) ─────────────────────────
// The executor makes repo workspaces live inside sandboxes end to
// end: descriptor bindings, per-workspace locking, sync-back held
// before exec responses, /ws-files forward-push, sandbox prepare,
// and the sandbox preview branch. It consumes the SAME gate and
// provider as the Phase 1 stack, so its availability decision is the
// gate's — identical to what /internal/sandbox/availability reports.
// With the gate closed (every pre-cutover deployment) every entry
// point below declines and behavior is byte-identical to Phase 1.
const sandboxExecutor = new SandboxWorkspaceExecutor({
  provider: sandboxStack.provider,
  gate: sandboxStack.gate,
  templateId: sandboxStack.config.templateId,
});
registerSandboxPrepareHandler({
  isAvailableFor: (userId) => sandboxExecutor.isAvailableFor(userId),
  prepare: (input) => sandboxExecutor.prepareRepoWorkspace(input),
});
registerSandboxPreviewSupport({
  executor: sandboxExecutor,
  provider: sandboxStack.provider,
});

/**
 * Forward a completed /ws-files volume mutation into the workspace's
 * live sandbox (design note §1.3 rule 2). Fire-and-forget: the
 * executor queues the push on the workspace lock chain and records
 * failures as pending on the binding; the next exec or preview start
 * flushes them loudly. No live sandbox = nothing to do.
 */
function forwardWsFileChange(workspaceId: string, change: ForwardFileChange): void {
  const ws = getWorkspace(workspaceId);
  if (ws) sandboxExecutor.forwardFileChange(ws, change);
}

/**
 * How long a PTY survives with no socket attached. Long enough to cover a
 * page refresh, an in-app route change or a network blip; short enough that
 * abandoned shells do not pile up against the per-user session cap.
 */
const PTY_RESUME_GRACE_MS = Number(process.env.PTY_RESUME_GRACE_MS) > 0
  ? Number(process.env.PTY_RESUME_GRACE_MS)
  : 120_000;

/**
 * Local Project Bridge write gate. Local workspaces carry an explicit
 * per-project grant (writeEnabled on the descriptor); when it is
 * false, mutations — file writes/deletes, exec, preview start — are
 * denied with a truthful 403. Reads are unaffected. Non-local
 * workspaces have no flag and are never gated here.
 */
function localWriteDenied(
  workspace: WorkspaceDescriptor | undefined,
  res: Response,
): boolean {
  if (workspace && workspace.writeEnabled === false) {
    res.status(403).json({
      error: "Write access has not been granted for this local project",
      code: "LOCAL_WRITE_NOT_GRANTED",
    });
    return true;
  }
  return false;
}

/**
 * Local Project Bridge command-execution gate. Separate from the write
 * gate: exec and preview start/ensure-env/restart require the explicit
 * exec grant. Fail closed — a localManaged descriptor with no execEnabled
 * flag (legacy registry entry) is denied.
 */
function localExecDenied(
  workspace: WorkspaceDescriptor | undefined,
  res: Response,
): boolean {
  if (workspace?.localManaged === true && workspace.execEnabled !== true) {
    res.status(403).json({
      error: "Command execution has not been granted for this local project",
      code: "LOCAL_EXEC_NOT_GRANTED",
    });
    return true;
  }
  return false;
}

/**
 * Local Project Bridge device-revocation gate. When the paired device
 * row is revoked, Next.js pushes deviceAccessRevoked onto the descriptor
 * and EVERY operation — reads included — fails closed until pairing is
 * restored. This is what makes revocation immediate for direct
 * /ws-files calls that never pass through Next.js.
 */
function localDeviceAccessDenied(
  workspace: WorkspaceDescriptor | undefined,
  res: Response,
): boolean {
  if (workspace?.deviceAccessRevoked === true) {
    res.status(403).json({
      error: "The device paired to this local project has been revoked",
      code: "DEVICE_REVOKED",
    });
    return true;
  }
  return false;
}

/**
 * Local Project Bridge root-integrity gate. A device-bound workspace's
 * root was canonicalized at bind time; if the folder or an ancestor is
 * later swapped for a junction/symlink — or falls out of the authorized
 * roots — every file and exec operation must fail closed instead of
 * following the swap. Applies to reads too: a swapped root is an
 * escape, not a permission question. Non-local workspaces pass.
 */
function localRootIntactOrDeny(
  workspace: WorkspaceDescriptor | undefined,
  res: Response,
): boolean {
  if (workspace?.localManaged === true && !localWorkspaceRootIntact(workspace.root)) {
    res.status(403).json({
      error: "Local project folder changed or is no longer inside the authorized roots",
      code: "LOCAL_ROOT_CHANGED",
    });
    return true;
  }
  return false;
}

app.get("/health/live", (_req, res) => {
  res.json({
    service: "terminal-server",
    status: "alive",
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    commit: process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 8) ?? "dev",
    version: process.env.npm_package_version ?? "unknown",
  });
});

// ─── Runtime state endpoint ───────────────────────────────────────
// Returns the canonical runtime snapshot. Both PowerShell and litbit-web
// can poll this or use Socket.IO for realtime updates.
app.get("/internal/runtime", requireInternalServiceAuth, (_req: AuthenticatedRequest, res: Response) => {
  res.json(getRuntimeState());
});

// ─── Token exchange: Clerk token → short-lived terminal JWT ───────
// POST /api/token-exchange
//
// Security chain:
//   CLI/Desktop/Mobile (authenticated Clerk user)
//     → sends Clerk-issued JWT (Authorization: Bearer <clerk-token>)
//     → terminal-server verifies Clerk token server-side (CLERK_SECRET_KEY)
//     → server derives userId from verified Clerk token (NOT from request body)
//     → server mints short-lived terminal JWT (5 min TTL) using TERMINAL_AUTH_SECRET
//     → returns terminal JWT to client
//     → client uses terminal JWT for /api/command, /api/runtime, /api/cancel
//
// The client NEVER touches TERMINAL_AUTH_SECRET or CLERK_SECRET_KEY.
// The terminal JWT is short-lived (5 min) and must be refreshed via
// another token exchange.
app.post("/api/token-exchange", async (req: AuthenticatedRequest, res: Response) => {
  try {
    const clerkToken = bearerToken(req.headers.authorization);
    if (!clerkToken) {
      res.status(401).json({ error: "Missing Clerk token" });
      return;
    }

    // ─── 1. Verify the Clerk token server-side ────────────────────
    // userId comes from the verified token, NOT from the request body.
    const verified = await verifyClerkToken(clerkToken);
    const userId = verified.userId;

    // ─── 1b. Owner gate (P0): terminal shell access is owner-only ──
    // Runs BEFORE any workspace authorization or token minting — a
    // non-owner Clerk identity gets 403 here and never receives a
    // terminal JWT.
    if (!isTerminalOwner(userId)) {
      // `code` is the typed refusal the CLI classifies on; `error` stays a
      // plain string so older clients keep their current behavior.
      res.status(403).json({
        error: "Terminal access is restricted to the workspace owner",
        code: "terminal_owner_required",
      });
      return;
    }

    // ─── 2. Workspace/project authorization (server-side) ────────
    // If the client requests a specific workspaceId, verify the
    // workspace exists AND belongs to the authenticated user.
    // This prevents cross-user workspace access.
    //
    // The workspaceId is NOT trusted from the request body for
    // identity — it's only used for authorization after the user
    // has been verified via the Clerk token.
    const body = req.body ?? {};
    const requestedWorkspaceId = typeof body.workspaceId === "string" ? body.workspaceId : null;
    let authorizedWorkspaceId: string | undefined;
    let authorizedProjectId: string | undefined;
    let authorizedWorkspaceRoot: string | undefined;

    if (requestedWorkspaceId) {
      const ws = getWorkspace(requestedWorkspaceId);
      if (!ws) {
        res.status(404).json({ error: "Workspace not found" });
        return;
      }
      // ─── Ownership check: workspace must belong to the verified user ──
      if (ws.userId !== userId) {
        res.status(403).json({
          error: "Forbidden — workspace does not belong to the authenticated user",
          code: "workspace_unauthorized",
        });
        return;
      }
      authorizedWorkspaceId = ws.workspaceId;
      authorizedProjectId = ws.projectId;
      authorizedWorkspaceRoot = ws.root;
    }

    // ─── 3. Mint a short-lived terminal JWT (5 min TTL) ──────────
    // The terminal JWT embeds the verified userId and optionally the
    // authorized workspaceId/projectId. The client cannot forge these
    // claims — they come from server-side verification.
    const terminalToken = authorizedWorkspaceId
      ? mintTerminalToken(userId, 300, {
          workspaceId: authorizedWorkspaceId,
          projectId: authorizedProjectId,
          cwd: authorizedWorkspaceRoot,
        })
      : mintTerminalToken(userId, 300);

    res.json({
      terminalToken,
      expiresIn: 300,
      userId, // returned for client convenience; the token is the authority
      workspaceId: authorizedWorkspaceId,
      projectId: authorizedProjectId,
      workspaceRoot: authorizedWorkspaceRoot,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Token exchange failed";
    res.status(401).json({ error: message });
  }
});

// ─── Token revocation: server-side logout ─────────────────────────
// POST /api/revoke — revokes the caller's terminal JWT session.
//
// This clears the server-side session state associated with the
// terminal JWT. The CLI also clears local credentials and revokes
// the Clerk refresh token via Clerk's /oauth/revoke endpoint.
//
// Security: requires a valid terminal JWT (user-authenticated).
app.post("/api/revoke", (req: AuthenticatedRequest, res: Response) => {
  try {
    const payload = verifyTerminalToken(bearerToken(req.headers.authorization));
    // The terminal JWT is stateless (HMAC-signed), so there's no
    // server-side session to revoke — the token simply expires.
    // This endpoint exists for API completeness and future session
    // tracking. The client-side logout (clearing credentials + Clerk
    // refresh token revocation) is the effective logout path.
    res.json({ revoked: true, userId: payload.sub });
  } catch {
    // Even if the token is invalid/expired, return success — the
    // client is already clearing local credentials.
    res.json({ revoked: true });
  }
});

// ─── User-authenticated workspace listing ─────────────────────────
// GET /api/workspaces — the endpoint `litt workspace list|select`
// calls. Handler lives in workspace-routes.ts so the endpoint tests
// exercise the same code registered here.
registerWorkspaceRoutes(app);

// ─── User-authenticated runtime state endpoint ────────────────────
// GET /api/runtime — returns the canonical runtime snapshot using
// USER authentication (terminal JWT minted by /api/token-exchange).
app.get("/api/runtime", (req: AuthenticatedRequest, res: Response) => {
  try {
    verifyTerminalToken(bearerToken(req.headers.authorization));
    res.json(getRuntimeState());
  } catch {
    res.status(401).json({ error: "Unauthorized" });
  }
});

// ─── User-authenticated cancel endpoint ───────────────────────────
// POST /api/cancel — cancel the currently active run using USER auth.
app.post("/api/cancel", async (req: AuthenticatedRequest, res: Response) => {
  try {
    verifyTerminalToken(bearerToken(req.headers.authorization));
  } catch {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const runId = String(req.body?.runId ?? "");
  if (!runId) {
    res.status(400).json({ error: "Missing 'runId'" });
    return;
  }
  // Kill the actual child-process tree for this runId and report whether a
  // running process was found. Previously this returned ok:true without
  // cancelling anything — the caller believed the run had stopped while it
  // kept executing (and kept generating billed tokens).
  const cancelled = await getRunRegistry().cancel(runId);
  res.json({ ok: true, runId, cancelled });
});

// ─── Command bridge endpoint ──────────────────────────────────────
// POST /internal/command — dispatch a slash command through the
// canonical command registry. Both Studio Web, `litt --remote`, and
// the PowerShell cockpit hit this endpoint.
//
// The command registry is the single source of truth for all commands.
// Unknown commands produce a controlled error response — never a crash.
app.post("/internal/command", requireInternalServiceAuth, async (req: AuthenticatedRequest, res: Response) => {
  const body = req.body as RemoteCommandRequest;
  if (!body?.command || typeof body.command !== "string") {
    res.status(400).json({ error: "Missing 'command' field" });
    return;
  }
  // Normalize: ensure `args` is always a string[] (never undefined).
  // The canonical protocol requires structured argv; we coerce here
  // rather than reject so legacy clients sending `{command, args: {...}}`
  // get a controlled failure instead of a 500.
  if (body.args !== undefined && !Array.isArray(body.args)) {
    res.status(400).json({ error: "'args' must be a string[] (structured argv)" });
    return;
  }
  const normalizedReq: RemoteCommandRequest = {
    ...body,
    args: Array.isArray(body.args) ? body.args.filter((a) => typeof a === "string") : [],
    userId: body.userId ?? req.terminalUserId ?? null,
  };
  // Unknown commands and command-level failures return HTTP 200 with
  // ok:false so the client can display the typed error. A blocked execution
  // returns 503 HOST_EXECUTION_DISABLED; only other server errors are 500.
  await respondWithDispatch(res, () => dispatchCommand(normalizedReq));
});

// ─── User-authenticated chat endpoint ──────────────────────────────
// POST /api/chat — stream a natural-language chat completion using the
// server's managed provider keys. The CLI never needs a local API key.
//
// Authentication: same terminal JWT flow as /api/command.
// Authorization: same billing.ts entitlement + credit gate as the
// Socket.IO litt:model:request channel.
//
// Streams NDJSON events (one JSON object per line):
//   {"type":"meta","provider":"openrouter","model":"...","profile":"auto"}
//   {"type":"delta","text":"chunk"}
//   {"type":"done","model":"...","usage":{"total_tokens":N},"timing":{...}}
//   {"type":"error","message":"..."}
// HTTP status per billing denial.
//
// These are deliberately NOT all 401/403. The CLI classifies a failure by
// the server's typed `code` first and falls back to the STATUS when no code
// is present — so answering "you are out of credits" with a bare 403 makes a
// perfectly valid session look revoked. The CLI then tells the user to run
// `litt login` (which fixes none of these) and, because `auth_revoked` is a
// credential-clearing reason, DELETES their stored credential.
//
// That is the exact failure operators reported as:
//   "Remote chat failed: Billing service unavailable
//    Your session is no longer valid. Run 'litt login' to sign in again."
//
// The Socket.IO model relay already returns `denialCode`; this is the HTTP
// path catching up, so both entry points describe a denial the same way.
function billingDenialStatus(code: AuthorizationDenialCode | undefined): number {
  switch (code) {
    case "unauthenticated":
    case "user_not_found":
      return 401; // genuinely an identity failure
    case "plan_not_entitled":
      return 403; // authenticated, not permitted
    case "insufficient_credits":
      return 402; // Payment Required
    case "billing_unavailable":
    default:
      return 503; // server-side problem — the caller's credential is fine
  }
}

app.post("/api/chat", async (req: AuthenticatedRequest, res: Response) => {
  // ─── 1. Verify user JWT ──────────────────────────────────────────
  let userId: string;
  try {
    const token = bearerToken(req.headers.authorization);
    const payload = verifyTerminalToken(token);
    userId = payload.sub;
  } catch {
    res.status(401).json({ error: "Unauthorized — valid terminal token required" });
    return;
  }

  // ─── 2. Billing authorization (same gate as litt:model:request) ──
  const authz = await getBillingClient().authorize(userId);
  if (!authz.ok) {
    // Typed shape `{ error: { code, message } }` — the CLI branches on `code`
    // and must never have to string-match the message.
    res.status(billingDenialStatus(authz.code)).json({
      error: { code: authz.code, message: authz.message ?? "Not authorized." },
    });
    return;
  }

  // ─── 3. Extract message ──────────────────────────────────────────
  const body = req.body ?? {};
  const message = typeof body.message === "string" ? body.message : "";
  if (!message) {
    res.status(400).json({ error: "Missing 'message' in request body." });
    return;
  }

  // ─── 4. Stream NDJSON response ───────────────────────────────────
  res.setHeader("Content-Type", "application/x-ndjson");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  const write = (obj: unknown) => {
    res.write(JSON.stringify(obj) + "\n");
  };

  let streamProvider: string | null = null;
  let streamModel: string | null = null;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let streamSucceeded = false;

  try {
    const messages = [
      { role: "system" as const, content: "You are LiTT, a helpful AI coding assistant. Be concise and direct." },
      { role: "user" as const, content: message },
    ];

    await streamLiTTMessages(messages, (event: LiTTEvent) => {
      if (event.type === "meta") {
        streamProvider = event.provider;
        streamModel = event.model;
      }
      if (event.type === "done") {
        streamModel = event.model;
        promptTokens += event.usage?.prompt_tokens ?? 0;
        completionTokens += event.usage?.completion_tokens ?? 0;
        totalTokens += event.usage?.total_tokens ?? 0;
        streamSucceeded = true;
      }
      write(event);
    });

    // Record usage — success only. Billing-exempt owner: meter but don't debit.
    if (streamSucceeded && authz.identity) {
      void getBillingClient().recordUsage({
        identity: authz.identity,
        runId: `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        provider: streamProvider ?? "unknown",
        model: streamModel ?? "unknown",
        promptTokens,
        completionTokens,
        totalTokens,
        billingExempt: authz.billingExempt ?? false,
      });
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    write({ type: "error", message: "Remote chat failed." });
    console.error("[Chat] stream error:", errMsg);
    // No usage recording on failure — a failed/cancelled call is never billed.
  } finally {
    res.end();
  }
});

// ─── User-authenticated command endpoint ──────────────────────────
// POST /api/command — dispatch a command through the canonical command
// registry using USER authentication (terminal JWT), NOT the internal
// service key. This is the endpoint `litt --remote` should use.
//
// Security chain:
//   CLI authenticated user
//     → signed user token (Authorization: Bearer <token>)
//     → terminal-server verifies identity via verifyTerminalToken
//     → userId extracted from JWT (NOT from request body)
//     → authorized workspace/project
//     → ExecutionGateway
//
// A user CANNOT specify another userId, workspaceId, or project and
// gain access — the userId comes from the verified JWT, and workspace
// ownership is validated against that userId.
app.post("/api/command", async (req: AuthenticatedRequest, res: Response) => {
  // ─── 1. Verify user JWT ──────────────────────────────────────────
  let userId: string;
  try {
    const token = bearerToken(req.headers.authorization);
    const payload = verifyTerminalToken(token);
    userId = payload.sub;
  } catch {
    res.status(401).json({ error: "Unauthorized — valid terminal token required" });
    return;
  }

  // ─── 2. Validate request body ────────────────────────────────────
  const body = req.body as RemoteCommandRequest;
  if (!body?.command || typeof body.command !== "string") {
    res.status(400).json({ error: "Missing 'command' field" });
    return;
  }
  if (body.args !== undefined && !Array.isArray(body.args)) {
    res.status(400).json({ error: "'args' must be a string[] (structured argv)" });
    return;
  }

  // ─── 3. Build authenticated request ──────────────────────────────
  // userId comes from the VERIFIED JWT — NOT from the request body.
  // A user cannot impersonate another user by setting userId in the body.
  // workspaceId/cwd are validated against the user's workspace root.
  const workspaceRoot = process.env.TERMINAL_WORKSPACE_ROOT ?? "";
  const userWorkspaceRoot = workspaceRoot
    ? resolve(workspaceRoot, userId)
    : process.cwd();

  // If the request specifies a cwd, validate it's within the user's workspace.
  // This prevents cross-user workspace access.
  let cwd = body.cwd ?? userWorkspaceRoot;
  if (workspaceRoot) {
    const resolvedCwd = resolve(cwd);
    const resolvedUserRoot = resolve(userWorkspaceRoot);
    const rel = relative(resolvedUserRoot, resolvedCwd);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      res.status(403).json({
        error: "Forbidden — cwd is outside your workspace",
      });
      return;
    }
  }

  const normalizedReq: RemoteCommandRequest = {
    ...body,
    args: Array.isArray(body.args) ? body.args.filter((a) => typeof a === "string") : [],
    // userId from the JWT — overrides any value in the body
    userId,
    // cwd validated to be within the user's workspace
    cwd,
  };

  await respondWithDispatch(res, () => dispatchCommand(normalizedReq));
});

/**
 * Deterministic-ownership fingerprint. Every terminal-server instance
 * reports a short digest of the secret+root it loaded at startup, so a
 * caller (or an operator debugging a 401) can prove which instance it's
 * talking to — without exposing the secret itself. Two servers on
 * adjacent ports with different secrets/roots produce different
 * fingerprints; a mismatched one is the tell that the port is occupied by
 * a foreign instance, not the expected stack.
 */
function ownershipFingerprint(): { secretSha: string; serviceKeySha: string; workspaceRoot: string; port: string; pid: number } {
  const digest = (v: string) => createHash("sha256").update(v).digest("hex").slice(0, 12);
  return {
    secretSha: digest(process.env.TERMINAL_AUTH_SECRET ?? ""),
    serviceKeySha: digest(process.env.TERMINAL_INTERNAL_SERVICE_KEY ?? ""),
    workspaceRoot: process.env.TERMINAL_WORKSPACE_ROOT ?? "",
    port: String(process.env.TERMINAL_SERVER_PORT ?? ""),
    pid: process.pid,
  };
}

app.get("/health/ready", async (_req, res) => {
  const authConfigured = (process.env.TERMINAL_AUTH_SECRET?.length ?? 0) >= 32;
  const internalServiceConfigured = (process.env.TERMINAL_INTERNAL_SERVICE_KEY?.length ?? 0) >= 32;
  const workspaceRoot = process.env.TERMINAL_WORKSPACE_ROOT ?? "";
  const workspaceReady = workspaceRoot.length > 0;
  const dockerProbe = await probeDockerAvailability();

  const checks = {
    authConfigured,
    internalServiceConfigured,
    workspaceRoot: workspaceReady,
    docker: dockerProbe.value,
    dockerReason: dockerProbe.reason,
    hostPty: probeHostPty(),
  };

  // `readiness` describes the service (auth, internal key, workspace root).
  // Terminal SHELL safety is reported separately under `terminal`, from the
  // same verdict that gates session creation, so a "ready" service can never
  // be read as "terminal is safe". The HTTP status is unchanged on purpose:
  // file and checkpoint services share this process and must keep passing
  // platform health checks while the terminal is disabled. Host-executing
  // services (prepare, preview, git, exec) are closed separately and report
  // 503 HOST_EXECUTION_DISABLED per request.
  const allReady = authConfigured && internalServiceConfigured && workspaceReady;
  const isolation = await getTerminalIsolationVerdict();

  res.status(allReady ? 200 : 503).json({
    service: "terminal-server",
    terminal: {
      execution: isolation.terminalExecution,
      isolation: isolation.status,
      mode: isolation.mode,
      reason: isolation.reason,
      // Separate sandbox dimension (Step 6): execution inside the
      // verified sandbox, reported alongside — never instead of — the
      // host verdict above.
      sandbox: sandboxHealthSection(isolation),
    },
    readiness: allReady ? "ready" : "not_ready",
    timestamp: new Date().toISOString(),
    commit: process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 8) ?? "dev",
    version: process.env.npm_package_version ?? "unknown",
    fingerprint: ownershipFingerprint(),
    checks,
    reasons: allReady
      ? []
      : [
          !authConfigured ? "TERMINAL_AUTH_SECRET not configured (min 32 chars)" : "",
          !internalServiceConfigured ? "TERMINAL_INTERNAL_SERVICE_KEY not configured (min 32 chars)" : "",
          !workspaceReady ? "TERMINAL_WORKSPACE_ROOT not set" : "",
        ].filter(Boolean),
  });
});

// Backward-compatible /health — returns readiness check
app.get("/health", async (_req, res) => {
  const authConfigured = (process.env.TERMINAL_AUTH_SECRET?.length ?? 0) >= 32;
  const internalServiceConfigured = (process.env.TERMINAL_INTERNAL_SERVICE_KEY?.length ?? 0) >= 32;
  const workspaceRoot = process.env.TERMINAL_WORKSPACE_ROOT ?? "";
  const workspaceReady = workspaceRoot.length > 0;
  const dockerProbe = await probeDockerAvailability();
  const allReady = authConfigured && internalServiceConfigured && workspaceReady;
  const isolation = await getTerminalIsolationVerdict();

  res.status(allReady ? 200 : 503).json({
    service: "terminal-server",
    terminal: {
      execution: isolation.terminalExecution,
      isolation: isolation.status,
      mode: isolation.mode,
      reason: isolation.reason,
      // Separate sandbox dimension (Step 6): execution inside the
      // verified sandbox, reported alongside — never instead of — the
      // host verdict above.
      sandbox: sandboxHealthSection(isolation),
    },
    status: allReady ? "ok" : "degraded",
    uptime: process.uptime(),
    activeSessions: ptyManager.size,
    timestamp: new Date().toISOString(),
    readiness: allReady ? "ready" : "not_ready",
    commit: process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 8) ?? "dev",
    version: process.env.npm_package_version ?? "unknown",
    fingerprint: ownershipFingerprint(),
    checks: {
      authConfigured,
      internalServiceConfigured,
      workspaceRoot: workspaceReady,
      docker: dockerProbe.value,
      dockerReason: dockerProbe.reason,
      hostPty: probeHostPty(),
    },
    reasons: allReady
      ? []
      : [
          !authConfigured ? "TERMINAL_AUTH_SECRET not configured (min 32 chars)" : "",
          !internalServiceConfigured ? "TERMINAL_INTERNAL_SERVICE_KEY not configured (min 32 chars)" : "",
          !workspaceReady ? "TERMINAL_WORKSPACE_ROOT not set" : "",
        ].filter(Boolean),
  });
});

// Runtime diagnostic endpoint — verifies pnpm/node are available in the
// production image. Used to confirm the Dockerfile runner stage fix.
app.get("/health/runtime", async (_req, res) => {
  // Unauthenticated endpoint: it must never start a process. Presence is
  // checked by scanning PATH on the filesystem; node's version comes from
  // the running process itself.
  const checks: Record<string, { ok: boolean; version?: string; path?: string; error?: string }> = {};
  for (const bin of ["node", "pnpm", "npm", "git"]) {
    const found = findOnPath(bin);
    checks[bin] = found
      ? { ok: true, path: found, ...(bin === "node" ? { version: process.version } : {}) }
      : { ok: false, error: "not found on PATH" };
  }
  const allOk = Object.values(checks).every((c) => c.ok);
  res.status(allOk ? 200 : 503).json({
    service: "terminal-server",
    runtime: allOk ? "ok" : "degraded",
    execPath: process.execPath,
    path: process.env.PATH?.slice(0, 200),
    checks,
  });
});

// Audit log endpoint (service-to-service only)
app.get("/internal/audit-log", requireInternalServiceAuth, (req: AuthenticatedRequest, res: Response) => {
  const limit = Math.min(Number(req.query?.limit) || 100, 1000);
  res.json({ entries: getAuditLog(limit) });
});

// ─── PTY session status endpoint ──────────────────────────────────
// Returns active PTY session snapshots (safe shape — no ptyProcess handle).
// Service-to-service only (requires internal service key).
app.get("/internal/sessions", requireInternalServiceAuth, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.terminalUserId;
  const sessions = userId
    ? ptyManager.snapshotByUser(userId)
    : ptyManager.snapshot();
  res.json({ sessions });
});

// ─── Internal workspace endpoints (service-to-service) ─────────
// These are only callable by the Next.js server using the shared
// internal service key. They are NOT callable from the browser.

/**
 * POST /internal/workspace/prepare
 * Provision a workspace for a project.
 *
 * Body for GitHub project:
 *   { sourceType: "github", userId, projectId, installationId, owner, repo, branch, githubToken? }
 *
 * Body for blank project:
 *   { sourceType: "blank", userId, projectId, templateId }
 *
 * Body for static project (no Git — pure filesystem workspace):
 *   { sourceType: "static", userId, projectId, templateId }
 *
 * Returns: { workspaceId, userId, projectId, root, branch, commitSha, ready }
 * Idempotent: if a workspace already exists for the projectId+userId, returns it.
 */
app.post("/internal/workspace/prepare", requireInternalServiceAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const body = req.body ?? {};
    const userId = String(body.userId || "");
    const projectId = String(body.projectId || "");
    const sourceType = String(body.sourceType || "");

    if (!userId || !projectId || !sourceType) {
      res.status(400).json({ error: "Missing required fields: userId, projectId, sourceType" });
      return;
    }

    // Check for existing workspace (idempotent). A ready descriptor
    // is served as-is only when nothing needs repair: a ready
    // descriptor whose sandbox binding is lost/cleared must fall
    // through to prepare so the sandbox path rebinds it (round 9) —
    // see shouldServeExistingWorkspace.
    const existingWs = listWorkspaces(userId).find((w: WorkspaceDescriptor) => w.projectId === projectId);
    if (existingWs && shouldServeExistingWorkspace(existingWs, userId)) {
      const { workspaceId, root, branch, commitSha } = existingWs;
      res.json({ workspaceId, userId, projectId, root, branch, commitSha, ready: true });
      return;
    }

    let descriptor: WorkspaceDescriptor;

    // Adoption hints from studio_projects. When the caller knows the
    // project's previously-recorded workspace, pass it through so a
    // legacy random-id directory is reused rather than stranded.
    const existingRoot = body.existingRoot ? String(body.existingRoot) : null;
    const existingWorkspaceId = body.existingWorkspaceId ? String(body.existingWorkspaceId) : null;

    // "blank", "template" and "managed" are the same thing: LiTT-owned
    // durable source. "template" previously fell through to the error
    // branch below and reported "no valid source" for a legal row.
    if (sourceType === "blank" || sourceType === "template" || sourceType === "managed") {
      const templateId = String(body.templateId || "blank-static");
      descriptor = await prepareManagedWorkspace({
        userId,
        projectId,
        workspaceRoot: WORKSPACE_ROOT,
        templateId,
        existingRoot,
        existingWorkspaceId,
      });
    } else if (sourceType === "static") {
      // Static workspaces skip Git entirely: no .git init, no subprocesses.
      // Gate 1 containment blocks ALL git operations in production (hooks
      // can execute), so static projects provision through pure filesystem
      // operations. File read/write works normally; checkpoints/diff/restore
      // are unavailable without a repository.
      const templateId = String(body.templateId || "blank-static");
      descriptor = await prepareStaticWorkspace({
        userId,
        projectId,
        workspaceRoot: WORKSPACE_ROOT,
        templateId,
        existingRoot,
        existingWorkspaceId,
      });
    } else if (sourceType === "github") {
      const installationId = Number(body.installationId);
      const owner = String(body.owner || "");
      const repo = String(body.repo || "");
      const branch = String(body.branch || "main");
      const githubToken = body.githubToken ? String(body.githubToken) : null;

      if (!installationId || !owner || !repo) {
        res.status(400).json({ error: "Missing GitHub fields: installationId, owner, repo" });
        return;
      }

      descriptor = await prepareWorkspace({
        userId,
        projectId,
        installationId,
        owner,
        repo,
        branch,
        commitSha: body.commitSha ? String(body.commitSha) : null,
        workspaceRoot: WORKSPACE_ROOT,
        githubToken,
        existingRoot,
        existingWorkspaceId,
      });
    } else if (sourceType === "local") {
      // Local Project Bridge: bind a user-owned folder in place.
      // The path is re-validated against THIS server's authorized
      // roots — the caller's value is an untrusted hint. The folder
      // and its Git repository are never copied or mutated.
      const localPath = String(body.localPath || "");
      if (!localPath) {
        res.status(400).json({ error: "Missing required field: localPath" });
        return;
      }
      try {
        descriptor = await prepareLocalWorkspace({
          userId,
          projectId,
          localPath,
          localWriteGranted: body.localWriteGranted === true,
          localExecGranted: body.localExecGranted === true,
          existingWorkspaceId,
        });
      } catch (pathErr) {
        const code = (pathErr as { code?: string }).code;
        const status =
          code === "NO_AUTHORIZED_ROOTS" ? 503 :
          code === "OUTSIDE_AUTHORIZED_ROOTS" ? 403 : 400;
        res.status(status).json({
          error: pathErr instanceof Error ? pathErr.message : "Invalid localPath",
          code: code ?? "LOCAL_PATH_INVALID",
        });
        return;
      }
    } else {
      res.status(400).json({ error: `sourceType must be "github", "blank", "template", "managed", "static" or "local"` });
      return;
    }

    res.json({
      workspaceId: descriptor.workspaceId,
      userId: descriptor.userId,
      projectId: descriptor.projectId,
      root: descriptor.root,
      branch: descriptor.branch,
      commitSha: descriptor.commitSha,
      ready: descriptor.ready,
    });
  } catch (err) {
    if (respondIfHostExecBlocked(err, res)) return;
    const message = err instanceof Error ? err.message : "Workspace preparation failed";
    console.error("[Internal] Workspace prepare error:", message);
    res.status(500).json({ error: message });
  }
});

/**
 * GET /internal/workspace/:workspaceId
 * Get workspace state. Verifies userId ownership.
 */
app.get("/internal/workspace/:workspaceId", requireInternalServiceAuth, (req: AuthenticatedRequest, res: Response) => {
  const workspaceId = req.params.workspaceId;
  const userId = String(req.query.userId || "");

  if (!userId) {
    res.status(400).json({ error: "Missing userId query parameter" });
    return;
  }

  const ws = getWorkspace(workspaceId);
  if (!ws) {
    res.status(404).json({ error: "Workspace not found" });
    return;
  }
  if (ws.userId !== userId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  res.json({
    workspaceId: ws.workspaceId,
    userId: ws.userId,
    projectId: ws.projectId,
    root: ws.root,
    branch: ws.branch,
    commitSha: ws.commitSha,
    ready: ws.ready,
  });
});

/**
 * GET /internal/local-discovery
 * Local Project Bridge: read-only listing of candidate project folders
 * inside this device's authorized local workspace roots. Service-key
 * auth only — the Next.js layer decides which signed-in user may see
 * the result. Returns canonical paths; registration re-validates.
 */
app.get("/internal/local-discovery", requireInternalServiceAuth, (_req: AuthenticatedRequest, res: Response) => {
  res.json(discoverLocalProjects());
});

/**
 * POST /internal/workspace/:workspaceId/local-write-grant
 * Local Project Bridge: sync the user's explicit write grant onto the
 * workspace descriptor. Called by the Next.js layer after it persists
 * local_write_granted on the project row — the DB stays the source of
 * truth; this endpoint only mirrors it into the runtime gate. Verifies
 * userId ownership like every other internal workspace route.
 * Body: { userId, granted: boolean, execGranted?: boolean }
 * `granted` mirrors local_write_granted (file mutations); `execGranted`
 * mirrors local_exec_granted (command execution + preview lifecycle).
 * Omitting execGranted leaves the current exec flag untouched so older
 * callers never accidentally widen or narrow it.
 */
app.post("/internal/workspace/:workspaceId/local-write-grant", requireInternalServiceAuth, (req: AuthenticatedRequest, res: Response) => {
  const workspaceId = req.params.workspaceId;
  const userId = String(req.body?.userId || "");
  const granted = req.body?.granted === true;
  const execGranted = typeof req.body?.execGranted === "boolean" ? req.body.execGranted : undefined;

  if (!userId) {
    res.status(400).json({ error: "Missing userId" });
    return;
  }

  const ws = getWorkspace(workspaceId);
  if (!ws) {
    res.status(404).json({ error: "Workspace not found" });
    return;
  }
  if (ws.userId !== userId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  const updated = setWorkspaceWriteEnabled(workspaceId, granted);
  let killedSessions = 0;
  if (execGranted !== undefined) {
    const wasExecEnabled = getWorkspace(workspaceId)?.execEnabled === true;
    setWorkspaceExecEnabled(workspaceId, execGranted);
    // Revoking exec must terminate already-open shells — an established
    // PTY would otherwise keep executing after the grant is withdrawn.
    // Only on a true→false transition so unrelated grant syncs never
    // kill sessions.
    if (wasExecEnabled && !execGranted) {
      killedSessions = ptyManager.killByWorkspace(workspaceId, "exec_grant_revoked");
    }
  }
  res.json({
    workspaceId,
    writeEnabled: updated?.writeEnabled === true,
    execEnabled: getWorkspace(workspaceId)?.execEnabled === true,
    killedSessions,
  });
});

/**
 * POST /internal/workspace/:workspaceId/local-device-access
 * Local Project Bridge: push paired-device revocation state onto the
 * descriptor. Called by the Next.js layer when a local_devices row is
 * revoked or re-paired. While revoked, EVERY operation on the workspace
 * — reads included — fails closed with DEVICE_REVOKED, which is what
 * makes revocation immediate for direct /ws-files calls that bypass
 * Next.js. Verifies userId ownership like every internal route.
 * Body: { userId, revoked: boolean }
 */
app.post("/internal/workspace/:workspaceId/local-device-access", requireInternalServiceAuth, (req: AuthenticatedRequest, res: Response) => {
  const workspaceId = req.params.workspaceId;
  const userId = String(req.body?.userId || "");
  const revoked = req.body?.revoked === true;

  if (!userId) {
    res.status(400).json({ error: "Missing userId" });
    return;
  }

  const ws = getWorkspace(workspaceId);
  if (!ws) {
    res.status(404).json({ error: "Workspace not found" });
    return;
  }
  if (ws.userId !== userId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  const updated = setWorkspaceDeviceAccessRevoked(workspaceId, revoked);
  // Revocation must also terminate already-open interactive shells —
  // an established PTY would otherwise keep executing commands on a
  // device the user has cut off until it idles out.
  let killedSessions = 0;
  if (revoked) {
    killedSessions = ptyManager.killByWorkspace(workspaceId, "device_revoked");
  }
  res.json({
    workspaceId,
    deviceAccessRevoked: updated?.deviceAccessRevoked === true,
    killedSessions,
  });
});

/**
 * GET /internal/device-identity
 * Local Project Bridge: this device's cryptographic identity — an
 * Ed25519 keypair generated on first use and persisted under the
 * workspace root. fingerprint = sha256("litt-local-device:" + publicKey),
 * unique per install and underivable from the service URL. Service-key
 * auth only; the Next.js pairing flow verifies proof-of-possession via
 * POST /internal/device-identity/sign before storing the fingerprint.
 */
app.get("/internal/device-identity", requireInternalServiceAuth, (_req: AuthenticatedRequest, res: Response) => {
  const identity = getDeviceIdentity(WORKSPACE_ROOT);
  res.json({ fingerprint: identity.fingerprint, publicKey: identity.publicKeyPem });
});

/**
 * POST /internal/device-enrollment/challenge
 * Issues a single-use nonce the device is willing to sign. Called by
 * the Next.js pairing flow immediately before requesting the signature.
 * The nonce store lives in device-identity.ts (single-use, 2-minute
 * TTL) so the sign endpoint can never become a general oracle.
 */
app.post("/internal/device-enrollment/challenge", requireInternalServiceAuth, (_req: AuthenticatedRequest, res: Response) => {
  res.json({ nonce: issueEnrollmentNonce() });
});

/**
 * POST /internal/device-identity/sign
 * Body: { nonce: string } → { signature: base64 }. Only signs nonces
 * previously issued by /internal/device-enrollment/challenge, and each
 * nonce is consumed on use — replayed or self-chosen nonces are
 * rejected. Pairing verifies the signature against the public key,
 * proving the responder holds the keypair the fingerprint commits to.
 */
app.post("/internal/device-identity/sign", requireInternalServiceAuth, (req: AuthenticatedRequest, res: Response) => {
  const nonce = typeof req.body?.nonce === "string" ? req.body.nonce : "";
  if (!nonce || nonce.length > 512) {
    res.status(400).json({ error: "Missing or oversized nonce" });
    return;
  }
  if (!consumeEnrollmentNonce(nonce)) {
    res.status(403).json({ error: "Nonce was not issued by this device, has expired, or has already been used" });
    return;
  }
  res.json({ signature: signDeviceNonce(WORKSPACE_ROOT, nonce) });
});

/**
 * GET /internal/sandbox/availability?userId=<clerkId>
 * Service-to-service only. Reports — from the gate itself, never
 * from a config claim — whether sandbox execution would route for
 * this user RIGHT NOW (design note §4.6): provider configured,
 * routing-enabled environment, owner allowlist, and a fresh green
 * canary. The web app's repo gates consult this instead of answering
 * from their own copy of the host policy. Response carries booleans
 * and the provider name only — no sandbox ids, no secrets.
 */
app.get("/internal/sandbox/availability", requireInternalServiceAuth, (req: AuthenticatedRequest, res: Response) => {
  const userId = String(req.query.userId || "");
  const decision = userId
    ? sandboxStack.gate.decide(userId)
    : { allowed: false, reason: "not-owner" as const };
  res.json({
    provider: sandboxStack.config.providerName,
    routingEnabled: sandboxStack.config.routingEnabled,
    verified: sandboxStack.verification.isVerified(),
    allowed: decision.allowed,
    reason: decision.reason,
  });
});

/**
 * POST /internal/workspace/:workspaceId/exec
 * Execute a command in the workspace. Service-to-service only.
 * Returns stdout, stderr, exit code, and duration.
 */
app.post("/internal/workspace/:workspaceId/exec", requireInternalServiceAuth, async (req: AuthenticatedRequest, res: Response) => {
  const workspaceId = req.params.workspaceId;
  const userId = String(req.body?.userId || "");
  const command = String(req.body?.command || "");
  const stdinInput = typeof req.body?.stdin === "string" ? req.body.stdin : undefined;
  // Optional per-command PROJECT env (Phase 2): a plain object of
  // string values, size-capped here and value-guarded against the
  // terminal's own platform secrets inside the provider (env.ts).
  // Anything malformed is dropped, never partially applied. Absent
  // env keeps the pre-Phase-2 behavior byte-identical.
  let commandEnv: Record<string, string> | undefined;
  if (req.body?.env && typeof req.body.env === "object" && !Array.isArray(req.body.env)) {
    const entries = Object.entries(req.body.env as Record<string, unknown>)
      .filter((e): e is [string, string] => typeof e[1] === "string")
      .slice(0, 64);
    if (entries.length > 0) commandEnv = Object.fromEntries(entries);
  }

  if (!userId || !command) {
    res.status(400).json({ error: "Missing userId or command" });
    return;
  }

  const ws = getWorkspace(workspaceId);
  if (!ws) {
    res.status(404).json({ error: "Workspace not found" });
    return;
  }
  if (ws.userId !== userId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  if (localRootIntactOrDeny(ws, res)) return;
  if (localDeviceAccessDenied(ws, res)) return;
  if (localExecDenied(ws, res)) return;
  if (!ws.ready) {
    res.status(409).json({ error: "Workspace not ready" });
    return;
  }

  // Block dangerous commands
  if (isBlockedCommand(command)) {
    auditCommand(userId, workspaceId, command, true);
    res.status(403).json({ error: "Blocked unsafe command" });
    return;
  }

  auditCommand(userId, workspaceId, command, false);

  // ─── Sandbox route (Phase 1, production-enabled Phase 2) ─────────
  // Exactly one surface routes into a verified sandbox: this one, and
  // only when the gate passes (E2B provider configured +
  // routing-enabled environment + owner + fresh green canary — see
  // sandbox/exec-router.ts). Phase 2 lifecycle: the executor runs the
  // command in the workspace's own sandbox (descriptor binding,
  // content mirrored in, pending forward-pushes flushed first) and
  // HOLDS this response until sync-back to the volume completes,
  // because callers read files straight afterwards. When the gate is
  // closed the executor returns null and the request continues down
  // the pre-Phase-1 path below, untouched. A provider or sync failure
  // after the gate opened is surfaced as an execution failure; it
  // never falls back to host execution here.
  const sandboxStartTime = Date.now();
  try {
    const sandboxOutcome = await sandboxExecutor.executeCommand(ws, {
      command,
      stdin: stdinInput,
      timeoutMs: 120_000,
      env: commandEnv,
    });
    if (sandboxOutcome) {
      res.json({
        exitCode: sandboxOutcome.result.exitCode,
        stdout: sandboxOutcome.result.stdout,
        stderr: sandboxOutcome.result.stderr,
        durationMs: sandboxOutcome.result.durationMs,
        runId: `sandbox:${sandboxOutcome.sandboxId}`,
        policyEffect: "sandbox_exec",
        approved: true,
      });
      return;
    }
  } catch (err) {
    const durationMs = Date.now() - sandboxStartTime;
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({
      error: "Sandbox execution failed",
      message,
      durationMs,
    });
    return;
  }

  // ─── Route through the canonical ExecutionGateway ───────────────
  // This endpoint previously called child_process.execFile directly
  // with `bash -c <command>` — bypassing the ExecutionGateway, risk
  // classification, mode/policy enforcement, and RuntimeStore lifecycle.
  //
  // Now it routes through getExecutionGateway() → project.run, which
  // enforces the canonical authority. The command is parsed into
  // structured argv (command + args) to avoid shell-string interpolation.
  const startTime = Date.now();
  const parts = command.trim().split(/\s+/);
  const cmd = parts[0] ?? "";
  const cmdArgs = parts.slice(1);

  try {
    // Eager fail-closed check: the gateway may convert an executor refusal
    // into a generic failed result, so refuse before it is ever consulted.
    assertHostExecutionPermitted("workspace.exec");
    const gateway = getExecutionGateway(ws.root, "act");
    const gwResult = await gateway.execute({
      toolId: "project.run",
      inputs: { command: cmd, args: cmdArgs, stdin: stdinInput },
      cwd: ws.root,
      mode: "act",
      identity: {
        tenantId: "terminal-server",
        userId,
        actorId: userId,
        trusted: true, // service-to-service, authenticated at boundary
        interaction: "headless",
      },
      timeoutMs: 120_000,
    });

    const result = gwResult.result;
    const exitCode = (result.data.exitCode as number | null) ?? (result.success ? 0 : 1);
    const durationMs = Date.now() - startTime;

    res.json({
      exitCode,
      stdout: (result.data.stdout as string) ?? "",
      stderr: (result.data.stderr as string) ?? "",
      durationMs,
      // Gateway enforcement metadata
      runId: gwResult.runId,
      policyEffect: gwResult.policyEffect,
      approved: gwResult.approved,
    });
  } catch (err) {
    if (respondIfHostExecBlocked(err, res)) return;
    const durationMs = Date.now() - startTime;
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({
      error: "Execution failed",
      message,
      durationMs,
    });
  }
});

// ─── Internal Preview Endpoints ────────────────────────────────────
// These endpoints manage preview runtimes (dev servers) on the terminal
// server. The browser never calls these directly — Next.js calls them
// using TERMINAL_INTERNAL_SERVICE_KEY.

/**
 * POST /internal/workspace/:workspaceId/preview/start
 * Start a preview dev server for the workspace.
 */
app.post("/internal/workspace/:workspaceId/preview/start", requireInternalServiceAuth, async (req: AuthenticatedRequest, res: Response) => {
  const workspaceId = req.params.workspaceId;
  const userId = String(req.body?.userId || "");
  const framework = req.body?.framework ? String(req.body.framework) : undefined;
  const command = req.body?.command ? String(req.body.command) : undefined;
  const packageManager = req.body?.packageManager ? String(req.body.packageManager) : undefined;
  // Project-configured env (e.g. Clerk keys from the project's secret
  // store). Sanitized to a small string map — values are NEVER logged.
  const projectEnv = sanitizeProjectEnv(req.body?.projectEnv);

  if (!userId) {
    res.status(400).json({ error: "Missing userId" });
    return;
  }

  const ws = getWorkspace(workspaceId);
  if (!ws) {
    res.status(404).json({ error: "Workspace not found" });
    return;
  }
  if (ws.userId !== userId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  if (localRootIntactOrDeny(ws, res)) return;
  if (localDeviceAccessDenied(ws, res)) return;
  if (localExecDenied(ws, res)) return;
  if (!ws.ready) {
    res.status(409).json({ error: "Workspace not ready" });
    return;
  }

  try {
    const runtime = await startPreview({ workspaceId, userId, framework, command, packageManager, projectEnv });
    res.json({
      workspaceId: runtime.workspaceId,
      status: runtime.status,
      port: runtime.port,
      framework: runtime.framework,
      command: runtime.command,
      startedAt: runtime.startedAt,
    });
  } catch (err) {
    if (respondIfHostExecBlocked(err, res)) return;
    const message = err instanceof Error ? err.message : String(err);
    const errorCode = (err as { code?: string }).code ?? null;
    res.status(500).json({ error: message, errorCode });
  }
});

/**
 * POST /internal/workspace/:workspaceId/preview/ensure-env
 * Restart the preview ONLY if the provided project env differs from what
 * the running preview started with. Lets callers react to secret
 * rotation without a disruptive restart when nothing changed.
 * Responds with { restarted, status } — never echoes env values.
 */
app.post("/internal/workspace/:workspaceId/preview/ensure-env", requireInternalServiceAuth, async (req: AuthenticatedRequest, res: Response) => {
  const workspaceId = req.params.workspaceId;
  const userId = String(req.body?.userId || "");
  const projectEnv = sanitizeProjectEnv(req.body?.projectEnv);

  if (!userId) {
    res.status(400).json({ error: "Missing userId" });
    return;
  }

  const ensureEnvWs = getWorkspace(workspaceId);
  if (localRootIntactOrDeny(ensureEnvWs, res)) return;
  if (localDeviceAccessDenied(ensureEnvWs, res)) return;
  if (localExecDenied(ensureEnvWs, res)) return;

  try {
    const { restarted, runtime } = await ensurePreviewEnv(workspaceId, userId, projectEnv);
    res.json({ restarted, status: runtime?.status ?? "stopped" });
  } catch (err) {
    if (respondIfHostExecBlocked(err, res)) return;
    const message = err instanceof Error ? err.message : String(err);
    const errorCode = (err as { code?: string }).code ?? null;
    res.status(500).json({ error: message, errorCode });
  }
});

/**
 * GET /internal/workspace/:workspaceId/preview/status
 * Get the current preview runtime status, with a live health check.
 */
app.get("/internal/workspace/:workspaceId/preview/status", requireInternalServiceAuth, async (req: AuthenticatedRequest, res: Response) => {
  const workspaceId = req.params.workspaceId;
  const userId = String(req.query.userId || "");

  if (!userId) {
    res.status(400).json({ error: "Missing userId query parameter" });
    return;
  }

  const ws = getWorkspace(workspaceId);
  if (!ws) {
    res.status(404).json({ error: "Workspace not found" });
    return;
  }
  if (ws.userId !== userId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  // If runtime says ready, verify with a live health probe
  const status = getPreviewStatus(workspaceId);
  if (status.status === "ready") {
    const healthy = await verifyPreviewHealth(workspaceId);
    if (!healthy) {
      // Process died — return the updated status
      const updated = getPreviewStatus(workspaceId);
      res.json(updated);
      return;
    }
  }

  res.json(status);
});

/**
 * POST /internal/workspace/:workspaceId/preview/stop
 * Stop the preview dev server.
 */
app.post("/internal/workspace/:workspaceId/preview/stop", requireInternalServiceAuth, async (req: AuthenticatedRequest, res: Response) => {
  const workspaceId = req.params.workspaceId;
  const userId = String(req.body?.userId || "");

  if (!userId) {
    res.status(400).json({ error: "Missing userId" });
    return;
  }

  const ws = getWorkspace(workspaceId);
  if (!ws) {
    res.status(404).json({ error: "Workspace not found" });
    return;
  }
  if (ws.userId !== userId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  await stopPreviewAndWait(workspaceId);
  res.json({ workspaceId, status: "stopped" });
});

/**
 * POST /internal/workspace/:workspaceId/preview/restart
 * Restart the preview dev server.
 */
app.post("/internal/workspace/:workspaceId/preview/restart", requireInternalServiceAuth, async (req: AuthenticatedRequest, res: Response) => {
  const workspaceId = req.params.workspaceId;
  const userId = String(req.body?.userId || "");
  const projectEnv = sanitizeProjectEnv(req.body?.projectEnv);

  if (!userId) {
    res.status(400).json({ error: "Missing userId" });
    return;
  }

  const ws = getWorkspace(workspaceId);
  if (!ws) {
    res.status(404).json({ error: "Workspace not found" });
    return;
  }
  if (ws.userId !== userId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  if (localRootIntactOrDeny(ws, res)) return;
  if (localDeviceAccessDenied(ws, res)) return;
  if (localExecDenied(ws, res)) return;

  try {
    const runtime = await restartPreview(workspaceId, projectEnv);
    res.json({
      workspaceId: runtime.workspaceId,
      status: runtime.status,
      port: runtime.port,
      framework: runtime.framework,
      command: runtime.command,
      startedAt: runtime.startedAt,
    });
  } catch (err) {
    if (respondIfHostExecBlocked(err, res)) return;
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  }
});

/**
 * GET /internal/workspace/:workspaceId/preview/logs
 * Get recent preview stdout/stderr logs.
 */
app.get("/internal/workspace/:workspaceId/preview/logs", requireInternalServiceAuth, (req: AuthenticatedRequest, res: Response) => {
  const workspaceId = req.params.workspaceId;
  const userId = String(req.query.userId || "");
  const lines = Math.min(Number(req.query.lines) || 100, 500);

  if (!userId) {
    res.status(400).json({ error: "Missing userId query parameter" });
    return;
  }

  const ws = getWorkspace(workspaceId);
  if (!ws) {
    res.status(404).json({ error: "Workspace not found" });
    return;
  }
  if (ws.userId !== userId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  const logs = getPreviewLogs(workspaceId, lines);
  res.json({ workspaceId, logs });
});

/**
 * /preview/:workspaceId/*
 * Public preview proxy — proxies HTTP requests to the workspace's
 * dev server running on localhost:<port>. This is how the browser
 * accesses the running application.
 *
 * Access is protected by a preview token query parameter (or
 * X-Preview-Token header). The check is FAIL-CLOSED: when
 * PREVIEW_ACCESS_TOKEN is not configured, all requests are denied.
 *
 * Handler lives in preview/proxy.ts so the routing-parity regression
 * tests exercise the same code registered here.
 */
registerPreviewProxyRoute(app);

function getUserWorkspace(userId: string) {
  const workspace = resolve(WORKSPACE_ROOT, userId);
  mkdirSync(workspace, { recursive: true });
  return workspace;
}

function safePath(userId: string, filePath: string) {
  const workspace = getUserWorkspace(userId);
  // Symlink-aware: rejects paths that escape via symlinked components,
  // including writes of new files through a symlinked parent directory.
  return resolveWorkspacePathSecure(workspace, filePath);
}

function requireTerminalAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    req.terminalUserId = verifyTerminalToken(
      bearerToken(req.headers.authorization),
    ).sub;
    next();
  } catch {
    res.status(401).json({ error: "Unauthorized" });
  }
}

app.use("/files", requireTerminalAuth);

app.get("/files", (req: AuthenticatedRequest, res) => {
  const userId = req.terminalUserId!;
  const dirPath = String(req.query.path || ".");
  try {
    const target = safePath(userId, dirPath);
    const entries = readdirSync(target, { withFileTypes: true }).map((entry) => ({
      name: entry.name,
      type: entry.isDirectory() ? "folder" : "file",
    }));
    res.json({ entries });
  } catch (err) {
    const { status, error } = fileErrorResponse(err, "Failed to list files", "Path not found");
    res.status(status).json({ error });
  }
});

app.post("/files/read", (req: AuthenticatedRequest, res) => {
  const userId = req.terminalUserId!;
  const filePath = String(req.body.path || "");
  try {
    const target = safePath(userId, filePath);
    const stats = statSync(target);
    if (!stats.isFile()) {
      return res.status(400).json({ error: "Not a file" });
    }
    if (stats.size > MAX_READ_SIZE) {
      return res
        .status(413)
        .json({ error: `File exceeds maximum read size of ${MAX_READ_SIZE} bytes` });
    }
    const content = readFileSync(target, "utf-8");
    res.json({ content });
  } catch (err) {
    const { status, error } = fileErrorResponse(err, "Failed to read file");
    res.status(status).json({ error });
  }
});

app.post("/files/write", (req: AuthenticatedRequest, res) => {
  const userId = req.terminalUserId!;
  const filePath = String(req.body.path || "");
  const content = String(req.body.content || "");
  if (Buffer.byteLength(content, "utf8") > MAX_WRITE_SIZE) {
    return res
      .status(413)
      .json({ error: `Content exceeds maximum write size of ${MAX_WRITE_SIZE} bytes` });
  }
  try {
    const target = safePath(userId, filePath);
    mkdirSync(resolve(target, ".."), { recursive: true });
    writeFileSync(target, content, "utf-8");
    res.json({ saved: true });
  } catch (err) {
    const { status, error } = fileErrorResponse(err, "Failed to write file");
    res.status(status).json({ error });
  }
});

app.post("/files/delete", (req: AuthenticatedRequest, res) => {
  const userId = req.terminalUserId!;
  const filePath = String(req.body.path || "");
  if (!filePath || filePath === ".") {
    return res.status(400).json({ error: "Refusing to delete workspace root" });
  }
  try {
    const target = safePath(userId, filePath);
    deleteResolvedPath(target);
    res.json({ deleted: true });
  } catch (err) {
    const { status, error } = fileErrorResponse(err, "Failed to delete file");
    res.status(status).json({ error });
  }
});

// ─── Workspace-scoped file endpoints ───────────────────────────
// These endpoints require BOTH a terminal token (user auth) AND a
// workspaceId. They verify that the workspace belongs to the user
// and operate only within the workspace root.

function resolveWorkspacePath(workspaceId: string, userId: string, filePath: string): string {
  const ws = getWorkspace(workspaceId);
  if (!ws) throw new Error("Workspace not found");
  if (ws.userId !== userId) throw new Error("Forbidden");
  if (!ws.ready) throw new Error("Workspace not ready");

  // Symlink-aware: rejects paths that escape via symlinked components,
  // including writes of new files through a symlinked parent directory.
  return resolveWorkspacePathSecure(ws.root, filePath);
}

/** Middleware: extract workspaceId from header and verify it belongs to the user. */
function requireWorkspaceAuth(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const userId = verifyTerminalToken(bearerToken(req.headers.authorization)).sub;
    req.terminalUserId = userId;
    const workspaceId = req.headers["x-workspace-id"] as string | undefined;
    if (!workspaceId) {
      res.status(400).json({ error: "Missing X-Workspace-Id header" });
      return;
    }
    const ws = getWorkspace(workspaceId);
    if (!ws) {
      res.status(404).json({ error: "Workspace not found" });
      return;
    }
    if (ws.userId !== userId) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    if (!ws.ready) {
      res.status(409).json({ error: "Workspace not ready" });
      return;
    }
    if (localRootIntactOrDeny(ws, res)) return;
    if (localDeviceAccessDenied(ws, res)) return;
    req.workspaceId = workspaceId;
    req.workspaceRoot = ws.root;
    next();
  } catch {
    res.status(401).json({ error: "Unauthorized" });
  }
}

app.use("/ws-files", requireWorkspaceAuth);

app.get("/ws-files", (req: AuthenticatedRequest, res) => {
  const dirPath = String(req.query.path || ".");
  try {
    const target = resolveWorkspacePathSecure(req.workspaceRoot!, dirPath);
    const entries = readdirSync(target, { withFileTypes: true })
      // The .litt system dir (scaffolding manifest, checkpoints) is
      // platform state, not project content — keep it out of listings.
      .filter((entry) => entry.name !== SCAFFOLD_DIR_NAME)
      .map((entry) => ({
        name: entry.name,
        type: entry.isDirectory() ? "folder" : "file",
      }));
    res.json({ entries, workspaceId: req.workspaceId });
  } catch (err) {
    const { status, error } = fileErrorResponse(err, "Failed to list files", "Path not found");
    res.status(status).json({ error });
  }
});

app.post("/ws-files/read", (req: AuthenticatedRequest, res) => {
  const filePath = String(req.body.path || "");
  const encoding = String(req.body.encoding || "utf-8");
  if (encoding !== "utf-8" && encoding !== "base64") {
    return res.status(400).json({ error: `Unsupported encoding: ${encoding}` });
  }
  try {
    const target = resolveWorkspacePath(req.workspaceId!, req.terminalUserId!, filePath);
    const stats = statSync(target);
    if (!stats.isFile()) {
      return res.status(400).json({ error: "Not a file" });
    }
    if (stats.size > MAX_READ_SIZE) {
      return res.status(413).json({ error: `File exceeds max read size (${MAX_READ_SIZE} bytes)` });
    }
    const raw = readFileSync(target);
    const content = encoding === "base64" ? raw.toString("base64") : raw.toString("utf-8");
    // Echo the encoding actually applied so callers can detect a terminal
    // build that ignored it — a utf-8 decode of binary bytes otherwise
    // masquerades as base64 and corrupts anything that stores it as text.
    res.json({ content, size: stats.size, encoding, workspaceId: req.workspaceId });
  } catch (err) {
    const { status, error } = fileErrorResponse(err, "Failed to read file");
    res.status(status).json({ error });
  }
});

app.post("/ws-files/write", async (req: AuthenticatedRequest, res) => {
  if (localWriteDenied(getWorkspace(req.workspaceId ?? ""), res)) return;
  const filePath = String(req.body.path || "");
  const content = String(req.body.content || "");
  const encoding = String(req.body.encoding || "utf-8");
  if (!filePath || filePath === ".") {
    return res.status(400).json({ error: "Refusing to write to workspace root" });
  }
  // Size enforcement: binary (base64) writes are measured on DECODED bytes
  // against the 50MB binary cap so the advertised asset limit is reachable;
  // text writes keep the 1MB cap.
  const sizeCheck = validateWritePayload(encoding, content);
  if (!sizeCheck.ok) {
    return res.status(sizeCheck.status).json({ error: sizeCheck.error });
  }
  try {
    const target = resolveWorkspacePath(req.workspaceId!, req.terminalUserId!, filePath);
    // Compare-and-swap: when the caller pins a revision, refuse the write if
    // the file changed since — a visual edit must never silently clobber a
    // concurrent agent/user write. Synchronous check → no interleaving.
    const expectedSha256 =
      typeof req.body.expectedSha256 === "string" ? req.body.expectedSha256 : undefined;
    if (expectedSha256 !== undefined) {
      const cas = checkExpectedSha256(target, expectedSha256);
      if (!cas.ok) {
        return res.status(409).json({
          error: `Revision conflict: "${filePath}" ${cas.reason}`,
          code: "REVISION_CONFLICT",
          currentSha256: cas.currentSha256,
        });
      }
    }
    // ─── Starter-scaffolding replacement (brief §7) ─────────────────
    // Deterministic complement to the prompt-text rule: the `scaffolded`
    // manifest — not text matching — is the authority on whether this
    // workspace is still on untouched starter scaffolding. A write that
    // overwrites a scaffold file means a build is starting: checkpoint
    // first, then remove the untouched scaffolding wholesale BEFORE this
    // write lands, so the agent can never merge with it. Any other first
    // write is a user-authored edit/addition: the flag is consumed and
    // nothing is deleted (the page is preserved).
    let scaffold: Awaited<ReturnType<typeof replaceScaffoldingForWrite>> | undefined;
    try {
      scaffold = await replaceScaffoldingForWrite(req.workspaceRoot!, filePath);
      if (scaffold.acted) {
        console.log(
          `[Scaffold] replaced untouched starter scaffolding in workspace ${req.workspaceId} ` +
            `(removed: ${scaffold.removedFiles.join(", ") || "none"}, ` +
            `checkpoint: ${scaffold.checkpoint?.kind}:${scaffold.checkpoint?.ref ?? "none"})`,
        );
      }
    } catch (scaffoldErr) {
      // The scaffold check must never block a legitimate write: log and
      // continue. The prompt-text rule remains as defense-in-depth.
      console.warn(
        "[Scaffold] replacement check failed:",
        scaffoldErr instanceof Error ? scaffoldErr.message : scaffoldErr,
      );
    }
    // Atomic replace: write to a sibling temp file + rename so a crash
    // mid-write can never leave the user's file truncated or half-written.
    // writeFileAtomic creates parent directories itself.
    if (sizeCheck.binary) {
      // Binary file write — used by the "Use asset in project" feature to
      // save generated images/audio/video into the project workspace.
      writeFileAtomic(target, sizeCheck.binary);
    } else {
      writeFileAtomic(target, content);
    }
    // Forward into a live sandbox (Phase 2 lifecycle): the volume
    // write succeeded, so the sandbox must learn about it — the
    // scaffold removals first (they happened before this write),
    // then the manifest that recorded them, then the file itself.
    if (scaffold?.acted) {
      for (const removed of scaffold.removedFiles) {
        forwardWsFileChange(req.workspaceId!, { relPath: removed, kind: "delete" });
      }
      forwardWsFileChange(req.workspaceId!, {
        relPath: `${SCAFFOLD_DIR_NAME}/${SCAFFOLD_MANIFEST_NAME}`,
        kind: "write",
      });
    }
    forwardWsFileChange(req.workspaceId!, { relPath: filePath, kind: "write" });
    res.json({
      saved: true,
      workspaceId: req.workspaceId,
      ...(scaffold?.acted ? { scaffold } : {}),
    });
  } catch (err) {
    const { status, error } = fileErrorResponse(err, "Failed to write file");
    res.status(status).json({ error });
  }
});

app.post("/ws-files/delete", (req: AuthenticatedRequest, res) => {
  if (localWriteDenied(getWorkspace(req.workspaceId ?? ""), res)) return;
  const filePath = String(req.body.path || "");
  if (!filePath || filePath === ".") {
    return res.status(400).json({ error: "Refusing to delete workspace root" });
  }
  try {
    const target = resolveWorkspacePath(req.workspaceId!, req.terminalUserId!, filePath);
    deleteResolvedPath(target);
    forwardWsFileChange(req.workspaceId!, { relPath: filePath, kind: "delete" });
    res.json({ deleted: true, workspaceId: req.workspaceId });
  } catch (err) {
    const { status, error } = fileErrorResponse(err, "Failed to delete file");
    res.status(status).json({ error });
  }
});

app.post("/ws-files/mkdir", (req: AuthenticatedRequest, res) => {
  if (localWriteDenied(getWorkspace(req.workspaceId ?? ""), res)) return;
  const filePath = String(req.body.path || "");
  if (!filePath || filePath === ".") {
    return res.status(400).json({ error: "Folder path is required" });
  }
  try {
    const target = resolveWorkspacePath(req.workspaceId!, req.terminalUserId!, filePath);
    if (mkdirResolvedPath(target) === "exists") return res.status(409).json({ error: "Path already exists" });
    forwardWsFileChange(req.workspaceId!, { relPath: filePath, kind: "mkdir" });
    res.json({ created: true, workspaceId: req.workspaceId });
  } catch (err) {
    const { status, error } = fileErrorResponse(err, "Failed to create folder");
    res.status(status).json({ error });
  }
});

app.post("/ws-files/rename", (req: AuthenticatedRequest, res) => {
  if (localWriteDenied(getWorkspace(req.workspaceId ?? ""), res)) return;
  const filePath = String(req.body.path || "");
  const newPath = String(req.body.newPath || "");
  if (!filePath || !newPath || filePath === "." || newPath === ".") {
    return res.status(400).json({ error: "Both source and destination paths are required" });
  }
  try {
    const source = resolveWorkspacePath(req.workspaceId!, req.terminalUserId!, filePath);
    const target = resolveWorkspacePath(req.workspaceId!, req.terminalUserId!, newPath);
    if (!existsSync(source)) return res.status(404).json({ error: "Source path not found" });
    if (existsSync(target)) return res.status(409).json({ error: "Destination path already exists" });
    renameSync(source, target);
    forwardWsFileChange(req.workspaceId!, {
      relPath: filePath,
      kind: "rename",
      newRelPath: newPath,
    });
    res.json({ renamed: true, workspaceId: req.workspaceId });
  } catch (err) {
    const { status, error } = fileErrorResponse(err, "Failed to rename path");
    res.status(status).json({ error });
  }
});

io.use((socket, next) => {
  try {
    const tokenPayload = verifyTerminalToken(socket.handshake.auth?.token);
    // ─── Owner gate (P0, defense in depth) ────────────────────────
    // Rejects terminal JWTs minted for non-owners in the window
    // before this gate deployed.
    if (!isTerminalOwner(tokenPayload.sub)) {
      next(new Error("Forbidden"));
      return;
    }
    socket.data.userId = tokenPayload.sub;
    socket.data.cwd = tokenPayload.cwd;  // Authenticated Desktop cwd from JWT
    // Optional resume hint. It is only a hint: the PTY manager re-checks
    // ownership + workspace scope before re-attaching anything.
    const resumeSessionId = socket.handshake.auth?.resumeSessionId;
    socket.data.resumeSessionId =
      typeof resumeSessionId === "string" && /^[0-9a-f-]{36}$/i.test(resumeSessionId)
        ? resumeSessionId
        : undefined;
    const workspaceId = tokenPayload.wid;
    if (workspaceId) {
      const ws = getWorkspace(String(workspaceId));
      if (!ws) {
        next(new Error("Workspace not found"));
        return;
      }
      if (ws.userId !== socket.data.userId) {
        next(new Error("Forbidden"));
        return;
      }
      if (!ws.ready) {
        next(new Error("Workspace not ready"));
        return;
      }
      // Local Project Bridge: the interactive PTY is command execution,
      // so it must honor the same gates as /internal exec — device
      // revocation, root integrity, and the explicit exec grant. Without
      // this a valid JWT could open a shell in a revoked or read-only
      // local folder.
      if (ws.localManaged === true) {
        if (!localWorkspaceRootIntact(ws.root)) {
          next(new Error("Local project folder changed or is no longer inside the authorized roots"));
          return;
        }
        if (ws.deviceAccessRevoked === true) {
          next(new Error("The device paired to this local project has been revoked"));
          return;
        }
        if (ws.execEnabled !== true) {
          next(new Error("Command execution has not been granted for this local project"));
          return;
        }
      }
      socket.data.workspaceId = ws.workspaceId;
      socket.data.workspaceRoot = ws.root;
      socket.data.projectId = ws.projectId;
    }
    next();
  } catch {
    next(new Error("Unauthorized"));
  }
});

// ─── Isolation gate (fail closed) ─────────────────────────────────
// Runs after authentication so unauthenticated callers learn nothing.
// When terminal execution is disabled (production without a working Docker
// runtime) the socket is refused before any workspace or PTY work happens.
io.use((socket, next) => {
  if (isTrustedLocalEnvironment(process.env) && isUntrustedLocalRequest(socket.handshake.headers)) {
    next(new Error("Terminal unavailable: local execution serves direct local requests only"));
    return;
  }
  getTerminalIsolationVerdict()
    .then((verdict) => {
      if (verdict.terminalExecution !== "enabled") {
        console.error("[Terminal] Connection refused:", verdict.reason);
        next(new Error("Terminal unavailable: isolation not verified"));
        return;
      }
      next();
    })
    .catch(() => next(new Error("Terminal unavailable: isolation check failed")));
});

io.on("connection", (socket) => {
  const userId = String(socket.data.userId);
  const workspaceId = socket.data.workspaceId as string | undefined;
  const projectId = socket.data.projectId as string | undefined;
  const desktopCwd = socket.data.cwd as string | undefined;

  // If a workspaceId was provided and verified, use the workspace root.
  // Otherwise fall back to the user's root workspace (legacy behavior).
  const workspace = (socket.data.workspaceRoot as string | undefined) ?? resolve(WORKSPACE_ROOT, userId);
  mkdirSync(workspace, { recursive: true });

  console.log("[Terminal] Connected:", { userId, workspaceId: workspaceId ?? "default", projectId: projectId ?? "none" });
  if (desktopCwd) {
    console.log("[Terminal] Authenticated desktop cwd:", desktopCwd);
  }

  // ─── Create PTY session via the canonical manager ───────────────
  // PtySessionManager handles: spawn, metadata, idle/lifetime timers,
  // max concurrent enforcement, workspace boundary validation, and cleanup.
  // The allowedRoot is the server-side resolved workspace root — the
  // manager validates that cwd is within this root before spawning.
  // Transport callbacks for THIS socket. Used both for a fresh session and
  // when re-attaching a parked one, so a resumed shell streams to the new
  // socket and never to the closed one.
  const socketCallbacks = {
    onData: (data: string) => socket.emit("terminal:output", data),
    onExit: ({ sessionId, exitCode, signal }: { sessionId: string; exitCode: number | null; signal?: number }) => {
      console.log("[Terminal] Exit:", { sessionId, exitCode, signal });
      socket.emit("terminal:output", `\r\n\x1b[31m[Session ended ${exitCode ?? signal}]\x1b[0m\r\n`);
    },
    isTransportWritable: () => {
      if (socket.disconnected) return false;
      const conn = (socket as any).conn;
      if (conn?.sendBuffer && Array.isArray(conn.sendBuffer) && conn.sendBuffer.length > 64) {
        return false;
      }
      return true;
    },
    onBackpressureWarning: ({ droppedChunks, droppedBytes }: { droppedChunks: number; droppedBytes: number }) => {
      const kb = Math.max(1, Math.round(droppedBytes / 1024));
      socket.emit(
        "terminal:output",
        `\r\n\x1b[33m\u26A0 Terminal output dropped (${droppedChunks} chunks, ~${kb} KiB) \u2014 connection too slow.\x1b[0m\r\n`,
      );
    },
  };

  let session: PtySessionSnapshot | null = null;
  let resumed = false;
  const resumeSessionId = socket.data.resumeSessionId as string | undefined;
  if (resumeSessionId) {
    session = ptyManager.reattach(resumeSessionId, userId, { workspaceId: workspaceId ?? null }, socketCallbacks);
    resumed = session !== null;
    console.log("[Terminal] Resume", resumed ? "succeeded" : "refused", { resumeSessionId });
  }

  if (!session) try {
    session = ptyManager.create({
      userId,
      projectId: projectId ?? null,
      workspaceId: workspaceId ?? null,
      cwd: workspace,
      allowedRoot: workspace,
      useDocker: USE_DOCKER,
      onData: socketCallbacks.onData,
      onExit: socketCallbacks.onExit,
      onOutputDropped: ({ sessionId, dropped }) => {
        console.warn("[Terminal] Output dropped:", { sessionId, dropped });
      },
      // Backpressure protection: the manager buffers up to
      // MAX_PENDING_OUTPUT_BYTES while the socket is backed up, then drops.
      isTransportWritable: socketCallbacks.isTransportWritable,
      onBackpressureWarning: socketCallbacks.onBackpressureWarning,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to start terminal";
    console.error("[Terminal] Start failed:", message);
    socket.emit("terminal:error", message);
    socket.disconnect();
    return;
  }
  if (!session) return;

  const sessionId = session.sessionId;

  socket.emit("session:ready", {
    sessionId,
    cwd: workspace,
    workspaceId: workspaceId ?? null,
    projectId: projectId ?? null,
    shell: session.shell,
    resumed,
  });

  socket.on("terminal:input", (data: string) => {
    if (typeof data !== "string") return;

    const userId = socket.data.userId || "unknown";

    // Rate limiting: max 60 inputs per 10s per socket
    const now = Date.now();
    const window = 10_000;
    if (!(socket as any).__rateBuckets) (socket as any).__rateBuckets = [];
    const buckets = (socket as any).__rateBuckets as number[];
    const recent = buckets.filter((t) => now - t < window);
    recent.push(now);
    (socket as any).__rateBuckets = recent;
    if (recent.length > 60) {
      socket.emit("terminal:output", "\r\n\x1b[33m⚠ Rate limit: too many commands. Slow down.\x1b[0m\r\n");
      return;
    }

    if (isBlockedCommand(data)) {
      auditCommand(userId, sessionId, data, true);
      socket.emit("terminal:output", "\r\n\x1b[31m⛔ Blocked unsafe command.\x1b[0m\r\n");
      return;
    }

    auditCommand(userId, sessionId, data, false);
    if (!ptyManager.input(sessionId, data, userId)) {
      // input rejected — wrong owner, exited, or oversized
      socket.emit("terminal:output", "\r\n\x1b[33m⚠ Input rejected (session ended or too large).\x1b[0m\r\n");
    }
  });

    socket.on("litt-code:command", async (input: string) => {
    if (typeof input !== "string") return;

    // Mobile commands (litt mobile:check, mobile:start, etc.) are dispatched
    // directly to the PTY as real shell commands — no LLM round-trip.
    const mobileCmd = dispatchMobileCommand(input);
    if (mobileCmd) {
      const userId = socket.data.userId || "unknown";
      auditCommand(userId, sessionId, mobileCmd.shellCommand, false);
      socket.emit("terminal:output", `\r\n\x1b[36m📱 ${mobileCmd.label}\x1b[0m\r\n`);
      ptyManager.input(sessionId, mobileCmd.shellCommand + "\r", userId);
      return;
    }

    socket.emit("terminal:output", "\r\n\x1b[36mLiTT is thinking...\x1b[0m\r\n");
    const cmdStart = Date.now();
    const userId = socket.data.userId || "unknown";

    // ─── Canonical operator path ───────────────────────────────────
    // Route through runLiTTOperator → runAgentLoop → ExecutionGateway.
    // This gives the NL path: tools, gateway enforcement, canonical
    // runId, RuntimeStore lifecycle events, and cross-surface identity.
    //
    // Falls back to the legacy askLiTTCode path ONLY if the model
    // provider is unreachable (no Ollama + no OPENROUTER_API_KEY).
    const canUseOperator = await operatorAvailable().catch(() => false);

    if (canUseOperator) {
      try {
        const result = await runLiTTOperator({
          prompt: input,
          cwd: workspace,
          userId,
          mode: "act",
          onModelStream: (event) => {
            if (event.type === "delta") {
              socket.emit("terminal:output", event.text.replace(/\n/g, "\r\n"));
            }
          },
        });

        socket.emit("terminal:output", "\r\n\x1b[36mLiTT:\x1b[0m\r\n");
        socket.emit("terminal:output", result.content.replace(/\n/g, "\r\n") + "\r\n");
        socket.emit("terminal:output", `\r\n\x1b[2mrunId: ${result.runId} (${result.termination}, ${result.rounds} rounds)\x1b[0m\r\n`);
      } catch (err) {
        const message = err instanceof Error ? err.message : "LiTT operator failed";
        socket.emit("terminal:output", `\r\n\x1b[31m⚠ ${message}\x1b[0m\r\n`);
      }
      return;
    }

    // ─── Legacy fallback (no model provider available) ─────────────
    runtimeSetPhase("thinking");
    try {
      const reply = await handleLiTTCodeCommand(input);
      runtimeCommandEnd("litt-code:command", true, 0, Date.now() - cmdStart, "LiTT replied (legacy)");
      socket.emit("terminal:output", "\r\n\x1b[36mLiTT:\x1b[0m\r\n");
      socket.emit("terminal:output", reply.replace(/\n/g, "\r\n") + "\r\n");
    } catch (err) {
      const message = err instanceof Error ? err.message : "LiTT failed";
      runtimeCommandEnd("litt-code:command", false, 1, Date.now() - cmdStart, message);
      socket.emit("terminal:output", `\r\n\x1b[31m⚠ ${message}\x1b[0m\r\n`);
    }
  });

  socket.on("terminal:resize", ({ cols, rows }: { cols: number; rows: number }) => {
    if (typeof cols === "number" && typeof rows === "number") {
      ptyManager.resize(sessionId, cols, rows, userId);
    }
  });

  // ── Natural-language chat ────────────────────────────────────────
  // Thin bridge: authenticated socket → streamLiTTCode → litt:event streaming back
  socket.on("litt:chat", async (req: { turnId: string; message: string }) => {
    if (!req?.turnId || typeof req?.message !== "string" || !req.message.trim()) {
      socket.emit("litt:event", { type: "error", turnId: req?.turnId ?? "unknown", message: "Invalid request: require turnId and non-empty message" });
      return;
    }

    const turnId = req.turnId;
    const message = req.message;

    console.log("[LiTT Chat] turn cwd:", desktopCwd || "none");

    // Call the canonical natural-language entrypoint
    try {
      if (!desktopCwd) {
        socket.emit("litt:event", {
          type: "error",
          turnId,
          message: "Authenticated Desktop project cwd is unavailable.",
        });
        return;
      }

      await streamLiTTOperator(
        message,
        desktopCwd,
        (event: LiTTEvent) => {
          // Re-emit only to the originating authenticated Desktop turn.
          socket.emit("litt:event", { ...event, turnId });
        },
      );
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : "LiTT chat failed";
      socket.emit("litt:event", { type: "error", turnId, message: errorMsg });
    }
  });

  // ── Remote model transport (CLI interactive cockpit) ───────────────
  //
  // Unlike litt:chat (streamLiTTOperator, above), this is a PURE model
  // completion proxy: it streams text + relays OpenRouter's native
  // tool_calls back to the caller, and never executes any tool or
  // touches any gateway/filesystem itself. The CLI's LOCAL project
  // tools execute on the user's own machine (the server has no access
  // to it) — the CLI's existing agent loop handles that unchanged;
  // only the model call moves server-side.
  //
  // Gated by the SAME billing.ts entitlement/credit check Commit A
  // added for the /api/command ask path — no separate, looser entry
  // point into model execution exists on this server.
  const activeModelStreams = new Map<string, AbortController>();

  socket.on("litt:model:request", (payload: ModelRequestPayload) =>
    handleModelRequest(userId, payload, (p) => socket.emit("litt:model:event", p), activeModelStreams),
  );

  socket.on("litt:model:cancel", (payload: { requestId?: string }) =>
    handleModelCancel(activeModelStreams, payload?.requestId),
  );

  socket.on("disconnect", () => {
    console.log("[Terminal] Disconnected:", sessionId);
    // A disconnect abandons any in-flight model streams for this socket
    // — abort them rather than letting them run to completion unheard.
    for (const controller of activeModelStreams.values()) controller.abort();
    activeModelStreams.clear();
    // Park the session instead of killing it: a refresh, an in-app
    // navigation or a network blip closes the socket, and the client
    // resumes with the same sessionId. The shell is killed only if nobody
    // resumes it within the grace window. userId came from the JWT, so
    // ownership is enforced by the manager.
    ptyManager.detach(sessionId, userId, PTY_RESUME_GRACE_MS);
  });
});

server.listen(PORT, BIND.host, () => {
  console.log(`🔥 LiTTree Terminal Server running on http://${BIND.host}:${PORT} (bind: ${BIND.reason})`);
  console.log(`   Allowed origins: ${ALLOWED_ORIGINS.join(", ")}`);
  console.log(`   Workspace root: ${WORKSPACE_ROOT}`);
  console.log(`   Docker mode: ${USE_DOCKER}`);
  console.log(
    `   Sandbox provider: ${sandboxStack.config.providerName}` +
      (sandboxStack.config.providerName === "e2b"
        ? ` (template ${sandboxStack.config.templateId}, staging=${sandboxStack.config.staging}, productionEnabled=${sandboxStack.config.productionEnabled}, routingEnabled=${sandboxStack.config.routingEnabled})`
        : ""),
  );
  warnIfOwnerAllowlistUnset();
  // Phase 1: when a real provider is configured, start the canary so
  // the verification signal exists for the exec gate. The disabled
  // provider's canary can never pass, so this stays off there.
  // Step 6: also refresh the canary periodically (every 2 minutes,
  // inside the 5-minute freshness window, leaving 3 minutes of slack). The boot run alone left the
  // signal verified for ~5 minutes after each restart, after which the
  // exec gate — and now the health sandbox dimension — closed until the
  // next restart.
  if (sandboxStack.config.providerName !== "disabled") {
    sandboxStack.verification.start();
    sandboxStack.verification.startPeriodicRefresh();
  }
  // Registry load retry: the import-time loadPersisted can run
  // before the volume mount is visible and start empty even though
  // the registry file exists. If the registry is still empty now,
  // load once more BEFORE reconcile iterates the descriptors —
  // reconciling an empty registry would skip every binding.
  retryRegistryLoadOnceAtListen();
  // Phase 2 lifecycle: reconcile persisted sandbox bindings against
  // the provider (design note §2.4) — lost bindings are cleared,
  // paused sandboxes are left paused, nothing is woken at boot.
  void sandboxExecutor.reconcileBindings();
});

// Graceful shutdown
function shutdown(signal: string) {
  console.log(`[terminal-server] Received ${signal}, shutting down...`);
  sandboxStack.verification.stopPeriodicRefresh();
  ptyManager.shutdown();
  io.close(() => {
    server.close(() => {
      console.log("[terminal-server] All connections closed.");
      process.exit(0);
    });
  });
  // Force exit after 10s if connections don't close
  setTimeout(() => {
    console.error("[terminal-server] Forcing exit after timeout.");
    process.exit(1);
  }, 10_000);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
