/**
 * NEXUS stopped-process memory.
 *
 * `litt nexus stop <pid>` removes the pid from the live process table, so a
 * later `litt nexus restart <pid>` has nothing to look up. The restart
 * instruction (command line + working directory) is therefore recorded here
 * when a process is stopped, and consumed by `restart`.
 *
 * Bounded and best-effort, like the metrics cache: a corrupt or unwritable
 * file degrades to "no record", never to an error. Entries are capped so the
 * file cannot grow without limit, and each pid appears once (newest wins).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface StoppedRecord {
  pid: number;
  name: string;
  /** Command that brings it back. */
  command: string;
  /** Working directory the command was expected to run in. */
  cwd: string;
  stoppedAt: number;
}

const MAX_RECORDS = 50;

export function stoppedPath(): string {
  return join(homedir(), ".litt", "nexus-stopped.json");
}

function readAll(): StoppedRecord[] {
  try {
    const p = stoppedPath();
    if (!existsSync(p)) return [];
    const raw = JSON.parse(readFileSync(p, "utf-8")) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (r): r is StoppedRecord =>
        !!r &&
        typeof r === "object" &&
        typeof (r as StoppedRecord).pid === "number" &&
        typeof (r as StoppedRecord).command === "string",
    );
  } catch {
    return [];
  }
}

function writeAll(records: StoppedRecord[]): void {
  try {
    mkdirSync(join(homedir(), ".litt"), { recursive: true });
    writeFileSync(stoppedPath(), JSON.stringify(records.slice(0, MAX_RECORDS)) + "\n", "utf-8");
  } catch {
    /* best-effort: losing the restart hint must not fail the stop */
  }
}

/** Newest first; one record per pid. */
export function rememberStopped(record: StoppedRecord): void {
  const rest = readAll().filter((r) => r.pid !== record.pid);
  writeAll([record, ...rest]);
}

export function findStopped(pid: number): StoppedRecord | null {
  return readAll().find((r) => r.pid === pid) ?? null;
}

export function forgetStopped(pid: number): void {
  writeAll(readAll().filter((r) => r.pid !== pid));
}
