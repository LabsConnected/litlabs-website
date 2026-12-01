/**
 * One resolved model default for every CLI surface.
 *
 * Precedence:
 *   explicit one-run environment override
 *   account-synced local cache
 *   legacy/local model preferences (offline fallback)
 *   built-in strong local default
 *
 * This module selects intent only. Provider availability and execution-target
 * enforcement remain in their existing qualified layers.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  getDefaultPrefsPath,
  loadModelPrefs,
  type ModelPrefs,
} from "./provider-registry.js";
import { MODEL_CATALOG } from "@litt/models";

export const BUILT_IN_DEFAULT_MODEL = "ollama:litt-builder:8k";

/**
 * Whether a selected model ID is one LiTT can actually resolve: an
 * `ollama:`-prefixed local model (live availability is checked
 * elsewhere, by the local lane) or an exact id/providerModelId in the
 * cloud catalog. A cached account/prefs value that matches neither is
 * stale — e.g. a cloud model ID that predates a catalog prune — and
 * must be reported as such rather than displayed as if it were live.
 * This does not change which model is selected or alter fallback;
 * it is a truthfulness check for display only.
 */
export function isRecognizedModelId(selectedModel: string): boolean {
  if (selectedModel.toLowerCase().startsWith("ollama:")) return true;
  return MODEL_CATALOG.some(
    (model) =>
      model.canonicalId === selectedModel ||
      model.providerModelId === selectedModel ||
      model.openRouterModelId === selectedModel,
  );
}

export type ModelDefaultSource = "account" | "prefs" | "environment" | "built-in";

export interface AccountModelDefaultCache {
  version: 1;
  routingMode: ModelPrefs["routingMode"];
  selectedModel: string | null;
  syncedAt: string;
  accountId?: string;
}

export interface ResolvedModelDefault {
  routingMode: ModelPrefs["routingMode"];
  selectedModel: string;
  source: ModelDefaultSource;
  sourceDetail: string;
}

/**
 * Explain a stored selection that cannot be honored without choosing a
 * different model. Callers must stop and ask the operator to resolve it;
 * this function never authorizes substitution.
 */
export function modelSelectionResolutionIssue(
  resolved: ResolvedModelDefault,
  executionTarget: "local" | "remote",
): string | null {
  // One-run environment values are explicit operator choices. The strict
  // local/catalog router validates availability and fails without fallback.
  if (resolved.source === "environment") return null;

  if (!isRecognizedModelId(resolved.selectedModel)) {
    return (
      `Model resolution required: stored ${resolved.source} selection ` +
      `"${resolved.selectedModel}" is not recognized. Open LiTT and use /model ` +
      `to choose an available model. No model was substituted.`
    );
  }

  const isStoredSelection = resolved.source === "prefs" || resolved.source === "account";
  const isLocalModel = resolved.selectedModel.toLowerCase().startsWith("ollama:");
  if (executionTarget === "local" && isStoredSelection && !isLocalModel) {
    return (
      `Model resolution required: stored ${resolved.source} selection ` +
      `"${resolved.selectedModel}" is not a LOCAL model. Open LiTT and use /model ` +
      `to choose a local model, or explicitly approve /remote. No model was substituted.`
    );
  }

  return null;
}

export interface ResolveModelDefaultOptions {
  prefsPath?: string;
  accountCachePath?: string;
  env?: Record<string, string | undefined>;
}

export function getAccountModelDefaultCachePath(): string {
  const littHome = process.env.LITT_STATE_HOME ?? join(homedir(), ".litt");
  return join(littHome, "account-model-default.json");
}

/**
 * Load the account-synced model-default cache.
 *
 * Returns null for a missing file, malformed JSON, or a schema mismatch
 * (same validation whether the file is absent or garbage — callers fall
 * through to the next precedence tier either way).
 *
 * When `expectedAccountId` is given and the cache carries a *different*
 * `accountId`, the cache is refused (treated as absent) rather than
 * trusted — a cache written while signed in as one account must never be
 * read back as another account's synced default. Omitting the parameter
 * preserves the prior behavior exactly (resolveModelDefault's synchronous
 * call site has no cheap way to know the current account without a
 * network round trip, so it intentionally does not pass one).
 */
export function loadAccountModelDefaultCache(
  cachePath: string,
  expectedAccountId?: string,
): AccountModelDefaultCache | null {
  try {
    if (!existsSync(cachePath)) return null;
    const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as Partial<AccountModelDefaultCache>;
    const validMode = parsed.routingMode === "auto" || parsed.routingMode === "fixed" ||
      parsed.routingMode === "budget" || parsed.routingMode === "max";
    if (parsed.version !== 1 || !validMode || typeof parsed.syncedAt !== "string") return null;
    if (parsed.selectedModel !== null && typeof parsed.selectedModel !== "string") return null;
    if (
      expectedAccountId &&
      parsed.accountId !== undefined &&
      parsed.accountId !== expectedAccountId
    ) {
      return null;
    }
    return parsed as AccountModelDefaultCache;
  } catch {
    return null;
  }
}

/**
 * Atomically persist the account-synced model-default cache (temp file +
 * rename), so a killed process never leaves a half-written cache that
 * `loadAccountModelDefaultCache` would have to reject as malformed.
 */
export function saveAccountModelDefaultCache(
  cachePath: string,
  cache: AccountModelDefaultCache,
): void {
  mkdirSync(dirname(cachePath), { recursive: true });
  const tmpPath = `${cachePath}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(cache, null, 2), "utf8");
  renameSync(tmpPath, cachePath);
}

/**
 * Remove the account-synced model-default cache — used when the account
 * truly has no synced override (server returned null), so resolution
 * falls through to local prefs/built-in instead of a stale or hollow
 * "account" entry.
 */
export function clearAccountModelDefaultCache(cachePath: string): void {
  try {
    rmSync(cachePath, { force: true });
  } catch {
    // Best-effort — a cache that can't be removed is harmless; the next
    // successful pull will overwrite it anyway.
  }
}

export function resolveModelDefault(options: ResolveModelDefaultOptions = {}): ResolvedModelDefault {
  const env = options.env ?? process.env;
  const explicit = env.LITT_MODEL?.trim() || env.OPENROUTER_MODEL?.trim();
  if (explicit) {
    return {
      routingMode: "fixed",
      selectedModel: explicit,
      source: "environment",
      sourceDetail: "one-run environment override",
    };
  }

  const accountCachePath = options.accountCachePath ?? getAccountModelDefaultCachePath();
  const account = loadAccountModelDefaultCache(accountCachePath);
  if (account) {
    return {
      routingMode: account.routingMode === "fixed" && !account.selectedModel ? "auto" : account.routingMode,
      selectedModel: account.selectedModel || BUILT_IN_DEFAULT_MODEL,
      source: "account",
      sourceDetail: `account cache synced ${account.syncedAt}`,
    };
  }

  const prefs = loadModelPrefs(options.prefsPath ?? getDefaultPrefsPath());
  if (prefs.selectedModel) {
    return {
      routingMode: prefs.routingMode,
      selectedModel: prefs.selectedModel,
      source: "prefs",
      sourceDetail: "local preference cache",
    };
  }

  return {
    routingMode: "fixed",
    selectedModel: BUILT_IN_DEFAULT_MODEL,
    source: "built-in",
    sourceDetail: "LiTT strong local default",
  };
}

export function modelDefaultDisplayLabel(resolved: ResolvedModelDefault): string {
  const model = resolved.selectedModel.replace(/^ollama:/, "");
  return `${model} (${resolved.source})`;
}
