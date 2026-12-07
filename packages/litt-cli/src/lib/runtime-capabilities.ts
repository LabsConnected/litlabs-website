/**
 * Runtime capability truth.
 *
 * `litt doctor` used to answer "what can I do?" from assumptions: "Tools:
 * ready", "ShellExecutor: available", and a provider line based only on which
 * API key happened to be in the environment. That advertised capabilities
 * that were not actually present (no MCP client existed; n8n lives in the web
 * app, not the CLI) and hid ones that were (a reachable local Ollama while a
 * remote key sat unused).
 *
 * This module reports only things it can check:
 *   - execution target and whether local-only mode is on
 *   - whether the workspace is actually readable/writable (fs.access)
 *   - whether MCP servers are CONFIGURED (parsing happens; nothing is spawned)
 *   - whether the n8n Brain Bridge is configured in this environment
 *   - whether the caller is signed in (credential store, not a network probe)
 *
 * It never prints secret values — only presence booleans — and every unknown
 * stays unknown instead of defaulting to "ready".
 */

import * as fs from "node:fs";
import { resolveExecutionTarget, resolveLocalOnly } from "./execution-target.js";
import { configuredMcpServers } from "./mcp/register.js";
import { getAuthSession } from "./auth/auth-session.js";

export interface WorkspaceAccess {
  path: string;
  readable: boolean;
  writable: boolean;
  error: string | null;
}

export interface N8nCapability {
  /** N8N_WEBHOOK_URL is set (the Brain Bridge dispatch endpoint). */
  bridgeUrlConfigured: boolean;
  /** LITT_N8N_BRIDGE_SECRET is set (request signing). */
  bridgeSecretConfigured: boolean;
  /** True only when both pieces are present. */
  configured: boolean;
  /**
   * Configured → reachable → operational are three different claims.
   *
   *   configured   env present (no network)
   *   reachable    the bridge URL answered a bounded health request
   *   operational  reachable AND signing secret AND a webhook path that
   *                actually accepted a dispatch — only an authorized
   *                operator can establish this, so the CLI reports
   *                "operational not verified" rather than assuming it.
   */
  reachability: "not-configured" | "unchecked" | "reachable" | "unreachable";
  /** Short, non-secret detail (host and status only). */
  detail: string | null;
}

export interface McpCapability {
  configured: boolean;
  servers: string[];
  errors: string[];
}

export interface BridgeCapability {
  platform: string;
  /** True only on the platform that hosts the bridge agent. */
  manageableHere: boolean;
  note: string;
}

export interface RuntimeCapabilities {
  execution: "LOCAL" | "REMOTE";
  localOnly: boolean;
  workspace: WorkspaceAccess;
  mcp: McpCapability;
  n8n: N8nCapability;
  auth: { signedIn: boolean | null };
  bridge: BridgeCapability;
}

export interface CollectCapabilitiesOptions {
  env?: NodeJS.ProcessEnv;
  workspace?: string;
  accessImpl?: (path: string, mode: number) => void;
  /**
   * A discovery report to reuse (so doctor does not spawn servers twice).
   * When omitted, only the CONFIG is inspected.
   */
  mcp?: {
    servers: Array<{ name: string; [key: string]: unknown }>;
    configErrors?: string[];
    errors?: string[];
  } | null;
  authCheck?: () => Promise<boolean>;
  platform?: string;
  /** Set false to skip the bounded n8n reachability probe. */
  probeN8n?: boolean;
  fetchImpl?: typeof fetch;
  n8nTimeoutMs?: number;
}

/** Check workspace read/write access without creating or modifying anything. */
export function checkWorkspaceAccess(
  workspace: string,
  accessImpl: (path: string, mode: number) => void = fs.accessSync,
): WorkspaceAccess {
  let readable = true;
  let writable = true;
  let error: string | null = null;
  try {
    accessImpl(workspace, fs.constants.R_OK);
  } catch (caught) {
    readable = false;
    error ??= caught instanceof Error ? caught.message : String(caught);
  }
  try {
    accessImpl(workspace, fs.constants.W_OK);
  } catch (caught) {
    writable = false;
    error ??= caught instanceof Error ? caught.message : String(caught);
  }
  return { path: workspace, readable, writable, error };
}

/**
 * n8n Brain Bridge presence.
 *
 * The CLI deliberately does NOT own an n8n router or gateway: the Brain
 * Bridge lives in the web app (`src/lib/n8n-webhook.ts`, `/api/n8n/*`). The
 * CLI's only business here is to say whether this environment is pointed at
 * it. A configured-but-unverified bridge is reported as configured, never as
 * working.
 */
export function describeN8nCapability(env: NodeJS.ProcessEnv = process.env): N8nCapability {
  const bridgeUrlConfigured = !!env.N8N_WEBHOOK_URL?.trim();
  const bridgeSecretConfigured = !!env.LITT_N8N_BRIDGE_SECRET?.trim();
  const configured = bridgeUrlConfigured && bridgeSecretConfigured;
  return {
    bridgeUrlConfigured,
    bridgeSecretConfigured,
    configured,
    reachability: configured ? "unchecked" : "not-configured",
    detail: null,
  };
}

/**
 * Bounded reachability probe for the Brain Bridge URL.
 *
 * Health only: a 2xx/401/403 proves something is listening at the configured
 * host; it proves nothing about workflows, signing, or authorization. The URL
 * is never printed with credentials — only origin + path.
 */
export async function probeN8nReachability(
  capability: N8nCapability,
  options: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<N8nCapability> {
  if (!capability.bridgeUrlConfigured) return capability;
  const env = options.env ?? process.env;
  const raw = env.N8N_WEBHOOK_URL?.trim();
  if (!raw) return { ...capability, reachability: "unreachable", detail: "N8N_WEBHOOK_URL is empty" };

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ...capability, reachability: "unreachable", detail: "N8N_WEBHOOK_URL is not a valid URL" };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 2_000;
  const target = `${url.origin}/healthz`;
  try {
    const response = await fetchImpl(target, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    // 401/403 still proves a service is there; only transport/5xx count as down.
    if (response.ok || response.status === 401 || response.status === 403) {
      return {
        ...capability,
        reachability: "reachable",
        detail: `${url.host} responded ${response.status} (health only — operational state not verified)`,
      };
    }
    return {
      ...capability,
      reachability: "unreachable",
      detail: `${url.host} responded ${response.status}`,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.name === "TimeoutError" ? "timed out" : error.message : String(error);
    return { ...capability, reachability: "unreachable", detail: `${url.host}: ${reason}` };
  }
}

/**
 * Bridge (Android/device connectivity) diagnostics.
 *
 * The bridge agent is a Windows-host service (scheduled task +
 * agent-runner.ps1). On Android/Termux or macOS the honest statement is
 * "runs on the Windows host" — not "unavailable", which implied a broken
 * capability instead of a platform boundary.
 */
export function describeBridgeCapability(platform: string = process.platform): BridgeCapability {
  const manageableHere = platform === "win32";
  return {
    platform,
    manageableHere,
    note: manageableHere
      ? "managed on this host (litt services litt-bridge)"
      : `bridge agent runs on the Windows host; not managed from ${platform}`,
  };
}

export async function collectRuntimeCapabilities(
  options: CollectCapabilitiesOptions = {},
): Promise<RuntimeCapabilities> {
  const env = options.env ?? process.env;
  // resolveExecutionTarget()/resolveLocalOnly() read LITT_TARGET_OVERRIDE and
  // LITT_LOCAL_ONLY/MODE from process.env themselves — the same resolvers the
  // banner and status use, so doctor cannot disagree with them.
  const execution = resolveExecutionTarget();
  const localOnly = resolveLocalOnly();
  const workspace = options.workspace ?? process.cwd();

  let mcp: McpCapability;
  if (options.mcp) {
    const names = options.mcp.servers.map((s) => s.name);
    mcp = {
      configured: names.length > 0,
      servers: names,
      errors: options.mcp.configErrors ?? options.mcp.errors ?? [],
    };
  } else {
    const info = await configuredMcpServers({ env }).catch(() => ({
      names: [] as string[],
      errors: ["MCP config could not be read"],
      sources: [] as string[],
    }));
    mcp = { configured: info.names.length > 0, servers: info.names, errors: info.errors };
  }

  let signedIn: boolean | null = null;
  try {
    signedIn = options.authCheck ? await options.authCheck() : await getAuthSession().isSignedIn();
  } catch {
    signedIn = null;
  }

  return {
    execution: execution === "remote" ? "REMOTE" : "LOCAL",
    localOnly,
    workspace: checkWorkspaceAccess(workspace, options.accessImpl ?? fs.accessSync),
    mcp,
    n8n: options.probeN8n === false
      ? describeN8nCapability(env)
      : await probeN8nReachability(describeN8nCapability(env), {
          env,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          ...(options.n8nTimeoutMs ? { timeoutMs: options.n8nTimeoutMs } : {}),
        }),
    auth: { signedIn },
    bridge: describeBridgeCapability(options.platform ?? process.platform),
  };
}
