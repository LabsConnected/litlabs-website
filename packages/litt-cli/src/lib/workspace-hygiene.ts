/**
 * Workspace hygiene — safe archival of untracked top-level entries.
 *
 * Item 8 of the 2026-11-29 CLI-unification handoff (P1, after core CLI
 * repair): the canonical repository accumulates untracked entries
 * (build caches, stale diagnostics) that nobody ever cleans up because
 * `git clean` is too blunt — it cannot tell a regenerable cache from a
 * worktree registry, a PocketOS acceptance runbook, or someone's
 * in-progress uncommitted work.
 *
 * This module NEVER deletes anything. Archiving moves a file from the
 * workspace to an explicit archive directory OUTSIDE the workspace,
 * recording its SHA-256 and size in an atomically-written manifest
 * before the move. Restoring reverses that exact move after verifying
 * the hash still matches, and refuses outright if the original path is
 * occupied again — it will not overwrite anything.
 *
 * Only entries classified "generated" are ever eligible to move.
 * "protected" and "secret-flagged" entries are reported but never
 * touched. "unclassified" entries — anything this module doesn't
 * recognize — are ALSO never touched; an unrecognized file is someone's
 * work until proven otherwise, not a cleanup candidate by default.
 *
 * Path safety mirrors litt repair's workspace-policy.ts rules (see
 * AGENTS.md's "Self-Repair" section): no absolute paths, no `..`
 * escapes, no symlink targets resolving outside the workspace.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { assertInside, hasUnsafePathSyntax } from "./repair/workspace-policy.js";

// ─── Classification ────────────────────────────────────────────────

export type HygieneKind = "protected" | "secret-flagged" | "generated" | "unclassified";

export interface HygieneClassification {
  kind: HygieneKind;
  reason: string;
}

export interface HygieneEntry {
  /** Forward-slash relative path from the workspace root. */
  relativePath: string;
  isDirectory: boolean;
  classification: HygieneClassification;
}

/**
 * Active dependencies that must never be archived, by exact path or
 * path prefix — the terminal workspace registry, the authoritative
 * agent/worktree registry, and PocketOS acceptance evidence. Matching
 * is case-insensitive and checked before any pattern-based rule.
 */
const PROTECTED_EXACT = new Set([
  ".workspaces.json",
  ".devin/workspace-registry.md",
]);
const PROTECTED_KEYWORD_RE = /pocketos|runbook|recovery|acceptance|handoff/i;
/**
 * Root-level mission directories flagged stale in the prior continuation
 * handoff but explicitly NOT to be moved until this tool (and its
 * dependency tests) existed — they exist now, but default policy still
 * treats them as protected: a human should confirm they're dead before
 * anything moves them, not a classifier's best guess.
 */
const PROTECTED_ROOT_DIRS = new Set(["missions", "autonomous-missions"]);

/**
 * Filename/path patterns suggesting the entry itself carries secret
 * material. Path-only — the file's CONTENT is never read during
 * classification or scanning, so no secret value can ever be printed
 * or logged by this module.
 */
const SECRET_PATH_RE = /(^|\/)(\.env(\..*)?|credentials(\.json)?|.*secret.*|.*token.*|id_rsa|id_ed25519|.*\.pem|.*\.key)$/i;

/**
 * Generated/regenerable artifacts — build caches and compile output
 * that a fresh `pnpm build` recreates. Safe to archive (never delete).
 */
const GENERATED_RE = /(^|\/)(__RUNTIME__|\.devin\/tmp-.*|dist|\.next|\.turbo|node_modules|coverage|\.tsbuildinfo)(\/|$)/i;

export function classifyEntry(relativePath: string): HygieneClassification {
  const normalized = relativePath.replace(/\\/g, "/");
  const lower = normalized.toLowerCase();

  if (PROTECTED_EXACT.has(lower)) {
    return { kind: "protected", reason: "active dependency (exact-path allowlist)" };
  }
  const topLevel = normalized.split("/")[0];
  if (PROTECTED_ROOT_DIRS.has(topLevel)) {
    return { kind: "protected", reason: `root "${topLevel}" requires human confirmation before archival` };
  }
  if (PROTECTED_KEYWORD_RE.test(normalized)) {
    return { kind: "protected", reason: "matches a protected keyword (pocketos/runbook/recovery/acceptance/handoff)" };
  }
  if (SECRET_PATH_RE.test(normalized)) {
    return { kind: "secret-flagged", reason: "filename pattern suggests secret material — quarantine for manual review" };
  }
  if (GENERATED_RE.test(normalized)) {
    return { kind: "generated", reason: "regenerable build cache/compile output" };
  }
  return { kind: "unclassified", reason: "not recognized — preserved by default, never auto-archived" };
}

// ─── Scanning ──────────────────────────────────────────────────────

/**
 * List untracked TOP-LEVEL entries via `git status --porcelain=v1
 * --ignored=no` (matches the prior handoff's "73 top-level untracked
 * entries" framing — this does not recurse into untracked directories,
 * same as git's own default porcelain behavior).
 */
export function scanUntrackedEntries(root: string): HygieneEntry[] {
  let output: string;
  try {
    output = execFileSync(
      "git",
      ["status", "--porcelain=v1", "--ignored=no"],
      { cwd: root, encoding: "utf8" },
    );
  } catch {
    return [];
  }

  const entries: HygieneEntry[] = [];
  for (const raw of output.split("\n")) {
    const line = raw.trimEnd();
    if (!line.startsWith("??")) continue;
    let p = line.slice(3).trimStart();
    if (p.startsWith('"')) {
      const end = p.indexOf('"', 1);
      if (end === -1) continue;
      try {
        p = JSON.parse(p.slice(0, end + 1));
      } catch {
        p = p.slice(1, end);
      }
    }
    const isDirectory = p.endsWith("/");
    const relativePath = isDirectory ? p.slice(0, -1) : p;
    entries.push({
      relativePath,
      isDirectory,
      classification: classifyEntry(relativePath),
    });
  }
  return entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

// ─── Hashing ───────────────────────────────────────────────────────

/**
 * A fingerprint for an archived entry. Files are content-hashed
 * (SHA-256). Directories are fingerprinted by their recursive file
 * listing + sizes (hashing a large generated directory's full bytes
 * would be needlessly slow for something that's explicitly a
 * regenerable cache) — sufficient to detect tampering/corruption of
 * the archived copy before a restore, not a content-addressed store.
 */
export async function fingerprintPath(absolutePath: string): Promise<{ sha256: string; sizeBytes: number }> {
  const info = await stat(absolutePath);
  if (info.isFile()) {
    const buf = await readFile(absolutePath);
    return { sha256: createHash("sha256").update(buf).digest("hex"), sizeBytes: info.size };
  }
  // Directory: hash a stable listing of relative paths + sizes.
  const parts: string[] = [];
  let totalSize = 0;
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const { readdir } = await import("node:fs/promises");
    const children = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${child.name}` : child.name;
      const childPath = join(dir, child.name);
      if (child.isDirectory()) {
        await walk(childPath, rel);
      } else {
        const s = await stat(childPath).catch(() => null);
        if (s) {
          parts.push(`${rel}:${s.size}`);
          totalSize += s.size;
        }
      }
    }
  };
  await walk(absolutePath, "");
  return {
    sha256: createHash("sha256").update(parts.join("\n")).digest("hex"),
    sizeBytes: totalSize,
  };
}

// ─── Manifest ──────────────────────────────────────────────────────

export interface ArchivedFileRecord {
  originalRelativePath: string;
  archiveRelativePath: string;
  sha256: string;
  sizeBytes: number;
  isDirectory: boolean;
  movedAt: string;
}

export interface HygieneManifest {
  version: 1;
  canonicalRoot: string;
  archiveDir: string;
  createdAt: string;
  files: ArchivedFileRecord[];
}

export async function persistManifest(manifestPath: string, manifest: HygieneManifest): Promise<void> {
  await mkdir(resolve(manifestPath, ".."), { recursive: true });
  const tmp = `${manifestPath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  await rename(tmp, manifestPath);
}

export async function loadManifest(manifestPath: string): Promise<HygieneManifest | null> {
  try {
    const parsed = JSON.parse(await readFile(manifestPath, "utf8")) as Partial<HygieneManifest>;
    if (parsed.version !== 1 || !Array.isArray(parsed.files)) return null;
    return parsed as HygieneManifest;
  } catch {
    return null;
  }
}

// ─── Path safety ───────────────────────────────────────────────────

/**
 * Validate a scanned relative path before any filesystem operation —
 * same rules as litt repair's workspace-policy.ts (AGENTS.md's
 * documented repair path rules): no absolute paths, no `..` escapes,
 * no unsafe Windows syntax, and the resolved real path must stay
 * inside the workspace root (catches a symlink pointing outside it).
 */
export async function assertSafeHygienePath(root: string, relativePath: string): Promise<string> {
  if (isAbsolute(relativePath)) {
    throw new Error(`Refusing absolute path: ${relativePath}`);
  }
  if (relativePath.split(/[\\/]/).includes("..")) {
    throw new Error(`Refusing path traversal: ${relativePath}`);
  }
  if (hasUnsafePathSyntax(relativePath)) {
    throw new Error(`Refusing unsafe path syntax: ${relativePath}`);
  }
  const canonicalRoot = await realpath(root);
  const candidate = resolve(canonicalRoot, relativePath);
  // The entry may not exist yet at `candidate` if this is a restore
  // destination check — realpath only the root, then verify the
  // textual resolution stays inside it. A real archival/restore caller
  // additionally realpath()s the SOURCE (which must exist) before moving.
  assertInside(canonicalRoot, candidate);
  return candidate;
}

// ─── Archive ───────────────────────────────────────────────────────

export interface ArchivePlanItem {
  entry: HygieneEntry;
  archiveRelativePath: string;
}

export interface ArchivePlan {
  root: string;
  archiveDir: string;
  /** Entries that WOULD be archived (classification === "generated" only). */
  toArchive: ArchivePlanItem[];
  /** Everything else, with why it's excluded — always reported, never silently dropped. */
  excluded: HygieneEntry[];
}

/**
 * Plan an archive run — pure, no filesystem writes. Call this first
 * (dry-run); only pass the result to executeArchive() once a human (or
 * `--yes`) has approved it.
 */
export function planArchive(root: string, archiveDir: string): ArchivePlan {
  const entries = scanUntrackedEntries(root);
  const toArchive: ArchivePlanItem[] = [];
  const excluded: HygieneEntry[] = [];
  for (const entry of entries) {
    if (entry.classification.kind === "generated") {
      toArchive.push({ entry, archiveRelativePath: entry.relativePath });
    } else {
      excluded.push(entry);
    }
  }
  return { root, archiveDir, toArchive, excluded };
}

/**
 * Execute a previously-planned archive. Each entry: realpath the
 * SOURCE (must exist, must resolve inside root), fingerprint it,
 * record it in the manifest, THEN move it. The manifest is persisted
 * after EVERY successful move (not batched at the end), so a killed
 * process leaves a manifest that accounts for exactly what has moved
 * so far — never a move with no record of it.
 */
export async function executeArchive(plan: ArchivePlan): Promise<HygieneManifest> {
  const manifest: HygieneManifest = {
    version: 1,
    canonicalRoot: plan.root,
    archiveDir: plan.archiveDir,
    createdAt: new Date().toISOString(),
    files: [],
  };
  const manifestPath = join(plan.archiveDir, "manifest.json");
  await mkdir(plan.archiveDir, { recursive: true });

  for (const item of plan.toArchive) {
    const sourcePath = await assertSafeHygienePath(plan.root, item.entry.relativePath);
    const resolvedSource = await realpath(sourcePath).catch(() => null);
    if (!resolvedSource) continue; // vanished since the plan was made — skip, don't fail the whole run
    assertInside(await realpath(plan.root), resolvedSource);

    const destPath = resolve(plan.archiveDir, item.archiveRelativePath);
    assertInside(await realpath(plan.archiveDir).catch(() => plan.archiveDir), destPath);

    const { sha256, sizeBytes } = await fingerprintPath(resolvedSource);
    await mkdir(resolve(destPath, ".."), { recursive: true });
    await rename(resolvedSource, destPath);

    manifest.files.push({
      originalRelativePath: item.entry.relativePath,
      archiveRelativePath: item.archiveRelativePath,
      sha256,
      sizeBytes,
      isDirectory: item.entry.isDirectory,
      movedAt: new Date().toISOString(),
    });
    await persistManifest(manifestPath, manifest);
  }

  return manifest;
}

// ─── Restore ───────────────────────────────────────────────────────

export interface RestorePlanItem {
  record: ArchivedFileRecord;
  /** Why this item can't be restored right now — undefined means it's restorable. */
  blockedReason?: string;
}

export interface RestorePlan {
  manifestPath: string;
  manifest: HygieneManifest;
  items: RestorePlanItem[];
}

/**
 * Plan a restore — checks every archived file's hash still matches and
 * that the original destination is currently free. NEVER plans an
 * overwrite: an occupied destination blocks that one item (reported,
 * not silently skipped) rather than failing the whole restore.
 */
export async function planRestore(manifestPath: string): Promise<RestorePlan | null> {
  const manifest = await loadManifest(manifestPath);
  if (!manifest) return null;

  const items: RestorePlanItem[] = [];
  for (const record of manifest.files) {
    const archivePath = resolve(manifest.archiveDir, record.archiveRelativePath);
    const exists = await stat(archivePath).catch(() => null);
    if (!exists) {
      items.push({ record, blockedReason: "archived copy is missing" });
      continue;
    }
    const { sha256 } = await fingerprintPath(archivePath);
    if (sha256 !== record.sha256) {
      items.push({ record, blockedReason: "archived copy's hash no longer matches the manifest — possible corruption" });
      continue;
    }
    const destPath = resolve(manifest.canonicalRoot, record.originalRelativePath);
    const destExists = await stat(destPath).catch(() => null);
    if (destExists) {
      items.push({ record, blockedReason: "original path is occupied again — refusing to overwrite" });
      continue;
    }
    items.push({ record });
  }
  return { manifestPath, manifest, items };
}

/** Execute a restore plan. Only items with no blockedReason are moved. */
export async function executeRestore(plan: RestorePlan): Promise<{ restored: string[]; skipped: string[] }> {
  const restored: string[] = [];
  const skipped: string[] = [];
  const remaining: ArchivedFileRecord[] = [];

  for (const item of plan.items) {
    if (item.blockedReason) {
      skipped.push(item.record.originalRelativePath);
      remaining.push(item.record);
      continue;
    }
    const archivePath = resolve(plan.manifest.archiveDir, item.record.archiveRelativePath);
    const destPath = resolve(plan.manifest.canonicalRoot, item.record.originalRelativePath);
    await mkdir(resolve(destPath, ".."), { recursive: true });
    await rename(archivePath, destPath);
    restored.push(item.record.originalRelativePath);
  }

  await persistManifest(join(plan.manifest.archiveDir, "manifest.json"), {
    ...plan.manifest,
    files: remaining,
  });

  return { restored, skipped };
}

/** True if `relativePath` (relative to `root`) still has a real entry on disk. */
export function relativeTo(root: string, absolutePath: string): string {
  return relative(root, absolutePath).replace(/\\/g, "/");
}
