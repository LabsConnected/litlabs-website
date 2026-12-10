/**
 * First-run config initialization.
 *
 * On first launch, creates ~/.litt/config.json with sensible defaults.
 * This is NOT a settings manager — it's a one-time bootstrap that
 * records that LiTT has been initialized and stores basic identity.
 */

import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export interface LittConfig {
  /** Schema version */
  version: 1;
  /** When the config was first created (ISO string) */
  createdAt: string;
  /** Default mode: plan, act, or auto */
  defaultMode: "plan" | "act" | "auto";
  /** Default model profile (auto = LiTT routes based on task) */
  defaultModel: string;
  /** Whether the user has completed first-run */
  initialized: boolean;
  /**
   * Per-machine Ollama runtime knobs (num_gpu, num_ctx, num_thread, ...).
   * Written by the operator from measured benchmarks; the hardware differs per
   * device, so this is deliberately NOT a shared default. Unset means the
   * request carries no options at all.
   */
  ollamaOptions?: Record<string, number | string>;
}

const DEFAULT_CONFIG: LittConfig = {
  version: 1,
  createdAt: new Date().toISOString(),
  defaultMode: "act",
  defaultModel: "auto",
  initialized: true,
};

/**
 * Get the LiTT state directory (~/.litt, overridable via LITT_STATE_HOME).
 *
 * NOTE: LITT_HOME is intentionally NOT honored here — on Android/Termux
 * the shell tooling uses LITT_HOME to mean "the LiTT repository root",
 * and honoring it scattered user state (model-prefs.json,
 * recent-projects.json, config.json) into the working tree.
 * LITT_STATE_HOME is the dedicated override for this state directory.
 */
export function getLittHome(): string {
  return process.env.LITT_STATE_HOME ?? join(homedir(), ".litt");
}

/**
 * Get the config file path.
 */
export function getConfigPath(): string {
  return join(getLittHome(), "config.json");
}

/**
 * Ensure the first-run config exists. Creates it if missing.
 * Returns the config (existing or newly created).
 */
export function ensureConfig(): LittConfig {
  const configPath = getConfigPath();
  const littHome = getLittHome();

  if (existsSync(configPath)) {
    try {
      const raw = readFileSync(configPath, "utf-8");
      return JSON.parse(raw) as LittConfig;
    } catch {
      // Corrupt config — rewrite with defaults
    }
  }

  // Create ~/.litt directory if needed
  if (!existsSync(littHome)) {
    mkdirSync(littHome, { recursive: true });
  }

  // Write default config
  // Model truth: OPENROUTER_API_KEY means OpenRouter is available as a
  // provider — it does NOT mean Claude (or any specific model) is selected.
  // The default model is resolved at runtime via resolveConfiguredModel().
  const config: LittConfig = {
    ...DEFAULT_CONFIG,
    createdAt: new Date().toISOString(),
    defaultModel: "auto",
  };

  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", "utf-8");
  return config;
}

/**
 * Check if first-run config exists (without creating it).
 */
export function hasConfig(): boolean {
  return existsSync(getConfigPath());
}

/**
 * Read this machine's Ollama runtime knobs from ~/.litt/config.json.
 *
 * Tolerant by design: a missing file, corrupt JSON or a non-object value all
 * mean "no options", which leaves the request exactly as it was before this
 * existed. Only finite numbers and strings survive — Ollama rejects anything
 * else, and a bad value must never break a run.
 */
export function readOllamaOptions(): Record<string, number | string> | undefined {
  let parsed: unknown;
  try {
    if (!existsSync(getConfigPath())) return undefined;
    parsed = JSON.parse(readFileSync(getConfigPath(), "utf-8"));
  } catch {
    return undefined;
  }
  const raw = (parsed as LittConfig | null)?.ollamaOptions;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, number | string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (typeof value === "string" && value.trim()) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
