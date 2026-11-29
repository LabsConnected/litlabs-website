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

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  getDefaultPrefsPath,
  loadModelPrefs,
  type ModelPrefs,
} from "./provider-registry.js";

export const BUILT_IN_DEFAULT_MODEL = "ollama:litt-builder:8k";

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

export interface ResolveModelDefaultOptions {
  prefsPath?: string;
  accountCachePath?: string;
  env?: Record<string, string | undefined>;
}

export function getAccountModelDefaultCachePath(): string {
  const littHome = process.env.LITT_STATE_HOME ?? join(homedir(), ".litt");
  return join(littHome, "account-model-default.json");
}

export function loadAccountModelDefaultCache(cachePath: string): AccountModelDefaultCache | null {
  try {
    if (!existsSync(cachePath)) return null;
    const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as Partial<AccountModelDefaultCache>;
    const validMode = parsed.routingMode === "auto" || parsed.routingMode === "fixed" ||
      parsed.routingMode === "budget" || parsed.routingMode === "max";
    if (parsed.version !== 1 || !validMode || typeof parsed.syncedAt !== "string") return null;
    if (parsed.selectedModel !== null && typeof parsed.selectedModel !== "string") return null;
    return parsed as AccountModelDefaultCache;
  } catch {
    return null;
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
