/**
 * Account-default model sync — pull/push the signed-in account's
 * model-default choice to/from the web app's
 * /api/settings/model-default route (see item 1 of the 2026-11-29
 * CLI-unification continuation handoff).
 *
 * This is a thin network client over the local cache primitives in
 * model-default.ts. It never decides provider/model routing itself —
 * resolveModelDefault() remains the one place that applies precedence.
 * A pull only updates the on-disk cache; callers re-run
 * resolveModelDefault() afterward to pick up the change.
 *
 * Failure modes are intentionally non-throwing: a sync attempt that
 * can't reach the network, isn't signed in, or gets an auth failure from
 * the server leaves the existing cache (if any) untouched and reports a
 * reason instead of throwing, so a flaky network never crashes CLI
 * startup or the TUI's post-auth hydration effect.
 */

import { getAppUrl } from "./auth/auth-config.js";
import { getAuthSession } from "./auth/auth-session.js";
import { RemoteUnavailableError } from "./remote-unavailable.js";
import {
  clearAccountModelDefaultCache,
  getAccountModelDefaultCachePath,
  saveAccountModelDefaultCache,
  type AccountModelDefaultCache,
  type ModelDefaultSource,
} from "./model-default.js";
import type { ModelPrefs } from "./provider-registry.js";

export type AccountSyncReason =
  | "signed_out"
  | "offline"
  | "http_error"
  | "auth_expired";

export type AccountSyncResult =
  | { ok: true; modelDefault: { routingMode: ModelPrefs["routingMode"]; selectedModel: string | null } | null }
  | { ok: false; reason: AccountSyncReason; status?: number };

interface AccountModelDefaultOptions {
  appUrl?: string;
  accessToken?: string;
  cachePath?: string;
}

interface ServerModelDefaultBody {
  modelDefault: { routingMode: ModelPrefs["routingMode"]; selectedModel: string | null } | null;
  accountId: string;
}

async function resolveAccessToken(explicit?: string): Promise<string | null> {
  if (explicit) return explicit;
  try {
    return await getAuthSession().getAccessTokenStrict();
  } catch (error) {
    if (error instanceof RemoteUnavailableError && error.reason === "auth_expired") {
      return null;
    }
    throw error;
  }
}

function isValidServerBody(body: unknown): body is ServerModelDefaultBody {
  if (!body || typeof body !== "object") return false;
  const record = body as Record<string, unknown>;
  if (typeof record.accountId !== "string" || !record.accountId) return false;
  if (record.modelDefault === null) return true;
  const modelDefault = record.modelDefault as Record<string, unknown> | undefined;
  if (!modelDefault || typeof modelDefault !== "object") return false;
  const validMode = modelDefault.routingMode === "auto" || modelDefault.routingMode === "fixed" ||
    modelDefault.routingMode === "budget" || modelDefault.routingMode === "max";
  if (!validMode) return false;
  if (modelDefault.selectedModel !== null && typeof modelDefault.selectedModel !== "string") return false;
  return true;
}

/**
 * Pull the account's synced model default from the web app and persist
 * it to the local cache. Returns the resolved server state; does NOT
 * re-run resolveModelDefault() — callers do that themselves so they
 * control exactly when the newly-synced value takes effect.
 */
export async function pullAccountModelDefault(
  options: AccountModelDefaultOptions = {},
): Promise<AccountSyncResult> {
  let accessToken: string | null;
  try {
    accessToken = await resolveAccessToken(options.accessToken);
  } catch (error) {
    // auth_unavailable = transient token-endpoint failure — the session
    // may still be valid, so report it as offline, not credential death.
    if (error instanceof RemoteUnavailableError && error.reason === "auth_unavailable") {
      return { ok: false, reason: "offline" };
    }
    return { ok: false, reason: "auth_expired" };
  }
  if (!accessToken) {
    return { ok: false, reason: "signed_out" };
  }

  const appUrl = options.appUrl ?? getAppUrl();
  let response: Response;
  try {
    response = await fetch(`${appUrl}/api/settings/model-default`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { ok: false, reason: "offline" };
  }

  if (!response.ok) {
    return {
      ok: false,
      reason: response.status === 401 ? "auth_expired" : "http_error",
      status: response.status,
    };
  }

  const body = await response.json().catch(() => null) as unknown;
  if (!isValidServerBody(body)) {
    return { ok: false, reason: "http_error" };
  }

  const cachePath = options.cachePath ?? getAccountModelDefaultCachePath();
  if (body.modelDefault === null) {
    // The account has no synced override (never set, or cleared on
    // another device) — remove any stale local cache rather than write
    // a hollow "account" entry resolveModelDefault would wrongly trust.
    clearAccountModelDefaultCache(cachePath);
    return { ok: true, modelDefault: null };
  }

  const cache: AccountModelDefaultCache = {
    version: 1,
    routingMode: body.modelDefault.routingMode,
    selectedModel: body.modelDefault.selectedModel,
    syncedAt: new Date().toISOString(),
    accountId: body.accountId,
  };
  saveAccountModelDefaultCache(cachePath, cache);
  return { ok: true, modelDefault: body.modelDefault };
}

/**
 * Push a model-default selection to the account and update the local
 * cache from the server's (authoritative) echo of what was saved.
 */
export async function pushAccountModelDefault(
  selection: { routingMode: ModelPrefs["routingMode"]; selectedModel: string | null },
  options: AccountModelDefaultOptions = {},
): Promise<AccountSyncResult> {
  let accessToken: string | null;
  try {
    accessToken = await resolveAccessToken(options.accessToken);
  } catch (error) {
    // auth_unavailable = transient token-endpoint failure — the session
    // may still be valid, so report it as offline, not credential death.
    if (error instanceof RemoteUnavailableError && error.reason === "auth_unavailable") {
      return { ok: false, reason: "offline" };
    }
    return { ok: false, reason: "auth_expired" };
  }
  if (!accessToken) {
    return { ok: false, reason: "signed_out" };
  }

  const appUrl = options.appUrl ?? getAppUrl();
  let response: Response;
  try {
    response = await fetch(`${appUrl}/api/settings/model-default`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(selection),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { ok: false, reason: "offline" };
  }

  if (!response.ok) {
    return {
      ok: false,
      reason: response.status === 401 ? "auth_expired" : "http_error",
      status: response.status,
    };
  }

  const body = await response.json().catch(() => null) as unknown;
  if (!isValidServerBody(body) || body.modelDefault === null) {
    return { ok: false, reason: "http_error" };
  }

  const cachePath = options.cachePath ?? getAccountModelDefaultCachePath();
  saveAccountModelDefaultCache(cachePath, {
    version: 1,
    routingMode: body.modelDefault.routingMode,
    selectedModel: body.modelDefault.selectedModel,
    syncedAt: new Date().toISOString(),
    accountId: body.accountId,
  });
  return { ok: true, modelDefault: body.modelDefault };
}

export type { ModelDefaultSource };
