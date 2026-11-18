/**
 * Internal client for terminal-server service-to-service calls.
 *
 * This is server-only code. It uses a shared secret
 * (TERMINAL_INTERNAL_SERVICE_KEY) to authenticate with the
 * terminal-server's /internal/* endpoints.
 *
 * The browser NEVER calls terminal-server directly for workspace
 * operations. The browser calls Next.js, which calls terminal-server.
 */

import { createPreviewToken } from "@/lib/projects/preview-token";
import { resolveTerminalInternalUrl } from "@/lib/terminal-url";
import {
  terminalBaseForProjectId,
  terminalBaseForWorkspaceId,
} from "@/lib/projects/device-routing";

const INTERNAL_KEY = () => process.env.TERMINAL_INTERNAL_SERVICE_KEY ?? "";
const TERMINAL_BASE = () => resolveTerminalInternalUrl().url;

/**
 * Cloud Bridge: base URL for device-scoped internal calls (identity,
 * enrollment, discovery). A relay-paired device is reached through the
 * relay's transparent /d/<fingerprint> proxy; LAN devices use the
 * configured terminal URL. Headers — including X-Internal-Service-Key —
 * pass through the proxy verbatim, so end-to-end auth is unchanged.
 */
function deviceScopedBase(deviceFingerprint?: string): string {
  if (deviceFingerprint) {
    const relay = process.env.BRIDGE_RELAY_URL ?? process.env.BRIDGE_RELAY_PUBLIC_URL ?? "";
    if (relay) return `${relay.replace(/\/+$/, "")}/d/${deviceFingerprint}`;
  }
  return TERMINAL_BASE();
}

/**
 * The project's previously-recorded workspace, so the terminal server
 * ADOPTS existing durable source instead of provisioning a new empty
 * directory beside it. Omitting these is safe but loses the files of a
 * workspace created under the old random-id scheme.
 */
export interface WorkspaceAdoptionHints {
  existingRoot?: string | null;
  existingWorkspaceId?: string | null;
}

export interface WorkspacePrepareResponse {
  workspaceId: string;
  userId: string;
  projectId: string;
  root: string;
  branch: string;
  commitSha: string;
  ready: boolean;
}

export interface WorkspaceGetResponse {
  workspaceId: string;
  userId: string;
  projectId: string;
  root: string;
  branch: string;
  commitSha: string;
  ready: boolean;
}

/**
 * Per-operation timeouts for terminal-server calls (milliseconds).
 *
 * Nothing in this chain is allowed to hang forever. A hung terminal server
 * previously left Studio previews stuck on "Preparing preview…" for hours
 * with no error and no retry — the browser fetch, the Next.js route, and
 * these internal calls all waited indefinitely. Now every call fails loudly
 * with a descriptive error so the UI can show "failed" instead of spinning.
 *
 * Budgets: prepare can clone a repo and copy a template (generous);
 * preview start/restart can npm-install and boot a dev server; everything
 * else is a quick status check.
 *
 * Start/restart get 330s, matching the Studio preview panel's start-POST
 * budget (StudioPreviewPanel.tsx, raised there by PR #1007). The 120s
 * these used to carry was the binding constraint of the 2026-11-15
 * round-5 failure: the terminal's start handler legitimately blocks
 * longer than 120s — it queues on the per-workspace lock behind a
 * prepare's sandbox create + whole-tree mirror, and can install inline
 * (300s exec budget) before booting the dev server — so the web route
 * aborted healthy starts at 120s and reported "Terminal server timed
 * out after 120s: POST /internal/workspace/{id}/preview/start" while
 * the terminal kept working. The panel aborting its own POST first is
 * safe (it polls status instead); this client giving up first was not,
 * because it converted a live start into a hard failure.
 */
export const TERMINAL_TIMEOUTS = {
  prepareWorkspace: 180_000,
  startPreview: 330_000,
  restartPreview: 330_000,
  getWorkspace: 20_000,
  getPreviewStatus: 20_000,
  stopPreview: 20_000,
  getPreviewLogs: 20_000,
  runtimeSnapshot: 10_000,
  sandboxAvailability: 5_000,
} as const;


/**
 * fetch() with a hard timeout. On timeout, throws a descriptive Error
 * naming the operation — never lets the caller hang indefinitely.
 * Exported for tests.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  operationLabel: string,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) {
      const method = (init.method ?? "GET").toUpperCase();
      throw new Error(
        `Terminal server timed out after ${Math.round(timeoutMs / 1000)}s: ${method} ${operationLabel} — the request never completed.`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Prepare a workspace on the terminal server.
 * Returns the workspace descriptor with root path and commit SHA.
 */
export async function prepareWorkspaceInternal(
  body:
    | ({ sourceType: "github"; userId: string; projectId: string; installationId: number; owner: string; repo: string; branch: string; githubToken?: string | null; commitSha?: string | null } & WorkspaceAdoptionHints)
    | ({ sourceType: "managed"; userId: string; projectId: string; templateId: string } & WorkspaceAdoptionHints)
    | ({ sourceType: "static"; userId: string; projectId: string; templateId: string } & WorkspaceAdoptionHints)
    | ({ sourceType: "local"; userId: string; projectId: string; localPath: string; localWriteGranted?: boolean; localExecGranted?: boolean } & WorkspaceAdoptionHints),
): Promise<WorkspacePrepareResponse> {
  const key = INTERNAL_KEY();
  if (key.length < 32) {
    throw new Error("TERMINAL_INTERNAL_SERVICE_KEY not configured");
  }

  const url = `${await terminalBaseForProjectId(body.projectId)}/internal/workspace/prepare`;
  const resp = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Service-Key": key,
      },
      body: JSON.stringify(body),
    },
    TERMINAL_TIMEOUTS.prepareWorkspace,
    "POST /internal/workspace/prepare",
  );

  if (!resp.ok) {
    const text = await resp.text().catch(() => "Unknown error");
    // Thread the terminal-server's machine code (e.g. the fail-closed
    // 503's HOST_EXECUTION_DISABLED) onto the error, mirroring
    // startPreviewInternal — callers key truthful UI states off it
    // instead of parsing it back out of the message text.
    let errorCode: string | null = null;
    try {
      const parsed = JSON.parse(text);
      if (parsed?.code) errorCode = String(parsed.code);
      else if (parsed?.errorCode) errorCode = String(parsed.errorCode);
    } catch {
      // Not JSON — fall through
    }
    const err = new Error(`Workspace prepare failed (${resp.status}): ${text}`);
    if (errorCode) (err as { code?: string }).code = errorCode;
    throw err;
  }

  return (await resp.json()) as WorkspacePrepareResponse;
}

/**
 * Local Project Bridge: mirror the user's write grant onto the
 * terminal-server workspace descriptor. Best-effort — the DB row is
 * the source of truth and the next prepare re-syncs; a failure here
 * is logged by the caller, never fatal to the grant update.
 */
export async function setLocalWorkspaceGrantsInternal(
  workspaceId: string,
  userId: string,
  grants: { writeGranted: boolean; execGranted?: boolean },
): Promise<void> {
  const key = INTERNAL_KEY();
  if (key.length < 32) {
    throw new Error("TERMINAL_INTERNAL_SERVICE_KEY not configured");
  }
  const url = `${await terminalBaseForWorkspaceId(workspaceId)}/internal/workspace/${encodeURIComponent(workspaceId)}/local-write-grant`;
  const resp = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Service-Key": key,
      },
      body: JSON.stringify({ userId, granted: grants.writeGranted, execGranted: grants.execGranted }),
    },
    TERMINAL_TIMEOUTS.getWorkspace,
    "POST /internal/workspace/{id}/local-write-grant",
  );
  if (!resp.ok) {
    const text = await resp.text().catch(() => "Unknown error");
    throw new Error(`Local grant sync failed (${resp.status}): ${text}`);
  }
}

/**
 * Local Project Bridge: push device-pairing revocation (or restoration)
 * onto a bound workspace descriptor so direct /ws-files calls — which
 * do not pass through Next.js — fail closed immediately instead of
 * waiting for the next grant sync. Best-effort; the DB row remains
 * the source of truth.
 */
export async function setLocalWorkspaceDeviceAccessInternal(
  workspaceId: string,
  userId: string,
  revoked: boolean,
): Promise<void> {
  const key = INTERNAL_KEY();
  if (key.length < 32) {
    throw new Error("TERMINAL_INTERNAL_SERVICE_KEY not configured");
  }
  const url = `${await terminalBaseForWorkspaceId(workspaceId)}/internal/workspace/${encodeURIComponent(workspaceId)}/local-device-access`;
  const resp = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Service-Key": key,
      },
      body: JSON.stringify({ userId, revoked }),
    },
    TERMINAL_TIMEOUTS.getWorkspace,
    "POST /internal/workspace/{id}/local-device-access",
  );
  if (!resp.ok) {
    const text = await resp.text().catch(() => "Unknown error");
    throw new Error(`Local device-access sync failed (${resp.status}): ${text}`);
  }
}

export interface LocalDeviceIdentity {
  /** sha256("litt-local-device:" + publicKeyPem) — stable per install. */
  fingerprint: string;
  /** Ed25519 public key, SPKI PEM. */
  publicKey: string;
}

/**
 * Fetch the terminal-server's cryptographic device identity. The
 * fingerprint is derived from a keypair that lives on the device —
 * unlike the old URL hash it cannot be computed by anyone who merely
 * knows the service URL, and it survives URL/port changes.
 */
export async function getLocalDeviceIdentityInternal(
  deviceFingerprint?: string,
): Promise<LocalDeviceIdentity> {
  const key = INTERNAL_KEY();
  if (key.length < 32) {
    throw new Error("TERMINAL_INTERNAL_SERVICE_KEY not configured");
  }
  const url = `${deviceScopedBase(deviceFingerprint)}/internal/device-identity`;
  const resp = await fetchWithTimeout(
    url,
    { headers: { "X-Internal-Service-Key": key } },
    TERMINAL_TIMEOUTS.getWorkspace,
    "GET /internal/device-identity",
  );
  if (!resp.ok) {
    const text = await resp.text().catch(() => "Unknown error");
    throw new Error(`Device identity fetch failed (${resp.status}): ${text}`);
  }
  const data = (await resp.json()) as { fingerprint?: string; publicKey?: string };
  if (!data.fingerprint || !data.publicKey) {
    throw new Error("Device identity response missing fingerprint/publicKey");
  }
  return { fingerprint: data.fingerprint, publicKey: data.publicKey };
}

/**
 * Request a single-use enrollment nonce from the device. The device
 * only signs nonces it issued itself, so pairing must fetch a fresh
 * challenge immediately before asking for the signature.
 */
export async function requestDeviceEnrollmentChallengeInternal(
  deviceFingerprint?: string,
): Promise<string> {
  const key = INTERNAL_KEY();
  if (key.length < 32) {
    throw new Error("TERMINAL_INTERNAL_SERVICE_KEY not configured");
  }
  const url = `${deviceScopedBase(deviceFingerprint)}/internal/device-enrollment/challenge`;
  const resp = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Service-Key": key,
      },
      body: "{}",
    },
    TERMINAL_TIMEOUTS.getWorkspace,
    "POST /internal/device-enrollment/challenge",
  );
  if (!resp.ok) {
    const text = await resp.text().catch(() => "Unknown error");
    throw new Error(`Device enrollment challenge failed (${resp.status}): ${text}`);
  }
  const data = (await resp.json()) as { nonce?: string };
  if (!data.nonce) {
    throw new Error("Device enrollment challenge response missing nonce");
  }
  return data.nonce;
}

/**
 * Ask the device to sign a nonce with its private key. Pairing verifies
 * the signature against the fetched public key — proof that the device
 * answering is the holder of the keypair the fingerprint commits to.
 */
export async function signLocalDeviceNonceInternal(
  nonce: string,
  deviceFingerprint?: string,
): Promise<string> {
  const key = INTERNAL_KEY();
  if (key.length < 32) {
    throw new Error("TERMINAL_INTERNAL_SERVICE_KEY not configured");
  }
  const url = `${deviceScopedBase(deviceFingerprint)}/internal/device-identity/sign`;
  const resp = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Service-Key": key,
      },
      body: JSON.stringify({ nonce }),
    },
    TERMINAL_TIMEOUTS.getWorkspace,
    "POST /internal/device-identity/sign",
  );
  if (!resp.ok) {
    const text = await resp.text().catch(() => "Unknown error");
    throw new Error(`Device nonce signing failed (${resp.status}): ${text}`);
  }
  const data = (await resp.json()) as { signature?: string };
  if (!data.signature) {
    throw new Error("Device sign response missing signature");
  }
  return data.signature;
}

export interface LocalDiscoveryProject {
  path: string;
  name: string;
  hasGit: boolean;
  hasPackageJson: boolean;
  projectish: boolean;
}

export interface LocalDiscoveryResponse {
  roots: string[];
  projects: LocalDiscoveryProject[];
  disabled?: boolean;
}

/**
 * Local Project Bridge: ask the paired device for candidate project
 * folders inside its authorized roots. Read-only; registration still
 * re-validates every submitted path.
 */
export async function discoverLocalProjectsInternal(
  deviceFingerprint?: string,
): Promise<LocalDiscoveryResponse> {
  const key = INTERNAL_KEY();
  if (key.length < 32) {
    throw new Error("TERMINAL_INTERNAL_SERVICE_KEY not configured");
  }
  const url = `${deviceScopedBase(deviceFingerprint)}/internal/local-discovery`;
  const resp = await fetchWithTimeout(
    url,
    { method: "GET", headers: { "X-Internal-Service-Key": key } },
    TERMINAL_TIMEOUTS.getWorkspace,
    "GET /internal/local-discovery",
  );
  if (!resp.ok) {
    const text = await resp.text().catch(() => "Unknown error");
    throw new Error(`Local discovery failed (${resp.status}): ${text}`);
  }
  return (await resp.json()) as LocalDiscoveryResponse;
}

/**
 * Get workspace state from the terminal server.
 */
export async function getWorkspaceInternal(
  workspaceId: string,
  userId: string,
): Promise<WorkspaceGetResponse | null> {
  const key = INTERNAL_KEY();
  if (key.length < 32) {
    throw new Error("TERMINAL_INTERNAL_SERVICE_KEY not configured");
  }

  const url = `${await terminalBaseForWorkspaceId(workspaceId)}/internal/workspace/${encodeURIComponent(workspaceId)}?userId=${encodeURIComponent(userId)}`;
  const resp = await fetchWithTimeout(
    url,
    {
      method: "GET",
      headers: {
        "X-Internal-Service-Key": key,
      },
    },
    TERMINAL_TIMEOUTS.getWorkspace,
    "GET /internal/workspace/{id}",
  );

  if (resp.status === 404) return null;
  if (!resp.ok) {
    const text = await resp.text().catch(() => "Unknown error");
    throw new Error(`Workspace get failed (${resp.status}): ${text}`);
  }

  return (await resp.json()) as WorkspaceGetResponse;
}

// ─── Preview Runtime Client ─────────────────────────────────────────

export interface PreviewStatusResponse {
  status: "stopped" | "starting" | "ready" | "failed" | "restarting";
  port: number | null;
  framework: string | null;
  command: string | null;
  startedAt: number | null;
  lastHealthCheck: number | null;
  error: string | null;
  errorCode: string | null;
  logs: string[];
}

export interface PreviewStartResponse {
  workspaceId: string;
  status: PreviewStatusResponse["status"];
  port: number;
  framework: string;
  command: string;
  startedAt: number | null;
}

/**
 * Start a preview dev server on the terminal server.
 */
export async function startPreviewInternal(
  workspaceId: string,
  userId: string,
  options?: {
    framework?: string;
    command?: string;
    packageManager?: string;
    /**
     * Project-configured env subset (e.g. Clerk keys resolved from the
     * project's secret store). The terminal server extracts and injects
     * only what the preview runtime needs; values are never logged.
     */
    projectEnv?: Record<string, string>;
  },
): Promise<PreviewStartResponse> {
  const key = INTERNAL_KEY();
  if (key.length < 32) {
    throw new Error("TERMINAL_INTERNAL_SERVICE_KEY not configured");
  }

  const url = `${await terminalBaseForWorkspaceId(workspaceId)}/internal/workspace/${encodeURIComponent(workspaceId)}/preview/start`;
  const resp = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Service-Key": key,
      },
      body: JSON.stringify({ userId, ...options }),
    },
    TERMINAL_TIMEOUTS.startPreview,
    "POST /internal/workspace/{id}/preview/start",
  );

  if (!resp.ok) {
    const text = await resp.text().catch(() => "Unknown error");
    // Try to extract the machine code from the terminal-server's error
    // response — its fail-closed refusals send `code`; other surfaces
    // have used `errorCode`. Accept either.
    let errorCode: string | null = null;
    try {
      const parsed = JSON.parse(text);
      if (parsed?.errorCode) errorCode = String(parsed.errorCode);
      else if (parsed?.code) errorCode = String(parsed.code);
    } catch {
      // Not JSON — fall through
    }
    const err = new Error(`Preview start failed (${resp.status}): ${text}`);
    if (errorCode) (err as { code?: string }).code = errorCode;
    throw err;
  }

  return (await resp.json()) as PreviewStartResponse;
}

/**
 * Restart the terminal-server preview ONLY if the provided project env
 * differs from what the running preview started with. Lets the web app
 * react to secret rotation without a disruptive restart when nothing
 * changed. Never echoes env values back.
 */
export async function ensurePreviewEnvInternal(
  workspaceId: string,
  userId: string,
  projectEnv?: Record<string, string>,
): Promise<{ restarted: boolean; status: string }> {
  const key = INTERNAL_KEY();
  if (key.length < 32) {
    throw new Error("TERMINAL_INTERNAL_SERVICE_KEY not configured");
  }

  const url = `${await terminalBaseForWorkspaceId(workspaceId)}/internal/workspace/${encodeURIComponent(workspaceId)}/preview/ensure-env`;
  const resp = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Service-Key": key,
      },
      body: JSON.stringify({ userId, projectEnv }),
    },
    TERMINAL_TIMEOUTS.restartPreview,
    "POST /internal/workspace/{id}/preview/ensure-env",
  );

  if (!resp.ok) {
    const text = await resp.text().catch(() => "Unknown error");
    throw new Error(`Preview ensure-env failed (${resp.status}): ${text}`);
  }

  return (await resp.json()) as { restarted: boolean; status: string };
}

/**
 * Get preview runtime status from the terminal server.
 * This performs a live health check — it does NOT trust cached state.
 */
export async function getPreviewStatusInternal(
  workspaceId: string,
  userId: string,
): Promise<PreviewStatusResponse | null> {
  const key = INTERNAL_KEY();
  if (key.length < 32) {
    throw new Error("TERMINAL_INTERNAL_SERVICE_KEY not configured");
  }

  const url = `${await terminalBaseForWorkspaceId(workspaceId)}/internal/workspace/${encodeURIComponent(workspaceId)}/preview/status?userId=${encodeURIComponent(userId)}`;
  const resp = await fetchWithTimeout(
    url,
    {
      method: "GET",
      headers: {
        "X-Internal-Service-Key": key,
      },
    },
    TERMINAL_TIMEOUTS.getPreviewStatus,
    "GET /internal/workspace/{id}/preview/status",
  );

  if (resp.status === 404) return null;
  if (!resp.ok) {
    const text = await resp.text().catch(() => "Unknown error");
    throw new Error(`Preview status failed (${resp.status}): ${text}`);
  }

  return (await resp.json()) as PreviewStatusResponse;
}

/**
 * Stop a preview dev server on the terminal server.
 */
export async function stopPreviewInternal(
  workspaceId: string,
  userId: string,
): Promise<void> {
  const key = INTERNAL_KEY();
  if (key.length < 32) {
    throw new Error("TERMINAL_INTERNAL_SERVICE_KEY not configured");
  }

  const url = `${await terminalBaseForWorkspaceId(workspaceId)}/internal/workspace/${encodeURIComponent(workspaceId)}/preview/stop`;
  const resp = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Service-Key": key,
      },
      body: JSON.stringify({ userId }),
    },
    TERMINAL_TIMEOUTS.stopPreview,
    "POST /internal/workspace/{id}/preview/stop",
  );

  if (!resp.ok && resp.status !== 404) {
    const text = await resp.text().catch(() => "Unknown error");
    throw new Error(`Preview stop failed (${resp.status}): ${text}`);
  }
}

/**
 * Restart a preview dev server on the terminal server.
 *
 * Round 13: accepts the caller's freshly resolved project env, like
 * startPreviewInternal — the terminal's restart route takes it and
 * prefers it over the runtime's persisted env, so an explicit
 * restart after a secret change picks the new keys up instead of
 * silently reusing the old ones.
 */
export async function restartPreviewInternal(
  workspaceId: string,
  userId: string,
  options?: { projectEnv?: Record<string, string> },
): Promise<PreviewStartResponse> {
  const key = INTERNAL_KEY();
  if (key.length < 32) {
    throw new Error("TERMINAL_INTERNAL_SERVICE_KEY not configured");
  }

  const url = `${await terminalBaseForWorkspaceId(workspaceId)}/internal/workspace/${encodeURIComponent(workspaceId)}/preview/restart`;
  const resp = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Service-Key": key,
      },
      body: JSON.stringify({ userId, projectEnv: options?.projectEnv }),
    },
    TERMINAL_TIMEOUTS.restartPreview,
    "POST /internal/workspace/{id}/preview/restart",
  );

  if (!resp.ok) {
    const text = await resp.text().catch(() => "Unknown error");
    throw new Error(`Preview restart failed (${resp.status}): ${text}`);
  }

  return (await resp.json()) as PreviewStartResponse;
}

/**
 * Get preview logs from the terminal server.
 */
export async function getPreviewLogsInternal(
  workspaceId: string,
  userId: string,
  lines = 100,
): Promise<string[]> {
  const key = INTERNAL_KEY();
  if (key.length < 32) {
    throw new Error("TERMINAL_INTERNAL_SERVICE_KEY not configured");
  }

  const url = `${await terminalBaseForWorkspaceId(workspaceId)}/internal/workspace/${encodeURIComponent(workspaceId)}/preview/logs?userId=${encodeURIComponent(userId)}&lines=${lines}`;
  const resp = await fetchWithTimeout(
    url,
    {
      method: "GET",
      headers: {
        "X-Internal-Service-Key": key,
      },
    },
    TERMINAL_TIMEOUTS.getPreviewLogs,
    "GET /internal/workspace/{id}/preview/logs",
  );

  if (resp.status === 404) return [];
  if (!resp.ok) {
    return [];
  }

  const data = (await resp.json()) as { logs: string[] };
  return data.logs ?? [];
}

export interface PreviewProxyScope {
  userId: string;
  projectId: string;
}

/**
 * Build the public preview proxy URL for a workspace.
 * The browser uses this URL to access the running dev server.
 *
 * Phase 2 build-list fix #3: when the caller knows the owner and
 * project, the URL carries a SIGNED preview token minted for exactly
 * that (user, project, workspace) instead of the shared global
 * PREVIEW_ACCESS_TOKEN — the global credential must never reach a
 * browser. Signed tokens expire after 5 minutes, so a scoped URL is a
 * short-lived capability, not a durable link (callers re-mint on
 * read). When no scope is supplied — or minting is unavailable in this
 * environment — the historical global-token behavior is preserved:
 * the terminal accepts both channels during the transition.
 */
export function buildPreviewProxyUrl(
  workspaceId: string,
  scope?: PreviewProxyScope,
  baseOverride?: string,
): string {
  const base = (baseOverride ?? TERMINAL_BASE()).replace(/\/+$/, "");
  let token = process.env.PREVIEW_ACCESS_TOKEN ?? "";
  if (scope) {
    try {
      token = createPreviewToken(scope.userId, {
        projectId: scope.projectId,
        workspaceId,
      }).token;
    } catch {
      // Minting unavailable (e.g. TERMINAL_AUTH_SECRET unset locally):
      // fall back to the legacy channel rather than breaking preview.
    }
  }
  const tokenParam = token ? `?token=${encodeURIComponent(token)}` : "";

  const candidate = `${base}/preview/${encodeURIComponent(workspaceId)}${tokenParam}`;

  // Some deployed terminal-server domains do not serve the Studio preview
  // proxy at the origin root. The canonical Railway domain is
  // `litlabs-terminal-server-production-0be1.up.railway.app` (see
  // deploy-terminal.yml); other known domains are variants of the same
  // service. Use the explicit preview host when available so the iframe
  // can actually load the proxied workspace.
  const previewHost = process.env.PREVIEW_PROXY_HOST?.trim();
  // A baseOverride means the workspace lives behind the cloud relay —
  // the preview must be reached through /d/<fp>, never a direct host.
  if (previewHost && !baseOverride) {
    return `https://${previewHost}/preview/${encodeURIComponent(workspaceId)}${tokenParam}`;
  }

  return candidate;
}

/**
 * Fetch the canonical runtime snapshot from the terminal server's
 * /internal/runtime endpoint (same state the Socket.IO feed broadcasts).
 *
 * Used by the same-origin /api/runtime-feed relay so browsers never need
 * a direct WebSocket URL to the terminal server — the web server proxies
 * the status feed over the already-proven internal service connection.
 */
export async function getRuntimeSnapshotInternal(): Promise<unknown> {
  const key = INTERNAL_KEY();
  if (key.length < 32) {
    throw new Error("TERMINAL_INTERNAL_SERVICE_KEY not configured");
  }

  const base = TERMINAL_BASE();
  if (!base) {
    throw new Error("Terminal server URL not configured");
  }

  const resp = await fetchWithTimeout(
    `${base}/internal/runtime`,
    {
      method: "GET",
      headers: {
        "X-Internal-Service-Key": key,
      },
    },
    TERMINAL_TIMEOUTS.runtimeSnapshot,
    "GET /internal/runtime",
  );

  if (!resp.ok) {
    const text = await resp.text().catch(() => "Unknown error");
    throw new Error(`Runtime snapshot failed (${resp.status}): ${text}`);
  }

  return (await resp.json()) as unknown;
}

export interface SandboxAvailability {
  provider: string | null;
  routingEnabled: boolean;
  verified: boolean;
  allowed: boolean;
  reason: string;
}

const SANDBOX_AVAILABILITY_UNAVAILABLE: SandboxAvailability = {
  provider: null,
  routingEnabled: false,
  verified: false,
  allowed: false,
  reason: "availability-unavailable",
};

const SANDBOX_AVAILABILITY_CACHE_TTL_MS = 12_000;
const sandboxAvailabilityCache = new Map<
  string,
  { value: SandboxAvailability; expiresAt: number }
>();

/**
 * Ask the terminal server whether sandboxed execution is CURRENTLY
 * available for a user (Phase 2 build-list §3.2). This is the web
 * process's only window into the sandbox gate: the web process cannot
 * observe the canary or runner state itself, and no web-side env flag
 * may substitute for this answer.
 *
 * FAIL CLOSED: any error, timeout, non-OK status, or unparseable body
 * yields { allowed: false }. Results are cached per user for ~12s so
 * the Studio's polling routes do not hammer the terminal server; a
 * stale "allowed" can only ever be seconds old, and the terminal
 * re-checks its own gate on every routed call.
 */
export async function getSandboxAvailability(userId: string): Promise<SandboxAvailability> {
  const cached = sandboxAvailabilityCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  let value: SandboxAvailability = SANDBOX_AVAILABILITY_UNAVAILABLE;
  try {
    const key = INTERNAL_KEY();
    const base = TERMINAL_BASE();
    if (key.length >= 32 && base) {
      const url = `${base}/internal/sandbox/availability?userId=${encodeURIComponent(userId)}`;
      const resp = await fetchWithTimeout(
        url,
        { method: "GET", headers: { "X-Internal-Service-Key": key } },
        TERMINAL_TIMEOUTS.sandboxAvailability,
        "GET /internal/sandbox/availability",
      );
      if (resp.ok) {
        const body = (await resp.json()) as Partial<SandboxAvailability>;
        value = {
          provider: typeof body.provider === "string" ? body.provider : null,
          routingEnabled: body.routingEnabled === true,
          verified: body.verified === true,
          allowed: body.allowed === true,
          reason: typeof body.reason === "string" ? body.reason : "availability-unavailable",
        };
      }
    }
  } catch {
    value = SANDBOX_AVAILABILITY_UNAVAILABLE;
  }

  sandboxAvailabilityCache.set(userId, {
    value,
    expiresAt: Date.now() + SANDBOX_AVAILABILITY_CACHE_TTL_MS,
  });
  return value;
}

/** Convenience for gate sites: true only on a fresh allowed:true. */
export async function isSandboxExecutionAvailable(userId: string): Promise<boolean> {
  return (await getSandboxAvailability(userId)).allowed;
}
