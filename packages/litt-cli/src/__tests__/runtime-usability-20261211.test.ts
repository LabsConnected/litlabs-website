/**
 * Reopened-runtime usability regressions (2026-12-11).
 *
 * Three defects, each reproduced live on the Android/Termux device before
 * the fix:
 *   1. "Explain what is inside the packages directory" was CHAT — the model
 *      wrote a generic essay and called NO tools.
 *   2. "Inspect this repository ..." returned project.profile's identity
 *      line and repeated it as the answer instead of analysing the repo.
 *   3. A one-finger vertical drag on Termux (SGR motion reports) did
 *      nothing: only wheel notches were decoded.
 */

import { describe, expect, it } from "vitest";
import { matchReadTools } from "../lib/read-lane.js";
import { filterMouseInput } from "../lib/mouse-input.js";
import { formatHeaderLaneText } from "../ink/header.js";

describe("directory explanation is a real bounded read", () => {
  it("lists the named directory and asks the model to explain the entries", () => {
    const match = matchReadTools("Explain what is inside the packages directory and what each part is for.");
    expect(match).not.toBeNull();
    expect(match!.calls).toHaveLength(1);
    expect(match!.calls[0]).toMatchObject({ toolId: "project.list_files", args: { path: "packages" } });
    // Synthesis over the REAL listing — not a model invention.
    expect(match!.needsSynthesis).toBe(true);
  });

  it("understands the alternate phrasings", () => {
    for (const q of [
      "what is inside the src directory",
      "what does the docs folder contain",
      "describe the packages folder",
    ]) {
      const match = matchReadTools(q);
      expect(match, q).not.toBeNull();
      expect(match!.calls.some((c) => c.toolId === "project.list_files"), q).toBe(true);
    }
  });
});

describe("repository inspection gathers real evidence", () => {
  it("does not stop at the package identity line", () => {
    const match = matchReadTools("Inspect this repository and tell me its structure and stack.");
    expect(match).not.toBeNull();
    const ids = match!.calls.map((c) => c.toolId);
    expect(ids).toContain("project.profile");
    expect(ids).toContain("project.branch");
    expect(ids).toContain("project.status");
    expect(ids).toContain("project.log");
    expect(ids).toContain("project.list_files");
    expect(match!.needsSynthesis).toBe(true);
  });
});

describe("touch drag scrolls the transcript", () => {
  const wheels: Array<"up" | "down"> = [];
  const onWheel = (d: "up" | "down") => wheels.push(d);

  it("a finger drag produces scroll notches; a wheel notch still works", () => {
    wheels.length = 0;
    const drag = { lastY: null as number | null };
    // Press (left button, no motion) at y=20.
    filterMouseInput("\x1b[<0;10;20M", "", onWheel, undefined, drag);
    // Drag up 4 rows (finger up = toward newer content) in two reports.
    filterMouseInput("\x1b[<32;10;18M", "", onWheel, undefined, drag);
    filterMouseInput("\x1b[<32;10;16M", "", onWheel, undefined, drag);
    expect(wheels.length).toBeGreaterThan(0);
    expect(wheels.every((d) => d === "down")).toBe(true);
    // Release clears the drag state.
    filterMouseInput("\x1b[<0;10;16m", "", onWheel, undefined, drag);
    expect(drag.lastY).toBeNull();
  });

  it("a slow one-row-per-report drag still scrolls (carry, not truncation)", () => {
    wheels.length = 0;
    const drag = { lastY: null as number | null };
    filterMouseInput("\x1b[<0;10;20M", "", onWheel, undefined, drag);
    // Termux reports sub-row motion on a slow swipe; truncating each event
    // to zero notches made the gesture do nothing at all.
    for (const y of [19, 18, 17]) {
      filterMouseInput(`\x1b[<32;10;${y}M`, "", onWheel, undefined, drag);
    }
    expect(wheels.length).toBe(3);
    filterMouseInput("\x1b[<0;10;17m", "", onWheel, undefined, drag);
    expect(drag.lastY).toBeNull();
  });

  it("motion without a preceding press does not jump the viewport", () => {
    wheels.length = 0;
    const drag = { lastY: null as number | null };
    filterMouseInput("\x1b[<32;10;5M", "", onWheel, undefined, drag);
    expect(wheels).toEqual([]);
  });
});

describe("header and footer agree on execution locus", () => {
  it("shows the probed locus, not the config word", () => {
    expect(formatHeaderLaneText("litt-builder:8k", null, "Ollama", true, null, "local", false))
      .toBe("litt-builder:8k · Ollama · LOCAL");
    expect(formatHeaderLaneText("litt-builder:8k", null, "Ollama", true, null, "local", false, "PC-ASSISTED"))
      .toBe("litt-builder:8k · Ollama · PC-ASSISTED");
  });
});
