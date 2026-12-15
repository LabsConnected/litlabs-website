/**
 * terminal-capability — what THIS terminal can render, decided once.
 *
 * The shell draws brand art in block glyphs (█) and Unicode box characters.
 * Those are wrong on three real targets:
 *
 *   - a dumb/`TERM=dumb` terminal, or a log file,
 *   - a locale that is not UTF-8 (Windows consoles in a legacy code page
 *     render █ as garbage and shift every following column),
 *   - a phone terminal narrow enough that a wide hero would wrap.
 *
 * Nothing here changes the terminal's colors, palette, or background
 * defaults — the only thing honored is what the terminal itself says it
 * can do. `LITT_ASCII=1` and `LITT_BG=transparent` are explicit operator
 * overrides for terminals we guess wrong about.
 */

export interface TerminalEnv {
  TERM?: string;
  LANG?: string;
  LC_ALL?: string;
  LC_CTYPE?: string;
  LITT_ASCII?: string;
  LITT_BG?: string;
  NO_COLOR?: string;
}

function truthy(value: string | undefined): boolean {
  if (!value) return false;
  const v = value.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function isUtf8Locale(env: TerminalEnv): boolean {
  const locale = (env.LC_ALL || env.LC_CTYPE || env.LANG || "").toLowerCase();
  if (!locale) return process.platform !== "win32" ? true : true;
  return locale.includes("utf-8") || locale.includes("utf8");
}

/**
 * Whether block-drawing art may be used. False for dumb terminals, an
 * explicit LITT_ASCII opt-in, or a clearly non-UTF-8 locale.
 */
export function supportsUnicodeArt(env: TerminalEnv = process.env): boolean {
  if (truthy(env.LITT_ASCII)) return false;
  if ((env.TERM ?? "").trim().toLowerCase() === "dumb") return false;
  return isUtf8Locale(env);
}

/**
 * Background for the shell's product surfaces (near-black "LiTT Black
 * Label"). Returns undefined when the operator asked for a transparent
 * surface — the app then paints nothing and the terminal's own background
 * shows through, which is the respectful behavior for themed terminals.
 */
export function surfaceBackground(colors: { background: string }, env: TerminalEnv = process.env): string | undefined {
  const setting = (env.LITT_BG ?? "").trim().toLowerCase();
  if (setting === "transparent" || setting === "none" || setting === "off") return undefined;
  if (truthy(env.NO_COLOR)) return undefined;
  return colors.background;
}

/**
 * Compact brand presentation: phones (Termux) and any terminal too narrow
 * for the full tree. The caller still gets the wordmark — only the hero
 * art is dropped, so identity survives at 40 columns.
 */
export function prefersCompactArt(columns: number): boolean {
  return columns < 60;
}
