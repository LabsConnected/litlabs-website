/**
 * render-options — the ONE place the cockpit tunes Ink's paint cadence.
 *
 * Ink repaints by erasing the previous frame and writing a new one. At the
 * default 30 fps, streaming a long answer over Termux means ~30 full-frame
 * erase+redraws per second, which is what reads as flicker on a phone; the
 * frame also scrolls whenever it is taller than the (keyboard-shrunk)
 * viewport. A phone does not need 30 fps of a text transcript.
 *
 * `LITT_FPS` overrides the cap (5–60) for an operator who measured better
 * values on a specific device. Nothing here changes layout or semantics.
 */

import { isMobileTerminal } from "../lib/terminal-platform.js";

export const DEFAULT_FPS = 30;
export const MOBILE_FPS = 15;

export interface CockpitRenderOptions {
  /** Full-frame repaints per second (Ink `maxFps`). */
  maxFps: number;
}

export function cockpitRenderOptions(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): CockpitRenderOptions {
  const requested = Number(env.LITT_FPS);
  if (Number.isFinite(requested) && requested >= 5 && requested <= 60) {
    return { maxFps: Math.round(requested) };
  }
  return {
    maxFps: isMobileTerminal({ env, platform }) ? MOBILE_FPS : DEFAULT_FPS,
  };
}
