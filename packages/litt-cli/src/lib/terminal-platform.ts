/**
 * terminal-platform — ONE answer to "which terminal are we in?".
 *
 * Two very different things depend on this:
 *
 *   - motion (ink/motion.ts): periodic repaints cancel Android text
 *     selection, so Termux defaults to reduced motion.
 *   - mouse reporting (lib/mouse-input.ts): Termux delivers a tap as a
 *     mouse report while reporting is enabled, which is exactly why the
 *     soft keyboard would not reopen after being dismissed.
 *
 * Detection lives here so those two decisions cannot disagree.
 */

export interface TerminalPlatformEnv {
  TERMUX_VERSION?: string;
  PREFIX?: string;
  [key: string]: string | undefined;
}

/** True inside the Termux app (not merely on Android hardware). */
export function isTermuxEnv(env: TerminalPlatformEnv = process.env): boolean {
  return !!env.TERMUX_VERSION || (env.PREFIX?.includes("/com.termux/") ?? false);
}

export interface MobileTerminalInputs {
  env?: TerminalPlatformEnv;
  platform?: string;
}

/**
 * True on a phone terminal — Termux (any platform string) or a Node build
 * that reports `android`. Desktop terminals return false even when they are
 * reached over SSH from a phone.
 */
export function isMobileTerminal(input: MobileTerminalInputs = {}): boolean {
  const env = input.env ?? process.env;
  const platform = input.platform ?? process.platform;
  return platform === "android" || isTermuxEnv(env);
}
