/**
 * Deterministic FAST lane — pure arithmetic, zero model calls.
 *
 * Nexus chat turns that are entirely a calculation ("what is 12 times 8",
 * "25 multiplied by 16", "45% of 200") are answered by a bounded
 * recursive-descent parser instead of an LLM round trip. This mirrors the
 * CLI's utility-lane calculator (packages/litt-cli/src/lib/utility-lane.ts)
 * so both surfaces behave identically; only the calculator subset is ported
 * — weather/time/place lookups need tool execution the text lane lacks.
 *
 * Safety: the parser is hand-written — no eval/Function — so user input can
 * never execute code. The WHOLE prompt must be arithmetic (after an
 * optional "what is"/"calculate" prefix), so prose that merely contains
 * numbers and operator words falls through to the model untouched.
 *
 * Kill switch: LITT_DISABLE_FAST_ARITHMETIC=1 disables the lane.
 */

/** Chars a bare arithmetic expression may contain. */
const ARITHMETIC_SHAPE = /^[\d\s.+\-*/%^()]+$/;
/** An expression must actually compute something, not just be a number. */
const HAS_OPERATOR = /[+\-*/%^]/;

const CALC_PREFIX =
  /^(?:what(?:'s| is)|whats|calculate|compute|solve|eval(?:uate)?|how much is)\b[\s:]*/i;
const PERCENT_OF = /^(?:what(?:'s| is)|whats|how much is)?\s*([\d.]+)\s*%\s+of\s+([\d.]+)\s*\??$/i;

/**
 * Word forms of the basic operators. Physical Android qualification found
 * "25 multiplied by 16" answered as 500 by the model: the symbolic path
 * only accepts digits and symbols, so the whole query fell through to
 * inference. These phrases let the same bounded parser answer it.
 */
const NATURAL_OPERATORS: ReadonlyArray<[RegExp, string]> = [
  [/\b(?:multiplied\s+by|multiply\s+by|times)\b/i, "*"],
  [/\b(?:divided\s+by|divide\s+by|over)\b/i, "/"],
  [/\b(?:plus|added\s+to)\b/i, "+"],
  [/\bminus\b/i, "-"],
  [/\b(?:modulo|mod)\b/i, "%"],
  [/\bto\s+the\s+power\s+of\b/i, "^"],
];

/**
 * Evaluate a bounded arithmetic expression.
 *
 * Returns null when the expression does not parse or is not finite.
 * Supports: + - * / % ^, unary minus, parentheses, decimals.
 */
export function evaluateFastExpression(source: string): number | null {
  const tokens = source.match(/\d+\.?\d*|\.\d+|[+\-*/%^()]/g);
  if (!tokens) return null;
  // Reject anything the tokenizer had to skip — no silent reinterpretation.
  if (tokens.join("").length !== source.replace(/\s+/g, "").length) return null;

  let pos = 0;
  const peek = (): string | undefined => tokens[pos];
  const eat = (): string => tokens[pos++];

  function parseExpr(): number | null {
    let left = parseTerm();
    if (left === null) return null;
    while (peek() === "+" || peek() === "-") {
      const op = eat();
      const right = parseTerm();
      if (right === null) return null;
      left = op === "+" ? left + right : left - right;
    }
    return left;
  }

  function parseTerm(): number | null {
    let left = parseFactor();
    if (left === null) return null;
    while (peek() === "*" || peek() === "/" || peek() === "%") {
      const op = eat();
      const right = parseFactor();
      if (right === null) return null;
      if ((op === "/" || op === "%") && right === 0) return null;
      left = op === "*" ? left * right : op === "/" ? left / right : left % right;
    }
    return left;
  }

  function parseFactor(): number | null {
    const base = parseUnary();
    if (base === null) return null;
    if (peek() === "^") {
      eat();
      const exp = parseFactor();
      if (exp === null) return null;
      return Math.pow(base, exp);
    }
    return base;
  }

  function parseUnary(): number | null {
    if (peek() === "-") { eat(); const v = parseUnary(); return v === null ? null : -v; }
    if (peek() === "+") { eat(); return parseUnary(); }
    return parsePrimary();
  }

  function parsePrimary(): number | null {
    const token = peek();
    if (token === undefined) return null;
    if (token === "(") {
      eat();
      const value = parseExpr();
      if (value === null || peek() !== ")") return null;
      eat();
      return value;
    }
    if (/^[\d.]/.test(token)) {
      eat();
      const n = Number(token);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  }

  const result = parseExpr();
  if (result === null || pos !== tokens.length) return null;
  return Number.isFinite(result) ? result : null;
}

/** Render a computed number without floating-point noise. */
function formatFastNumber(n: number): string {
  const rounded = Math.round(n * 1e10) / 1e10;
  return String(rounded);
}

/**
 * Normalize a natural-language arithmetic query ("25 multiplied by 16",
 * "what is 100 divided by 4?") to a symbolic expression, or null.
 *
 * The result must be a COMPLETE parseable expression. Prose that merely
 * contains a number and an operator word keeps its words and is rejected,
 * so it falls through untouched instead of being answered as arithmetic.
 */
function naturalFastExpression(text: string): string | null {
  let body = text.replace(CALC_PREFIX, "").trim();
  body = body
    .replace(/[?!]+\s*$/, "")
    .replace(/\s*=\s*$/, "")
    .replace(/(\d)\.\s*$/, "$1")
    .trim();
  if (!/[a-z]/i.test(body)) return null; // symbolic arithmetic is handled by the caller

  let sawWordOperator = false;
  for (const [pattern, symbol] of NATURAL_OPERATORS) {
    if (!pattern.test(body)) continue;
    sawWordOperator = true;
    body = body.replace(new RegExp(pattern.source, "gi"), ` ${symbol} `);
  }
  if (!sawWordOperator) return null;

  const expression = body.replace(/\s+/g, " ").trim();
  if (!ARITHMETIC_SHAPE.test(expression) || !HAS_OPERATOR.test(expression)) return null;
  return evaluateFastExpression(expression) === null ? null : expression;
}

/**
 * Answer a pure-arithmetic prompt deterministically, or return null when
 * the prompt is not entirely a calculation (caller then uses the model).
 *
 * The returned string is the literal answer (e.g. "96"), matching the CLI
 * utility-lane's calculator output format.
 */
export function detectFastArithmetic(input: string): string | null {
  if (process.env.LITT_DISABLE_FAST_ARITHMETIC) return null;
  const text = input.trim().replace(/\s+/g, " ");
  if (!text || text.length > 200) return null;

  const percent = text.match(PERCENT_OF);
  if (percent) {
    const value = evaluateFastExpression(`${percent[1]} / 100 * ${percent[2]}`);
    return value === null ? null : formatFastNumber(value);
  }

  const calcBody = text.replace(CALC_PREFIX, "").replace(/[?=]+\s*$/, "").trim();
  if (calcBody && ARITHMETIC_SHAPE.test(calcBody) && HAS_OPERATOR.test(calcBody)) {
    const value = evaluateFastExpression(calcBody);
    return value === null ? null : formatFastNumber(value);
  }

  const natural = naturalFastExpression(text);
  if (natural) {
    const value = evaluateFastExpression(natural);
    return value === null ? null : formatFastNumber(value);
  }

  return null;
}
