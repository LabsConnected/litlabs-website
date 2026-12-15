import { createHash } from "crypto";
import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.LITT_LOCAL_SMALL = "1";
});

import {
  MAX_APPROVAL_PAUSES_PER_RUN,
  approvalPauseCapError,
  readFileFresh,
} from "./agent-loop-v2";
import type { WorkspaceTransport } from "./workspace-transport";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

function transportReturning(contents: string[]) {
  let i = 0;
  return {
    readFile: vi.fn(async () => {
      const content = contents[Math.min(i++, contents.length - 1)];
      return { content, size: content.length };
    }),
  } as unknown as WorkspaceTransport;
}

// 2026-12-12: the fabrication guard once judged a stale page. The
// settlement read-back now proves it read the just-written bytes:
// hash match, or re-read until the read stabilizes.
describe("readFileFresh — settlement read-back staleness", () => {
  it("returns immediately when the first read matches the written hash", async () => {
    const t = transportReturning(["<html>new</html>"]);
    const r = await readFileFresh(t, "index.html", new Map([["index.html", hash("<html>new</html>")]]));
    expect(r.fresh).toBe(true);
    expect(r.reads).toBe(1);
    expect(r.content).toBe("<html>new</html>");
  });

  it("re-reads past a stale copy until the just-written bytes arrive", async () => {
    const t = transportReturning(["<html>stale</html>", "<html>stale</html>", "<html>new</html>"]);
    const r = await readFileFresh(
      t,
      "index.html",
      new Map([["index.html", hash("<html>new</html>")]]),
      { delayMs: 0 },
    );
    expect(r.fresh).toBe(true);
    expect(r.staleRecovered).toBe(true);
    expect(r.content).toBe("<html>new</html>");
    expect(r.reads).toBe(3);
  });

  it("single-reads when no hash was recorded (file not written this run)", async () => {
    const t = transportReturning(["<html>a</html>", "<html>b</html>"]);
    const r = await readFileFresh(t, "index.html", new Map(), { delayMs: 0 });
    expect(r.content).toBe("<html>a</html>");
    expect(r.fresh).toBe(true);
    expect(r.reads).toBe(1);
  });

  it("reports not-fresh when reads never reach the written hash within the bound", async () => {
    const t = transportReturning(["1", "2", "3", "4", "5"]);
    const r = await readFileFresh(
      t,
      "index.html",
      new Map([["index.html", hash("<html>new</html>")]]),
      { delayMs: 0, maxReads: 3 },
    );
    expect(r.fresh).toBe(false);
    expect(r.reads).toBe(3);
  });

  it("accepts stable bytes from a later legitimate writer, marked not-fresh", async () => {
    const t = transportReturning(["<html>enriched</html>", "<html>enriched</html>", "<html>enriched</html>"]);
    const r = await readFileFresh(
      t,
      "index.html",
      new Map([["index.html", hash("<html>composed</html>")]]),
      { delayMs: 0 },
    );
    expect(r.content).toBe("<html>enriched</html>");
    expect(r.fresh).toBe(false);
    expect(r.staleRecovered).toBe(true);
  });
});

// 2026-12-12: one build attempt clicked Approve 20 times. The run
// now caps approval pauses and settles with plain status.
describe("approval pause cap", () => {
  it("bounds approval surfacing per run with plain status", () => {
    expect(MAX_APPROVAL_PAUSES_PER_RUN).toBe(8);
    const msg = approvalPauseCapError(8);
    expect(msg).toContain("asked for your approval 8 times");
    expect(msg).toContain("stopped instead of asking again");
    expect(msg).toContain("preserved");
  });
});
