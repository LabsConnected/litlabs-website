/**
 * clipboard — read the OS clipboard for paste that the terminal cannot
 * deliver itself.
 *
 * Why this exists: the cockpit enables mouse reporting so the wheel can
 * scroll the transcript. That has a cost — with mouse reporting on, a
 * right-click is delivered to the app as a mouse event instead of being
 * turned into the terminal's paste keystroke, so right-click paste stopped
 * working. The mirror problem is Termux, where the on-screen paste flow is
 * unreliable inside a full-screen TUI.
 *
 * The fix is to do the paste ourselves: read the clipboard with the
 * platform's own tool and inject it as bracketed-paste text. Every
 * platform path is a separate, short-lived process with a hard timeout —
 * a missing or hung clipboard tool returns "" and nothing happens, which is
 * exactly the old behavior.
 */

import { execFile } from "node:child_process";

export interface ClipboardCommand {
  cmd: string;
  args: string[];
}

/** Clipboard read commands in priority order for this platform. */
export function clipboardCommands(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): ClipboardCommand[] {
  const termux = platform === "android"
    || !!env.TERMUX_VERSION
    || (env.PREFIX ?? "").includes("com.termux");
  if (termux) return [{ cmd: "termux-clipboard-get", args: [] }];
  if (platform === "win32") {
    return [{
      cmd: "powershell",
      args: ["-NoProfile", "-NonInteractive", "-Command", "Get-Clipboard -Raw"],
    }];
  }
  if (platform === "darwin") return [{ cmd: "pbpaste", args: [] }];
  return [
    { cmd: "wl-paste", args: ["-n"] },
    { cmd: "xclip", args: ["-selection", "clipboard", "-o"] },
    { cmd: "xsel", args: ["--clipboard", "--output"] },
  ];
}

/**
 * Clipboard payload → composer payload.
 *
 * Trailing newline is dropped (clipboard tools and shells add one; a paste
 * that silently appends a blank line is worse than one that doesn't), NULs
 * are stripped, and Windows' CRLF becomes LF. Interior newlines are
 * preserved — multiline paste is the point.
 */
export function normalizeClipboardText(raw: string): string {
  const text = raw.replace(/\0/g, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return text.replace(/\n+$/, "");
}

const CLIPBOARD_TIMEOUT_MS = 4000;
const CLIPBOARD_MAX_BYTES = 1024 * 1024;

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { encoding: "utf8", timeout: CLIPBOARD_TIMEOUT_MS, maxBuffer: CLIPBOARD_MAX_BYTES, windowsHide: true },
      (err, stdout) => {
        if (err) resolve("");
        else resolve(typeof stdout === "string" ? stdout : "");
      },
    );
  });
}

/**
 * Read the clipboard. Never throws and never waits longer than the
 * per-command timeout: an unavailable clipboard is "" — the caller then
 * simply pastes nothing.
 */
export async function readClipboard(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  for (const { cmd, args } of clipboardCommands(platform, env)) {
    const out = await run(cmd, args);
    if (out) return normalizeClipboardText(out);
  }
  return "";
}
