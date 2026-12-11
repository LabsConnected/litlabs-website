/**
 * motion — single source of truth for "should the TUI animate?".
 *
 * Android text selection (long-press Copy/Share) is cancelled whenever
 * the terminal repaints, so every periodic Ink redraw (cursor blink,
 * spinners, pulses, per-second clocks) fights the selection handles.
 *
 * Resolution order:
 *   1. LITT_REDUCED_MOTION=1|true|yes|on   -> reduced
 *   2. LITT_REDUCED_MOTION=0|false|no|off  -> full motion (even on Termux)
 *   3. otherwise reduced on Termux/Android, full motion elsewhere
 *
 * Desktop terminals are unaffected unless the env var is set.
 */

import { useMemo } from "react";
import { isTermuxEnv } from "../lib/terminal-platform.js";

const TRUTHY = new Set(["1", "true", "yes", "on"]);
const FALSY = new Set(["0", "false", "no", "off"]);

/**
 * Tick period (ms) for clocks while motion is reduced.
 *
 * This is ONE SECOND, not five. Reduced motion exists to stop ANIMATION
 * (spinners, pulses, cursor blink — those components check `reduced` and
 * stop entirely); it was also stretching the execution clock to 5s, so on
 * a phone the run timer appeared frozen and a long tool call looked hung.
 * A once-a-second clock is not animation: it is the only live evidence
 * that the process is still working, so it must stay at 1 Hz everywhere.
 */
export const REDUCED_CLOCK_MS = 1000;

export function isReducedMotion(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.LITT_REDUCED_MOTION?.trim().toLowerCase();
  if (raw && TRUTHY.has(raw)) return true;
  if (raw && FALSY.has(raw)) return false;
  return isTermuxEnv(env);
}

/** Clock tick period: normal cadence, or a slow one when motion is reduced. */
export function clockIntervalMs(normalMs: number, env: NodeJS.ProcessEnv = process.env): number {
  return isReducedMotion(env) ? Math.max(normalMs, REDUCED_CLOCK_MS) : normalMs;
}

export function useReducedMotion(): boolean {
  return useMemo(() => isReducedMotion(), []);
}
