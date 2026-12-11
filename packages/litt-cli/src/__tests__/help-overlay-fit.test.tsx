/**
 * HelpOverlay fit — every command must stay inside the viewport.
 *
 * Measured defect: the overlay painted ~45 rows regardless of terminal
 * size, so on a 34-row desktop the bottom was clipped and on the 24-row
 * phone frame none of the slash commands were visible (the index started
 * below the fold). `/help` also used to answer only into the collapsed
 * activity dock, which read as "does nothing" on a phone.
 *
 * These render the real component at three heights and assert (a) the
 * frame never exceeds the terminal, and (b) every implemented command is
 * still present. Annotations may give up space; commands may not.
 */
import React from "react";
import { PassThrough } from "node:stream";
import { render } from "ink";
import { describe, it, expect } from "vitest";
import { HelpOverlay } from "../ink/help-overlay.js";
import { SLASH_COMMANDS } from "../ink/shell/slash-command-panel.js";
import { emulateAnsiFrame } from "./helpers/ansi-frame.js";

function renderAt(rows: number, columns: number): string[] {
  const stdin = new PassThrough() as PassThrough & {
    isTTY?: boolean; setRawMode?: (v: boolean) => void; ref?: () => void; unref?: () => void;
  };
  stdin.isTTY = true; stdin.setRawMode = () => {}; stdin.ref = () => {}; stdin.unref = () => {};

  let out = "";
  const stdout = new PassThrough() as PassThrough & { columns?: number; rows?: number; isTTY?: boolean };
  stdout.columns = columns;
  stdout.rows = rows;
  stdout.isTTY = true;
  stdout.on("data", (c: Buffer) => { out += c.toString(); });

  const instance = render(React.createElement(HelpOverlay, { onCancel: () => {} }), {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
    interactive: true,
  });
  instance.unmount();
  stdin.end();
  return emulateAnsiFrame(out);
}

function expectAllCommands(grid: string[]): void {
  const text = grid.join("\n");
  for (const entry of SLASH_COMMANDS) {
    expect(text, `missing ${entry.command}`).toContain(entry.command);
  }
}

describe("HelpOverlay fits the terminal", () => {
  it("phone 44x24: fits the viewport with every command and no controls", () => {
    const grid = renderAt(24, 44);
    expect(grid.length).toBeLessThanOrEqual(24);
    expectAllCommands(grid);
    // A phone has no keyboard; the shortcut block is not useful there.
    expect(grid.join("\n")).not.toContain("PgUp/PgDn");
  });

  it("desktop 120x34: fits, keeps the shortcut reference, keeps every command", () => {
    const grid = renderAt(34, 120);
    expect(grid.length).toBeLessThanOrEqual(34);
    expectAllCommands(grid);
    expect(grid.join("\n")).toContain("Ctrl+K");
  });

  it("tall 120x60: full reference with descriptions", () => {
    const grid = renderAt(60, 120);
    expect(grid.length).toBeLessThanOrEqual(60);
    expectAllCommands(grid);
    expect(grid.join("\n")).toContain("Slash Commands");
    expect(grid.join("\n")).toContain("Commit / push");
  });
});
