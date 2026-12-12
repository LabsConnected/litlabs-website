/**
 * Text layout helpers — wrapping, truncation, and model label shortening.
 *
 * Pure functions so the shell's typography rules are unit-testable in the
 * CLI's `node` test env without a React renderer.
 */

/** Reading measure — the comfortable content width for conversation. */
export const CONTENT_MEASURE = 88;

/** Default tab stop used when measuring output that contains tabs. */
export const TAB_STOP = 8;

/**
 * Expand tabs to spaces so MEASURED width equals RENDERED width.
 *
 * Ink does not know about tab stops: a `\t` occupies one character in our
 * line math but the terminal jumps it to the next multiple of 8, so any
 * output aligned with tabs (columnar command output) overflowed its box and
 * wrapped unpredictably. Expanding once, before measuring, keeps the
 * alignment the command produced.
 */
export function expandTabs(text: string, tabStop = TAB_STOP): string {
  if (!text.includes("\t")) return text;
  return text.split("\n").map((line) => {
    if (!line.includes("\t")) return line;
    let out = "";
    for (const ch of line) {
      if (ch === "\t") out += " ".repeat(tabStop - (out.length % tabStop));
      else out += ch;
    }
    return out;
  }).join("\n");
}

/**
 * Collapse runs of blank rows to ONE blank row and trim leading/trailing
 * blanks. Model output routinely arrives with 2–4 consecutive empty lines
 * between paragraphs; rendered verbatim that is most of the screen, and it
 * inflated the height estimate so the viewport under-showed real content.
 */
export function collapseBlankLines(text: string): string {
  return text
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");
}

/** Message body normalization shared by the renderer AND the height
 *  estimator, so the fixed region never disagrees with the paint. */
export function normalizeMessageBody(text: string): string {
  return collapseBlankLines(expandTabs(text));
}

/**
 * Word-wrap text to a width, preserving existing newlines and the line's
 * own leading indentation on continuation lines. Long words (URLs, paths)
 * are broken to avoid overflow. Returns wrapped lines.
 *
 * Indentation is preserved because command output and code blocks are
 * indented: every wrapped continuation used to restart at column 0, which
 * destroyed list nesting and columnar output alignment.
 */
export function wrapText(text: string, width: number): string[] {
  const safe = Math.max(8, Math.floor(width));
  if (text.length === 0) return [];
  const lines: string[] = [];
  for (const rawLine of text.split("\n")) {
    const raw = expandTabs(rawLine);
    if (raw.length === 0) {
      lines.push("");
      continue;
    }
    const indent = (raw.match(/^ */) ?? [""])[0];
    // Only carry an indent that leaves a usable measure behind it.
    const useIndent = indent.length > 0 && indent.length <= safe - 8;
    let rest = raw;
    let first = true;
    while (rest.length > 0) {
      const prefix = first ? "" : (useIndent ? indent : "");
      const avail = Math.max(4, safe - prefix.length);
      if (prefix.length + rest.length <= safe) {
        lines.push(prefix + rest);
        break;
      }
      // Find the last space within the width; if none, break the word.
      const slice = rest.slice(0, avail);
      const spaceIdx = slice.lastIndexOf(" ");
      if (spaceIdx > 0) {
        lines.push(prefix + slice.slice(0, spaceIdx));
        rest = rest.slice(spaceIdx + 1);
      } else {
        lines.push(prefix + slice);
        rest = rest.slice(avail);
      }
      first = false;
    }
  }
  return lines;
}

/** Truncate a string, preserving the tail (most meaningful part). */
export function truncateTail(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return "…";
  return "…" + text.slice(text.length - (max - 1));
}

/** Truncate a string, preserving the head. */
export function truncateHead(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return "…";
  return text.slice(0, max - 1) + "…";
}

/** Collapse newlines + whitespace to one line (for single-line echo). */
export function singleLine(text: string): string {
  return text.replace(/\n/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Shorten a model id to a friendly label:
 *   "anthropic/claude-sonnet-4.6" → "Claude Sonnet 4.6"
 *   "openai/gpt-5.6-luna"         → "GPT 5.6 Luna"
 *   "GLM-5.2 (Free)"              → "GLM-5.2 FREE"
 * Display labels pass through, but parenthetical suffixes like "(Free)"
 * are compressed to uppercase for a more compact footer.
 */
export function shortModelName(model: string | null | undefined): string {
  if (!model) return "";
  // Compress parenthetical suffixes: "(Free)" → "FREE", "(Preview)" → "PREVIEW"
  const compressed = model.replace(/\s*\((\w+)\)\s*$/i, " $1").trim().toUpperCase();
  // If compression changed something, return the compressed form
  if (compressed !== model.toUpperCase()) return compressed;
  // Local model tags ("litt-coder:8k", "qwen3:8b", "litt-hermes-fast:4k")
  // are IDENTIFIERS. Title-casing one invents a model name the daemon never
  // reported — the header read "Litt Coder:8k" while Ollama was serving
  // "litt-coder:8k". Show the tag exactly as reported.
  if (model.includes(":")) return model;
  // Already a display label (contains a space) → pass through.
  if (model.includes(" ")) return model;
  const withoutProvider = model.includes("/") ? model.split("/").slice(1).join("/") : model;
  const cleaned = withoutProvider
    .replace(/^claude-/i, "Claude ")
    .replace(/^gpt-/i, "GPT-")
    .replace(/^gemini-/i, "Gemini ")
    .replace(/^o1-/i, "o1 ")
    .replace(/^o3-/i, "o3 ")
    .replace(/-/g, " ");
  return cleaned.replace(/\b\w/g, (c) => c.toUpperCase());
}
