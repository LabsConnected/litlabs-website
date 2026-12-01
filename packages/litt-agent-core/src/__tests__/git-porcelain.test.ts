/**
 * Shared porcelain v1 parser — the ONE categorization consumed by the
 * CLI git-state, agent-core projectStatus, mission delta, ship staging,
 * and every status surface. These tests pin the contract so no consumer
 * can drift into its own ad-hoc parsing again.
 */

import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import {
  parsePorcelainPath,
  parsePorcelainEntries,
  summarizePorcelain,
} from "../git-porcelain.js";

describe("parsePorcelainPath", () => {
  it("returns the path body after `XY `", () => {
    assert.equal(parsePorcelainPath("src/a.ts"), "src/a.ts");
  });

  it("rename entries — the NEW path wins", () => {
    assert.equal(parsePorcelainPath("old.ts -> new.ts"), "new.ts");
    assert.equal(parsePorcelainPath("dir/old name.ts -> dir/new name.ts"), "dir/new name.ts");
  });

  it("unescapes quoted paths", () => {
    assert.equal(parsePorcelainPath('"my file.ts"'), "my file.ts");
    assert.equal(parsePorcelainPath('"a\\tb.txt"'), "a\tb.txt");
  });

  it("returns null for empty bodies", () => {
    assert.equal(parsePorcelainPath(""), null);
    assert.equal(parsePorcelainPath("   "), null);
  });
});

describe("parsePorcelainEntries", () => {
  it("categorizes staged vs unstaged vs untracked", () => {
    const entries = parsePorcelainEntries([
      "M  staged.ts",
      " M unstaged.ts",
      "MM both.ts",
      "A  added.ts",
      "D  deleted.ts",
      "R  old.ts -> new.ts",
      "?? untracked.ts",
      "!! ignored.ts",
    ].join("\n"));

    assert.equal(entries.length, 8);
    const by = (p: string) => entries.find((e) => e.path === p)!;

    assert.deepEqual(
      { staged: by("staged.ts").staged, unstaged: by("staged.ts").unstaged },
      { staged: true, unstaged: false },
    );
    assert.deepEqual(
      { staged: by("unstaged.ts").staged, unstaged: by("unstaged.ts").unstaged },
      { staged: false, unstaged: true },
    );
    assert.equal(by("both.ts").staged, true);
    assert.equal(by("both.ts").unstaged, true);
    assert.equal(by("untracked.ts").untracked, true);
    assert.equal(by("untracked.ts").staged, false);
    assert.equal(by("ignored.ts").ignored, true);
    assert.equal(by("new.ts").renamed, true);
    assert.equal(by("new.ts").path, "new.ts"); // rename reports new path
    assert.equal(by("deleted.ts").deleted, true);
  });

  it("marks unmerged/conflict entries", () => {
    for (const xy of ["DD", "AU", "UD", "UA", "DU", "AA", "UU"]) {
      const [e] = parsePorcelainEntries(`${xy} conflict-${xy}.ts`);
      assert.equal(e.conflicted, true, xy);
      assert.equal(e.untracked, false);
    }
  });

  it("skips short and pathless lines", () => {
    assert.deepEqual(parsePorcelainEntries(""), []);
    assert.deepEqual(parsePorcelainEntries(" M"), []);
    assert.deepEqual(parsePorcelainEntries("   \n\n"), []);
  });

  it("tolerates CRLF output", () => {
    const entries = parsePorcelainEntries(" M a.ts\r\n?? b.ts\r\n");
    assert.equal(entries.length, 2);
    assert.equal(entries[0].path, "a.ts");
    assert.equal(entries[1].untracked, true);
  });
});

describe("summarizePorcelain", () => {
  it("aggregates every category in one pass", () => {
    const summary = summarizePorcelain([
      "M  staged.ts",
      " M unstaged.ts",
      "MM both.ts",
      "R  old.ts -> new.ts",
      "D  gone.ts",
      "UU conflict.ts",
      "?? loose.ts",
      "!! ignored.ts",
    ].join("\n"));

    // staged: staged.ts, both.ts, new.ts(rename), gone.ts, conflict.ts = 5
    // unstaged: unstaged.ts, both.ts, conflict.ts = 3
    // renamed/deleted/conflicted/untracked counted per entry
    assert.equal(summary.staged, 5);
    assert.equal(summary.unstaged, 3);
    assert.equal(summary.renamed, 1);
    assert.equal(summary.deleted, 1);
    assert.equal(summary.conflicted, 1);
    assert.equal(summary.untracked, 1);
    // changed = tracked-change entries, excluding untracked AND ignored
    assert.equal(summary.changed, 6);
  });

  it("preserves the historical changed/untracked contract", () => {
    // `changed` must equal (non-?? lines) exactly like the old
    // `lines.length - untracked` computation — status surfaces depend on it.
    const porcelain = [
      " M a.ts",
      "M  b.ts",
      "?? c.ts",
      "?? dir/",
      "R  x -> y",
    ].join("\n");
    const lines = porcelain.split("\n").filter((l) => l.trim());
    const s = summarizePorcelain(porcelain);
    assert.equal(s.changed, lines.length - lines.filter((l) => l.startsWith("??")).length);
    assert.equal(s.untracked, 2);
  });

  it("empty input → all zeros", () => {
    const s = summarizePorcelain("");
    assert.deepEqual(s, {
      staged: 0, unstaged: 0, untracked: 0,
      renamed: 0, deleted: 0, conflicted: 0, changed: 0,
    });
  });
});
