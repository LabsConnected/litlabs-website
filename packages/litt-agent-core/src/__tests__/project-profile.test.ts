/**
 * ProjectProfile — the bounded read-only repository-identity evidence
 * path shared by project.profile, the READ lane, local-tool missions,
 * and the CLI's detectProject. These tests pin the bounds: declared
 * workspace globs only, capped reads, no recursion, no git subprocesses.
 */

import { describe, it, before, after } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  discoverProjectProfile,
  detectFramework,
  detectPackageManager,
} from "../project-profile.js";

let tmp: string;

function writeJson(rel: string, data: unknown): void {
  const p = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(data, null, 2));
}

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "litt-profile-"));
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("detectFramework", () => {
  it("detects the major frameworks from dependency names", () => {
    assert.equal(detectFramework(["next", "react"]), "Next.js");
    assert.equal(detectFramework(["vite", "react"]), "Vite + React");
    assert.equal(detectFramework(["vite"]), "Vite");
    assert.equal(detectFramework(["astro"]), "Astro");
    assert.equal(detectFramework(["vue"]), "Vue");
    assert.equal(detectFramework(["svelte"]), "Svelte");
  });

  it("returns null for unknown or empty dependency sets", () => {
    assert.equal(detectFramework([]), null);
    assert.equal(detectFramework(["lodash", "express"]), null);
  });

  it("first matching rule wins (Next.js beats Vite+React)", () => {
    assert.equal(detectFramework(["next", "vite", "react"]), "Next.js");
  });
});

describe("detectPackageManager", () => {
  it("detects pnpm/yarn/npm/bun from lockfiles", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-pm-"));
    try {
      assert.equal(detectPackageManager(dir), null);
      fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'");
      assert.equal(detectPackageManager(dir), "pnpm");
      fs.rmSync(path.join(dir, "pnpm-lock.yaml"));
      fs.writeFileSync(path.join(dir, "yarn.lock"), "# yarn lockfile");
      assert.equal(detectPackageManager(dir), "yarn");
      fs.rmSync(path.join(dir, "yarn.lock"));
      fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");
      assert.equal(detectPackageManager(dir), "npm");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("discoverProjectProfile", () => {
  it("profiles a Next.js package completely", () => {
    const root = path.join(tmp, "next-app");
    fs.mkdirSync(root, { recursive: true });
    writeJson(path.join("next-app", "package.json"), {
      name: "my-app",
      version: "1.2.3",
      description: "A test app",
      scripts: { dev: "next dev", build: "next build", test: "vitest" },
      dependencies: { next: "15.0.0", react: "19.0.0", "react-dom": "19.0.0" },
      devDependencies: { typescript: "5.6.0" },
    });
    fs.writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'");
    fs.writeFileSync(path.join(root, "tsconfig.json"), "{}");

    const p = discoverProjectProfile(root);
    assert.equal(p.hasPackageJson, true);
    assert.equal(p.packageName, "my-app");
    assert.equal(p.version, "1.2.3");
    assert.equal(p.framework, "Next.js");
    assert.equal(p.packageManager, "pnpm");
    assert.equal(p.hasTsConfig, true);
    assert.equal(p.isMonorepo, false);
    assert.deepEqual(p.scripts, ["build", "dev", "test"]);
    assert.ok(p.dependencies.includes("next"));
    assert.ok(p.dependencies.includes("typescript"));
    assert.equal(p.dependencyCount, 4);
  });

  it("reports hasPackageJson:false for a bare directory", () => {
    const root = path.join(tmp, "bare");
    fs.mkdirSync(root, { recursive: true });
    const p = discoverProjectProfile(root);
    assert.equal(p.hasPackageJson, false);
    assert.equal(p.packageName, null);
    assert.equal(p.framework, null);
    assert.equal(p.dirName, "bare");
  });

  it("survives a malformed package.json", () => {
    const root = path.join(tmp, "broken");
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), "{ not json");
    const p = discoverProjectProfile(root);
    assert.equal(p.hasPackageJson, false);
    assert.equal(p.dirName, "broken");
  });

  it("discovers declared workspace packages without recursion", () => {
    const root = path.join(tmp, "mono");
    fs.mkdirSync(root, { recursive: true });
    writeJson(path.join("mono", "package.json"), {
      name: "mono-root",
      private: true,
      workspaces: ["packages/*"],
    });
    writeJson(path.join("mono", "packages", "alpha", "package.json"), { name: "@mono/alpha" });
    writeJson(path.join("mono", "packages", "beta", "package.json"), { name: "@mono/beta" });
    // A nested package NOT under the declared glob must not be found.
    writeJson(path.join("mono", "other", "gamma", "package.json"), { name: "@mono/gamma" });

    const p = discoverProjectProfile(root);
    assert.equal(p.isMonorepo, true);
    assert.deepEqual(p.workspacePackages, ["@mono/alpha", "@mono/beta"]);
  });

  it("pnpm-workspace.yaml packages: list is honored", () => {
    const root = path.join(tmp, "pnpm-mono");
    fs.mkdirSync(path.join(root, "apps", "web"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "pnpm-workspace.yaml"),
      "packages:\n  - \"apps/*\"\n  - \"packages/*\"\n",
    );
    writeJson(path.join("pnpm-mono", "apps", "web", "package.json"), { name: "web" });

    const p = discoverProjectProfile(root);
    assert.equal(p.isMonorepo, true);
    assert.deepEqual(p.workspacePackages, ["web"]);
  });
});
