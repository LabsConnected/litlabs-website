/**
 * Secret-pattern files — the single definition every file surface uses
 * to keep credential material out of the Studio Files window.
 *
 * Why this exists (live defect, Larry 2026-12-19): the home project's
 * Files window listed a `.env` file — which usually holds secret keys —
 * complete with Delete and Rename buttons. A secrets file has no
 * business being listed, read, written, renamed, or deleted through the
 * general file surface; environment values are managed through the
 * dedicated project Secrets surface instead. The Files listing hides
 * these names, and the files API refuses every action on them, so a
 * direct request cannot reach them either.
 *
 * Template variants that are meant to be committed (`.env.example`,
 * `.env.sample`, `.env.template`) are NOT secret: they carry key names
 * without values, and projects legitimately browse and edit them.
 */

const SECRET_BASENAMES = new Set([
  "credentials",
  "credentials.json",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
]);

const PUBLIC_TEMPLATE_SUFFIXES = [".example", ".sample", ".template"];

/** True when a single file NAME (basename, no directories) is secret-pattern. */
export function isSecretFileName(name: string): boolean {
  const base = name.trim().toLowerCase();
  if (!base) return false;
  if (base === ".env") return true;
  if (base.startsWith(".env.")) {
    // .env.local / .env.production / .env.development.local … — secret.
    // Committable templates (.env.example and friends) are not.
    return !PUBLIC_TEMPLATE_SUFFIXES.some((suffix) => base.endsWith(suffix));
  }
  if (SECRET_BASENAMES.has(base)) return true;
  // Private key material by extension. Public halves (*.pub) and
  // certificates (*.crt / *.cer) are not secret and stay visible.
  if (base.endsWith(".pem") || base.endsWith(".key")) return true;
  return false;
}

/**
 * True when a workspace-relative PATH points at a secret-pattern file:
 * the basename matches, or any segment is an `.ssh` directory (keys and
 * config inside it are credential material as a whole).
 */
export function isSecretFilePath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  const segments = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  if (segments.length === 0) return false;
  if (segments.some((segment) => segment.toLowerCase() === ".ssh")) return true;
  return isSecretFileName(segments[segments.length - 1]);
}

/**
 * Remove secret-pattern entries from a Files listing payload
 * ({ entries: [{ name, type, ... }] }). Folder entries are kept — only
 * files are filtered, and only by their own name. Returns the payload
 * unchanged (same reference) when nothing was filtered, so callers can
 * pass any listing source through without reshaping it.
 */
export function filterSecretEntries<T>(listing: T): T {
  if (!listing || typeof listing !== "object" || Array.isArray(listing)) return listing;
  const record = listing as { entries?: unknown };
  if (!Array.isArray(record.entries)) return listing;
  const kept = record.entries.filter((entry) => {
    if (!entry || typeof entry !== "object") return true;
    const candidate = entry as { name?: unknown; type?: unknown };
    if (candidate.type !== "file" || typeof candidate.name !== "string") return true;
    return !isSecretFileName(candidate.name);
  });
  if (kept.length === record.entries.length) return listing;
  return { ...record, entries: kept } as T;
}
