/**
 * LiTT Tool Handlers — workspace-aware execution handlers.
 *
 * All handlers route through WorkspaceTransport, which calls the
 * existing authenticated, workspace-scoped terminal-server endpoints.
 * No local fs / execSync / process.cwd().
 *
 * Security model:
 * - Terminal server's isBlockedCommand() + workspace isolation are
 *   authoritative. This module does NOT duplicate command security.
 * - Permission engine handles mode/approval policy.
 * - Read-only tools auto-execute; mutations follow permission engine.
 */

import "server-only";

import { createHash } from "crypto";

import { destructiveRewriteViolation, existingPageOverwriteError, placeholderViolation, simulatePatchResult, tailwindViolation } from "./patch-validation";
import { findAssetReferences, normalizeWorkspacePath } from "./destructive-action";
import { normalizeWorkspaceRelativePath, workspacePathError } from "./workspace-path";
import { fitImageForPublish, PUBLISH_MAX_IMAGE_BYTES } from "./asset-image-fit";
import { sniffImageMimeType } from "@/lib/image-sniff";
import { inspectAssetBuffer } from "@/lib/visual-builds/security";
import type { AssetInspection } from "@/lib/visual-builds/types";
import { EXEC_TIMEOUT_MS, type WorkspaceTransport } from "./workspace-transport";

// ─── Tool Handler Signature ───────────────────────────────────────

export interface ToolHandlerResult {
  success?: boolean;
  error?: string | null;
  [key: string]: unknown;
}

export type ToolHandler = (
  inputs: Record<string, unknown>,
  transport: WorkspaceTransport,
  executionContext?: { signal?: AbortSignal; userRequestText?: string },
) => Promise<ToolHandlerResult>;

// ─── File Tools ───────────────────────────────────────────────────

export const handleFilesList: ToolHandler = async (inputs, transport) => {
  const normalized = normalizeWorkspaceRelativePath(inputs.path, { defaultToRoot: true });
  if ("error" in normalized) return { success: false, error: `path must be workspace-relative: ${normalized.error}` };
  const path = normalized.path;
  try {
    const { entries } = await transport.listFiles(path);
    return {
      success: true,
      path,
      items: entries.map((e) => ({
        name: e.name,
        type: e.type === "folder" ? "directory" : "file",
      })),
    };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "Failed to list files" };
  }
};

export const handleFilesRead: ToolHandler = async (inputs, transport) => {
  const path = inputs.path as string;
  if (!path) return { success: false, error: "path is required" };
  const pathError = workspacePathError(path);
  if (pathError) return { success: false, error: pathError };

  try {
    const { content, size } = await transport.readFile(path);
    return {
      success: true,
      path,
      size,
      content,
      lines: content.split("\n").length,
    };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : `Failed to read file: ${path}` };
  }
};

// ─── Destructive-rewrite guard (lightweight lane reliability) ─────
// Small local models answer an edit request by rewriting the WHOLE file
// — and drop existing styling in the process (confirmed live: a
// heading+theme edit produced a bare page, losing classes, style blocks,
// and layout). Before persisting a files.write to an EXISTING file,
// compare structural styling signatures; a rewrite that strips them is
// rejected with an actionable error so the model retries with
// files.read + apply_patch (targeted change, existing markup preserved).

/**
 * External resource references in a document head — stylesheet links and
 * src'd scripts (framework CDNs, font loads). These are the markers a
 * weak model most often drops when it regenerates a file from scratch,
 * and they are mechanically re-insertable without altering the model's
 * requested content changes.
 */
function externalHeadRefs(html: string): string[] {
  const refs: string[] = [];
  const re = /<(link|script)\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const tag = m[0];
    const isLinkStylesheet = /<link\b[^>]*rel\s*=\s*["']?stylesheet/i.test(tag);
    const isSrcScript = /<script\b[^>]*\bsrc\s*=/i.test(tag);
    if (isLinkStylesheet || isSrcScript) refs.push(tag);
  }
  return refs;
}

/**
 * Repair a rewrite that dropped external head resources: re-inject the
 * missing <link>/<script src> tags from `prev` into `next`'s head. The
 * model's requested content changes land; the resources the user never
 * asked to remove survive. Returns null when nothing was dropped or the
 * next document has no head to merge into.
 */
function preserveExternalHeadRefs(prev: string, next: string): string | null {
  const dropped = externalHeadRefs(prev).filter(
    (tag) => !next.includes(tag),
  );
  if (dropped.length === 0) return null;
  const injection = dropped.join("\n    ");
  const headClose = /<\/head>/i.exec(next);
  if (headClose) {
    return next.slice(0, headClose.index) + "    " + injection + "\n  " + next.slice(headClose.index);
  }
  // No </head> — put the refs before <body> (still inside document flow);
  // if neither exists, prepend before <html> content.
  const bodyOpen = /<body[^>]*>/i.exec(next);
  if (bodyOpen) return next.slice(0, bodyOpen.index) + "<head>\n    " + injection + "\n  </head>\n  " + next.slice(bodyOpen.index);
  const htmlOpen = /<html[^>]*>/i.exec(next);
  if (htmlOpen) return next.slice(0, htmlOpen.index + htmlOpen[0].length) + "\n<head>\n    " + injection + "\n  </head>" + next.slice(htmlOpen.index + htmlOpen[0].length);
  return null;
}

export const handleFilesWrite: ToolHandler = async (inputs, transport) => {
  const path = inputs.path as string;
  let content = inputs.content as string;
  if (!path || content === undefined) {
    return { success: false, error: "path and content are required" };
  }
  const pathError = workspacePathError(path);
  if (pathError) return { success: false, error: pathError };

  // Enforcement floor: unresolved template placeholders must never reach
  // the filesystem, no matter which entry point invoked the handler.
  const badField = placeholderViolation(path, "path") ?? placeholderViolation(content, "content");
  if (badField) return { success: false, error: badField };
  // Enforcement floor: the Tailwind v4 browser-build traps (any @import
  // without tailwindcss, or a v3 config object inside @theme) compile ZERO
  // utilities and leave the page silently unstyled — refuse them here too
  // so a resumed approval can't bypass the loop's pre-approval validation.
  const badTailwind = tailwindViolation(content, path);
  if (badTailwind) return { success: false, error: badTailwind };

  // Destructive-rewrite guard: a full rewrite that strips an existing
  // file's structure/styling is rejected BEFORE it lands, with an
  // actionable error so the model repairs via files.read + apply_patch.
  //
  // ACC-01 F2: this guard — and the full-overwrite gate below — used to
  // run only on the local small lane (localSmallLaneActive()). The
  // acceptance failure happened on the CLOUD lane: asked for a one-line
  // edit, the model regenerated the whole page from scratch (new generic
  // template; the site's name, menu, and hours gone) and the write
  // landed unchecked. Whole-page regeneration in answer to an edit is
  // not a small-model-only failure mode, so the guards now protect
  // every lane. Legitimate full rebuilds remain available: the model
  // re-emits with allowOverwrite: true when the user explicitly asked
  // for the whole page to be rebuilt.
  {
    try {
      const prev = await transport.readFile(path);
      // The LITT-WELCOME-SCREEN scaffold is styled boilerplate that exists
      // precisely to be replaced — its own marker says the agent MUST
      // replace it. Without this exemption every first files.write to
      // index.html on a fresh project is refused, the approved mutation
      // fails, and the run dies with "approved workspace operation failed"
      // before the model ever got to build. Real user files (no marker)
      // still get the full guard.
      if (!prev.content.includes("LITT-WELCOME-SCREEN")) {
        const violation = destructiveRewriteViolation(prev.content, content);
        if (violation) {
          // Before refusing, repair mechanically: re-inject the external
          // head resources (stylesheet links, CDN scripts) the rewrite
          // dropped. The 1.5B-class models this guard protects against
          // cannot produce valid apply_patch calls (verified: they paste
          // the instruction's placeholder template verbatim) — so a
          // refusal here was effectively a dead end and every modify run
          // died with "approved workspace operation failed". If the
          // repaired content passes retention, land it; only a still-
          // destructive rewrite is refused.
          const merged = preserveExternalHeadRefs(prev.content, content);
          if (merged && !destructiveRewriteViolation(prev.content, merged)) {
            content = merged;
          } else {
            return { success: false, error: violation };
          }
        } else {
          // Full-overwrite gate: a rewrite that KEEPS the
          // structure passes destructiveRewriteViolation yet can still
          // silently drop the requested edit (confirmed live: 11KB
          // rewrite, edit missing). Structural guards can't detect a
          // missing edit, so an overwrite of an existing real page must
          // be an explicit choice — enforced here too because resumed
          // approvals and direct tool execution skip the loop's
          // pre-approval validation. site.compose rides this same gate
          // through handleFilesWrite.
          const overwrite = await existingPageOverwriteError(inputs, transport);
          if (overwrite) return { success: false, error: overwrite };
        }
      }
    } catch (readError) {
      const message = readError instanceof Error ? readError.message : String(readError);
      if (!/\b404\b|\bENOENT\b|not found|missing file|no such file/i.test(message)) {
        return { success: false, error: `Could not verify the existing content of ${path}; retry after workspace access is restored.` };
      }
      // Only a confirmed missing target may be created without a comparison.
    }
  }

  try {
    await transport.writeFile(path, content);
    return {
      success: true,
      path,
      bytesWritten: Buffer.byteLength(content, "utf-8"),
    };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "Failed to write file" };
  }
};

export const handleFilesDelete: ToolHandler = async (inputs, transport) => {
  const path = inputs.path as string;
  if (!path) return { success: false, error: "path is required" };
  const pathError = workspacePathError(path);
  if (pathError) return { success: false, error: pathError };
  const badPath = placeholderViolation(path, "path");
  if (badPath) return { success: false, error: badPath };

  // P0 R6 — dependency protection at the execution boundary (Execution
  // Integrity Contract §R6): a project asset that live project files
  // still reference is never deleted out from under them — that is
  // exactly how the 2026-11-26 acceptance run lost the two images its
  // homepage needed and broke publishing. The block lives here, at
  // the one point every execution path passes through, so no caller
  // (gated, resumed, deferred, or direct) can bypass it. The delete
  // may land only once the references have been repaired — removed or
  // repointed — which is the contract's "authorized operation includes
  // repairing their references" condition. An uninspectable workspace
  // yields no dependencies (absent evidence is not a verdict) and the
  // delete proceeds as before.
  const target = normalizeWorkspacePath(path);
  if (target) {
    const dependencies = await findAssetReferences(transport, target);
    if (dependencies.length > 0) {
      const referencing = dependencies.map((d) => d.path).join(", ");
      return {
        success: false,
        blocked: true,
        referencedBy: dependencies.map((d) => d.path),
        error:
          `Deletion blocked: ${referencing} still reference${dependencies.length === 1 ? "s" : ""} ${target}. ` +
          `Deleting it would break those pages. Remove or repoint the reference first ` +
          `(or replace the asset), then delete. Nothing was deleted.`,
      };
    }
  }

  try {
    await transport.deleteFile(path);
    return { success: true, path, deleted: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "Failed to delete file" };
  }
};

export const handleFilesMkdir: ToolHandler = async (inputs, transport) => {
  const path = inputs.path as string;
  if (!path) return { success: false, error: "path is required" };
  const pathError = workspacePathError(path);
  if (pathError) return { success: false, error: pathError };
  const badPath = placeholderViolation(path, "path");
  if (badPath) return { success: false, error: badPath };

  try {
    await transport.mkdir(path);
    return { success: true, path, created: true };
  } catch (err) {
    // mkdir is naturally idempotent — the caller wants the directory to
    // exist, and a 409/already-exists means it already does. Reporting a
    // hard failure aborts the whole resumed run (the acceptance run died
    // exactly here: auto-insert had already created assets/, the model's
    // defensive mkdir then 409'd and the run was marked failed).
    const msg = err instanceof Error ? err.message : "Failed to create directory";
    if (/already exists|EEXIST|\b409\b/i.test(msg)) {
      return { success: true, path, created: false, alreadyExists: true };
    }
    return { success: false, error: msg };
  }
};

export const handleFilesRename: ToolHandler = async (inputs, transport) => {
  const path = inputs.path as string;
  const newPath = inputs.newPath as string;
  if (!path || !newPath) {
    return { success: false, error: "path and newPath are required" };
  }
  const pathError = workspacePathError(path, "path") ?? workspacePathError(newPath, "newPath");
  if (pathError) return { success: false, error: pathError };
  const badPath = placeholderViolation(path, "path") ?? placeholderViolation(newPath, "newPath");
  if (badPath) return { success: false, error: badPath };

  try {
    await transport.rename(path, newPath);
    return { success: true, path, newPath, renamed: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "Failed to rename" };
  }
};

// ─── Search Tool ──────────────────────────────────────────────────

export const handleSearchCode: ToolHandler = async (inputs, transport) => {
  const query = inputs.query as string;
  if (!query) return { success: false, error: "query is required" };

  try {
    const { results } = await transport.searchCode(query, {
      glob: inputs.glob as string | undefined,
      maxResults: (inputs.maxResults as number) ?? 50,
    });
    return { success: true, query, results, count: results.length };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "Search failed" };
  }
};

// ─── Git Tools ────────────────────────────────────────────────────

export const handleGitStatus: ToolHandler = async (_inputs, transport) => {
  try {
    const status = await transport.gitStatus();
    // Compat fields consumed by the V1 auto-inspection formatter
    // (agent-loop.ts formatToolResultsBlock / summarizeResult).
    const changeCount = status.staged.length + status.modified.length + status.untracked.length;
    let recentCommits = "";
    try {
      const { commits } = await transport.gitLog({ maxCount: 10 });
      recentCommits = commits
        .map((c) => `${c.sha.slice(0, 7)} ${c.message}`)
        .join("\n");
    } catch { /* git log unavailable — leave empty */ }
    return {
      success: true,
      ...status,
      hasChanges: !status.clean,
      status: status.clean ? "Clean working tree" : `${changeCount} uncommitted change(s)`,
      recentCommits,
    };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "Git status failed" };
  }
};

export const handleGitDiff: ToolHandler = async (inputs, transport) => {
  try {
    const { diff } = await transport.gitDiff({
      staged: inputs.staged as boolean | undefined,
      path: inputs.path as string | undefined,
    });
    return { success: true, diff };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "Git diff failed" };
  }
};

export const handleGitLog: ToolHandler = async (inputs, transport) => {
  try {
    const { commits } = await transport.gitLog({
      maxCount: (inputs.maxCount as number) ?? 10,
    });
    return { success: true, commits };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "Git log failed" };
  }
};

export const handleGitCommit: ToolHandler = async (inputs, transport) => {
  const message = inputs.message as string;
  if (!message) return { success: false, error: "message is required" };
  const badMessage = placeholderViolation(message, "message");
  if (badMessage) return { success: false, error: badMessage };

  try {
    const result = await transport.gitCommit(message, inputs.files as string[] | undefined);
    return { success: result.committed, ...result };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "Git commit failed" };
  }
};

// ─── Terminal Execute ─────────────────────────────────────────────

export const handleTerminalExecute: ToolHandler = async (inputs, transport, executionContext) => {
  const command = inputs.command as string;
  if (!command) return { success: false, error: "command is required" };
  // Enforcement floor: a shell command can write files too (heredoc,
  // `cat >`, `tee`), so placeholder tokens are rejected here as well —
  // the files.write guard alone does not close that bypass.
  const badCommand = placeholderViolation(command, "command") ?? tailwindViolation(command, "the command");
  if (badCommand) return { success: false, error: badCommand };

  try {
    // The run's abort signal reaches the transport request itself, so a
    // cancelled run aborts the in-flight exec HTTP call — and the
    // terminal server's disconnect handling kills the spawned command
    // instead of letting it run to its own timeout.
    const signal = executionContext?.signal;
    const result = signal
      ? await transport.exec(command, EXEC_TIMEOUT_MS, undefined, signal)
      : await transport.exec(command, EXEC_TIMEOUT_MS);
    return {
      success: result.exitCode === 0,
      command,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
    };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "Command execution failed" };
  }
};

// ─── Project Scan ─────────────────────────────────────────────────

export const handleProjectScan: ToolHandler = async (inputs, transport) => {
  try {
    // Use workspace transport to list root files and read package.json
    const { entries } = await transport.listFiles(".");
    const packageInfo = await transport.discoverPackageInfo();

    // Read key files for a lightweight scan
    let readme: string | null = null;
    try {
      const { content } = await transport.readFile("README.md");
      readme = content.slice(0, 2000);
    } catch { /* no README */ }

    const gitStatus = await transport.gitStatus();

    return {
      success: true,
      snapshot: {
        rootFiles: entries.map((e) => ({ name: e.name, type: e.type })),
        packageManager: packageInfo.packageManager,
        scripts: packageInfo.scripts,
        hasTypecheck: packageInfo.hasTypecheck,
        hasLint: packageInfo.hasLint,
        hasBuild: packageInfo.hasBuild,
        hasTest: packageInfo.hasTest,
        readme: readme?.slice(0, 500),
        gitBranch: gitStatus.branch,
        gitClean: gitStatus.clean,
        untrackedCount: gitStatus.untracked.length,
        modifiedCount: gitStatus.modified.length + gitStatus.staged.length,
      },
      summary: {
        packageManager: packageInfo.packageManager,
        scripts: Object.keys(packageInfo.scripts),
        gitBranch: gitStatus.branch,
        gitClean: gitStatus.clean,
      },
    };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "Scan failed" };
  }
};

// ─── Project Health ───────────────────────────────────────────────

export const handleProjectHealth: ToolHandler = async (_inputs, transport) => {
  const results: Array<{ check: string; status: "pass" | "fail" | "warn" | "skip"; output: string }> = [];

  const packageInfo = await transport.discoverPackageInfo();

  // TypeScript check
  const tsc = await transport.runCheck("typecheck", packageInfo);
  results.push({
    check: "TypeScript",
    status: tsc.exitCode === 0 ? "pass" : "fail",
    output: (tsc.stdout || tsc.stderr || "No output").slice(0, 2000),
  });

  // Lint check
  const lint = await transport.runCheck("lint", packageInfo);
  results.push({
    check: "ESLint",
    status: lint.exitCode === 0 ? "pass" : lint.exitCode === 1 ? "fail" : "warn",
    output: (lint.stdout || lint.stderr || "No output").slice(0, 2000),
  });

  // Test check
  const test = await transport.runCheck("test", packageInfo);
  results.push({
    check: "Tests",
    status: test.exitCode === 0 ? "pass" : "fail",
    output: (test.stdout || test.stderr || "No output").slice(0, 2000),
  });

  // Git status
  const gitStatus = await transport.gitStatus();
  results.push({
    check: "Git Status",
    status: "pass",
    output: gitStatus.clean ? "Clean working tree" : `${gitStatus.modified.length + gitStatus.untracked.length} changes`,
  });

  const overallStatus = results.some((r) => r.status === "fail")
    ? "fail"
    : results.some((r) => r.status === "warn")
      ? "warn"
      : "pass";

  return { success: true, overallStatus, results };
};

// ─── Build / Test / Typecheck / Lint ──────────────────────────────

export const handleBuildRun: ToolHandler = async (_inputs, transport) => {
  const packageInfo = await transport.discoverPackageInfo();
  const result = await transport.runCheck("build", packageInfo);
  return {
    success: result.exitCode === 0,
    check: "build",
    exitCode: result.exitCode,
    stdout: result.stdout.slice(0, 5000),
    stderr: result.stderr.slice(0, 5000),
  };
};

export const handleTestRun: ToolHandler = async (_inputs, transport) => {
  const packageInfo = await transport.discoverPackageInfo();
  const result = await transport.runCheck("test", packageInfo);
  return {
    success: result.exitCode === 0,
    check: "test",
    exitCode: result.exitCode,
    stdout: result.stdout.slice(0, 5000),
    stderr: result.stderr.slice(0, 5000),
  };
};

export const handleTypecheckRun: ToolHandler = async (_inputs, transport) => {
  const packageInfo = await transport.discoverPackageInfo();
  const result = await transport.runCheck("typecheck", packageInfo);
  return {
    success: result.exitCode === 0,
    check: "typecheck",
    exitCode: result.exitCode,
    stdout: result.stdout.slice(0, 5000),
    stderr: result.stderr.slice(0, 5000),
  };
};

export const handleLintRun: ToolHandler = async (_inputs, transport) => {
  const packageInfo = await transport.discoverPackageInfo();
  const result = await transport.runCheck("lint", packageInfo);
  return {
    success: result.exitCode === 0,
    check: "lint",
    exitCode: result.exitCode,
    stdout: result.stdout.slice(0, 5000),
    stderr: result.stderr.slice(0, 5000),
  };
};

// ─── Apply Patch ──────────────────────────────────────────────────

export const handleApplyPatch: ToolHandler = async (inputs, transport) => {
  const path = inputs.path as string;
  const rawPatches = inputs.patches as Array<{ search: string; replace: string }>;
  if (!path || !rawPatches || !Array.isArray(rawPatches)) {
    return { success: false, error: "path and patches[] are required" };
  }

  // Enforcement floor: placeholders in either direction are corruption —
  // a search token can never match, and a replace token would persist the
  // slot verbatim into the file.
  const badPath = placeholderViolation(path, "path");
  if (badPath) return { success: false, error: badPath };
  for (let i = 0; i < rawPatches.length; i++) {
    const p = rawPatches[i];
    const bad =
      placeholderViolation(p?.search, `patch ${i + 1} search`) ??
      placeholderViolation(p?.replace, `patch ${i + 1} replace`) ??
      tailwindViolation(p?.replace, path);
    if (bad) return { success: false, error: bad };
  }

  // Resulting-file Tailwind floor: a partial edit inside an existing
  // <style type="text/tailwindcss"> block never carries the block in its
  // own replace text, so the per-patch scan above can't see v3 syntax
  // smuggled into @theme — only the post-patch file reveals it. When the
  // read fails the executor fails on the same read below and reports its
  // own error, so there is nothing to check here.
  try {
    const { content } = await transport.readFile(path);
    const resulting = simulatePatchResult(content, rawPatches);
    if (resulting !== null) {
      const bad = tailwindViolation(resulting, path);
      if (bad) return { success: false, error: bad };
    }
  } catch {
    // Unreadable target — applyPatch reports the read failure itself.
  }

  const patches = rawPatches.map((p) => ({ type: "search_replace" as const, search: p.search, replace: p.replace }));

  try {
    await transport.applyPatch(path, patches);
    return { success: true, path, applied: true, patchCount: patches.length };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "Failed to apply patch" };
  }
};

// ─── Package Info ─────────────────────────────────────────────────

export const handlePackageInfo: ToolHandler = async (_inputs, transport) => {
  const info = await transport.discoverPackageInfo();
  return { success: true, ...info };
};

// ─── Preview Tools ────────────────────────────────────────────────

export const handlePreviewStart: ToolHandler = async (_inputs, transport) => {
  try {
    const result = await transport.startPreview();
    return {
      success: result.status !== "failed",
      workspaceId: result.workspaceId,
      status: result.status,
      port: result.port,
      framework: result.framework,
      command: result.command,
      error: result.error ?? null,
    };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
};

export const handlePreviewStatus: ToolHandler = async (_inputs, transport) => {
  try {
    const result = await transport.getPreviewStatus();
    return {
      success: result.status !== "failed",
      status: result.status,
      port: result.port,
      framework: result.framework,
      command: result.command,
      error: result.error,
      errorCode: result.errorCode,
      logs: result.logs.slice(-50),
    };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
};

export const handlePreviewStop: ToolHandler = async (_inputs, transport) => {
  try {
    const result = await transport.stopPreview();
    return { success: true, workspaceId: result.workspaceId, status: result.status };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
};

// ─── Deploy Tools ───────────────────────────────────────────────────

import { resolveDeployConfig, runDeployFlow, verifyProductionUrl } from "./deploy";
import { isOwnerClerkId } from "@/lib/owner-identity";

// deploy.execute redeploys LiTT's OWN infra (never the user's project —
// that's project.deploy). The registry's `enabled` gate is a single
// process-wide env flag (LITT_ENABLE_INFRA_DEPLOY), so it cannot by itself
// distinguish a customer session from an admin one on a deployment where
// that flag happens to be on. transport.userId is per-request and always
// available, so the owner check belongs here, not in the shared
// permission engine (2026-12-01 incident: a non-owner session reached this
// tool and its mutation was auto-approved).
export const handleDeployExecute: ToolHandler = async (_inputs, transport) => {
  if (!isOwnerClerkId(transport?.userId)) {
    return { success: false, error: "deploy.execute is restricted to the platform owner." };
  }
  try {
    const envConfig = resolveDeployConfig();
    if (!envConfig.ok) {
      return { success: false, error: envConfig.error };
    }
    const result = await runDeployFlow({ config: envConfig.config });
    return {
      success: result.success,
      provider: result.provider,
      deploymentId: result.deploymentId,
      status: result.status,
      productionUrl: result.productionUrl,
      error: result.error,
      verification: result.verification,
    };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
};

export const handleDeployVerify: ToolHandler = async (inputs) => {
  const url = inputs.url as string;
  if (!url || typeof url !== "string") {
    return { success: false, error: "url is required" };
  }
  const result = await verifyProductionUrl(url);
  return { success: result.success, detail: result.detail };
};

// ─── Deployment ───────────────────────────────────────────────────

/**
 * project.deploy — publish the USER'S project to a public URL.
 *
 * Identity is taken from the transport, never from `inputs`. The one
 * input is the publish target the user chose ("litt" default, or
 * "netlify" for the user's own connected Netlify account) — credentials
 * for either target are resolved server-side from the transport's owner.
 * The transport
 * was built by createWorkspaceTransport(projectId, userId), which ran
 * verifyProjectWorkspace() (project exists, owned by this user, workspace
 * ready). So the model cannot name a different tenant, project, workspace,
 * hosting provider, or Railway service — there are no such inputs, and
 * nothing here reads them.
 *
 * The result is structured for the model's next turn: on success it carries
 * the verified live URL; on failure it says the deployment failed and never
 * reports a URL.
 */
export const handleProjectDeploy: ToolHandler = async (inputs, transport) => {
  const { supabaseDeploymentStore } = await import("@/lib/deployments/deployment-store");
  const { normalizeDeployTargetInput } = await import(
    "@/lib/deployments/deploy-targets"
  );

  // The publish TARGET is the one thing the user chooses (Deploy surface
  // or their chat request). It is not identity: whichever target runs,
  // it publishes THIS transport's project with THIS user's own
  // credential/hosting — the model cannot aim it anywhere else.
  const targetChoice = normalizeDeployTargetInput(inputs?.target);

  if (targetChoice === "netlify") {
    const { deployProjectToNetlify } = await import(
      "@/lib/deployments/netlify-deploy-service"
    );
    const { getNetlifyToken } = await import("@/lib/netlify-connection");
    const { getProject } = await import("@/lib/projects/project-repository");

    let projectName: string | null = null;
    try {
      const project = await getProject(transport.projectId, transport.userId);
      projectName = project?.name ?? null;
    } catch {
      // Name is only used for the Netlify site slug — deploy proceeds.
    }

    const result = await deployProjectToNetlify(
      {
        userId: transport.userId,
        projectId: transport.projectId,
        transport,
        projectName,
      },
      { store: supabaseDeploymentStore, getToken: getNetlifyToken },
    );

    if (!result.ok) {
      return {
        success: false,
        deployment: {
          deploymentId: result.deploymentId,
          status: result.status,
          publicUrl: null,
          target: "netlify",
        },
        errorClass: result.errorClass,
        error: result.message,
        retryable: result.retryable,
      };
    }

    return {
      success: true,
      deployment: {
        deploymentId: result.deploymentId,
        status: result.status,
        publicUrl: result.publicUrl,
        urlVerified: result.urlVerified,
        target: result.target,
        projectId: result.projectId,
        workspaceId: result.workspaceId,
        fileCount: result.fileCount,
        totalBytes: result.totalBytes,
        reused: result.reused,
      },
      liveUrl: result.publicUrl,
    };
  }

  const { deployUserProject } = await import("@/lib/deployments/deploy-service");

  // The live URL is resolved from LiTT Hosting's actual infrastructure
  // inside deployUserProject — never from caller input.
  const result = await deployUserProject(
    {
      userId: transport.userId,
      projectId: transport.projectId,
      transport,
    },
    { store: supabaseDeploymentStore },
  );

  if (!result.ok) {
    return {
      success: false,
      deployment: {
        deploymentId: result.deploymentId,
        status: result.status,
        publicUrl: null,
      },
      errorClass: result.errorClass,
      error: result.message,
      retryable: result.retryable,
    };
  }

  // ACC-03 item 1: the deploy result also carries the project's
  // STABLE public URL (F8a — /sites/project/<projectId>/, the address
  // that always serves the latest publish). Run 1 on 055ae851: the
  // chat deploy reported a fresh per-deployment /sites/<uuid>/ URL
  // and the stable address appeared only in the Deploy panel after a
  // reload. The agent loop prefers the stable URL for its report;
  // the per-deployment URL stays available as liveUrl.
  let stablePublicUrl: string | null = null;
  try {
    const { stablePublicUrlFor } = await import("@/lib/deployments/litt-hosting");
    stablePublicUrl = await stablePublicUrlFor(transport.projectId);
  } catch {
    stablePublicUrl = null;
  }

  return {
    success: true,
    deployment: {
      deploymentId: result.deploymentId,
      status: result.status,
      publicUrl: result.publicUrl,
      ...(stablePublicUrl ? { stablePublicUrl } : {}),
      urlVerified: result.urlVerified,
      target: result.target,
      projectId: result.projectId,
      workspaceId: result.workspaceId,
      fileCount: result.fileCount,
      totalBytes: result.totalBytes,
      reused: result.reused,
    },
    // Stated explicitly so the model's closing answer can cite it.
    liveUrl: result.publicUrl,
    ...(stablePublicUrl ? { stablePublicUrl } : {}),
  };
};

// ─── Project Asset Insert ──────────────────────────────────────────

/**
 * Downloads an image/asset from a URL and saves it into the project
 * workspace as a binary file. This closes the "generate → site" loop:
 * after image.generate returns a downloadUrl, the agent calls this tool
 * to place the image into public/assets/ and then references the
 * returned sitePath in the site's HTML — instead of leaving the image
 * as a chat-only render.
 *
 * Mirrors the guards of POST /api/studio-projects/[projectId]/assets/insert:
 * https or data:image/* URLs only, 30s download timeout, 50MB cap,
 * image/* content types.
 */
const MAX_INSERT_ASSET_BYTES = 50 * 1024 * 1024;
const DEFAULT_INSERT_DIR = "public/assets/images";
const STATIC_INSERT_DIR = "assets/images";

function sanitizeAssetName(raw: string | undefined, contentType: string | null): string {
  const ext = contentType?.split("/")[1]?.split("+")[0]?.replace(/[^a-z0-9]/gi, "") || "png";
  const base = (raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "asset";
  const stamped = `${base}-${Date.now().toString(36)}`;
  return stamped.endsWith(`.${ext}`) ? stamped : `${stamped}.${ext}`;
}

function isSafeInsertDir(dir: string): boolean {
  const normalized = dir.replace(/\\/g, "/");
  return (
    normalized.length > 0 &&
    !normalized.startsWith("/") &&
    !normalized.split("/").some((seg) => seg === ".." || seg.includes("\0"))
  );
}

export interface InsertAssetOptions {
  nameHint?: string;
  directory?: string;
  /** Caller-wide deadline (e.g. the enrichment run's overall budget).
   *  The download still has its own 30s per-attempt timeout; this cuts
   *  it short when the caller has already spent its budget (CI #820). */
  signal?: AbortSignal;
}

export interface InsertAssetResult {
  success: boolean;
  path?: string;
  sitePath?: string;
  contentType?: string;
  sizeBytes?: number;
  /** Inspection of the FINAL persisted bytes (sha256 checksum, measured
   *  dimensions) — Media Tranche 1: callers register the asset against
   *  this, so the checksum identifies the bytes that actually shipped. */
  inspection?: AssetInspection;
  error?: string;
  /** Which save step failed, when success is false. Lets a failed
   *  auto-insert name itself in the run record (the approval-loop
   *  diagnosis had to forensically reconstruct this) instead of
   *  surfacing as an undifferentiated saveError. */
  saveStep?: InsertSaveStep;
}

/** The ordered steps of insertAssetFromUrl that can fail a save. */
export type InsertSaveStep = "decode" | "validate" | "size" | "fit" | "write";

/**
 * Structural completeness check for a binary image payload. A truncated
 * data URL (e.g. a model re-emitting a clipped base64 blob it only saw a
 * fragment of) still decodes "successfully" into a corrupt file that then
 * ships as a broken site asset — the 2026-09-18 acceptance run produced a
 * 1KB JPEG stub with no EOI marker. Verify the format's required head and
 * tail markers for the formats we accept; unknown image types pass
 * through rather than being over-rejected.
 *
 * The tail markers (JPEG EOI, PNG IEND) are located within the final
 * TERMINAL_MARKER_SCAN_BYTES rather than required at the exact end of
 * the buffer: some providers append padding or extra chunks after the
 * terminal marker, and rejecting those payloads failed otherwise-valid
 * generated images at save time. A payload with NO terminal marker in
 * its tail is still rejected — that is the truncated-stub case.
 */
const TERMINAL_MARKER_SCAN_BYTES = 4096;
const JPEG_EOI_MARKER = Buffer.from([0xff, 0xd9]);
const PNG_IEND_TRAILER = Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

function hasTerminalMarker(buffer: Buffer, marker: Buffer): boolean {
  const start = Math.max(0, buffer.length - TERMINAL_MARKER_SCAN_BYTES);
  return buffer.subarray(start).includes(marker);
}

function imagePayloadLooksComplete(buffer: Buffer, contentType: string): boolean {
  const mime = contentType.toLowerCase();
  if (mime === "image/jpeg" || mime === "image/jpg") {
    return (
      buffer.length > 4 &&
      buffer[0] === 0xff && buffer[1] === 0xd8 &&
      hasTerminalMarker(buffer, JPEG_EOI_MARKER)
    );
  }
  if (mime === "image/png") {
    return (
      buffer.length > 16 &&
      buffer[0] === 0x89 && buffer[1] === 0x50 &&
      hasTerminalMarker(buffer, PNG_IEND_TRAILER)
    );
  }
  if (mime === "image/gif") {
    return (
      buffer.length > 7 &&
      buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 &&
      buffer[buffer.length - 1] === 0x3b
    );
  }
  if (mime === "image/webp") {
    return (
      buffer.length > 20 &&
      buffer.toString("ascii", 0, 4) === "RIFF" &&
      buffer.toString("ascii", 8, 12) === "WEBP" &&
      buffer.readUInt32LE(4) + 8 <= buffer.length
    );
  }
  return true;
}

/**
 * Decode a data:image/* URL into bytes + MIME without a network fetch.
 * The free image providers (pollinations, cloudflare) return generated
 * images inline as data URLs — the bytes are already server-side, so
 * rejecting them for not being https:// dead-ended the default free
 * generation path: auto-insert failed and "Use in project" could never
 * write the asset.
 */
function decodeDataImageUrl(
  url: string,
): { buffer: Buffer; contentType: string } | { error: string } {
  const match = /^data:(image\/[a-z0-9.+-]+)(;base64)?,([\s\S]*)$/i.exec(url);
  if (!match) return { error: "Malformed data:image URL" };
  try {
    const buffer = match[2]
      ? Buffer.from(match[3], "base64")
      : Buffer.from(decodeURIComponent(match[3]), "utf8");
    return { buffer, contentType: match[1].toLowerCase() };
  } catch {
    return { error: "Malformed data:image URL" };
  }
}

/**
 * Resolve the workspace directory an inserted asset is written to. The
 * sitePath convention (/assets/images/x) only resolves if the file lands
 * under the directory the preview/deploy server treats as the web root —
 * and that root differs by project shape:
 *   - Framework projects (package.json with a next/vite toolchain) serve
 *     public/ at /, so assets belong in public/assets/images.
 *   - Static sites are served from the WORKSPACE ROOT (`serve -s .` in
 *     PreviewManager) — public/ is not special there, so the same sitePath
 *     only resolves when the file lives at root-level assets/images.
 * The 2026-09-18 acceptance run proved the mismatch: a generated image
 * saved under public/ produced an <img> that got serve's SPA HTML
 * fallback instead of the bytes. Detection mirrors PreviewManager's
 * framework rules; an explicit opts.directory always wins.
 */
async function resolveInsertDirectory(
  opts: InsertAssetOptions,
  transport: WorkspaceTransport,
): Promise<string> {
  if (opts.directory) return opts.directory;
  try {
    const { entries } = await transport.listFiles(".");
    const names = new Set(entries.map((e) => e.name));
    if (!names.has("package.json")) return STATIC_INSERT_DIR;
    const hasFrameworkConfig = [
      "next.config.js", "next.config.mjs", "next.config.ts",
      "vite.config.js", "vite.config.mjs", "vite.config.ts",
    ].some((n) => names.has(n));
    if (hasFrameworkConfig) return DEFAULT_INSERT_DIR;
    const { content } = await transport.readFile("package.json");
    const pkg = JSON.parse(content) as { scripts?: Record<string, string> };
    const dev = String(pkg?.scripts?.dev ?? "");
    if (dev.includes("next") || dev.includes("vite")) return DEFAULT_INSERT_DIR;
    // package.json with no framework dev script + a root index.html still
    // falls back to `serve -s .` in PreviewManager — workspace-root serve.
    if (!dev && names.has("index.html")) return STATIC_INSERT_DIR;
    return DEFAULT_INSERT_DIR;
  } catch {
    return DEFAULT_INSERT_DIR;
  }
}

/**
 * Sleep for a retry backoff, waking early when the caller's deadline
 * fires. The backoff schedule itself is unchanged — but a caller that
 * has already spent its budget (the enrichment run's overall signal,
 * whose contract is that it "cuts the download short") must not be kept
 * waiting by a sleep it has already cancelled. The single 500ms retry
 * overshot a spent budget by at most 500ms; an uninterruptible 5s
 * backoff sleep overshoots it by seconds per download, and stacked
 * across an enrichment run's downloads it pushed approval-resume
 * operations past their bounds (CI timeouts, 2026-11-19). With no
 * caller signal — the registry's post-generation save — the full
 * schedule runs exactly as before.
 */
function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Download an image URL and save it into the project workspace as a binary
 * file. Shared core behind the project.insert_asset tool AND the automatic
 * post-generation save in the tool registry: after image.generate succeeds
 * in a project context, the registry calls this directly, so the
 * generate → site loop closes in code instead of depending on the model
 * remembering to call the tool (the 2026-09-17 acceptance run proved the
 * model skips it and ships a broken <img> reference).
 */
export async function insertAssetFromUrl(
  url: string,
  opts: InsertAssetOptions,
  transport: WorkspaceTransport,
): Promise<InsertAssetResult> {
  const directory = await resolveInsertDirectory(opts, transport);
  const isDataImage = /^data:image\//i.test(url);
  if (!isDataImage && !url.startsWith("https://")) {
    return { success: false, error: "Asset URL must be a public HTTPS URL or a data:image/* URL", saveStep: "validate" };
  }
  if (!isSafeInsertDir(directory)) {
    return { success: false, error: "Invalid directory: must be a safe relative path", saveStep: "validate" };
  }

  // Tracks the save step in flight so a THROWN failure is tagged with
  // the step that raised it; explicit failure returns carry their own
  // tag. Starts at "decode": the try block begins by acquiring bytes.
  let saveStep: InsertSaveStep = "decode";
  try {
    let buffer: Buffer;
    let contentType: string;
    if (isDataImage) {
      const decoded = decodeDataImageUrl(url);
      if ("error" in decoded) {
        return { success: false, error: decoded.error, saveStep: "decode" };
      }
      buffer = decoded.buffer;
      contentType = decoded.contentType;
    } else {
      // Bounded retries on transient upstream failures (network blips,
      // 402, 429, 5xx) — a free-host hiccup must not strand an otherwise
      // healthy image the way a definitive 4xx correctly does.
      let lastErr: unknown = null;
      const download = async (): Promise<Response | null> => {
        try {
          // Combine the 30s per-attempt timeout with the caller's overall
          // deadline when given. AbortSignal.any is NOT used: jsdom (the
          // test env) does not implement it — combine manually.
          const perAttempt = AbortSignal.timeout(30_000);
          let signal: AbortSignal = perAttempt;
          if (opts.signal) {
            if (opts.signal.aborted || perAttempt.aborted) {
              const already = new AbortController();
              already.abort();
              signal = already.signal;
            } else {
              const controller = new AbortController();
              const onAbort = () => controller.abort();
              perAttempt.addEventListener("abort", onAbort, { once: true });
              opts.signal.addEventListener("abort", onAbort, { once: true });
              signal = controller.signal;
            }
          }
          return await fetch(url, { signal });
        } catch (err) {
          lastErr = err;
          return null;
        }
      };
      let resp = await download();
      // 402 joins the retryable set: pollinations intermittently answers
      // Payment Required for identical requests (observed 2026-11-10) —
      // one blip must not dead-end an otherwise healthy image lane.
      // The retry window is a bounded backoff (0.5s / 2s / 5s): a
      // payment/quota gate can stay up for seconds at a time, and the
      // single 500ms retry proved too thin live (2026-11-19 — two 402s
      // in a row killed the project save of a healthy generated image).
      // Once the schedule is exhausted the failure below stays honest:
      // the caller still gets the real status or network error. The
      // sleeps honor the caller's deadline (sleepUnlessAborted): the
      // schedule is for callers still waiting, not for budgets already
      // spent.
      const RETRY_DELAYS_MS = [500, 2_000, 5_000];
      for (const delayMs of RETRY_DELAYS_MS) {
        if (
          resp !== null &&
          resp.status !== 402 &&
          resp.status !== 408 &&
          resp.status !== 429 &&
          resp.status < 500
        ) {
          break;
        }
        if (opts.signal?.aborted) {
          throw lastErr instanceof Error ? lastErr : new Error("Failed to download asset: aborted");
        }
        await sleepUnlessAborted(delayMs, opts.signal);
        resp = await download();
      }
      if (resp === null) {
        // Preserve the original failure cause — callers and tests surface
        // the real error, not a generic wrapper.
        throw lastErr instanceof Error ? lastErr : new Error("Failed to download asset: network error");
      }
      if (!resp.ok) {
        return { success: false, error: `Failed to download asset: HTTP ${resp.status}`, saveStep: "decode" };
      }
      contentType = resp.headers.get("content-type") || "application/octet-stream";
      buffer = Buffer.from(await resp.arrayBuffer());
    }
    // Bytes are in hand — everything up to the size cap is validation.
    saveStep = "validate";
    // The declared type (data: URL label or response header) is not
    // authoritative within image/* — providers mislabel encodings
    // (Cloudflare flux returns JPEG bytes that were wrapped as
    // data:image/png, which the structural check below then rejected as
    // "truncated or corrupt", failing every project auto-insert and
    // looping image.generate approvals). The bytes are ground truth:
    // when the magic bytes identify a concrete image format, validate
    // and store under that type. Non-image declarations are still
    // rejected below — sniffing never promotes them.
    const sniffedMime = sniffImageMimeType(buffer);
    if (
      sniffedMime &&
      contentType.toLowerCase().startsWith("image/") &&
      sniffedMime !== contentType.toLowerCase()
    ) {
      contentType = sniffedMime;
    }
    if (!contentType.startsWith("image/")) {
      return { success: false, error: `Not an image (content-type: ${contentType})`, saveStep: "validate" };
    }
    if (buffer.length === 0) {
      return { success: false, error: "Downloaded asset is empty", saveStep: "decode" };
    }
    if (!imagePayloadLooksComplete(buffer, contentType)) {
      return { success: false, error: "Image data is truncated or corrupt", saveStep: "validate" };
    }
    if (buffer.length > MAX_INSERT_ASSET_BYTES) {
      return { success: false, error: `Asset exceeds max size (${MAX_INSERT_ASSET_BYTES} bytes)`, saveStep: "size" };
    }

    saveStep = "fit";
    // Publish-safe sizing: an asset over the deploy per-file cap writes
    // fine but can never be read back for publish — it surfaces at
    // deploy time as a missing file. Normalize oversized rasters here so
    // every inserted asset is deployable; refuse what cannot be fitted.
    const fitted = await fitImageForPublish(buffer, contentType);
    if (!fitted) {
      return {
        success: false,
        error: `Image could not be reduced under the ${PUBLISH_MAX_IMAGE_BYTES}-byte publish limit`,
        saveStep: "fit",
      };
    }
    buffer = fitted.buffer;
    contentType = fitted.contentType;

    const filename = sanitizeAssetName(opts.nameHint, contentType);
    const path = `${directory}/${filename}`;
    saveStep = "write";
    // Transient workspace errors (a volume blip or mid-prepare window can
    // briefly ENOENT the workspace root) must not lose the generated
    // asset — retry the write once before reporting saveError.
    const base64 = buffer.toString("base64");
    try {
      await transport.writeBinaryFile(path, base64);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
      await transport.writeBinaryFile(path, base64);
    }

    // Site path the model embeds in HTML. Framework projects serve
    // public/ at the site root, so a root-relative "/assets/x" is right.
    // Static sites are served from the workspace root — but under a
    // path mount (/preview/ws-id/, /sites/{deploymentId}/) a leading
    // slash escapes the mount and 404s, so static assets must be
    // RELATIVE ("assets/images/x"), which resolves correctly from a
    // root index.html at any mount depth.
    const sitePath = path.startsWith("public/")
      ? `/${path.slice("public/".length)}`
      : path;
    // Inspect the fitted bytes that were actually persisted (Media
    // Tranche 1). inspectAssetBuffer never throws — metadata degrades to
    // nulls when sharp is unavailable — so this cannot fail the insert.
    const inspection = await inspectAssetBuffer(buffer, contentType);
    return { success: true, path, sitePath, contentType, sizeBytes: buffer.length, inspection };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to insert asset",
      saveStep,
    };
  }
}

/**
 * image.stock — fetch a real photograph for a topic into the project.
 *
 * Free-only resolution (Pexels free tier → pollinations → loremflickr →
 * picsum): this tool never calls a paid provider and never debits the
 * user. The result lands in the workspace like project.insert_asset —
 * the model references the returned sitePath. Use for photography;
 * image.generate remains for custom art stock cannot supply.
 */
/**
 * Media Tranche 1 — register an image that a tool just persisted into
 * the project so it exists as a real project asset (Media panel) and not
 * only as a workspace file. Best-effort by contract: the insert already
 * succeeded, so a registration failure is REPORTED in the tool result,
 * never thrown and never silent. Placement is the bare tool shape (not
 * yet placed on a page); enrichment registers its own placements when it
 * binds slots.
 */
async function registerInsertedImage(
  transport: WorkspaceTransport,
  saved: InsertAssetResult,
  meta: {
    sourceType: "stock" | "uploaded";
    provider: string;
    originalUrl: string | null;
    attribution?: string | null;
    query?: string | null;
  },
): Promise<{ assetId?: string; registrationError?: string }> {
  if (!saved.inspection || !saved.sitePath) {
    return { registrationError: "asset registration skipped: inspection unavailable" };
  }
  const { registerProjectImageAsset } = await import("@/lib/site-enrich/registration");
  const reg = await registerProjectImageAsset(
    {
      projectId: transport.projectId,
      userId: transport.userId,
      workspaceId: transport.workspaceId,
    },
    {
      sourceType: meta.sourceType,
      provider: meta.provider,
      originalUrl: meta.originalUrl,
      storedUrl: saved.sitePath,
      attribution: meta.attribution ?? null,
      query: meta.query ?? null,
      inspection: saved.inspection,
      placement: {
        page: "",
        sectionKey: null,
        slotKind: "tool",
        purpose: null,
        aspectRatio: null,
        focalX: 0.5,
        focalY: 0.5,
      },
    },
  );
  return reg.assetId
    ? { assetId: reg.assetId }
    : { registrationError: reg.error ?? "asset registration failed" };
}

/**
 * The project's current page HTML, for image.stock's page-context
 * verification: a bounded walk preferring index.html, then the
 * first HTML page by path. Null when the project has no page yet
 * (or it cannot be read) — the caller then verifies against the
 * query alone, with the domain-conflict rule applied to the
 * query's own domain.
 */
async function readProjectPageHtml(transport: WorkspaceTransport): Promise<string | null> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 3 || found.length > 50) return;
    let entries: Array<{ name: string; type: string }>;
    try {
      entries = (await transport.listFiles(dir)).entries ?? [];
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.type === "directory" || entry.type === "folder") {
        await walk(path, depth + 1);
      } else if (entry.type === "file" && /\.html?$/i.test(entry.name)) {
        found.push(path);
      }
    }
  };
  await walk("", 0);
  if (found.length === 0) return null;
  found.sort((a, b) =>
    a === "index.html" ? -1 : b === "index.html" ? 1 : a.localeCompare(b),
  );
  try {
    return (await transport.readFile(found[0])).content;
  } catch {
    return null;
  }
}

export const handleImageStock: ToolHandler = async (inputs, transport) => {
  const query = typeof inputs.query === "string" ? inputs.query.trim() : "";
  if (query.length < 2) {
    return { success: false, error: "query is required (e.g. 'coffee beans closeup')" };
  }
  const { resolveSlotImage } = await import("@/lib/site-enrich/resolver");
  const { verifyImageForSubject, stripPlaceTokens } = await import("@/lib/site-enrich/gallery-verification");
  const { stockKeywordsFromHtml } = await import("@/lib/site-enrich/enrich");
  // Page context (independent review of round 3, item 8): round 3
  // gated every ENRICH placement path with the page's subject, but
  // this tool verified against the model's query alone — so a
  // vet-domain photo matching a vet-flavoured query could still be
  // placed into a grooming page here. The page subject is now
  // derived from the project's persisted page exactly the way
  // enrich derives it (stockKeywordsFromHtml over the page,
  // place tokens stripped), and arbitrates verification the same
  // way: subject coverage, domain conflict, animal anchor. Where
  // the project has no page yet, the fallback is the query itself
  // as the arbitrator — the domain-conflict rule then applies
  // against the query's own domain (a vet query may place a vet
  // photo; nothing cross-domain sneaks through on the query's
  // authority either).
  let pageSubject: string | undefined;
  try {
    const pageHtml = await readProjectPageHtml(transport);
    if (pageHtml) {
      pageSubject = stripPlaceTokens(stockKeywordsFromHtml(pageHtml) || "") || undefined;
    }
  } catch {
    pageSubject = undefined;
  }
  const arbitrator = pageSubject ?? query;
  // Gallery verification (Larry ruling 2026-12-19, run 5): the
  // winning candidate is checked against the query — the label this
  // photo will carry — using the provider's own description,
  // arbitrated by the project's page subject when a page exists
  // (see the page-context block above). A
  // verified mismatch is swapped for another candidate (bounded:
  // three candidates); when every candidate's own description says
  // it shows something else, no photo is placed and the tool says
  // so, instead of handing the model a photo its caption would lie
  // about. A candidate with no description (LoremFlickr) cannot be
  // checked — and since run 8 repeat (2026-12-20) it is swapped and
  // then refused like a mismatch: the unverifiable lane was the
  // last placement path still shipping unchecked photos (a desert
  // landscape served for the bare place token "lake"), so the gate
  // is verified-or-nothing on every placement path.
  const firstSeed = Math.floor(Math.random() * 1e6);
  const avoidUrls = new Set<string>();
  let resolved = await resolveSlotImage(query, firstSeed, undefined, undefined, undefined, avoidUrls);
  let verification = resolved
    ? verifyImageForSubject(query, resolved.signals, { pageSubject: arbitrator })
    : null;
  for (
    let swap = 0;
    resolved && verification && verification.verdict !== "verified" && swap < 2;
    swap++
  ) {
    avoidUrls.add(resolved.url);
    resolved = await resolveSlotImage(query, firstSeed + swap + 1, undefined, undefined, undefined, avoidUrls);
    verification = resolved
      ? verifyImageForSubject(query, resolved.signals, { pageSubject: arbitrator })
      : null;
  }
  if (!resolved) {
    return { success: false, error: `No stock image available for "${query}" right now` };
  }
  if (verification?.verdict === "mismatch") {
    return {
      success: false,
      error:
        `No photo could be verified for "${query}" — the candidates' own descriptions did not match it, ` +
        `so none was placed. Try a plainer query (the main subject only).`,
    };
  }
  if (verification?.verdict === "unverifiable") {
    return {
      success: false,
      error:
        `No photo could be verified for "${query}" — the available candidates carry no provider description to check, ` +
        `so none was placed. Try a plainer query (the main subject only).`,
    };
  }
  const saved = await insertAssetFromUrl(
    resolved.url,
    { nameHint: query.slice(0, 30) },
    transport,
  );
  if (!saved.success || !saved.sitePath) {
    return { success: false, error: saved.error ?? "Failed to save stock image into project" };
  }
  const registration = await registerInsertedImage(transport, saved, {
    sourceType: "stock",
    provider: resolved.provider,
    originalUrl: resolved.url,
    attribution: resolved.attribution,
    query,
  });
  return {
    success: true,
    provider: resolved.provider,
    attribution: resolved.attribution,
    sitePath: saved.sitePath,
    path: saved.path,
    ...registration,
    // What the provider says this photo actually shows — the caption
    // and alt text for it must describe THIS, not the query that
    // found it. `captionVerified` is the gallery check's verdict:
    // a success return means the description was scored against the
    // query and matched (unverifiable candidates fail the call
    // above since run 8 repeat, so this is never false on success;
    // the field stays for result-shape compatibility).
    photoDescription:
      resolved.signals?.altText ?? resolved.signals?.title ?? resolved.signals?.tags?.join(", ") ?? null,
    captionVerified: verification?.verdict === "verified",
    // Which subject arbitrated the verification: the project's
    // page ("page") or — only when the project has no page yet —
    // the query itself ("query"), with the domain-conflict rule
    // applied against the query's own domain.
    verifiedAgainst: pageSubject ? "page" : "query",
    siteReference:
      `Reference this image in the site's HTML as <img src="${saved.sitePath}" /> — ` +
      `the file already exists in the project.`,
  };
};

export const handleProjectInsertAsset: ToolHandler = async (inputs, transport) => {
  const url = inputs.url as string | undefined;
  const nameHint = inputs.name as string | undefined;
  const directory = inputs.directory as string | undefined;

  if (!url || typeof url !== "string") {
    return { success: false, error: "url is required" };
  }

  const result = await insertAssetFromUrl(url, { nameHint, directory }, transport);
  if (!result.success) {
    return { success: false, error: result.error ?? "Failed to insert asset" };
  }
  let provider = "external";
  try {
    provider = new URL(url).hostname || "external";
  } catch {
    // data: URLs and malformed hosts keep the generic provider label.
  }
  const registration = await registerInsertedImage(transport, result, {
    sourceType: "uploaded",
    provider,
    originalUrl: url,
  });
  return {
    success: true,
    path: result.path,
    sitePath: result.sitePath,
    contentType: result.contentType,
    sizeBytes: result.sizeBytes,
    ...registration,
    hint: `Reference this image in the site's HTML as <img src="${result.sitePath}" />.`,
  };
};

// ─── Site composer (local small lane, JSON-first generation) ─────────
//
// The model emits a compact structured plan instead of thousands of
// tokens of layout CSS — reliable at 1.5B scale, ~4x fewer output
// tokens, and every page lands with the same design system, section
// library, and accessibility floor. Assembly is deterministic
// server-side; the write rides handleFilesWrite so the path guard,
// destructive-rewrite guard, scaffold exemption, and placeholder checks
// all apply unchanged. Emitted data-litt-image / data-litt-bg slots are
// materialized into real project assets by the post-mutation enrichment
// pass — no image calls the model has to remember.

export const handleSiteCompose: ToolHandler = async (inputs, transport, executionContext) => {
  const { validateSitePlan, composeSiteHtml } = await import("./site-compose");
  const path = typeof inputs.path === "string" && inputs.path.trim() ? inputs.path.trim() : "index.html";
  const planInput =
    inputs.plan !== undefined ? inputs.plan : { ...inputs };
  delete (planInput as Record<string, unknown>).path;
  delete (planInput as Record<string, unknown>).projectId;
  delete (planInput as Record<string, unknown>).allowOverwrite;
  delete (planInput as Record<string, unknown>).pack;

  // Topic packs (§4.3.3): the handler validates against the pack too,
  // so no path bypasses it — the explicit tool argument wins; when it
  // is absent, the pack stored on the project record applies (§4.2.4).
  // Resolution is best-effort and only active behind the packs flag
  // (LITT_TOPIC_PACKS=1 — the single rollout switch, §4.6.1).
  let pack: import("./topic-packs/types").TopicPack | undefined;
  const packsEnabled = process.env.LITT_TOPIC_PACKS !== "0"; // default on; opt-out kill switch
  if (packsEnabled) {
    const { getPack } = await import("./topic-packs");
    pack = getPack(typeof inputs.pack === "string" ? inputs.pack : undefined);
    if (!pack) {
      try {
        const { getProject } = await import("@/lib/projects/project-repository");
        const project = await getProject(transport.projectId, transport.userId);
        pack = getPack(project?.topicPackId);
      } catch {
        // Best-effort: a missing project record never blocks a compose.
        pack = undefined;
      }
    }
  }

  // Profile facts are fetched BEFORE validation (2027-01-01 Golden
  // attempt 7): validateSitePlan scrubs untraceable founding-year
  // adjuncts pre-write, and a founding year the owner stated in
  // their business profile must trace and survive. Best-effort,
  // exactly like the pack lookup above — missing facts never block
  // a compose; they just leave the scrub its strictest posture.
  // The same facts ride into composeSiteHtml below as the
  // testimonial trace source (one fetch, both consumers).
  let composeFacts: string | undefined;
  try {
    const { getBusinessProfile } = await import("@/lib/business-profile-server");
    const { providedFactsText } = await import("@/lib/publish/fabrication-guard");
    const profile = await getBusinessProfile({
      userId: transport.userId,
      projectId: transport.projectId,
    }).catch(() => null);
    composeFacts = providedFactsText(profile);
  } catch {
    composeFacts = undefined;
  }

  const validation = validateSitePlan(planInput, {
    ...(pack ? { pack } : {}),
    projectId: transport.projectId,
    // Execution honours the brief's refused sections exactly as
    // the approval plan did (2026-12-29) — pack completeness at
    // execution must not resurrect a refused gallery/booking.
    userBrief: executionContext?.userRequestText,
    ...(composeFacts ? { providedFacts: composeFacts } : {}),
  });
  if (!validation.ok || !validation.plan) {
    return {
      success: false,
      error:
        `Invalid site plan: ${validation.errors.join("; ")}. ` +
        `Fix the plan and call site.compose again, or use files.write for full manual control.`,
      validationErrors: validation.errors,
    };
  }

  // Testimonial provenance (PR #1362 Greptile round 2): repair only
  // runs on the pack path, so without this the handler would bypass
  // the renderer's provenance filter entirely. The facts the owner
  // actually provided (their business profile) ride into the
  // compose as the trace source: a review they supplied renders,
  // one they never supplied does not. Best-effort, exactly like the
  // pack lookup above — missing facts never block a compose; they
  // just leave the renderer its strictest posture.
  //
  // Round 3: the profile is only half of what the owner provided.
  // A review pasted into chat traces on the pack path — repair
  // receives the run's request text as its brief — but never
  // reached this handler, so the same review was dropped here.
  // The request text now rides alongside the profile facts as a
  // trace source, and the renderer re-verifies plan-carried
  // provenance stamps against the combined source.
  const composeTraceText =
    [composeFacts, executionContext?.userRequestText]
      .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      .join("\n") || undefined;

  let html: string;
  try {
    html = composeSiteHtml(validation.plan, {
      projectId: transport.projectId,
      page: path,
      ...(composeTraceText ? { briefText: composeTraceText } : {}),
    });
  } catch (err) {
    return {
      success: false,
      error: `${err instanceof Error ? err.message : String(err)}. Fix the image blueprint and call site.compose again.`,
    };
  }
  // Forward the declared full-rebuild intent — a recompose over an
  // existing page is still a full overwrite and must pass the same gate.
  const write = await handleFilesWrite(
    { path, content: html, allowOverwrite: inputs.allowOverwrite === true },
    transport,
  );
  if (!write.success) return write;

  // Name the project from the plan it just built (rerun #4 defect,
  // 2026-12-18): chat-minted projects start as "New Project" and the
  // brief-based rename in the messages route only fires when the
  // brief itself names the business — the standard build brief ("a
  // dog grooming business in Spring Lake…") names none, so the built
  // project kept the placeholder even though the approved plan
  // carried a real title ("Spring Lake Dog Grooming"). The compose is
  // the one moment the plan's title is in hand: a still-placeholder
  // project takes it. Best-effort, exactly like the pack lookup
  // above — naming never blocks or fails a compose, and a project
  // the user already named is never touched.
  let composedProjectName: string | undefined;
  try {
    const planTitle = validation.plan.title?.trim();
    if (planTitle) {
      const { getProject, renameProject } = await import("@/lib/projects/project-repository");
      const project = await getProject(transport.projectId, transport.userId);
      if (project && (project.name === "New Project" || project.name === "LiTT Chat")) {
        const renamed = await renameProject(transport.projectId, transport.userId, planTitle);
        if (renamed) composedProjectName = renamed.name;
      }
    }
  } catch {
    // Naming is cosmetic — a failure here must never fail the build.
  }
  return {
    ...write,
    ...(composedProjectName ? { projectName: composedProjectName } : {}),
    // Just-written bytes proof (2026-12-12 settlement read-back
    // staleness): the loop records this hash so settlement judges
    // can prove their read-back is the page this call wrote, not a
    // stale copy judged as if current.
    contentHash: createHash("sha256").update(html).digest("hex"),
    sections: validation.plan.sections.length,
    theme: validation.plan.theme ?? "light",
    composed: true,
    ...(pack ? { pack: pack.id, packLabel: pack.label } : {}),
    hint:
      `index.html was assembled from the plan and written. ` +
      `data-litt-image slots become real photos automatically — do NOT call image tools. ` +
      `To change a whole section later (footer text, hero heading, section content), ` +
      `call site.patch with the section name and new fields — no verbatim matching needed. ` +
      `For precise small edits use files.read + apply_patch on the generated file.` +
      (pack ? ` This site was built with the ${pack.label} pack (${pack.id}) — name the pack in your summary to the user.` : ""),
  };
};

// ─── Section-level site patch (local small lane) ─────────────────────
//
// The deterministic edit counterpart to site.compose: the model names a
// region (hero / footer / a section kind or id) plus the fields to
// change, and the server splices a re-rendered region into the file —
// no verbatim search strings, which small models cannot reliably copy
// out of a 10KB+ document. apply_patch stays the general-purpose edit
// path; site.patch exists for composed pages where a whole region is the
// natural unit of change.

export const handleSitePatch: ToolHandler = async (inputs, transport, executionContext) => {
  const { applySectionEdit } = await import("./site-compose");
  const path = typeof inputs.path === "string" && inputs.path.trim() ? inputs.path.trim() : "index.html";
  const section = typeof inputs.section === "string" ? inputs.section.trim() : "";
  if (!section) {
    return { success: false, error: "section is required — hero, footer, or a section kind/id (menu, features-2, …)" };
  }
  const pathError = workspacePathError(path);
  if (pathError) return { success: false, error: pathError };
  let prev: string;
  try {
    ({ content: prev } = await transport.readFile(path));
  } catch {
    return { success: false, error: `could not read ${path} — the page does not exist yet; use site.compose to create it` };
  }
  const fields: Record<string, unknown> = { ...inputs };
  for (const k of ["path", "projectId", "section", "allowOverwrite"]) delete fields[k];
  // Same provenance plumbing as site.compose (PR #1362 round 2): a
  // list re-render of the testimonials section must not become the
  // unfiltered road around the renderer choke point. Round 3: the
  // run's request text rides alongside the profile facts, exactly
  // as in site.compose — a review the owner supplied in chat
  // traces here the way it traces on the pack path.
  let patchFacts: string | undefined;
  try {
    const { getBusinessProfile } = await import("@/lib/business-profile-server");
    const { providedFactsText } = await import("@/lib/publish/fabrication-guard");
    const profile = await getBusinessProfile({
      userId: transport.userId,
      projectId: transport.projectId,
    }).catch(() => null);
    patchFacts = providedFactsText(profile);
  } catch {
    patchFacts = undefined;
  }
  const patchTraceText =
    [patchFacts, executionContext?.userRequestText]
      .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      .join("\n") || undefined;
  const edit = applySectionEdit(prev, section, fields, {
    projectId: transport.projectId,
    page: path,
    ...(patchTraceText ? { briefText: patchTraceText } : {}),
  });
  if (!edit.ok || !edit.html) return { success: false, error: edit.error ?? "section edit failed" };
  // The splice is server-side surgery on the file — declared a full
  // overwrite internally so the small-lane gate doesn't steer the model
  // back to verbatim apply_patch for what is already a targeted edit.
  const write = await handleFilesWrite({ path, content: edit.html, allowOverwrite: true }, transport);
  if (!write.success) return write;
  return {
    ...write,
    region: edit.region,
    patched: true,
    contentHash: createHash("sha256").update(edit.html).digest("hex"),
    // Patch honesty (PR #1362 Greptile round 3): if the re-render
    // emptied a testimonials section that previously showed
    // reviews, the result names the drop — a bare success here is
    // how an owner loses their testimonials without being told.
    ...(edit.droppedTestimonials
      ? {
          droppedTestimonials: edit.droppedTestimonials,
          warning:
            `The testimonials section previously showed ${edit.droppedTestimonials.before} review(s), ` +
            `but none of the items in this patch trace to the owner's provided facts or request, ` +
            `so the section now renders empty — the reviews were dropped, not kept. ` +
            `Tell the owner plainly; do not describe the reviews as updated.`,
        }
      : {}),
  };
};
