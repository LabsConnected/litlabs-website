/**
 * Approval preview wiring — proves the ApprovalUX card actually renders
 * the proposed file content/diff, collapsed by default and expandable
 * via the SAME Ctrl+O flag the rest of the shell already uses.
 *
 * ApprovalUX is a pure presentational component (no RuntimeSession/
 * network dependency), so this mounts it directly with Ink's own
 * render() against in-memory streams — same technique as
 * local-interactive-cockpit.test.tsx, just without the cockpit/session
 * machinery this component doesn't need.
 */
import React from "react";
import { PassThrough } from "node:stream";
import { render } from "ink";
import { describe, it, expect } from "vitest";
import { ApprovalUX } from "../ink/approval-ux.js";
import type { ApprovalPrompt } from "../ink/cockpit-store.js";

const ESC = String.fromCharCode(0x1b);
const stripAnsi = (s: string) =>
  s
    .replace(new RegExp(`${ESC}\\][^\\u0007]*\\u0007`, "g"), "")
    .replace(new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g"), "");

function mountOnce(el: React.ReactElement): string {
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (v: boolean) => void; ref?: () => void; unref?: () => void; };
  stdin.isTTY = true; stdin.setRawMode = () => {}; stdin.ref = () => {}; stdin.unref = () => {};
  let out = "";
  const stdout = new PassThrough() as PassThrough & { columns?: number; rows?: number; isTTY?: boolean; };
  stdout.columns = 120; stdout.rows = 40; stdout.isTTY = true;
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

function makePrompt(overrides: Partial<ApprovalPrompt> = {}): ApprovalPrompt {
  return {
    runId: "r1", toolCallId: "tc1", toolId: "project.write_file",
    action: "write_file calc.js", risk: "elevated", scope: "project",
    since: Date.now(), depth: 1,
    ...overrides,
  };
}

describe("ApprovalUX preview rendering", () => {
  it("shows NEW FILE and the proposed content for a create preview", () => {
    const prompt = makePrompt({
      preview: {
        kind: "create", path: "calc.js", truncated: false,
        hunks: [
          { type: "add", text: "function add(a, b) {" },
          { type: "add", text: "  return a + b;" },
          { type: "add", text: "}" },
        ],
      },
    });
    const out = mountOnce(<ApprovalUX prompt={prompt} onDecision={() => {}} />);
    expect(out).toContain("NEW FILE");
    expect(out).toContain("calc.js");
    expect(out).toContain("function add(a, b)");
    expect(out).toContain("return a + b");
  });

  it("shows MODIFY and +/- lines for a diff preview", () => {
    const prompt = makePrompt({
      preview: {
        kind: "modify", path: "calc.js", truncated: false,
        hunks: [
          { type: "ctx", text: "function add(a, b) {" },
          { type: "del", text: "  return 0;" },
          { type: "add", text: "  return a + b;" },
          { type: "ctx", text: "}" },
        ],
      },
    });
    const out = mountOnce(<ApprovalUX prompt={prompt} onDecision={() => {}} />);
    expect(out).toContain("MODIFY");
    expect(out).toContain("- ");
    expect(out).toContain("return 0");
    expect(out).toContain("+ ");
    expect(out).toContain("return a + b");
  });

  it("collapses a long preview by default and shows the Ctrl+O hint", () => {
    const hunks = Array.from({ length: 20 }, (_, i) => ({ type: "add" as const, text: `line ${i}` }));
    const prompt = makePrompt({ preview: { kind: "create", path: "big.js", truncated: false, hunks } });

    const collapsedOut = mountOnce(<ApprovalUX prompt={prompt} onDecision={() => {}} expanded={false} />);
    expect(collapsedOut).toContain("more line");
    expect(collapsedOut).toContain("Ctrl+O to expand");
    expect(collapsedOut).not.toContain("line 19");

    const expandedOut = mountOnce(<ApprovalUX prompt={prompt} onDecision={() => {}} expanded={true} />);
    expect(expandedOut).not.toContain("Ctrl+O to expand");
    expect(expandedOut).toContain("line 19");
  });

  it("renders nothing extra when there is no preview (non-write actions unaffected)", () => {
    const prompt = makePrompt({ toolId: "project.run", action: "node --version" });
    const out = mountOnce(<ApprovalUX prompt={prompt} onDecision={() => {}} />);
    expect(out).not.toContain("NEW FILE");
    expect(out).not.toContain("MODIFY");
    expect(out).toContain("node --version");
  });
});
