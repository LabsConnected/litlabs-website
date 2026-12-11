/**
 * Async command execution — the promise-returning twin of `exec()`.
 *
 * Why a separate module: `exec()` uses spawnSync, which blocks the event
 * loop for the whole child lifetime. `litt pc status` used to pay every
 * probe one after another (≈19 s) because of exactly that. With this
 * variant the PowerShell system query, the scheduled-task query, the
 * Ollama HTTP probe and the Tailscale CLI call all run concurrently, so
 * total latency is the slowest probe instead of the sum.
 *
 * Contract matches exec(): never throws, never rejects, exitCode 124 on
 * timeout, 127 when the spawn itself failed.
 */

import { spawn } from "node:child_process";

export interface ExecResult {
  stdout: string;
  stderr: string;
  combined: string;
  exitCode: number;
}

const MAX_BUFFER = 10 * 1024 * 1024;

export function execAsync(
  cmd: string,
  options: { cwd?: string; timeout?: number } = {},
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const timeout = options.timeout ?? 15_000;
    const isWin = process.platform === "win32";

    let child;
    try {
      child = isWin
        ? spawn(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              `${cmd}\nif ($LASTEXITCODE -ne $null) { exit $LASTEXITCODE }`,
            ],
            { cwd: options.cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
          )
        : spawn(cmd, { cwd: options.cwd, shell: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      resolve({ stdout: "", stderr: message, combined: message, exitCode: 127 });
      return;
    }

    let out = "";
    let err = "";
    let settled = false;

    const finish = (code: number, extraStderr?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = out.trim();
      const stderr = (extraStderr ?? err).trim();
      resolve({
        stdout,
        stderr,
        combined: [stdout, stderr].filter(Boolean).join("\n"),
        exitCode: code,
      });
    };

    const timer = setTimeout(() => {
      child.kill();
      finish(124, "Command timed out");
    }, timeout);

    child.stdout?.on("data", (d: Buffer | string) => {
      out += d.toString();
      if (out.length > MAX_BUFFER) child.kill();
    });
    child.stderr?.on("data", (d: Buffer | string) => {
      err += d.toString();
    });
    child.on("error", (e: Error) => finish(127, err || e.message));
    child.on("close", (code: number | null) => finish(code ?? 1));
  });
}
