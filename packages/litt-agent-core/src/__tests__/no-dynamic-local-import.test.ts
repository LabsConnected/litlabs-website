/**
 * Regression guard: tools.ts must never dynamically `import()` a local
 * relative module.
 *
 * Found 2026-11-29 during physical Windows inference qualification:
 * statusHandler used `const { projectStatus } = await import("./project.js")`
 * instead of the static import every sibling function in this file uses.
 * litt-cli's esbuild bundle (splitting: true, format: esm) code-splits a
 * dynamically-imported local module into its own chunk that re-exports
 * only `default` (the raw CJS module.exports object) — NOT the individual
 * named bindings a destructuring `const { x } = await import(...)`
 * expects. `projectStatus` silently resolved to `undefined` in every
 * shipped CLI build; calling it threw "projectStatus is not a function"
 * on every real `project.status` tool call. Every OTHER function
 * imported from "./project.js" here is a static import and was
 * unaffected — only the one dynamic import broke.
 *
 * This only reproduces in the bundled dist, not under tsx/vitest, so a
 * behavioral unit test can't catch it — this guards the actual hazard:
 * a dynamic import of a local relative path appearing in this file again.
 */

import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

describe("tools.ts has no dynamic import() of a local relative module", () => {
  it("statusHandler (and every other handler) uses static imports only", () => {
    const toolsSource = fs.readFileSync(
      path.join(__dirname, "..", "tools.ts"),
      "utf8",
    );
    const dynamicLocalImport = /\bimport\(\s*["'`]\.\.?\//;
    assert.equal(
      dynamicLocalImport.test(toolsSource),
      false,
      "tools.ts must statically import local modules (e.g. \"./project.js\") " +
      "— a dynamic import() of a local path here breaks under litt-cli's " +
      "esbuild bundle, which code-splits it into a default-export-only chunk.",
    );
  });
});
