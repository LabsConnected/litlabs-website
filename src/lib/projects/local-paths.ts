/**
 * Local Project Bridge — server-side path validation.
 *
 * A "local" project points at a user-owned folder on a paired device.
 * The browser may propose a path, but the server never trusts it:
 * every candidate is canonicalized (realpath), must be an existing
 * directory, and must live inside one of the operator-authorized
 * roots (LITT_LOCAL_PROJECT_ROOTS, path.delimiter separated).
 * realpath resolves symlinks/junctions, so a link inside an
 * authorized root that points outside it is rejected.
 */

import { realpathSync, statSync } from "node:fs";
import path from "node:path";

export class LocalPathError extends Error {
  code:
    | "NOT_ABSOLUTE"
    | "NOT_FOUND"
    | "NOT_DIRECTORY"
    | "OUTSIDE_AUTHORIZED_ROOTS"
    | "NO_AUTHORIZED_ROOTS";
  constructor(code: LocalPathError["code"], message: string) {
    super(message);
    this.code = code;
    this.name = "LocalPathError";
  }
}

/** Authorized roots from env. Empty/unset => local projects disabled. */
export function authorizedLocalRoots(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const raw = env.LITT_LOCAL_PROJECT_ROOTS;
  if (!raw) return [];
  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function isAbsolutePlatformPath(candidate: string): boolean {
  if (path.isAbsolute(candidate)) return true;
  // Windows accepts "C:\..." and "C:/..."; path.isAbsolute on POSIX
  // hosts (tests, Linux deploys) does not, so check the drive form
  // explicitly. UNC paths (\\server\share) are covered by isAbsolute
  // on win32 and by the leading-backslash check here.
  return /^[a-zA-Z]:[\\/]/.test(candidate) || candidate.startsWith("\\\\");
}

/**
 * Validate and canonicalize a user-supplied local project path.
 * Returns the realpath'd directory or throws LocalPathError.
 */
export function resolveAuthorizedLocalPath(
  input: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate = typeof input === "string" ? input.trim() : "";
  if (!candidate) {
    throw new LocalPathError("NOT_ABSOLUTE", "Path is required");
  }
  if (!isAbsolutePlatformPath(candidate)) {
    throw new LocalPathError(
      "NOT_ABSOLUTE",
      "Path must be an absolute filesystem path",
    );
  }

  let resolved: string;
  try {
    resolved = realpathSync(candidate);
  } catch {
    throw new LocalPathError("NOT_FOUND", "Path does not exist");
  }

  let stat;
  try {
    stat = statSync(resolved);
  } catch {
    throw new LocalPathError("NOT_FOUND", "Path does not exist");
  }
  if (!stat.isDirectory()) {
    throw new LocalPathError("NOT_DIRECTORY", "Path is not a directory");
  }

  const roots = authorizedLocalRoots(env);
  if (roots.length === 0) {
    throw new LocalPathError(
      "NO_AUTHORIZED_ROOTS",
      "No authorized local project roots are configured",
    );
  }

  const inside = roots.some((root) => {
    let rootReal: string;
    try {
      rootReal = realpathSync(root);
    } catch {
      return false;
    }
    const rel = path.relative(rootReal, resolved);
    // path.relative returns "" for equality, a ".."-prefixed path when
    // outside, and is case-insensitive on win32 via the resolved forms.
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });

  if (!inside) {
    throw new LocalPathError(
      "OUTSIDE_AUTHORIZED_ROOTS",
      "Path is outside the authorized local project roots",
    );
  }

  return resolved;
}
