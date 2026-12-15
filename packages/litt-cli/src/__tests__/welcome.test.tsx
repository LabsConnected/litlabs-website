/**
 * Welcome — the minimal, redesigned idle screen (2026-12-06).
 *
 * Replaces the oversized pixel-art tree + bordered panel + duplicated
 * project/branch text with just a (optionally personalized) prompt and
 * a nav strip of commands that actually exist. Mounted with Ink's own
 * render() against in-memory streams — same technique as
 * local-interactive-cockpit.test.tsx — since Welcome has no session/
 * network dependency to mock.
 */
import React from "react";
import { PassThrough } from "node:stream";
import { render } from "ink";
import { describe, it, expect } from "vitest";
import { Welcome } from "../ink/shell/welcome.js";
import { DEFAULT_ACTIONS } from "../ink/command-palette.js";

const ESC = String.fromCharCode(0x1b);
const stripAnsi = (s: string) =>
  s
    .replace(new RegExp(`${ESC}\\][^\\u0007]*\\u0007`, "g"), "")
    .replace(new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g"), "");

function renderOnce(el: React.ReactElement): string {
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (v: boolean) => void; ref?: () => void; unref?: () => void; };
  stdin.isTTY = true; stdin.setRawMode = () => {}; stdin.ref = () => {}; stdin.unref = () => {};
  let out = "";
  const stdout = new PassThrough() as PassThrough & { columns?: number; rows?: number; isTTY?: boolean; };
  stdout.columns = 100; stdout.rows = 30; stdout.isTTY = true;
  stdout.on("data", (c: Buffer) => { out += c.toString(); });

  const instance = render(el, {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
    interactive: true,
  });
  instance.unmount();
  stdin.end();
  return stripAnsi(out);
}

describe("Welcome — content", () => {
  it("shows the prompt and nav with no authEmail (no personalized greeting)", () => {
    const out = renderOnce(<Welcome />);
    expect(out).toContain("What do you want to build?");
    expect(out).not.toMatch(/Good morning|Good afternoon|Good evening|Working late/);
  });

  it("derives and shows a personalized greeting from authEmail", () => {
    const out = renderOnce(<Welcome authEmail="larry.b@gmail.com" />);
    expect(out).toContain("Larry B");
    expect(out).toMatch(/Good morning|Good afternoon|Good evening|Working late/);
  });

  it("every nav entry is a real, existing slash command", () => {
    const out = renderOnce(<Welcome />);
    const realCommandIds = new Set(DEFAULT_ACTIONS.map((c) => c.id));
    for (const cmd of ["/menu", "/status", "/model", "/diff", "/help"]) {
      expect(realCommandIds.has(cmd)).toBe(true);
      expect(out).toContain(cmd);
    }
    // The old nav's fake entries must be gone.
    expect(out).not.toContain("SYNC");
    expect(out).not.toContain("SERVICES");
  });

  it("no longer renders the full LiTT/tagline lockup (the Header owns that)", () => {
    const out = renderOnce(<Welcome authEmail="larry.b@gmail.com" />);
    expect(out).not.toContain("AI DEVELOPMENT OS");
  });
});

describe("displayNameFromEmail-shaped inputs (via the component)", () => {
  it("falls back to no greeting for an email with no usable local-part words", () => {
    const out = renderOnce(<Welcome authEmail="@example.com" />);
    expect(out).not.toMatch(/Good morning|Good afternoon|Good evening|Working late/);
  });

  it("title-cases dot-separated names", () => {
    const out = renderOnce(<Welcome authEmail="JANE.doe@example.com" />);
    expect(out).toContain("Jane Doe");
  });
});
