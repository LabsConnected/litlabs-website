/**
 * Regression: a background restart must never create a visible console.
 *
 * The old path used `spawn(command, { shell: true, detached: true })`. The
 * detached cmd.exe had no console, so its console child (node.exe) was given
 * a brand-new visible window titled with the executable path.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { planRestartSpawn, splitWindowsCommandLine } from "../lib/restart-spawn.js";

describe("splitWindowsCommandLine", () => {
  it("splits a plain command", () => {
    expect(splitWindowsCommandLine("node server.js --port 3100")).toEqual([
      "node",
      "server.js",
      "--port",
      "3100",
    ]);
  });

  it("keeps quoted paths with spaces together", () => {
    const cmd = '"C:/Program Files/nodejs/node.exe" "C:/a b/x.mjs" --port 3100';
    expect(splitWindowsCommandLine(cmd)).toEqual([
      "C:/Program Files/nodejs/node.exe",
      "C:/a b/x.mjs",
      "--port",
      "3100",
    ]);
  });

  it("keeps empty quoted arguments", () => {
    expect(splitWindowsCommandLine('a "" b')).toEqual(["a", "", "b"]);
  });

  it("applies the backslash-before-quote rule", () => {
    expect(splitWindowsCommandLine('"say \\"hi\\""')).toEqual(['say "hi"']);
    expect(splitWindowsCommandLine("C:\\dir\\ x")).toEqual(["C:\\dir\\", "x"]);
  });
});

describe("planRestartSpawn", () => {
  it("spawns a normal executable directly: no shell, detached, argv preserved", () => {
    const plan = planRestartSpawn("C:/nvm4w/nodejs/node.exe app.mjs --port 3100", "win32");
    expect(plan).toMatchObject({
      file: "C:/nvm4w/nodejs/node.exe",
      args: ["app.mjs", "--port", "3100"],
      shell: false,
      detached: true,
      windowsHide: true,
    });
  });

  it("never combines a detached child with a shell", () => {
    const plan = planRestartSpawn("C:/nvm4w/nodejs/node.exe app.mjs", "win32");
    expect(plan.shell).toBe(false);
    if (plan.detached) expect(plan.shell).toBe(false);
  });

  it("runs .cmd/.bat shims attached and hidden (no new console)", () => {
    const plan = planRestartSpawn('C:/tools/run.cmd a "b c"', "win32");
    expect(plan.file).toBe(process.env.ComSpec ?? "cmd.exe");
    expect(plan.detached).toBe(false);
    expect(plan.shell).toBe(false);
    expect(plan.windowsHide).toBe(true);
    expect(plan.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(plan.args[3]).toContain('"C:/tools/run.cmd"');
    expect(plan.args[3]).toContain('"b c"');
    expect(plan.windowsVerbatimArguments).toBe(true);
  });

  it("keeps the direct-spawn rule off Windows too", () => {
    const plan = planRestartSpawn("node server.js", "linux");
    expect(plan).toMatchObject({ file: "node", args: ["server.js"], shell: false, detached: true });
  });

  it("regression guard: nexus.ts contains no shell:true spawn", () => {
    const src = readFileSync(new URL("../commands/nexus.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/shell:\s*true/);
  });
});
