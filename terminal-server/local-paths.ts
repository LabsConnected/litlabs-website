/**
 * Local Project Bridge — terminal-server path validation.
 *
 * The Next.js layer validates local project paths before storing
 * them, but the terminal server NEVER trusts that value: every
 * /internal/workspace/prepare call with sourceType "local" is
 * re-canonicalized here and must resolve inside this server's own
 * authorized-roots allowlist (LITT_LOCAL_WORKSPACE_ROOTS,
 * path.delimiter separated). realpath resolves symlinks/junctions,
 * so a link inside an authorized root that points outside is denied.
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

export function authorizedLocalRoots(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const raw = env.LITT_LOCAL_WORKSPACE_ROOTS;
  if (!raw) return [];
  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function isAbsolutePlatformPath(candidate: string): boolean {
  if (path.isAbsolute(candidate)) return true;
  return /^[a-zA-Z]:[\\/]/.test(candidate) || candidate.startsWith("\\\\");
}

/**
 * Validate and canonicalize a local workspace path on THIS device.
 * Returns the realpath'd directory or throws LocalPathError.
 */
export function resolveAuthorizedLocalWorkspacePath(
  input: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate = typeof input === "string" ? input.trim() : "";
  if (!candidate) {
    throw new LocalPathError("NOT_ABSOLUTE", "localPath is required");
  }
  if (!isAbsolutePlatformPath(candidate)) {
    throw new LocalPathError(
      "NOT_ABSOLUTE",
      "localPath must be an absolute filesystem path",
    );
  }

  let resolved: string;
  try {
    resolved = realpathSync(candidate);
  } catch {
    throw new LocalPathError("NOT_FOUND", "localPath does not exist");
  }

  let stat;
  try {
    stat = statSync(resolved);
  } catch {
    throw new LocalPathError("NOT_FOUND", "localPath does not exist");
  }
  if (!stat.isDirectory()) {
    throw new LocalPathError("NOT_DIRECTORY", "localPath is not a directory");
  }

  const roots = authorizedLocalRoots(env);
  if (roots.length === 0) {
    throw new LocalPathError(
      "NO_AUTHORIZED_ROOTS",
      "No authorized local workspace roots are configured on this device",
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
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });

  if (!inside) {
    throw new LocalPathError(
      "OUTSIDE_AUTHORIZED_ROOTS",
      "localPath is outside the authorized local workspace roots",
    );
  }

  return resolved;
}

/**
 * Post-bind integrity check for local workspaces. The descriptor's
 * `root` was canonicalized at prepare time; if the folder (or any
 * ancestor) is later replaced by a junction/symlink — or the
 * authorized-roots configuration changes — realpath(root) no longer
 * matches the stored canonical path or fails root validation, and
 * every file/exec operation must fail closed rather than follow the
 * swap outside the authorized roots.
 *
 * Returns true only when the stored root still resolves to itself AND
 * still validates inside the authorized roots. Non-local callers never
 * invoke this (guarded by descriptor.localManaged).
 */
export function localWorkspaceRootIntact(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    const now = realpathSync(root);
    const same =
      process.platform === "win32"
        ? now.toLowerCase() === root.toLowerCase()
        : now === root;
    if (!same) return false;
    resolveAuthorizedLocalWorkspacePath(now, env);
    return true;
  } catch {
    return false;
  }
}
