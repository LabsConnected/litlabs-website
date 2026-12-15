import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";

export type FileServiceHealth =
  | { readiness: "ready"; reason: null }
  | { readiness: "not_ready"; reason: "service_not_configured" | "workspace_unavailable" };

type Input = {
  workspaceRoot: string;
  authConfigured: boolean;
  internalServiceConfigured: boolean;
};
const unavailable: FileServiceHealth = { readiness: "not_ready", reason: "workspace_unavailable" };

/** Process-level probe only: no writes, project access, sandbox, or Docker launch. */
async function inspectRoot(workspaceRoot: string): Promise<FileServiceHealth> {
  try {
    if ((await stat(workspaceRoot)).isDirectory()) {
      await access(workspaceRoot, constants.R_OK | constants.W_OK | constants.X_OK);
      return { readiness: "ready", reason: null };
    }
  } catch {
    // Do not expose paths or operating-system errors on public health.
  }
  return unavailable;
}

/** Coalesce overlapping requests; do not let a stalled mount hold public health open. */
export function createFileServiceHealthProbe(
  inspect: (workspaceRoot: string) => Promise<FileServiceHealth> = inspectRoot,
  deadlineMs = 750,
) {
  let pending: { root: string; response: Promise<FileServiceHealth> } | undefined;
  return (input: Input): Promise<FileServiceHealth> => {
    if (!input.authConfigured || !input.internalServiceConfigured || !input.workspaceRoot.trim()) {
      return Promise.resolve({ readiness: "not_ready", reason: "service_not_configured" });
    }
    if (pending) {
      return pending.root === input.workspaceRoot ? pending.response : Promise.resolve(unavailable);
    }
    let timer: ReturnType<typeof setTimeout>;
    const probe = Promise.resolve().then(() => inspect(input.workspaceRoot))
      .catch(() => unavailable).finally(() => { pending = undefined; clearTimeout(timer); });
    const response = Promise.race([
      probe,
      new Promise<FileServiceHealth>((resolve) => { timer = setTimeout(() => resolve(unavailable), deadlineMs); }),
    ]);
    pending = { root: input.workspaceRoot, response };
    return response;
  };
}

export const probeFileServiceHealth = createFileServiceHealthProbe();
