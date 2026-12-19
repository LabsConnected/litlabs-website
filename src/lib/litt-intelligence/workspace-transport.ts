/**
 * Workspace Transport — the single HTTP client that routes all LiTT coding
 * tool operations through the existing authenticated, workspace-scoped
 * terminal-server infrastructure.
 *
 * No local fs / execSync / process.cwd() — every operation is an HTTP call
 * to the terminal server's existing endpoints:
 *   - File ops:  /ws-files/*  (user JWT auth via createTerminalToken)
 *   - Commands:  /internal/workspace/:workspaceId/exec  (service key auth)
 *
 * Factory: createWorkspaceTransport() calls verifyProjectWorkspace() to
 * resolve the workspaceId and workspaceRoot before any tool runs.
 */

import "server-only";

import { createTerminalToken } from "@/lib/terminal-auth";
import { isCanonicalBase64 } from "@/lib/deployments/user-deployment";
import { verifyProjectWorkspace } from "@/lib/projects/project-repository";
import { isManagedSourceType, isStaticTemplateId } from "@/lib/projects/project-source";
import { createWorkspaceCheckpoint } from "@/lib/missions/workspace-checkpoint";
import { requireTerminalBaseUrl } from "@/lib/terminal-config";
import { filterSecretEntries } from "@/lib/studio/secret-files";
import { unquoteGitPath } from "./workspace-change-producer";
import { applyPatchesToContent } from "./apply-patch-content";
import {
  WwwStaticFileError,
  deleteWwwStaticPath,
  isWwwStaticWorkspaceId,
  listAllWwwStaticPaths,
  listWwwStaticFiles,
  mkdirWwwStaticPath,
  readWwwStaticFile,
  renameWwwStaticPath,
  writeWwwStaticFile,
} from "@/lib/studio/www-static-workspace";

// ─── Types ────────────────────────────────────────────────────────

export interface GitStatusResult {
  branch: string;
  ahead: number;
  behind: number;
  staged: Array<{ path: string; status: string }>;
  modified: Array<{ path: string; status: string }>;
  untracked: string[];
  clean: boolean;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface SearchResult {
  results: Array<{ file: string; line: number; content: string }>;
}

export interface PatchOperation {
  type: "search_replace";
  search: string;
  replace: string;
}

export interface CheckpointInfo {
  checkpointId: string;
  label: string;
  gitSha: string;
}

/**
 * AbortSignal.any equivalent that works under jsdom's AbortSignal (which
 * predates the static). Aborts with the FIRST source's reason.
 */
function anyAbortSignal(...signals: AbortSignal[]): AbortSignal {
  const already = signals.find((s) => s.aborted);
  if (already) return already;
  const controller = new AbortController();
  const listeners = signals.map((source) => {
    const onAbort = () => controller.abort(source.reason);
    source.addEventListener("abort", onAbort, { once: true });
    return () => source.removeEventListener("abort", onAbort);
  });
  controller.signal.addEventListener("abort", () => listeners.forEach((off) => off()), { once: true });
  return controller.signal;
}

export interface ProjectPackageInfo {
  packageManager: string;
  scripts: Record<string, string>;
  /** Whether package.json exists. False means no toolchain at all — a
      static workspace where typecheck/lint/test/build are not applicable
      (see workspace-capability.ts). */
  hasPackageJson: boolean;
  hasTypecheck: boolean;
  hasLint: boolean;
  hasBuild: boolean;
  hasTest: boolean;
}

export type QualityCheckId = "build" | "typecheck" | "lint" | "test";

/** Resolve the shell command for a quality check, or null when the check is
    not applicable to this workspace. A workspace with no package.json has no
    toolchain — typecheck must not fall back to `tsc` (it would fail spuriously
    and burn repair attempts); all checks are not_applicable there. */
export function checkCommandForWorkspace(
  checkId: QualityCheckId,
  info: ProjectPackageInfo,
): string | null {
  const pm = info.packageManager;
  const commandMap: Record<QualityCheckId, string | null> = {
    build: info.hasBuild ? `${pm} run build` : null,
    typecheck: !info.hasPackageJson
      ? null
      : info.hasTypecheck
        ? `${pm} run typecheck`
        : `${pm} exec tsc --noEmit`,
    lint: info.hasLint ? `${pm} run lint` : null,
    test: info.hasTest ? `${pm} run test` : null,
  };
  return commandMap[checkId];
}

export interface PreviewStartResult {
  workspaceId: string;
  status: "stopped" | "starting" | "ready" | "failed" | "restarting";
  port: number;
  framework: string;
  command: string;
  startedAt: number | null;
  error?: string | null;
}

export interface PreviewStatusResult {
  status: "stopped" | "starting" | "ready" | "failed" | "restarting";
  port: number | null;
  framework: string | null;
  command: string | null;
  startedAt: number | null;
  lastHealthCheck: number | null;
  error: string | null;
  errorCode: string | null;
  logs: string[];
}

export interface PreviewStopResult {
  workspaceId: string;
  status: "stopped";
}

// ─── Transport interface ──────────────────────────────────────────

export interface WorkspaceTransport {
  readonly workspaceId: string;
  readonly userId: string;
  readonly workspaceRoot: string;
  readonly projectId: string;
  /**
   * Round 11: the reason the most recent createCheckpointBeforeMutation
   * call failed, or null when it succeeded (or has not run yet).
   * Checkpoint failures used to be swallowed to a bare null, which
   * surfaced downstream as an unexplained "Workspace unknown"
   * verification; the settlement now reads this into the run's
   * workspace_change.unknownReason.
   */
  readonly lastCheckpointError?: string | null;
  /**
   * Stable identity of the approved operation being executed (the paused
   * run id), when known. Tools that perform idempotent side effects (e.g.
   * image.generate billing) derive their operation key from it so a retried
   * approval replays instead of double-executing.
   */
  readonly operationId?: string;
  /**
   * Result of the honest reachability probe run at transport creation: a
   * cheap /ws-files listFiles that proves the terminal server actually
   * serves file operations for this project (the DB row check in
   * verifyProjectWorkspace only proves the workspace was provisioned).
   * False when the probe failed or timed out — callers must surface
   * "file operations are failing" into the model's runtime context
   * instead of claiming writes work.
   */
  readonly fileOpsReachable: boolean;
  /**
   * True when the workspace was provisioned through the gitless
   * "static" path (a static-template LiTT-managed project — Gate 1
   * blocks all Git operations in production, so prepareStaticWorkspace
   * never creates a repository). Checkpoints are not applicable to
   * such a workspace: createCheckpointBeforeMutation returns null
   * WITHOUT recording a lastCheckpointError, and run settlement
   * verifies changes through its gitless read-back path instead.
   */
  readonly isStaticWorkspace?: boolean;

  // File operations
  listFiles(path: string): Promise<{ entries: Array<{ name: string; type: string }> }>;
  readFile(path: string): Promise<{ content: string; size: number }>;
  /** Read a binary file; content is base64-encoded. */
  readBinaryFile(path: string): Promise<{ content: string; size: number }>;
  writeFile(path: string, content: string): Promise<{ saved: boolean }>;
  writeBinaryFile(path: string, base64Content: string): Promise<{ saved: boolean }>;
  deleteFile(path: string): Promise<{ deleted: boolean }>;
  mkdir(path: string): Promise<{ created: boolean }>;
  rename(path: string, newPath: string): Promise<{ renamed: boolean }>;

  // Command execution
  exec(command: string, timeoutMs?: number, stdin?: string, signal?: AbortSignal): Promise<ExecResult>;

  // Git operations (built on exec)
  gitStatus(): Promise<GitStatusResult>;
  gitDiff(options?: { staged?: boolean; path?: string; untracked?: boolean }): Promise<{ diff: string }>;
  gitLog(options?: { maxCount?: number }): Promise<{ commits: Array<{ sha: string; message: string; author: string; date: string }> }>;
  gitCommit(message: string, files?: string[]): Promise<{ committed: boolean; sha?: string }>;

  // Search
  searchCode(query: string, options?: { glob?: string; maxResults?: number }): Promise<SearchResult>;

  // Build/test/lint
  discoverPackageInfo(): Promise<ProjectPackageInfo>;
  runCheck(checkId: "build" | "typecheck" | "lint" | "test", packageInfo?: ProjectPackageInfo): Promise<ExecResult>;

  // Patch
  applyPatch(path: string, patches: PatchOperation[]): Promise<{ applied: boolean }>;

  // Checkpoint
  createCheckpointBeforeMutation(label: string): Promise<CheckpointInfo | null>;

  // Preview
  startPreview(packageManager?: string): Promise<PreviewStartResult>;
  getPreviewStatus(): Promise<PreviewStatusResult>;
  stopPreview(): Promise<PreviewStopResult>;
}

// ─── Helpers ──────────────────────────────────────────────────────

function terminalBase(): string {
  return requireTerminalBaseUrl();
}

// ─── Deterministic-ownership validation ───────────────────────────
// A terminal server on the configured URL may be a FOREIGN instance —
// another stack's leftover process with a different TERMINAL_AUTH_SECRET
// (every token minted by this app then 401s: the failure class that
// killed Studio file writes on 2026-11-01). Verify once per process
// that the served fingerprint matches this app's own env; a mismatch is
// logged loudly so file-op 401s are diagnosable instead of silent.
let _ownershipCheck: Promise<{ ok: boolean; detail: string }> | null = null;
export async function verifyTerminalOwnership(): Promise<{ ok: boolean; detail: string }> {
  if (_ownershipCheck) return _ownershipCheck;
  _ownershipCheck = (async () => {
    try {
      const res = await fetch(`${terminalBase()}/health`, { signal: AbortSignal.timeout(4_000) });
      if (!res.ok) return { ok: false, detail: `/health returned ${res.status}` };
      const fp = (await res.json())?.fingerprint;
      if (!fp?.secretSha) return { ok: true, detail: "no fingerprint (pre-fingerprint server)" };
      const { createHash } = await import("crypto");
      const own = createHash("sha256").update(process.env.TERMINAL_AUTH_SECRET ?? "").digest("hex").slice(0, 12);
      if (fp.secretSha !== own) {
        return { ok: false, detail: `secretSha ${fp.secretSha} != own ${own} — foreign terminal-server instance` };
      }
      return { ok: true, detail: `secretSha ${own} matches` };
    } catch (err) {
      return { ok: false, detail: `health probe failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  })();
  return _ownershipCheck;
}

function internalServiceKey(): string {
  return process.env.TERMINAL_INTERNAL_SERVICE_KEY ?? "";
}

// ─── Factory ──────────────────────────────────────────────────────

export async function createWorkspaceTransport(
  projectId: string,
  userId: string,
  opts?: { operationId?: string },
): Promise<WorkspaceTransport> {
  if (!projectId || !userId) {
    throw new Error("createWorkspaceTransport requires projectId and userId");
  }

  const verified = await verifyProjectWorkspace(projectId, userId);
  const { workspaceId, workspaceRoot } = verified;

  // www-hosted static workspace (Option B): file operations run
  // against the www file store in-process — no terminal server is
  // involved, so the agent can build while the terminal sleeps.
  if (isWwwStaticWorkspaceId(workspaceId)) {
    const wwwTransport = new WwwStaticWorkspaceTransport(
      projectId,
      userId,
      workspaceId,
      workspaceRoot,
      opts?.operationId,
    );
    wwwTransport.fileOpsReachable = await wwwTransport.probeReachable();
    return wwwTransport;
  }

  const transport = new WorkspaceTransportImpl(
    projectId,
    userId,
    workspaceId,
    workspaceRoot,
    opts?.operationId,
  );

  // Static-template managed projects provision gitless on purpose
  // (Gate 1). Mirror workspace-recovery.ts's prepare-source derivation
  // — same two facts, same default — so checkpointing can skip cleanly
  // instead of failing against a repository that does not exist.
  const verifiedProject = verified.project;
  transport.isStaticWorkspace = Boolean(
    verifiedProject &&
      isManagedSourceType(verifiedProject.sourceType) &&
      isStaticTemplateId(verifiedProject.templateId),
  );

  // Honest reachability: verifyProjectWorkspace() only checks the DB row —
  // it cannot prove the terminal server actually serves /ws-files for this
  // project (a dead per-project transport still reports "workspace ready").
  // Probe once; a failure is recorded on the transport so callers can tell
  // the model "file operations are failing" instead of claiming
  // "Write permission: allowed".
  transport.fileOpsReachable = await transport.probeReachable(REACHABILITY_PROBE_TIMEOUT_MS);

  // Ownership probe — non-blocking. A foreign instance (different secret)
  // is the silent-401 failure class; log it once per process so the
  // transport's 401s are diagnosable instead of mysterious.
  void verifyTerminalOwnership().then((v) => {
    if (!v.ok) {
      console.error(
        `[workspace-transport] TERMINAL SERVER OWNERSHIP MISMATCH: ${v.detail}. ` +
          `Every file op will 401 — point the app at its own terminal-server instance.`,
      );
      transport.fileOpsReachable = false;
    }
  });

  return transport;
}

// ─── Implementation ───────────────────────────────────────────────

/**
 * Every transport call must be self-bounding. An unanswered /ws-files
 * fetch (dead socket, stalled terminal-server pod) used to hang its tool
 * call forever — the agent loop's runtime budget only checks between
 * steps, so one wedged read could strand a run in 'streaming' with no
 * persisted outcome. These per-request deadlines make the failure
 * explicit and recoverable instead.
 */
const FILE_OP_TIMEOUT_MS = 30_000;
const BINARY_WRITE_TIMEOUT_MS = 120_000;
/**
 * Command-execution budget. Matches the terminal server's own exec
 * budget (terminal-server/server.ts, timeoutMs: 120_000): the old 30s
 * web-side budget aborted a cold sandbox's first exec while the server
 * was still working, surfacing an error instead of the command's
 * output (Step 6 fix, 2026-11-14). The fetch deadline is this plus a
 * 5s grace for the response to land.
 */
export const EXEC_TIMEOUT_MS = 120_000;
/**
 * How long the reachability probe may take. Shorter than
 * FILE_OP_TIMEOUT_MS: the probe runs at transport creation (every chat
 * turn with a project), so a dead terminal server must fail fast rather
 * than stall the request for 30s.
 */
const REACHABILITY_PROBE_TIMEOUT_MS = 10_000;

/**
 * Post-image name of a porcelain rename entry `orig -> new`. Either
 * side may be C-quoted or itself contain " -> ", so the separator is
 * the first arrow OUTSIDE a quoted span (backslash escapes are skipped
 * inside quotes). Returns the remainder when no separator is found.
 */
function postRenamePath(spec: string): string {
  let inQuotes = false;
  for (let i = 0; i + 3 < spec.length; i++) {
    const ch = spec[i];
    if (inQuotes) {
      if (ch === "\\") i++;
      else if (ch === '"') inQuotes = false;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (spec.startsWith(" -> ", i)) return spec.slice(i + 4);
  }
  return spec;
}

class WorkspaceTransportImpl implements WorkspaceTransport {
  constructor(
    public readonly projectId: string,
    public readonly userId: string,
    public readonly workspaceId: string,
    public readonly workspaceRoot: string,
    public readonly operationId?: string,
  ) {}

  /** Set by createWorkspaceTransport() from the reachability probe. */
  public fileOpsReachable = true;

  /** Set by createWorkspaceTransport() from the verified project row. */
  public isStaticWorkspace = false;

  /** Round 11: see the interface field. Set on failure, cleared on success. */
  public lastCheckpointError: string | null = null;

  /**
   * Cheap reachability probe for /ws-files. Returns true when the terminal
   * server answers a root listing for this project, false on any failure
   * or timeout. Never throws — an unhealthy transport is a fact to
   * report, not an exception to propagate.
   */
  async probeReachable(timeoutMs: number): Promise<boolean> {
    try {
      const resp = await fetch(
        `${terminalBase()}/ws-files?path=${encodeURIComponent(".")}`,
        { headers: this.wsFileHeaders, signal: AbortSignal.timeout(timeoutMs) },
      );
      if (!resp.ok) return false;
      await resp.json().catch(() => null);
      return true;
    } catch {
      return false;
    }
  }

  private get token(): string {
    return createTerminalToken(this.userId, {
      workspaceId: this.workspaceId,
      projectId: this.projectId,
    }).token;
  }

  private get wsFileHeaders(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.token}`,
      "X-Workspace-Id": this.workspaceId,
    };
  }

  private wsFileHeadersFor(workspaceId: string): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${createTerminalToken(this.userId, {
        workspaceId,
        projectId: this.projectId,
      }).token}`,
      "X-Workspace-Id": workspaceId,
    };
  }

  /**
   * Heal-on-404 for the write path (round 9 fix E) and the exec path
   * (round 10). The files and preview routes have healed a
   * workspace-level 404 via ensureWorkspaceAlive since #1012, but this
   * transport — the agent's own write path, the one that saves
   * generated images — never did: a lost terminal workspace made every
   * write fail with the raw 404 ("Image generated but project save
   * failed") even while the heal machinery sat one module away. The
   * run's change-verification rode the same unhealed route through
   * exec(): a descriptor-level miss failed every git probe and the
   * run reported "Workspace unknown / 0 files" while the Files panel
   * read the same workspace fine. On a workspace-level 404, run the
   * heal ONCE and return the workspaceId to retry against (the
   * transport's own id, or the re-registered one the heal produced).
   * Returns null when the heal did not restore a live workspace —
   * the caller then surfaces the original 404. Never throws: a heal
   * failure must not mask the caller's own error.
   */
  private async healWorkspaceAfterNotFound(): Promise<string | null> {
    try {
      const { ensureWorkspaceAlive } = await import("@/lib/studio/workspace-recovery");
      const recovered = await ensureWorkspaceAlive(this.projectId, this.userId, this.workspaceId);
      if (recovered.healFailed) return null;
      return recovered.workspaceId;
    } catch {
      return null;
    }
  }

  /**
   * POST /ws-files/write with one heal-and-retry on a workspace-level
   * 404 (see healWorkspaceAfterNotFound). A file-level failure (any
   * other status, or a 404 whose body is not the workspace error) is
   * surfaced immediately, exactly as before.
   */
  private async postWsFileWrite(
    body: Record<string, unknown>,
    timeoutMs: number,
    opName: "writeFile" | "writeBinaryFile",
  ): Promise<{ saved: boolean }> {
    const attempt = (workspaceId: string) =>
      fetch(`${terminalBase()}/ws-files/write`, {
        method: "POST",
        headers: this.wsFileHeadersFor(workspaceId),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    let resp = await attempt(this.workspaceId);
    if (resp.status === 404) {
      const errText = await resp.text().catch(() => "");
      if (errText.includes("Workspace not found")) {
        const healedId = await this.healWorkspaceAfterNotFound();
        if (healedId) {
          resp = await attempt(healedId);
          if (resp.ok) return resp.json();
          const retryErr = await resp.text().catch(() => "");
          throw new Error(`${opName} failed (${resp.status}): ${retryErr}`);
        }
      }
      throw new Error(`${opName} failed (404): ${errText}`);
    }
    if (!resp.ok) {
      const err = await resp.text().catch(() => "");
      throw new Error(`${opName} failed (${resp.status}): ${err}`);
    }
    return resp.json();
  }

  // ── File operations ──

  async listFiles(path: string): Promise<{ entries: Array<{ name: string; type: string }> }> {
    const resp = await fetch(
      `${terminalBase()}/ws-files?path=${encodeURIComponent(path || ".")}`,
      { headers: this.wsFileHeaders, signal: AbortSignal.timeout(FILE_OP_TIMEOUT_MS) },
    );
    if (!resp.ok) {
      const err = await resp.text().catch(() => "");
      throw new Error(`listFiles failed (${resp.status}): ${err}`);
    }
    // Defense in depth (walk2 D3, 2026-12-19): the terminal server
    // is a separate process whose listing is not covered by the
    // www-static filter — strip secret-pattern file names here so
    // no transport can hand one to the Files UI or the model.
    return filterSecretEntries(await resp.json());
  }

  async readFile(path: string): Promise<{ content: string; size: number }> {
    return this.readWorkspaceFile(path, "utf-8");
  }

  async readBinaryFile(path: string): Promise<{ content: string; size: number }> {
    return this.readWorkspaceFile(path, "base64");
  }

  private async readWorkspaceFile(
    path: string,
    encoding: "utf-8" | "base64",
  ): Promise<{ content: string; size: number }> {
    const resp = await fetch(`${terminalBase()}/ws-files/read`, {
      method: "POST",
      headers: this.wsFileHeaders,
      body: JSON.stringify({ path, encoding }),
      signal: AbortSignal.timeout(FILE_OP_TIMEOUT_MS),
    });
    if (!resp.ok) {
      const err = await resp.text().catch(() => "");
      throw new Error(`readFile failed (${resp.status}): ${err}`);
    }
    const data = (await resp.json()) as { content: string; size: number; encoding?: string };
    if (encoding === "base64") {
      // The response must prove the bytes were actually base64-encoded —
      // a terminal build that ignores the parameter returns a utf-8
      // decode of binary data, which contains NULs/replacement chars and
      // would corrupt any downstream text-shaped storage.
      if (data.encoding !== "base64" || !isCanonicalBase64(data.content)) {
        throw new Error(
          `readBinaryFile failed for "${path}": terminal did not return base64 content`,
        );
      }
    }
    return data;
  }

  async writeFile(path: string, content: string): Promise<{ saved: boolean }> {
    return this.postWsFileWrite({ path, content }, FILE_OP_TIMEOUT_MS, "writeFile");
  }

  async writeBinaryFile(path: string, base64Content: string): Promise<{ saved: boolean }> {
    return this.postWsFileWrite(
      { path, content: base64Content, encoding: "base64" },
      BINARY_WRITE_TIMEOUT_MS,
      "writeBinaryFile",
    );
  }

  async deleteFile(path: string): Promise<{ deleted: boolean }> {
    const resp = await fetch(`${terminalBase()}/ws-files/delete`, {
      method: "POST",
      headers: this.wsFileHeaders,
      body: JSON.stringify({ path }),
      signal: AbortSignal.timeout(FILE_OP_TIMEOUT_MS),
    });
    if (!resp.ok) {
      const err = await resp.text().catch(() => "");
      throw new Error(`deleteFile failed (${resp.status}): ${err}`);
    }
    return resp.json();
  }

  async mkdir(path: string): Promise<{ created: boolean }> {
    const resp = await fetch(`${terminalBase()}/ws-files/mkdir`, {
      method: "POST",
      headers: this.wsFileHeaders,
      body: JSON.stringify({ path }),
      signal: AbortSignal.timeout(FILE_OP_TIMEOUT_MS),
    });
    if (!resp.ok) {
      const err = await resp.text().catch(() => "");
      throw new Error(`mkdir failed (${resp.status}): ${err}`);
    }
    return resp.json();
  }

  async rename(path: string, newPath: string): Promise<{ renamed: boolean }> {
    const resp = await fetch(`${terminalBase()}/ws-files/rename`, {
      method: "POST",
      headers: this.wsFileHeaders,
      body: JSON.stringify({ path, newPath }),
      signal: AbortSignal.timeout(FILE_OP_TIMEOUT_MS),
    });
    if (!resp.ok) {
      const err = await resp.text().catch(() => "");
      throw new Error(`rename failed (${resp.status}): ${err}`);
    }
    return resp.json();
  }

  // ── Command execution ──

  async exec(command: string, timeoutMs = EXEC_TIMEOUT_MS, stdin?: string, signal?: AbortSignal): Promise<ExecResult> {
    const t0 = Date.now();
    // The caller's run-cancellation signal rides the same request: an
    // abort rejects this fetch immediately AND closes the HTTP request
    // to the terminal server, which is what lets the server-side exec
    // path observe the disconnect and kill the in-flight command.
    const timeoutSignal = AbortSignal.timeout(timeoutMs + 5_000);
    const attempt = (workspaceId: string) =>
      fetch(`${terminalBase()}/internal/workspace/${workspaceId}/exec`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Service-Key": internalServiceKey(),
        },
        body: JSON.stringify({ command, userId: this.userId, timeout: timeoutMs, stdin }),
        signal: signal ? anyAbortSignal(timeoutSignal, signal) : timeoutSignal,
      });
    let resp = await attempt(this.workspaceId);
    if (resp.status === 404 || resp.status === 409) {
      const errText = await resp.text().catch(() => "");
      // Workspace-level failures only: the terminal has no descriptor
      // for this workspace (404 "Workspace not found") or holds one
      // that is not ready (409 "Workspace not ready"). Heal once and
      // retry, mirroring the write path's fix-E shape — the run's
      // change-verification probes (computeWorkspaceChange's git
      // status) ride this method, and a descriptor-level miss the
      // panel routes would heal was terminal for every probe
      // (round-10 diagnosis Q2). Every other failure is surfaced
      // untouched: the sandbox gate's fail-closed 503 and a sandbox
      // execution 500 are NOT workspace misses, and healing must
      // never become a way around the gate.
      const workspaceLevel =
        (resp.status === 404 && errText.includes("Workspace not found")) ||
        (resp.status === 409 && errText.includes("Workspace not ready"));
      if (workspaceLevel) {
        const healedId = await this.healWorkspaceAfterNotFound();
        if (healedId) {
          resp = await attempt(healedId);
          if (!resp.ok) {
            const retryErr = await resp.text().catch(() => "");
            throw new Error(`exec failed (${resp.status}): ${retryErr}`);
          }
          return this.parseExecResponse(resp, t0);
        }
      }
      throw new Error(`exec failed (${resp.status}): ${errText}`);
    }
    if (!resp.ok) {
      const err = await resp.text().catch(() => "");
      throw new Error(`exec failed (${resp.status}): ${err}`);
    }
    return this.parseExecResponse(resp, t0);
  }

  private async parseExecResponse(resp: Response, t0: number): Promise<ExecResult> {
    const data = (await resp.json()) as {
      exitCode?: number;
      exit_code?: number;
      stdout?: string;
      stderr?: string;
    };
    return {
      exitCode: data.exitCode ?? data.exit_code ?? 1,
      stdout: data.stdout ?? "",
      stderr: data.stderr ?? "",
      durationMs: Date.now() - t0,
    };
  }

  // ── Git operations ──

  async gitStatus(): Promise<GitStatusResult> {
    const result = await this.exec("git status --porcelain=v1 -b");
    // A failed status (exit 128 — dubious ownership, not a repo,
    // dead sandbox) exits nonzero with EMPTY stdout, which the
    // parser below would read as a clean tree: the workspace-change
    // evidence then reported a false "unchanged" instead of
    // "unknown", hiding the git fault (round-8 diagnosis Q2). Throw
    // so callers fall back to "unknown", exactly as gitDiff already
    // does for a failed baseline diff.
    if (result.exitCode !== 0) {
      throw new Error(
        `git status failed (exit ${result.exitCode}): ${result.stderr.slice(0, 200)}`,
      );
    }
    const lines = result.stdout.trim().split("\n").filter(Boolean);
    const branchLine = lines[0] || "";
    const branch = branchLine.replace(/^## /, "").replace(/\.\.\..*$/, "").trim() || "main";

    const staged: Array<{ path: string; status: string }> = [];
    const modified: Array<{ path: string; status: string }> = [];
    const untracked: string[] = [];

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      const index = line[0] || " ";
      const workDir = line[1] || " ";
      // Porcelain quotes paths with non-ASCII/special bytes the same way
      // diff headers do — decode so downstream path comparisons see the
      // real name. Only RENAME entries carry "orig -> new"; either side
      // may be quoted or itself contain " -> ", so the separator is the
      // first arrow OUTSIDE quotes. The post-image name is the changed
      // path.
      let filePath = line.slice(3);
      if (index === "R" || workDir === "R") filePath = postRenamePath(filePath);
      filePath = unquoteGitPath(filePath);

      if (index === "?" && workDir === "?") {
        untracked.push(filePath);
      } else {
        const entry = { path: filePath, status: `${index}${workDir}` };
        if (index !== " " && index !== "?") {
          staged.push(entry);
        } else {
          modified.push(entry);
        }
      }
    }

    const aheadMatch = branchLine.match(/ahead (\d+)/);
    const behindMatch = branchLine.match(/behind (\d+)/);

    return {
      branch,
      ahead: aheadMatch ? parseInt(aheadMatch[1], 10) : 0,
      behind: behindMatch ? parseInt(behindMatch[1], 10) : 0,
      staged,
      modified,
      untracked,
      clean: staged.length === 0 && modified.length === 0 && untracked.length === 0,
    };
  }

  async gitDiff(options?: { staged?: boolean; path?: string; untracked?: boolean; base?: string }): Promise<{ diff: string }> {
    // `git diff` omits untracked files. Compare each requested untracked
    // path against /dev/null so newly-created files appear in the same real
    // unified diff as tracked edits. The path came from git status, not the
    // model, and is still passed as a single quoted shell argument.
    if (options?.untracked && options.path) {
      const safePath = JSON.stringify(options.path);
      const result = await this.exec(`git diff --no-index -- /dev/null ${safePath}`);
      return { diff: result.stdout };
    }

    const parts = ["git diff"];
    if (options?.base) {
      // A diff baseline must be a commit-ish hex SHA — refuse anything else
      // rather than silently producing a diff against HEAD, which would
      // change what the evidence claims without telling the caller.
      if (!/^[0-9a-f]{7,40}$/i.test(options.base)) {
        throw new Error("gitDiff base must be a git SHA");
      }
      parts.push(options.base);
    }
    if (options?.staged) parts.push("--staged");
    if (options?.path) parts.push(`-- ${options.path}`);
    const result = await this.exec(parts.join(" "));
    // A failed baseline diff exits nonzero with EMPTY stdout — indistinguishable
    // from "no changes" unless the exit code is checked. An unreachable baseline
    // must surface as a failure so callers fall back instead of reporting a
    // false "unchanged".
    if (options?.base && result.exitCode !== 0) {
      throw new Error(`git diff ${options.base} failed (exit ${result.exitCode}): ${result.stderr.slice(0, 200)}`);
    }
    return { diff: result.stdout };
  }

  async gitLog(options?: { maxCount?: number }): Promise<{ commits: Array<{ sha: string; message: string; author: string; date: string }> }> {
    const count = options?.maxCount ?? 10;
    const result = await this.exec(
      `git log --pretty=format:"%H|%an|%ad|%s" --date=short -${count}`,
    );
    const commits = result.stdout.trim().split("\n").filter(Boolean).map((line) => {
      const [sha, author, date, ...msgParts] = line.split("|");
      return { sha, author, date, message: msgParts.join("|") };
    });
    return { commits };
  }

  async gitCommit(message: string, files?: string[]): Promise<{ committed: boolean; sha?: string }> {
    if (files && files.length > 0) {
      await this.exec(`git add ${files.map((f) => `"${f}"`).join(" ")}`);
    } else {
      await this.exec("git add -A");
    }
    const result = await this.exec("git commit --file=-", 30_000, message);
    if (result.exitCode !== 0) {
      return { committed: false };
    }
    const shaResult = await this.exec("git rev-parse HEAD");
    return { committed: true, sha: shaResult.stdout.trim() };
  }

  // ── Search ──

  async searchCode(query: string, options?: { glob?: string; maxResults?: number }): Promise<SearchResult> {
    const max = options?.maxResults ?? 50;
    const parts = ["rg", "--line-number", "--no-heading", "--max-count", String(max)];
    if (options?.glob) parts.push(`--glob "${options.glob}"`);
    parts.push(`"${query.replace(/"/g, '\\"')}"`);
    const result = await this.exec(parts.join(" "));

    const results = result.stdout.trim().split("\n").filter(Boolean).map((line) => {
      const colonIdx = line.indexOf(":");
      const secondColon = line.indexOf(":", colonIdx + 1);
      return {
        file: line.slice(0, colonIdx),
        line: parseInt(line.slice(colonIdx + 1, secondColon), 10) || 0,
        content: line.slice(secondColon + 1),
      };
    });

    return { results };
  }

  // ── Package discovery ──

  async discoverPackageInfo(): Promise<ProjectPackageInfo> {
    // Detect package manager
    let packageManager = "npm";
    const pnpmCheck = await this.exec("test -f pnpm-lock.yaml && echo yes || echo no");
    if (pnpmCheck.stdout.trim() === "yes") {
      packageManager = "pnpm";
    } else {
      const yarnCheck = await this.exec("test -f yarn.lock && echo yes || echo no");
      if (yarnCheck.stdout.trim() === "yes") {
        packageManager = "yarn";
      }
    }

    // Read package.json
    let scripts: Record<string, string> = {};
    let hasPackageJson = false;
    try {
      const { content } = await this.readFile("package.json");
      const pkg = JSON.parse(content);
      scripts = pkg.scripts ?? {};
      hasPackageJson = true;
    } catch {
      // No package.json — return defaults
    }

    return {
      packageManager,
      scripts,
      hasPackageJson,
      hasTypecheck: "typecheck" in scripts || "tsc" in scripts,
      hasLint: "lint" in scripts,
      hasBuild: "build" in scripts,
      hasTest: "test" in scripts || "test:unit" in scripts,
    };
  }

  async runCheck(
    checkId: "build" | "typecheck" | "lint" | "test",
    packageInfo?: ProjectPackageInfo,
  ): Promise<ExecResult> {
    const info = packageInfo ?? await this.discoverPackageInfo();
    const cmd = checkCommandForWorkspace(checkId, info);
    if (!cmd) {
      return {
        exitCode: 0,
        stdout: `No ${checkId} script found — skipping.`,
        stderr: "",
        durationMs: 0,
      };
    }

    return this.exec(cmd, 120_000);
  }

  // ── Patch (read → search/replace → write) ──

  async applyPatch(path: string, patches: PatchOperation[]): Promise<{ applied: boolean }> {
    const { content } = await this.readFile(path);
    const { updated } = applyPatchesToContent(path, content, patches);
    if (updated === content) return { applied: true };
    await this.writeFile(path, updated);
    return { applied: true };
  }

  // ── Preview ──

  async startPreview(packageManager?: string): Promise<PreviewStartResult> {
    const resp = await fetch(
      `${terminalBase()}/internal/workspace/${this.workspaceId}/preview/start`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Service-Key": internalServiceKey(),
        },
        body: JSON.stringify({ userId: this.userId, packageManager }),
        signal: AbortSignal.timeout(65_000),
      },
    );
    if (!resp.ok) {
      const err = await resp.text().catch(() => "Unknown error");
      throw new Error(`Preview start failed (${resp.status}): ${err}`);
    }
    return resp.json() as Promise<PreviewStartResult>;
  }

  async getPreviewStatus(): Promise<PreviewStatusResult> {
    const resp = await fetch(
      `${terminalBase()}/internal/workspace/${this.workspaceId}/preview/status?userId=${encodeURIComponent(this.userId)}`,
      {
        headers: { "X-Internal-Service-Key": internalServiceKey() },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!resp.ok) {
      const err = await resp.text().catch(() => "Unknown error");
      throw new Error(`Preview status failed (${resp.status}): ${err}`);
    }
    return resp.json() as Promise<PreviewStatusResult>;
  }

  async stopPreview(): Promise<PreviewStopResult> {
    const resp = await fetch(
      `${terminalBase()}/internal/workspace/${this.workspaceId}/preview/stop`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Service-Key": internalServiceKey(),
        },
        body: JSON.stringify({ userId: this.userId }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!resp.ok && resp.status !== 404) {
      const err = await resp.text().catch(() => "Unknown error");
      throw new Error(`Preview stop failed (${resp.status}): ${err}`);
    }
    return { workspaceId: this.workspaceId, status: "stopped" };
  }

  // ── Checkpoint ──

  async createCheckpointBeforeMutation(label: string): Promise<CheckpointInfo | null> {
    // Static workspaces are gitless by design (Gate 1): there is no
    // repository to checkpoint into. Return null WITHOUT recording
    // lastCheckpointError — "not applicable", not "failed" — so run
    // settlement stays on its gitless path (the volume-listing
    // read-back fallback verifies the run's declared changes) instead
    // of attaching a git failure to a build that actually succeeded.
    if (this.isStaticWorkspace) {
      this.lastCheckpointError = null;
      return null;
    }
    try {
      const checkpoint = await createWorkspaceCheckpoint({
        projectId: this.projectId,
        userId: this.userId,
        workspaceId: this.workspaceId,
        label,
      });
      this.lastCheckpointError = null;
      return checkpoint;
    } catch (err) {
      // Round 11: record WHY instead of swallowing to a silent null —
      // the run settlement surfaces this in workspace_change.unknownReason.
      this.lastCheckpointError = err instanceof Error ? err.message : String(err);
      return null;
    }
  }
}

// ─── www-hosted static transport (Option B) ─────────────────────────

/**
 * WorkspaceTransport backed by the www file store instead of the
 * terminal server. Used when a project's workspace is www-hosted
 * (static-template managed projects): every file operation is served
 * from project_files by www-static-workspace.ts, so the agent's
 * build loop works with the terminal service asleep.
 *
 * Honest limits, mirroring the gitless static terminal workspace:
 * there is no Git repository (checkpoints are not applicable and
 * return null without an error, exactly like the static terminal
 * path), no command execution (exec reports a failed result with the
 * reason instead of pretending), and no dev server — the static
 * preview is served by the www preview routes, so preview start
 * reports ready against that serving path.
 */
class WwwStaticWorkspaceTransport implements WorkspaceTransport {
  public fileOpsReachable = true;
  public isStaticWorkspace = true;
  public lastCheckpointError: string | null = null;

  constructor(
    public readonly projectId: string,
    public readonly userId: string,
    public readonly workspaceId: string,
    public readonly workspaceRoot: string,
    public readonly operationId?: string,
  ) {}

  /** The store answering a root listing is the reachability proof. */
  async probeReachable(): Promise<boolean> {
    try {
      await listWwwStaticFiles(this.projectId, ".");
      return true;
    } catch {
      return false;
    }
  }

  private rethrow(err: unknown, op: string): never {
    if (err instanceof WwwStaticFileError) {
      throw new Error(`${op} failed (${err.status}): ${err.message}`);
    }
    throw err;
  }

  async listFiles(path: string): Promise<{ entries: Array<{ name: string; type: string }> }> {
    try {
      const { entries } = await listWwwStaticFiles(this.projectId, path || ".");
      // Defense in depth (walk2 D3, 2026-12-19): listWwwStaticFiles
      // already filters secret-pattern names; run the shared filter
      // anyway so both transports guarantee the same contract.
      return filterSecretEntries({ entries });
    } catch (err) {
      return this.rethrow(err, "listFiles");
    }
  }

  async readFile(path: string): Promise<{ content: string; size: number }> {
    try {
      const file = await readWwwStaticFile(this.projectId, path, "utf-8");
      return { content: file.content, size: file.size };
    } catch (err) {
      return this.rethrow(err, "readFile");
    }
  }

  async readBinaryFile(path: string): Promise<{ content: string; size: number }> {
    try {
      const file = await readWwwStaticFile(this.projectId, path, "base64");
      return { content: file.content, size: file.size };
    } catch (err) {
      return this.rethrow(err, "readBinaryFile");
    }
  }

  async writeFile(path: string, content: string): Promise<{ saved: boolean }> {
    try {
      const result = await writeWwwStaticFile(this.projectId, path, content, "utf-8");
      return { saved: result.saved };
    } catch (err) {
      return this.rethrow(err, "writeFile");
    }
  }

  async writeBinaryFile(path: string, base64Content: string): Promise<{ saved: boolean }> {
    try {
      const result = await writeWwwStaticFile(this.projectId, path, base64Content, "base64");
      return { saved: result.saved };
    } catch (err) {
      return this.rethrow(err, "writeBinaryFile");
    }
  }

  async deleteFile(path: string): Promise<{ deleted: boolean }> {
    try {
      const result = await deleteWwwStaticPath(this.projectId, path);
      return { deleted: result.deleted };
    } catch (err) {
      return this.rethrow(err, "deleteFile");
    }
  }

  async mkdir(path: string): Promise<{ created: boolean }> {
    try {
      const result = await mkdirWwwStaticPath(this.projectId, path);
      return { created: result.created };
    } catch (err) {
      return this.rethrow(err, "mkdir");
    }
  }

  async rename(path: string, newPath: string): Promise<{ renamed: boolean }> {
    try {
      const result = await renameWwwStaticPath(this.projectId, path, newPath);
      return { renamed: result.renamed };
    } catch (err) {
      return this.rethrow(err, "rename");
    }
  }

  async exec(command: string): Promise<ExecResult> {
    return {
      exitCode: 1,
      stdout: "",
      stderr:
        `Command execution is not available for www-hosted static workspaces ` +
        `(no terminal service): ${command.slice(0, 120)}`,
      durationMs: 0,
    };
  }

  async gitStatus(): Promise<GitStatusResult> {
    // No repository exists — throw so callers fall back to "unknown",
    // exactly as a failed git status does on the terminal path.
    throw new Error("git status is not available for www-hosted static workspaces (no repository)");
  }

  async gitDiff(): Promise<{ diff: string }> {
    return { diff: "" };
  }

  async gitLog(): Promise<{ commits: Array<{ sha: string; message: string; author: string; date: string }> }> {
    return { commits: [] };
  }

  async gitCommit(): Promise<{ committed: boolean; sha?: string }> {
    return { committed: false };
  }

  async searchCode(
    query: string,
    options?: { glob?: string; maxResults?: number },
  ): Promise<SearchResult> {
    const max = options?.maxResults ?? 50;
    const results: SearchResult["results"] = [];
    const paths = await listAllWwwStaticPaths(this.projectId);
    for (const path of paths) {
      if (results.length >= max) break;
      if (path.startsWith(".litt/")) continue;
      const file = await readWwwStaticFile(this.projectId, path, "utf-8").catch(() => null);
      if (!file) continue;
      const lines = file.content.split("\n");
      for (let i = 0; i < lines.length && results.length < max; i++) {
        if (lines[i].includes(query)) {
          results.push({ file: path, line: i + 1, content: lines[i] });
        }
      }
    }
    return { results };
  }

  async discoverPackageInfo(): Promise<ProjectPackageInfo> {
    let scripts: Record<string, string> = {};
    let hasPackageJson = false;
    try {
      const { content } = await this.readFile("package.json");
      const pkg = JSON.parse(content) as { scripts?: Record<string, string> };
      scripts = pkg.scripts ?? {};
      hasPackageJson = true;
    } catch {
      // No package.json — a static workspace has no toolchain.
    }
    return {
      packageManager: "npm",
      scripts,
      hasPackageJson,
      hasTypecheck: "typecheck" in scripts || "tsc" in scripts,
      hasLint: "lint" in scripts,
      hasBuild: "build" in scripts,
      hasTest: "test" in scripts || "test:unit" in scripts,
    };
  }

  async runCheck(
    checkId: QualityCheckId,
    packageInfo?: ProjectPackageInfo,
  ): Promise<ExecResult> {
    const info = packageInfo ?? (await this.discoverPackageInfo());
    const cmd = checkCommandForWorkspace(checkId, info);
    if (!cmd) {
      return {
        exitCode: 0,
        stdout: `No ${checkId} script found — skipping.`,
        stderr: "",
        durationMs: 0,
      };
    }
    return this.exec(cmd);
  }

  async applyPatch(path: string, patches: PatchOperation[]): Promise<{ applied: boolean }> {
    const { content } = await this.readFile(path);
    const { updated } = applyPatchesToContent(path, content, patches);
    if (updated === content) return { applied: true };
    await this.writeFile(path, updated);
    return { applied: true };
  }

  async createCheckpointBeforeMutation(): Promise<CheckpointInfo | null> {
    // Gitless by design: not applicable, not a failure — same posture
    // as the static terminal transport.
    this.lastCheckpointError = null;
    return null;
  }

  async startPreview(): Promise<PreviewStartResult> {
    // Static previews are served by the www preview routes from the
    // same store; there is no dev server to start.
    return {
      workspaceId: this.workspaceId,
      status: "ready",
      port: 0,
      framework: "static",
      command: "",
      startedAt: Date.now(),
      error: null,
    };
  }

  async getPreviewStatus(): Promise<PreviewStatusResult> {
    return {
      status: "ready",
      port: null,
      framework: "static",
      command: null,
      startedAt: null,
      lastHealthCheck: Date.now(),
      error: null,
      errorCode: null,
      logs: [],
    };
  }

  async stopPreview(): Promise<PreviewStopResult> {
    return { workspaceId: this.workspaceId, status: "stopped" };
  }
}
