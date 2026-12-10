/**
 * write-build-meta.mjs — P0-9: Stale Build Detection.
 *
 * Post-build step: records the source git SHA + version into
 * dist/.build-meta.json so the CLI can detect stale builds.
 *
 * Called by: pnpm build (after tsc)
 */

import { execSync } from "node:child_process";
import { writeFileSync, readFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const distDir = join(pkgRoot, "dist");

// Read version from package.json
let version = "unknown";
try {
  const pkgJson = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
  version = pkgJson.version ?? "unknown";
} catch { /* ignore */ }

// Get the source git SHA.
//
// LITT_SOURCE_SHA is for builds from a source archive (the Android/Termux
// install ships a tree, not the 1.6 GB history): the caller knows the commit
// it exported and states it here, so the stamp names what was actually built
// instead of the useless "unknown". The git lookup stays authoritative
// whenever a repository is present — the env var cannot override it.
let sourceSha = "unknown";
try {
  sourceSha = execSync("git rev-parse HEAD", {
    cwd: pkgRoot,
    encoding: "utf8",
    timeout: 5000,
  }).trim();
} catch {
  sourceSha = process.env.LITT_SOURCE_SHA?.trim() || "unknown";
}

// Detect a dirty tree: HEAD SHA alone can't describe uncommitted builds.
//
// Scoped to THIS package (`-- .`), because the flag exists to answer "was
// this package built from uncommitted sources?" — not "is the whole
// checkout clean?". Unscoped, an unrelated lane's note file or config edit
// marked every package build dirty even though the package matched HEAD,
// which makes the flag useless for spotting stale or hand-patched builds.
let dirty = false;
try {
  dirty = execSync("git status --porcelain -- .", {
    cwd: pkgRoot,
    encoding: "utf8",
    timeout: 5000,
  }).trim().length > 0;
} catch { /* ignore */ }

// Write the build metadata
if (!existsSync(distDir)) {
  mkdirSync(distDir, { recursive: true });
}

const meta = {
  sourceSha,
  builtAt: new Date().toISOString(),
  version,
  nodeVersion: process.version,
  ...(dirty ? { dirty } : {}),
};

writeFileSync(join(distDir, ".build-meta.json"), JSON.stringify(meta, null, 2), "utf8");
console.log(`[build-meta] sourceSha: ${sourceSha.slice(0, 8)}  version: ${version}  → dist/.build-meta.json`);
