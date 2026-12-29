/**
 * Project names can arrive with literal HTML entities baked in
 * (staging, 2026-12-28: the picker showed "LiTT Studio &mdash;
 * New Project"). Names are data, never markup, so decode the
 * common entities for display instead of rendering them raw.
 * Unknown entities are left untouched.
 */
const NAMED_ENTITIES: Record<string, string> = {
  mdash: "—",
  ndash: "–",
  hellip: "…",
  amp: "&",
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  nbsp: " ",
  middot: "·",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
};

export function displayProjectName(name: string | null | undefined): string {
  if (!name) return "";
  return name.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith("#")) {
      const code = body[1] === "x" || body[1] === "X"
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}
