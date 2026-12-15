/**
 * Railway infrastructure adapter behind LiTT Hosting.
 *
 * INTERNAL DETAIL — nothing outside src/lib/deployments may import this
 * module directly. Callers use getHostingBackend() from ./litt-hosting and
 * only ever see "LiTT Hosting". The provider name must never leak into UI
 * copy, API responses, or user-facing errors.
 *
 * How it works: user sites are served by LiTT's own hosting infrastructure
 * as static snapshots under /sites/<deploymentId>/. This adapter resolves
 * the real public base URL from the infrastructure itself. Resolution
 * order:
 *
 *   1. Server-resolved public-URL env vars — DEPLOY_PRODUCTION_URL (the
 *      ops-owned override for exactly this purpose), then
 *      RAILWAY_PUBLIC_DOMAIN (the platform-injected public domain of the
 *      service actually running this code), then NEXT_PUBLIC_SITE_URL
 *      (the canonical site host). These are infrastructure state, not
 *      caller input — a reachable /sites/* route on this service serves
 *      the deployment on any of them.
 *   2. The service's public domains, read live from the Railway GraphQL
 *      API — creating a service domain when none exists. This path covers
 *      deployments where no public-URL env var is present (e.g. a
 *      dedicated sites service); it needs RAILWAY_API_TOKEN,
 *      RAILWAY_SERVICE_ID, and RAILWAY_ENVIRONMENT_ID.
 *
 * The deploy service then persists, verifies (HTTP 2xx), and displays
 * the resolved URL.
 *
 * Publishing-target guard: DEPLOY_PRODUCTION_URL declares, by its own
 * name and documented purpose, a PRODUCTION target. A runtime that is
 * positively identified as a deployed non-production environment
 * (RAILWAY_ENVIRONMENT present and not "production") must never resolve
 * publish URLs from it — otherwise a staging service carrying a stray
 * production override would mint, verify, and persist production URLs
 * for staging publishes, and report them as the staging deployment's
 * address. The guard fails closed with the same user-safe reason as a
 * missing configuration; the machine-readable conflict is available to
 * server-side code and tests via hostingTargetConflict(). Local and
 * production runtimes are unaffected: production is the override's
 * legitimate home, and a local operator's verify-after-deploy flow is
 * their own environment file.
 *
 * GraphQL shapes verified against the live API schema (2026-09-18):
 *   query serviceInstance(environmentId: String!, serviceId: String!)
 *   mutation serviceDomainCreate(input: { serviceId, environmentId })
 *   ServiceInstance.domains -> AllDomains.serviceDomains[] { domain, deletedAt }
 */

import type { HostingBackend, HostingConfigCheck } from "./litt-hosting";
import {
  resolveRailwayTokenType,
  railwayAuthHeaders,
  type RailwayTokenType,
} from "@/lib/railway-client";

const RAILWAY_GRAPHQL_URL = "https://backboard.railway.com/graphql/v2";
const REQUEST_TIMEOUT_MS = 20_000;

/**
 * User-safe: names no env vars and no provider. The deploy pipeline hands
 * this string to the model and the client when publishing cannot run.
 */
const UNCONFIGURED_REASON =
  "LiTT Hosting isn't set up on this workspace yet, so publishing is unavailable. " +
  "Ask your administrator to finish the hosting setup and try again.";

interface RailwayEnv {
  token?: string;
  serviceId?: string;
  environmentId?: string;
  /** Resolved once in readEnv — never guessed at the call site. */
  tokenType: RailwayTokenType;
  /** Set when RAILWAY_TOKEN_TYPE is present but unrecognized — fail
   *  closed before any network call, rather than guessing a header.
   *  Not optional (no `?`) so `Required<RailwayEnv>` still allows
   *  `undefined` here instead of forcing every caller to supply a string. */
  tokenTypeError: string | undefined;
}

interface ServiceDomain {
  domain?: string | null;
  deletedAt?: string | null;
}

function readEnv(env: NodeJS.ProcessEnv): RailwayEnv {
  const tokenTypeResolution = resolveRailwayTokenType(env);
  return {
    token: env.RAILWAY_API_TOKEN,
    serviceId: env.RAILWAY_SERVICE_ID,
    environmentId: env.RAILWAY_ENVIRONMENT_ID,
    tokenType: tokenTypeResolution.ok ? tokenTypeResolution.tokenType : "account",
    tokenTypeError: tokenTypeResolution.ok ? undefined : tokenTypeResolution.error,
  };
}

/**
 * The service's own public URL is already in its environment — resolution
 * must not depend on a credential whose only job was to ask the platform
 * for data the runtime already has.
 *
 *   - DEPLOY_PRODUCTION_URL: the ops-owned override. deploy.ts already
 *     treats it as "the production URL to verify after deployment" —
 *     same semantics here.
 *   - RAILWAY_PUBLIC_DOMAIN: Railway's platform-injected public domain
 *     for this service (a bare host — scheme is added).
 *   - NEXT_PUBLIC_SITE_URL: the canonical site host.
 *
 * A candidate is used only when it parses as an http(s) URL; malformed
 * or absent values fall through to the next candidate.
 */
function resolveEnvBaseUrl(env: NodeJS.ProcessEnv): string | null {
  // Local-first (2026-12-12 publish failure): the local stack serves
  // /sites/* itself, but NEXT_PUBLIC_SITE_URL in the local env file
  // points at a stale port, so verification fetched the wrong origin
  // and every local publish failed. In local-first mode the base is
  // the local public origin (tailnet HTTPS when configured, else
  // loopback on the app port) — never a production override.
  if (env.LITT_LOCAL_FIRST === "1") {
    const local = env.LITT_LOCAL_PUBLIC_URL?.trim();
    if (local) {
      try { return new URL(local).origin; } catch { /* fall through */ }
    }
    return `http://127.0.0.1:${env.PORT?.trim() || "3100"}`;
  }
  const candidates = [
    env.DEPLOY_PRODUCTION_URL,
    env.RAILWAY_PUBLIC_DOMAIN,
    env.NEXT_PUBLIC_SITE_URL,
  ];
  for (const raw of candidates) {
    const value = raw?.trim();
    if (!value) continue;
    const withScheme = /^https?:\/\//i.test(value) ? value : `https://${value}`;
    try {
      const url = new URL(withScheme);
      if (url.protocol !== "https:" && url.protocol !== "http:") continue;
      return url.origin;
    } catch {
      continue;
    }
  }
  return null;
}

function checkConfigured(
  railway: RailwayEnv,
  baseUrl: string | null,
  conflict: HostingTargetConflict | null = null,
): HostingConfigCheck {
  if (conflict) {
    return { ok: false, reason: UNCONFIGURED_REASON };
  }
  if (baseUrl) {
    return { ok: true };
  }
  if (!railway.token || !railway.serviceId || !railway.environmentId) {
    return { ok: false, reason: UNCONFIGURED_REASON };
  }
  if (railway.tokenTypeError) {
    // Internal detail only — never surfaced to the user (UNCONFIGURED_REASON
    // names no env vars either), but logged so an operator can tell this
    // apart from the ordinary "not set up yet" case.
    console.error("[railway-backend] " + railway.tokenTypeError);
    return { ok: false, reason: UNCONFIGURED_REASON };
  }
  return { ok: true };
}

/** Machine-readable publishing-target conflicts (server-side only). */
export type HostingTargetConflict = "production_url_in_nonproduction_runtime";

/**
 * Detect a publishing target that belongs to a different environment
 * than the one this code is running in.
 *
 * The trigger is deliberately narrow and positive: RAILWAY_ENVIRONMENT
 * is the platform-injected name of the environment ACTUALLY running
 * this process. Only when it is present and not "production" is the
 * runtime known to be a deployed non-production environment, and only
 * then does a DEPLOY_PRODUCTION_URL override — a production target by
 * declaration, whatever host it names — become a conflict. Absent the
 * platform name (local development, tests) there is nothing to conflict
 * with, and production runtimes are the override's legitimate home.
 */
export function hostingTargetConflict(env: NodeJS.ProcessEnv): HostingTargetConflict | null {
  const runtimeEnvironment = env.RAILWAY_ENVIRONMENT?.trim().toLowerCase();
  if (!runtimeEnvironment || runtimeEnvironment === "production") return null;
  if (!env.DEPLOY_PRODUCTION_URL?.trim()) return null;
  return "production_url_in_nonproduction_runtime";
}

/** Error text safe to surface: Railway's message, never our credential. */
function railwayErrorMessage(status: number, body: unknown): string {
  const errors = (body as { errors?: Array<{ message?: string }> } | null)?.errors;
  const detail =
    Array.isArray(errors) && errors.length > 0
      ? errors
          .map((e) => e?.message)
          .filter(Boolean)
          .join("; ")
      : "";
  return `Hosting infrastructure request failed (HTTP ${status})${detail ? `: ${detail}` : ""}.`;
}

async function railwayGraphql<T>(
  railway: Required<RailwayEnv>,
  fetchImpl: typeof fetch,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort("hosting backend timeout"), REQUEST_TIMEOUT_MS);
  try {
    // Railway sits behind Cloudflare, which can 403 non-browser user agents.
    const resp = await fetchImpl(RAILWAY_GRAPHQL_URL, {
      method: "POST",
      signal: controller.signal,
      headers: {
        ...railwayAuthHeaders(railway.token, railway.tokenType),
        "Content-Type": "application/json",
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
      },
      body: JSON.stringify({ query, variables }),
    });
    const body = (await resp.json().catch(() => ({}))) as unknown;
    if (!resp.ok) {
      throw new Error(railwayErrorMessage(resp.status, body));
    }
    const errors = (body as { errors?: Array<{ message?: string }> } | null)?.errors;
    if (Array.isArray(errors) && errors.length > 0) {
      const detail = errors
        .map((e) => e?.message)
        .filter(Boolean)
        .join("; ");
      throw new Error(`Hosting infrastructure error: ${detail || "unknown error"}.`);
    }
    return (body as { data: T }).data;
  } catch (err) {
    if (err instanceof Error) throw err;
    throw new Error(`Hosting infrastructure request failed: ${String(err)}.`);
  } finally {
    clearTimeout(timeout);
  }
}

const SERVICE_DOMAINS_QUERY = `
  query HostingServiceDomains($serviceId: String!, $environmentId: String!) {
    serviceInstance(serviceId: $serviceId, environmentId: $environmentId) {
      domains {
        serviceDomains {
          domain
          deletedAt
        }
      }
    }
  }
`;

const SERVICE_DOMAIN_CREATE_MUTATION = `
  mutation HostingServiceDomainCreate($serviceId: String!, $environmentId: String!) {
    serviceDomainCreate(input: { serviceId: $serviceId, environmentId: $environmentId }) {
      domain
    }
  }
`;

interface ServiceDomainsData {
  serviceInstance?: {
    domains?: {
      serviceDomains?: ServiceDomain[] | null;
    } | null;
  } | null;
}

interface ServiceDomainCreateData {
  serviceDomainCreate?: { domain?: string | null } | null;
}

async function resolveServiceDomain(
  railway: Required<RailwayEnv>,
  fetchImpl: typeof fetch,
): Promise<string> {
  const data = await railwayGraphql<ServiceDomainsData>(
    railway,
    fetchImpl,
    SERVICE_DOMAINS_QUERY,
    { serviceId: railway.serviceId, environmentId: railway.environmentId },
  );
  const domains = data?.serviceInstance?.domains?.serviceDomains ?? [];
  const live = domains.find((d) => d?.domain && !d.deletedAt);
  if (live?.domain) return live.domain;

  // No public domain on the service yet — create one. This is a
  // provider-side idempotent-ish step: Railway issues a fresh
  // <service>.up.railway.app style domain.
  const created = await railwayGraphql<ServiceDomainCreateData>(
    railway,
    fetchImpl,
    SERVICE_DOMAIN_CREATE_MUTATION,
    { serviceId: railway.serviceId, environmentId: railway.environmentId },
  );
  const domain = created?.serviceDomainCreate?.domain;
  if (!domain) {
    throw new Error(
      "Hosting infrastructure did not return a public domain for the service.",
    );
  }
  return domain;
}

/**
 * Create the Railway-backed HostingBackend.
 *
 * `env` and `fetchImpl` are injectable so tests can drive the adapter
 * without credentials or network. Production callers use the defaults.
 */
export function createRailwayHostingBackend(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): HostingBackend {
  const railway = readEnv(env);
  const envBaseUrl = resolveEnvBaseUrl(env);
  const conflict = hostingTargetConflict(env);
  return {
    isConfigured() {
      return checkConfigured(railway, envBaseUrl, conflict);
    },
    async resolveBaseUrl() {
      const check = checkConfigured(railway, envBaseUrl, conflict);
      if (!check.ok) {
        if (conflict) {
          // Server-side only: the user-facing reason stays generic, but
          // operators need the real cause in the logs.
          console.error(
            `[litt-hosting] refusing to resolve a publish target: ${conflict} ` +
              `(runtime environment "${env.RAILWAY_ENVIRONMENT}").`,
          );
        }
        throw new Error(check.reason);
      }
      if (envBaseUrl) return envBaseUrl;
      const domain = await resolveServiceDomain(railway as Required<RailwayEnv>, fetchImpl);
      return `https://${domain}`;
    },
  };
}
