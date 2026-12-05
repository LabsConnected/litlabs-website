/**
 * Shared local service management — types.
 *
 * ONE architecture for "is the dependency LiTT needs actually running,
 * and if not, start it silently". Every managed service is a declarative
 * definition (probe + start strategies); the manager owns dedupe
 * (single-flight + lockfile + cooldown), recursion guards, and honest
 * status reporting. Scheduled tasks, startup scripts, and the CLI all
 * call THIS manager — nobody maintains a competing launcher.
 */

export type ServiceId = "ollama" | "litt-bridge";

/** What ensureService() concluded. */
export type EnsureState =
  /** Probe passed — an existing healthy service was reused, nothing spawned. */
  | "healthy"
  /** Probe failed, start() succeeded, and the post-start probe passed. */
  | "started"
  /** Start() was invoked and the service is still coming up (probe pending). */
  | "starting"
  /** Another process holds the ensure lock — a start is already in flight. */
  | "in-flight"
  /** A recent start attempt failed; cooldown suppresses immediate retries. */
  | "cooldown"
  /** This platform cannot manage the service. */
  | "unsupported"
  /** LITT_SERVICE_MANAGER=1 — this process is itself a service child. */
  | "guarded"
  /** Auto-ensure disabled (LITT_SERVICE_ENSURE=0) or service not auto. */
  | "disabled"
  /** Probe failed and no start strategy succeeded. */
  | "unavailable";

export interface ServiceProbeResult {
  healthy: boolean;
  /** Human-readable evidence: endpoint, route tier, state file, pid. */
  detail: string;
}

export interface ServiceStartResult {
  ok: boolean;
  detail: string;
  pid?: number;
}

/** Injectable runtime — tests substitute fakes; production uses real OS. */
export interface ServiceContext {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** HTTP fetch for health probes. */
  fetchImpl?: typeof fetch;
  /** Async spawn for detached/hidden service launches. */
  spawnImpl?: ServiceSpawn;
  /** Sync spawn for short probes (schtasks, tasklist). */
  spawnSyncImpl?: ServiceSpawnSync;
  /** File-existence check (tests inject a fake FS). */
  existsImpl?: (path: string) => boolean;
  /** Read a small text file; null when absent/unreadable. */
  readFileImpl?: (path: string) => string | null;
  /** User profile dir (defaults to os.homedir()); tests inject a temp dir. */
  homeDir?: string;
  localAppData?: string;
  /** Clock, injectable for cooldown/lockfile tests. */
  now?: () => number;
}

export type ServiceSpawn = (
  cmd: string,
  args: string[],
  opts: {
    cwd?: string;
    detached: boolean;
    stdio: "ignore";
    shell: false;
    windowsHide: boolean;
    env?: NodeJS.ProcessEnv;
  },
) => { pid?: number; unref(): void };

export type ServiceSpawnSync = (
  cmd: string,
  args: string[],
) => { stdout: string; status: number | null; error?: Error } | null;

export interface ManagedService {
  id: ServiceId;
  title: string;
  /** What breaks / what needs it. */
  requiredFor: string;
  /** Platforms where start() can actually launch the service. */
  platforms: readonly NodeJS.Platform[];
  /**
   * Whether `litt` may ensure this automatically when a code path finds
   * it missing. Bridge is NOT auto — it is only needed for device
   * connectivity, not local chat — so it requires explicit
   * `litt services ensure litt-bridge` or LITT_ENSURE_BRIDGE=1.
   */
  autoEnsure: boolean;
  probe(ctx: ServiceContext): Promise<ServiceProbeResult>;
  start(ctx: ServiceContext): Promise<ServiceStartResult>;
}

export interface EnsureResult {
  id: ServiceId;
  state: EnsureState;
  detail: string;
  elapsedMs: number;
  pid?: number;
}

export interface ServiceStatusEntry {
  id: ServiceId;
  title: string;
  requiredFor: string;
  platformSupported: boolean;
  autoEnsure: boolean;
  healthy: boolean;
  detail: string;
}
