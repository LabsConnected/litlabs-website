/**
 * Deterministic "create a file, then run it" support.
 *
 * When a request writes a file and then refers to it with a pronoun
 * ("then run it", "execute the script"), the run step resolves to the
 * exact path this request just wrote — never to a literal command named
 * "it" and never to a model-guessed target. The file is verified on disk
 * before anything executes, the runtime is chosen from the file
 * extension, and the command still goes through the ExecutionGateway so
 * policy/approval guards are identical to a model-issued project.run.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { resolveSandboxedPath } from "@litt/agent-core";
import type { AgentToolCallRecord } from "@litt/agent-core";

/**
 * Bare pronoun execution clauses: "run it", "then execute this",
 * "run the file", "execute the script". Deliberately strict — anything
 * with extra arguments or qualifiers stays on the model path.
 */
const PRONOUN_RUN_RE =
  /^\s*(?:then\s+|and\s+)?(?:please\s+)?(?:can you\s+)?(?:run|execute|exec)\s+(?:it|this|that|the\s+(?:file|script|program|code|module))(?:\s+(?:again|once\s+more|one\s+more\s+time))?\s*(?:with|using)\s+[a-z0-9_.-]+\s*[?.!]*\s*$|^\s*(?:then\s+|and\s+)?(?:please\s+)?(?:can you\s+)?(?:run|execute|exec)\s+(?:it|this|that|the\s+(?:file|script|program|code|module))(?:\s+(?:again|once\s+more|one\s+more\s+time))?\s*[?.!]*\s*$/i;

export function isPronounRunClause(clause: string): boolean {
  return PRONOUN_RUN_RE.test(clause);
}

/**
 * The interpreter a pronoun run clause explicitly names — "then run it
 * with node" → "node". Null when no qualifier is present (the runtime is
 * then chosen from the file extension). The name is passed through
 * unchanged; whether it actually exists on PATH is checked before spawn.
 */
export function requestedRuntimeForClause(clause: string): string | null {
  const m = clause.match(/\b(?:with|using)\s+([a-z0-9_.-]+)\s*[?.!]*\s*$/i);
  return m?.[1] ? m[1].toLowerCase() : null;
}

/**
 * Candidate interpreter argv prefixes for a file extension, most
 * preferred first. Returns null when no deterministic runtime is known —
 * the caller then leaves the step to the model path rather than guessing.
 *
 * Windows prefers `python`/`py` over `python3`: python3.exe is frequently
 * the Microsoft Store alias stub, which opens the Store instead of
 * running when no real Python is installed.
 */
export function runtimeCandidatesForPath(filePath: string): string[][] | null {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".js":
    case ".mjs":
    case ".cjs":
      return [["node"]];
    case ".py":
      return process.platform === "win32"
        ? [["python"], ["py"], ["python3"]]
        : [["python3"], ["python"]];
    case ".sh":
      return process.platform === "win32" ? null : [["sh"]];
    case ".bash":
      return process.platform === "win32" ? null : [["bash"]];
    default:
      return null;
  }
}

/** True when `command` resolves to a real file somewhere on PATH. */
export function executableOnPath(command: string): boolean {
  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  if (process.platform === "win32") {
    const pathext = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
      .split(";")
      .filter(Boolean);
    return dirs.some((dir) => {
      for (const ext of pathext) {
        try {
          if (fs.statSync(path.join(dir, command + ext)).isFile()) return true;
        } catch { /* not here */ }
      }
      // Bare name (extensionless shim) as a last resort.
      try {
        return fs.statSync(path.join(dir, command)).isFile();
      } catch {
        return false;
      }
    });
  }
  return dirs.some((dir) => {
    try {
      return fs.statSync(path.join(dir, command)).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * First candidate argv whose executable exists on PATH, or null when
 * none do. Existence on PATH is checked before spawning so a missing
 * interpreter reports "no runtime" instead of a misleading exit -1.
 */
export function firstAvailableRuntime(candidates: string[][]): string[] | null {
  for (const argv of candidates) {
    if (argv.length > 0 && executableOnPath(argv[0])) return argv;
  }
  return null;
}

/**
 * Verify a project-relative path is a real file inside the sandbox.
 * Used before executing a just-written file so "run it" can never run
 * a path that was never actually created.
 */
export function resolveRunnableFile(
  rootDir: string,
  relPath: string,
): { ok: true; resolvedPath: string } | { ok: false; reason: string } {
  const resolved = resolveSandboxedPath(rootDir, relPath);
  if (!resolved.ok) return { ok: false, reason: resolved.reason };
  try {
    if (!fs.statSync(resolved.resolvedPath).isFile()) {
      return { ok: false, reason: `${relPath} is not a file` };
    }
  } catch {
    return { ok: false, reason: `File not found: ${relPath}` };
  }
  return { ok: true, resolvedPath: resolved.resolvedPath };
}

/**
 * The most recent file this request successfully wrote or edited, taken
 * from the real tool-call ledger — anaphora resolves only to observed
 * evidence, never to a guess.
 */
export function lastWrittenPath(toolCalls: AgentToolCallRecord[]): string | null {
  for (let i = toolCalls.length - 1; i >= 0; i--) {
    const tc = toolCalls[i];
    if (tc.toolId !== "project.write_file" || !tc.result?.success) continue;
    const p = tc.inputs?.path;
    if (typeof p === "string" && p.trim()) return p.trim();
  }
  return null;
}
