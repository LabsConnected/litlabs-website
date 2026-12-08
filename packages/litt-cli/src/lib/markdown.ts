/**
 * Minimal terminal-safe markdown renderer (dogfood P1).
 *
 * The transcript must not show raw `**feat/litt-final-integration**`
 * syntax. This renders a SMALL, safe subset of markdown as styled
 * segments for Ink's <Text>:
 *
 *   **bold**         → bold
 *   `inline code`    → dim (monospace already)
 *   # ## headers     → bold
 *   ``` fences       → dim code block (stateful across lines)
 *   ```ts/py/sh/json → keyword + string tokens, rest stays plain
 *   - / * / 1. lists → preserved as plain text
 *   > blockquote     → dim
 *
 * Everything else passes through untouched. Pure + per-line so it is
 * testable in the node env and streaming-safe (each line re-renders
 * from its own text). Fenced code state (inCode + lang) is threaded
 * in/out explicitly — a bare ``` with no language keeps the original
 * flat-dim block, since there's nothing to tokenize against.
 */

export interface MarkdownSegment {
  text: string;
  bold?: boolean;
  dim?: boolean;
  /** Syntax-highlight kind for a fenced code line with a known language.
   *  Kept separate from bold/dim so the renderer decides the actual color —
   *  this module stays framework-agnostic. */
  codeToken?: "keyword" | "string";
}

export interface MarkdownLineResult {
  segments: MarkdownSegment[];
  /** Code-fence state AFTER this line (true when inside a fence). */
  inCode: boolean;
  /** Fence language, carried across lines inside a code block. Undefined
   *  for a bare ``` fence — that case keeps the original flat-dim render,
   *  since there is nothing to tokenize against. */
  lang?: string;
  /** True when this line IS a fence delimiter (```). The renderer draws
   *  a labeled container edge for it — never a blank row between
   *  paragraphs, which is what a bare skipped fence line produced. */
  isFence?: boolean;
}

const HEADER_RE = /^#{1,6}[ \t]+(.*)$/;
const FENCE_RE = /^\s*```\s*([A-Za-z0-9_+-]*)\s*$/;

/** Languages this renders real tokens for; everything else (including a
 *  bare fence) falls back to the flat dim block it always was. */
const LANG_ALIAS: Record<string, string> = {
  js: "ts", jsx: "ts", tsx: "ts", mjs: "ts", cjs: "ts",
  python: "py", bash: "sh", shell: "sh", zsh: "sh",
};

const KEYWORDS: Record<string, ReadonlySet<string>> = {
  ts: new Set([
    "const", "let", "var", "function", "return", "if", "else", "for", "while",
    "class", "extends", "implements", "interface", "type", "enum", "import",
    "export", "default", "from", "as", "new", "this", "super", "async", "await",
    "try", "catch", "finally", "throw", "typeof", "instanceof", "public",
    "private", "protected", "readonly", "static", "void", "null", "undefined",
    "true", "false", "switch", "case", "break", "continue", "do", "yield",
    "namespace", "declare", "in", "of",
  ]),
  py: new Set([
    "def", "return", "if", "elif", "else", "for", "while", "class", "import",
    "from", "as", "try", "except", "finally", "raise", "with", "lambda",
    "yield", "pass", "break", "continue", "global", "nonlocal", "None",
    "True", "False", "and", "or", "not", "in", "is", "async", "await", "del",
    "assert",
  ]),
  sh: new Set([
    "if", "then", "else", "elif", "fi", "for", "while", "do", "done", "case",
    "esac", "function", "return", "local", "export", "readonly", "in",
    "select", "until", "time", "break", "continue",
  ]),
  json: new Set(["true", "false", "null"]),
};

const COMMENT_MARKER: Record<string, string | null> = {
  ts: "//", py: "#", sh: "#", json: null,
};

function normalizeLang(lang: string): string {
  return LANG_ALIAS[lang] ?? lang;
}

/**
 * Tokenize one fenced-code line into keyword / string / plain segments.
 * Pure, no Ink dependency — the renderer maps `codeToken` to real colors.
 * An unsupported or empty language falls back to the original single
 * dim segment, so nothing that worked before changes shape.
 */
export function highlightCodeLine(line: string, lang: string): MarkdownSegment[] {
  const norm = normalizeLang(lang);
  const keywords = KEYWORDS[norm];
  if (!keywords) return [{ text: line, dim: true }];
  const commentMarker = COMMENT_MARKER[norm] ?? null;

  const segments: MarkdownSegment[] = [];
  let buf = "";
  const flushBuf = () => {
    if (buf) {
      segments.push({ text: buf });
      buf = "";
    }
  };

  let i = 0;
  while (i < line.length) {
    if (commentMarker && line.startsWith(commentMarker, i)) {
      flushBuf();
      segments.push({ text: line.slice(i), dim: true });
      break;
    }
    const ch = line[i];
    if (ch === '"' || ch === "'" || (norm === "ts" && ch === "`")) {
      flushBuf();
      const quote = ch;
      let j = i + 1;
      while (j < line.length && line[j] !== quote) {
        j += line[j] === "\\" ? 2 : 1;
      }
      j = Math.min(j + 1, line.length);
      segments.push({ text: line.slice(i, j), codeToken: "string" });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_]/.test(line[j])) j++;
      const word = line.slice(i, j);
      flushBuf();
      segments.push(keywords.has(word) ? { text: word, codeToken: "keyword" } : { text: word });
      i = j;
      continue;
    }
    buf += ch;
    i++;
  }
  flushBuf();
  return segments.length > 0 ? segments : [{ text: line }];
}

/** Tokenize a plain line for **bold** and `inline code` spans. */
export function inlineSegments(text: string): MarkdownSegment[] {
  const segments: MarkdownSegment[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) segments.push({ text: text.slice(last, m.index) });
    const token = m[1];
    if (token.startsWith("**")) {
      segments.push({ text: token.slice(2, -2), bold: true });
    } else {
      segments.push({ text: token.slice(1, -1), dim: true });
    }
    last = m.index + token.length;
  }
  if (last < text.length) segments.push({ text: text.slice(last) });
  return segments.length > 0 ? segments : [{ text }];
}

/**
 * Render one line of markdown. Pass the code-fence state (and, inside a
 * fence, its language) in; the returned state is what to pass for the
 * NEXT line.
 */
export function markdownLine(line: string, inCode: boolean, lang?: string): MarkdownLineResult {
  // Code fences — toggle on ``` and hide the fence line itself. Only an
  // OPENING fence's language survives into the state; closing always
  // clears it since it's meaningless once outside the block.
  const fence = line.match(FENCE_RE);
  if (fence) {
    const opening = !inCode;
    return { segments: [], inCode: !inCode, lang: opening ? (fence[1] || undefined) : undefined, isFence: true };
  }
  if (inCode) {
    const segments = lang ? highlightCodeLine(line, lang) : [{ text: line, dim: true }];
    return { segments, inCode: true, lang };
  }

  const trimmed = line.trimStart();

  // Headers → bold.
  const header = trimmed.match(HEADER_RE);
  if (header) {
    return { segments: [{ text: header[1], bold: true }], inCode: false };
  }

  // Blockquotes → dim.
  if (trimmed.startsWith(">")) {
    return { segments: [{ text: line, dim: true }], inCode: false };
  }

  // Bold + inline code.
  return { segments: inlineSegments(line), inCode: false };
}
