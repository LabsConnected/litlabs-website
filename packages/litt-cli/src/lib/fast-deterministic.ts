/**
 * Dependency-free pre-classifier for prompts the CLI can answer without a
 * model or a project: arithmetic, clock/date, and capability questions.
 *
 * This exists ONLY for the CLI entrypoint, which must decide whether to run
 * the provider probe and auto-start services BEFORE it loads the ask handler.
 * It intentionally imports nothing: pulling utility-lane (and therefore
 * agent-core) into the entry chunk added ~280ms to every command.
 *
 * It is a conservative gate, not the source of truth. ask.ts still runs the
 * authoritative classifier; a false positive here only skips the eager
 * service start, never authentication or the real lane decision.
 */

const CAPABILITY: RegExp[] = [
  /^what\s+can\s+(?:you|litt|u)\s+do[\s?.!]*$/,
  /^what\s+do\s+you\s+do[\s?.!]*$/,
  /^what\s+are\s+your\s+(?:capabilities|features|abilities|tools)[\s?.!]*$/,
  /^what\s+(?:tools|capabilities|features)\s+(?:do\s+you\s+have|are\s+available|can\s+you\s+use)[\s?.!]*$/,
  /^(?:list|show|tell\s+me)\s+(?:me\s+)?your\s+(?:capabilities|features|abilities)[\s?.!]*$/,
  /^(?:capabilities|features|abilities)\??$/,
];

const CLOCK =
  /^(?:what(?:'s| is)\s+)?(?:the\s+)?(?:current\s+)?(?:time|date|day)\b|^what\s+time\s+is\s+it\b|^what\s+day\s+is\s+(?:it|today)\b|^today'?s\s+(?:date|day)\b/i;

/** Arithmetic signal, excluding requests to BUILD code that calculates. */
const CALC_SIGNAL =
  /\d\s*(?:[+\-*/×÷]|times|plus|minus|divided\s+by|multiplied\s+by|x)\s*\(?\s*-?\d|\d+\s*%\s*of\s*\d+|^(?:calculate|compute|what\s+is|what's)\s+[\d(]/i;
const CODE_INTENT =
  /\b(?:write|create|implement|build|fix|refactor|code|script|function|program|app|component|class|file|test)\b/i;

export function isFastDeterministicQuestion(input: string): boolean {
  const q = input.trim().toLowerCase();
  if (!q) return false;
  if (CAPABILITY.some((p) => p.test(q))) return true;
  if (CLOCK.test(q)) return true;
  return CALC_SIGNAL.test(q) && !CODE_INTENT.test(q);
}

/** Format a clock/date answer exactly like the utility lane (local zone). */
function clockAnswer(q: string): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const wantsDate = /\b(?:date|day)\b/.test(q) && !/\btime\b/.test(q);
  const formatted = new Intl.DateTimeFormat("en-US", wantsDate
    ? { timeZone: zone, weekday: "long", year: "numeric", month: "long", day: "numeric", timeZoneName: "short" }
    : { timeZone: zone, weekday: "long", hour: "numeric", minute: "2-digit", timeZoneName: "short" },
  ).format(new Date());
  return `${formatted} — ${zone}`;
}

/**
 * Bounded recursive-descent evaluator for + - * / % and parentheses.
 * Returns null on anything malformed — callers then fall through to the
 * authoritative lane instead of guessing.
 */
function evaluate(expr: string): number | null {
  let i = 0;
  const s = expr.replace(/\s+/g, "");
  if (!s || s.length > 200 || !/^[\d.+\-*/()%]+$/.test(s)) return null;
  const peek = () => s[i];
  const number = (): number | null => {
    const start = i;
    while (i < s.length && /[\d.]/.test(s[i]!)) i++;
    if (i === start) return null;
    const n = Number(s.slice(start, i));
    return Number.isFinite(n) ? n : null;
  };
  const factor = (): number | null => {
    if (peek() === "+") { i++; return factor(); }
    if (peek() === "-") { i++; const v = factor(); return v === null ? null : -v; }
    if (peek() === "(") {
      i++;
      const v = expression();
      if (v === null || peek() !== ")") return null;
      i++;
      return v;
    }
    return number();
  };
  const term = (): number | null => {
    let left = factor();
    while (left !== null && (peek() === "*" || peek() === "/" || peek() === "%")) {
      const op = s[i++]!;
      const right = factor();
      if (right === null) return null;
      if (op === "*" ) left *= right;
      else if (op === "/") { if (right === 0) return null; left /= right; }
      else { if (right === 0) return null; left %= right; }
    }
    return left;
  };
  const expression = (): number | null => {
    let left = term();
    while (left !== null && (peek() === "+" || peek() === "-")) {
      const op = s[i++]!;
      const right = term();
      if (right === null) return null;
      left = op === "+" ? left + right : left - right;
    }
    return left;
  };
  const value = expression();
  return i === s.length ? value : null;
}

/**
 * Answer arithmetic/clock directly with zero imports. Returns null when the
 * prompt is not safely reducible (capability, code generation, malformed
 * expression) so the caller falls through to the authoritative path.
 */
export function tryFastAnswer(input: string): string | null {
  const q = input.trim();
  const lower = q.toLowerCase();
  if (!q || CODE_INTENT.test(lower)) return null;
  if (CLOCK.test(lower)) return clockAnswer(lower);
  if (!CALC_SIGNAL.test(lower)) return null;
  let e = lower
    .replace(/[?\s]+$/, "")
    .replace(/^(?:what\s+is|what's|calculate|compute|how\s+much\s+is)\s+/, "")
    .replace(/(\d+(?:\.\d+)?)\s*%\s*of\s*(\d+(?:\.\d+)?)/g, "($1/100*$2)")
    .replace(/\bmultiplied\s+by\b/g, "*")
    .replace(/\bdivided\s+by\b/g, "/")
    .replace(/\btimes\b/g, "*")
    .replace(/\bplus\b/g, "+")
    .replace(/\bminus\b/g, "-")
    .replace(/\bover\b/g, "/")
    .replace(/\bx\b/g, "*")
    .replace(/,/g, "");
  const value = evaluate(e);
  if (value === null) return null;
  const rounded = Math.round(value * 1e10) / 1e10;
  return String(rounded);
}
