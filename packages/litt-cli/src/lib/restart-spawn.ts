/**
 * Restart spawn planning.
 *
 * Regression: NEXUS used `spawn(command, { shell: true, detached: true })`.
 * libuv marks a detached child DETACHED_PROCESS, so cmd.exe ran with no
 * console; when cmd.exe then started node.exe (a console app), Windows
 * allocated a *new visible console* titled with the executable path. A
 * maximized "C:\nvm4w\nodejs\node.exe" window appeared from a background
 * restart.
 *
 * Rule: a background restart never goes through a detached shell.
 *   - Normal executables are spawned directly (argv preserved, no console).
 *   - .cmd/.bat shims need cmd.exe, so they are spawned attached and hidden;
 *     they inherit the CLI console instead of allocating a new one.
 */

import { needsCmdShell, whichSync } from "./which.js";

export interface RestartSpawn {
  file: string;
  args: string[];
  /** Never true: a shell is only used attached for .cmd/.bat shims. */
  shell: false;
  detached: boolean;
  windowsHide: true;
  windowsVerbatimArguments?: boolean;
}

/**
 * Split a Windows command line with CommandLineToArgvW quoting rules:
 * whitespace separates, double quotes group, and backslashes before a quote
 * follow the 2n / 2n+1 rule.
 */
export function splitWindowsCommandLine(command: string): string[] {
  const out: string[] = [];
  let current = "";
  let inQuotes = false;
  let hasToken = false;
  const push = (): void => {
    if (hasToken) out.push(current);
    current = "";
    hasToken = false;
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === "\\") {
      let slashes = 0;
      while (command[i] === "\\") {
        slashes++;
        i++;
      }
      if (command[i] === '"') {
        current += "\\".repeat(Math.floor(slashes / 2));
        if (slashes % 2 === 1) {
          // Literal quote. Step back so the loop lands on the next character
          // instead of skipping it.
          current += '"';
          hasToken = true;
          i--;
          continue;
        }
        // An even count leaves the quote to toggle quoting below.
      } else {
        current += "\\".repeat(slashes);
        i--;
        hasToken = true;
        continue;
      }
    }
    const c = command[i];
    if (c === '"') {
      inQuotes = !inQuotes;
      hasToken = true;
      continue;
    }
    if (!inQuotes && (c === " " || c === "\t")) {
      push();
      continue;
    }
    current += c;
    hasToken = true;
  }
  push();
  return out;
}

/** Quote one argument for cmd.exe's /c string. */
function quoteForCmd(arg: string): string {
  if (arg === "") return '""';
  if (!/[\s"&|<>^]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

export function planRestartSpawn(
  command: string,
  platform: NodeJS.Platform = process.platform,
): RestartSpawn {
  const tokens = splitWindowsCommandLine(command);
  const rawExe = tokens[0] ?? "";
  const args = tokens.slice(1);

  if (!rawExe) {
    throw new Error("empty command");
  }

  if (platform !== "win32") {
    return { file: rawExe, args, shell: false, detached: true, windowsHide: true };
  }

  const hasPath = rawExe.includes("\\") || rawExe.includes("/");
  const resolved = hasPath ? rawExe : (whichSync(rawExe, { platform }) ?? rawExe);

  if (needsCmdShell(resolved, platform)) {
    return {
      file: process.env.ComSpec ?? "cmd.exe",
      args: ["/d", "/s", "/c", [`"${resolved}"`, ...args.map(quoteForCmd)].join(" ")],
      shell: false,
      // Attached on purpose: inheriting the console prevents a new window.
      detached: false,
      windowsHide: true,
      windowsVerbatimArguments: true,
    };
  }

  return { file: resolved, args, shell: false, detached: true, windowsHide: true };
}
