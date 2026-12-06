import { describe, it, expect, vi } from "vitest";

/**
 * Deploy-level proof for the build-quality publish gate (FR-060 /
 * FR-007, 2026-12-05): a site whose page fails the build's mandatory
 * quality checks must NOT deploy — deployUserProject refuses it at
 * the gate step, before any deployment row or stored file exists —
 * while the same page with the defect fixed deploys normally.
 *
 * The failing fixture reproduces the staging incident's shape: a
 * full roofing page whose header carries TWO primary action buttons,
 * the exact defect the build's header judge failed the build for,
 * after which the site published successfully anyway.
 */

import {
  deployUserProject,
  type DeploymentStore,
  type DeploySourceTransport,
  type DeploymentRecord,
} from "./deploy-service";

// ─── Fixtures ─────────────────────────────────────────────────────

const CLEAN_HEADER = [
  '<header class="site-header">',
  '  <div class="mx-auto flex max-w-6xl items-center justify-between px-4">',
  '    <a href="/" class="logo text-green-600">QA Test Roofing</a>',
  '    <nav class="main-nav"><ul class="flex items-center gap-6">',
  '      <li><a href="#services" class="text-base text-gray-900">Services</a></li>',
  '      <li><a href="#about" class="text-base text-gray-900">About</a></li>',
  '      <li><a href="#contact" class="text-base text-gray-900">Contact</a></li>',
  "    </ul></nav>",
  '    <a href="#quote" class="btn bg-green-600 text-white">Free Inspection</a>',
  '    <button class="menu-btn md:hidden" aria-label="Open menu">☰</button>',
  "  </div>",
  "</header>",
].join("\n");

const TWO_CTA_HEADER = CLEAN_HEADER.replace(
  '<a href="#quote" class="btn bg-green-600 text-white">Free Inspection</a>',
  '<a href="#quote" class="btn bg-green-600 text-white">Free Inspection</a>\n    <a href="#call" class="btn bg-green-600 text-white">Call Now</a>',
);

const BODY_TEXT =
  "QA Test Roofing repairs and replaces roofs across Grand Haven. " +
  "Licensed and insured crews, free inspections, and a written warranty on every job. " +
  "Storm damage, leaks, full replacements and gutter work — done right the first time.";

function page(header: string): string {
  return [
    "<!DOCTYPE html>",
    "<html><head><title>QA Test Roofing — Grand Haven</title></head><body>",
    header,
    `<main><section class="hero"><h1>Roofing done right</h1><p>${BODY_TEXT}</p></section></main>`,
    "<footer><p>QA Test Roofing · Grand Haven, MI</p></footer>",
    "</body></html>",
  ].join("\n");
}

// ─── Fakes (mirroring deploy-service.test.ts) ─────────────────────

function fakeTransport(html: string): DeploySourceTransport {
  const tree: Record<string, string> = { "index.html": html };
  return {
    userId: "user_owner",
    projectId: "proj_qa",
    workspaceId: "ws_qa",
    async listFiles(path: string) {
      if (path === "." || path === "") {
        return { entries: [{ name: "index.html", type: "file" }] };
      }
      return { entries: [] };
    },
    async readFile(path: string) {
      const content = tree[path];
      if (content === undefined) throw new Error(`no such file: ${path}`);
      return { content, size: content.length };
    },
  };
}

function fakeStore(): DeploymentStore & { rows: DeploymentRecord[]; files: Map<string, unknown[]> } {
  const rows: DeploymentRecord[] = [];
  const files = new Map<string, unknown[]>();
  let seq = 0;
  return {
    rows,
    files,
    async findReadyByContentHash(projectId, contentHash) {
      return rows.find(
        (r) => r.projectId === projectId && r.contentHash === contentHash && r.status === "ready",
      ) ?? null;
    },
    async findInFlightByContentHash(projectId, contentHash) {
      return rows.find(
        (r) => r.projectId === projectId && r.contentHash === contentHash &&
          (r.status === "building" || r.status === "deploying"),
      ) ?? null;
    },
    async findFailedByContentHash(projectId, contentHash) {
      return [...rows].reverse().find(
        (r) => r.projectId === projectId && r.contentHash === contentHash && r.status === "failed",
      ) ?? null;
    },
    async readPublishedFile(id, path, options) {
      const row = rows.find((r) => r.id === id);
      if (!row) return null;
      const tokenOk =
        row.status === "deploying" &&
        !!options?.verificationToken &&
        options.verificationToken === row.verificationToken;
      if (row.status !== "ready" && !tokenOk) return null;
      const file = (files.get(id) ?? []).find(
        (f) => (f as { path: string }).path === path,
      ) as { content: string; contentType: string; encoding: "utf-8" | "base64" } | undefined;
      return file ? { content: file.content, contentType: file.contentType, encoding: file.encoding } : null;
    },
    async findById(id) {
      return rows.find((r) => r.id === id) ?? null;
    },
    async create(input) {
      const row: DeploymentRecord = {
        id: `dep_${++seq}`,
        userId: input.userId,
        projectId: input.projectId,
        workspaceId: input.workspaceId,
        status: input.status,
        target: input.target,
        publicUrl: null,
        urlVerified: false,
        fileCount: 0,
        totalBytes: 0,
        contentHash: input.contentHash ?? null,
        errorClass: null,
        errorMessage: null,
        verificationToken: input.verificationToken ?? null,
      };
      rows.push(row);
      return row;
    },
    async update(id, patch) {
      const row = rows.find((r) => r.id === id);
      if (!row) throw new Error("deployment not found");
      Object.assign(row, patch);
      return row;
    },
    async putFiles(id, artifactFiles) {
      files.set(id, artifactFiles);
    },
  };
}

const reachableFetch = vi.fn(async () => new Response("<h1>QA Test Roofing</h1>", { status: 200 }));

function fakeHosting(): import("./litt-hosting").HostingBackend {
  return {
    isConfigured: () => ({ ok: true }),
    resolveBaseUrl: async () => "https://litlabs.example",
  };
}

// ─── Tests ────────────────────────────────────────────────────────

describe("deploy path — build-quality gate", () => {
  it("refuses to deploy a page that fails the build's quality checks, creating nothing", async () => {
    const store = fakeStore();
    const result = await deployUserProject(
      {
        userId: "user_owner",
        projectId: "proj_qa",
        transport: fakeTransport(page(TWO_CTA_HEADER)),
        hosting: fakeHosting(),
      },
      { store, fetchImpl: reachableFetch },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errorClass).toBe("validation");
    expect(result.message).toContain("did not pass its quality checks");
    expect(result.message).toContain("index.html");
    // The refusal happens at the gate step — before any write.
    expect(store.rows).toHaveLength(0);
    expect(store.files.size).toBe(0);
  });

  it("deploys the same page once the header defect is fixed", async () => {
    const store = fakeStore();
    const result = await deployUserProject(
      {
        userId: "user_owner",
        projectId: "proj_qa",
        transport: fakeTransport(page(CLEAN_HEADER)),
        hosting: fakeHosting(),
      },
      { store, fetchImpl: reachableFetch },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.publicUrl).toBeTruthy();
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0].status).toBe("ready");
  });
});
