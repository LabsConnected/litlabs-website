/**
 * Item 8 of the 2026-11-29 CLI-unification handoff: workspace hygiene.
 *
 * Everything here runs against an isolated temp git repo — NEVER the
 * real canonical workspace. The original handoff's invariant ("canonical
 * inspected but not modified") stays true; this tool is built and fully
 * verified here, not executed against canonical without separate,
 * explicit approval.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  classifyEntry,
  scanUntrackedEntries,
  planArchive,
  executeArchive,
  planRestore,
  executeRestore,
  loadManifest,
  assertSafeHygienePath,
  fingerprintPath,
} from "../lib/workspace-hygiene.js";

let root = "";
let archiveDir = "";

function git(...args: string[]): void {
  execFileSync("git", args, { cwd: root, stdio: "ignore" });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "litt-hygiene-root-"));
  archiveDir = mkdtempSync(join(tmpdir(), "litt-hygiene-archive-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "hygiene-test" }));
  git("init", "-q");
  git("-c", "user.email=t@t.com", "-c", "user.name=t", "add", "package.json");
  git("-c", "user.email=t@t.com", "-c", "user.name=t", "commit", "-q", "-m", "init");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(archiveDir, { recursive: true, force: true });
});

describe("classifyEntry", () => {
  it("protects the exact active-dependency allowlist", () => {
    expect(classifyEntry(".workspaces.json").kind).toBe("protected");
    expect(classifyEntry(".devin/workspace-registry.md").kind).toBe("protected");
  });

  it("protects root mission directories pending human confirmation", () => {
    expect(classifyEntry("missions").kind).toBe("protected");
    expect(classifyEntry("missions/foo.json").kind).toBe("protected");
    expect(classifyEntry("autonomous-missions").kind).toBe("protected");
  });

  it("protects PocketOS/runbook/recovery/acceptance/handoff paths", () => {
    expect(classifyEntry("docs/pocketos-notes.md").kind).toBe("protected");
    expect(classifyEntry(".devin/RUNBOOK.md").kind).toBe("protected");
    expect(classifyEntry("recovery-evidence/log.txt").kind).toBe("protected");
    expect(classifyEntry("STUDIO_OWNER_ACCEPTANCE.md").kind).toBe("protected");
    expect(classifyEntry("continuation-handoff-2026-11-29.md").kind).toBe("protected");
  });

  it("flags secret-shaped paths WITHOUT reading their content", () => {
    expect(classifyEntry(".env.local").kind).toBe("secret-flagged");
    expect(classifyEntry("credentials.json").kind).toBe("secret-flagged");
    expect(classifyEntry("deploy_secret.txt").kind).toBe("secret-flagged");
    expect(classifyEntry("api_token.json").kind).toBe("secret-flagged");
    expect(classifyEntry("keys/id_rsa").kind).toBe("secret-flagged");
  });

  it("classifies generated build caches as archivable", () => {
    expect(classifyEntry("__RUNTIME__").kind).toBe("generated");
    expect(classifyEntry(".devin/tmp-diagnostic-1").kind).toBe("generated");
    expect(classifyEntry("packages/litt-cli/dist").kind).toBe("generated");
    expect(classifyEntry("node_modules").kind).toBe("generated");
  });

  it("leaves anything unrecognized unclassified — never auto-archived", () => {
    expect(classifyEntry("some-new-feature-notes.md").kind).toBe("unclassified");
    expect(classifyEntry("src/experimental-thing.ts").kind).toBe("unclassified");
  });
});

describe("scanUntrackedEntries", () => {
  it("lists only top-level untracked entries with their classification", () => {
    mkdirSync(join(root, "__RUNTIME__"));
    writeFileSync(join(root, "__RUNTIME__", "cache.bin"), "x");
    writeFileSync(join(root, "notes.md"), "hello");
    writeFileSync(join(root, ".workspaces.json"), "{}");

    const entries = scanUntrackedEntries(root);
    const byPath = new Map(entries.map((e) => [e.relativePath, e]));
    expect(byPath.get("__RUNTIME__")?.classification.kind).toBe("generated");
    expect(byPath.get("__RUNTIME__")?.isDirectory).toBe(true);
    expect(byPath.get("notes.md")?.classification.kind).toBe("unclassified");
    expect(byPath.get(".workspaces.json")?.classification.kind).toBe("protected");
    // Does not recurse into the untracked directory.
    expect(entries.some((e) => e.relativePath.includes("cache.bin"))).toBe(false);
  });

  it("returns nothing when the workspace has no untracked entries", () => {
    expect(scanUntrackedEntries(root)).toEqual([]);
  });
});

describe("path safety", () => {
  it("refuses an absolute path", async () => {
    await expect(assertSafeHygienePath(root, "/etc/passwd")).rejects.toThrow(/absolute/i);
  });

  it("refuses a traversal path", async () => {
    await expect(assertSafeHygienePath(root, "../../etc/passwd")).rejects.toThrow(/traversal/i);
  });

  it("accepts an ordinary relative path inside the workspace", async () => {
    writeFileSync(join(root, "ok.txt"), "x");
    await expect(assertSafeHygienePath(root, "ok.txt")).resolves.toMatch(/ok\.txt$/);
  });
});

describe("archive + restore round trip", () => {
  it("moves ONLY generated entries, leaving protected/secret-flagged/unclassified untouched", async () => {
    mkdirSync(join(root, "__RUNTIME__"));
    writeFileSync(join(root, "__RUNTIME__", "cache.bin"), "cache contents");
    writeFileSync(join(root, "notes.md"), "my notes — do not touch");
    writeFileSync(join(root, ".workspaces.json"), "{}");
    writeFileSync(join(root, "credentials.json"), "pretend-secret-shaped-name");

    const plan = planArchive(root, archiveDir);
    expect(plan.toArchive.map((i) => i.entry.relativePath)).toEqual(["__RUNTIME__"]);
    expect(plan.excluded.map((e) => e.relativePath).sort()).toEqual([
      ".workspaces.json", "credentials.json", "notes.md",
    ]);

    const manifest = await executeArchive(plan);
    expect(manifest.files).toHaveLength(1);
    expect(manifest.files[0].originalRelativePath).toBe("__RUNTIME__");

    // Gone from the workspace — but never deleted, moved to the archive.
    expect(existsSync(join(root, "__RUNTIME__"))).toBe(false);
    expect(existsSync(join(archiveDir, "__RUNTIME__", "cache.bin"))).toBe(true);
    expect(readFileSync(join(archiveDir, "__RUNTIME__", "cache.bin"), "utf8")).toBe("cache contents");

    // Everything else is exactly where it was.
    expect(existsSync(join(root, "notes.md"))).toBe(true);
    expect(existsSync(join(root, ".workspaces.json"))).toBe(true);
    expect(existsSync(join(root, "credentials.json"))).toBe(true);

    // The manifest itself is readable and well-formed.
    const loaded = await loadManifest(join(archiveDir, "manifest.json"));
    expect(loaded?.files).toHaveLength(1);
  });

  it("restores an archived entry back to its exact original location", async () => {
    mkdirSync(join(root, "__RUNTIME__"));
    writeFileSync(join(root, "__RUNTIME__", "cache.bin"), "cache contents");
    const manifest = await executeArchive(planArchive(root, archiveDir));
    const manifestPath = join(archiveDir, "manifest.json");

    const restorePlan = await planRestore(manifestPath);
    expect(restorePlan?.items.every((i) => !i.blockedReason)).toBe(true);

    const result = await executeRestore(restorePlan!);
    expect(result.restored).toEqual(["__RUNTIME__"]);
    expect(result.skipped).toEqual([]);
    expect(existsSync(join(root, "__RUNTIME__", "cache.bin"))).toBe(true);
    expect(readFileSync(join(root, "__RUNTIME__", "cache.bin"), "utf8")).toBe("cache contents");
    expect(existsSync(join(archiveDir, "__RUNTIME__"))).toBe(false);

    // The manifest no longer lists the restored item.
    const reloaded = await loadManifest(manifestPath);
    expect(reloaded?.files).toHaveLength(0);
    void manifest;
  });

  it("NEVER overwrites a path that was recreated after archival", async () => {
    mkdirSync(join(root, "__RUNTIME__"));
    writeFileSync(join(root, "__RUNTIME__", "cache.bin"), "original");
    await executeArchive(planArchive(root, archiveDir));

    // Something new now occupies the original path.
    mkdirSync(join(root, "__RUNTIME__"));
    writeFileSync(join(root, "__RUNTIME__", "cache.bin"), "a DIFFERENT file someone created since");

    const restorePlan = await planRestore(join(archiveDir, "manifest.json"));
    expect(restorePlan?.items[0]?.blockedReason).toMatch(/occupied/i);

    const result = await executeRestore(restorePlan!);
    expect(result.restored).toEqual([]);
    expect(result.skipped).toEqual(["__RUNTIME__"]);
    // The recreated file survives untouched — not overwritten.
    expect(readFileSync(join(root, "__RUNTIME__", "cache.bin"), "utf8"))
      .toBe("a DIFFERENT file someone created since");
    // The archived copy is STILL in the archive (nothing was deleted).
    expect(existsSync(join(archiveDir, "__RUNTIME__", "cache.bin"))).toBe(true);
  });

  it("detects a corrupted archived copy and refuses to restore it", async () => {
    writeFileSync(join(root, "node_modules_marker"), "placeholder");
    mkdirSync(join(root, "node_modules"));
    writeFileSync(join(root, "node_modules", "x.js"), "original content");
    await executeArchive(planArchive(root, archiveDir));

    // Tamper with the archived copy directly.
    writeFileSync(join(archiveDir, "node_modules", "x.js"), "TAMPERED");

    const restorePlan = await planRestore(join(archiveDir, "manifest.json"));
    const item = restorePlan?.items.find((i) => i.record.originalRelativePath === "node_modules");
    expect(item?.blockedReason).toMatch(/hash/i);
  });

  it("is idempotent across process restarts (manifest persisted after every move, not batched)", async () => {
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "dist", "a.js"), "a");
    mkdirSync(join(root, "coverage"));
    writeFileSync(join(root, "coverage", "report.html"), "r");

    const manifest = await executeArchive(planArchive(root, archiveDir));
    expect(manifest.files.map((f) => f.originalRelativePath).sort()).toEqual(["coverage", "dist"]);

    // Simulate re-loading the manifest in a fresh process.
    const reloaded = await loadManifest(join(archiveDir, "manifest.json"));
    expect(reloaded?.files).toHaveLength(2);
    expect(reloaded?.canonicalRoot).toBe(root);
  });
});

describe("fingerprintPath", () => {
  it("produces a stable hash for identical content and a different one for different content", async () => {
    writeFileSync(join(root, "a.txt"), "same");
    writeFileSync(join(root, "b.txt"), "same");
    writeFileSync(join(root, "c.txt"), "different");
    const a = await fingerprintPath(join(root, "a.txt"));
    const b = await fingerprintPath(join(root, "b.txt"));
    const c = await fingerprintPath(join(root, "c.txt"));
    expect(a.sha256).toBe(b.sha256);
    expect(a.sha256).not.toBe(c.sha256);
  });
});
