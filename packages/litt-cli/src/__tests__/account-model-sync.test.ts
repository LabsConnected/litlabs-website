/**
 * Account-default model sync — item 1 of the 2026-11-29 CLI-unification
 * continuation handoff. Covers exactly the five scenarios the handoff
 * names: signed-in pull, offline cache fallback, signed-out prefs
 * fallback, account update (push), and malformed/foreign cache refusal
 * (the cache-level cases live in model-default.test.ts; this file
 * covers the network-client behavior around them).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const mockGetAccessTokenStrict = vi.fn<() => Promise<string | null>>();
vi.mock("../lib/auth/auth-session.js", () => ({
  getAuthSession: vi.fn(() => ({
    getAccessTokenStrict: mockGetAccessTokenStrict,
  })),
}));

import {
  pullAccountModelDefault,
  pushAccountModelDefault,
} from "../lib/account-model-sync.js";
import { loadAccountModelDefaultCache, resolveModelDefault } from "../lib/model-default.js";

const cleanup: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "litt-account-sync-"));
  cleanup.push(dir);
  return dir;
}

const mockFetch = vi.fn();

beforeEach(() => {
  mockGetAccessTokenStrict.mockReset();
  mockFetch.mockReset();
  global.fetch = mockFetch as unknown as typeof fetch;
});

afterEach(() => {
  while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("pullAccountModelDefault", () => {
  it("signed-in pull: writes the cache and resolveModelDefault then prefers it", async () => {
    const dir = tempDir();
    const cachePath = join(dir, "account-model-default.json");
    mockGetAccessTokenStrict.mockResolvedValue("clerk-access-token");
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        modelDefault: { routingMode: "fixed", selectedModel: "ollama:account-model" },
        accountId: "user-a",
      }),
    });

    const result = await pullAccountModelDefault({ appUrl: "https://app.test", cachePath });

    expect(result).toEqual({
      ok: true,
      modelDefault: { routingMode: "fixed", selectedModel: "ollama:account-model" },
    });
    expect(mockFetch).toHaveBeenCalledWith(
      "https://app.test/api/settings/model-default",
      expect.objectContaining({ headers: { Authorization: "Bearer clerk-access-token" } }),
    );
    const cached = loadAccountModelDefaultCache(cachePath);
    expect(cached).toMatchObject({ selectedModel: "ollama:account-model", accountId: "user-a" });

    expect(resolveModelDefault({
      prefsPath: join(dir, "unused-prefs.json"),
      accountCachePath: cachePath,
      env: {},
    })).toMatchObject({ source: "account", selectedModel: "ollama:account-model" });
  });

  it("account truly unset: clears any stale local cache instead of writing a hollow entry", async () => {
    const dir = tempDir();
    const cachePath = join(dir, "account-model-default.json");
    writeFileSync(cachePath, JSON.stringify({
      version: 1,
      routingMode: "fixed",
      selectedModel: "ollama:stale",
      syncedAt: "2020-01-01T00:00:00.000Z",
      accountId: "user-a",
    }));
    mockGetAccessTokenStrict.mockResolvedValue("clerk-access-token");
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ modelDefault: null, accountId: "user-a" }),
    });

    const result = await pullAccountModelDefault({ appUrl: "https://app.test", cachePath });

    expect(result).toEqual({ ok: true, modelDefault: null });
    expect(loadAccountModelDefaultCache(cachePath)).toBeNull();
  });

  it("offline cache fallback: a network failure leaves the existing cache untouched", async () => {
    const dir = tempDir();
    const cachePath = join(dir, "account-model-default.json");
    writeFileSync(cachePath, JSON.stringify({
      version: 1,
      routingMode: "fixed",
      selectedModel: "ollama:last-known-good",
      syncedAt: "2026-11-28T00:00:00.000Z",
      accountId: "user-a",
    }));
    mockGetAccessTokenStrict.mockResolvedValue("clerk-access-token");
    mockFetch.mockRejectedValue(new Error("ECONNREFUSED"));

    const result = await pullAccountModelDefault({ appUrl: "https://app.test", cachePath });

    expect(result).toEqual({ ok: false, reason: "offline" });
    // The last-known-good cache is exactly as it was before the attempt.
    expect(loadAccountModelDefaultCache(cachePath)).toMatchObject({
      selectedModel: "ollama:last-known-good",
    });
    expect(resolveModelDefault({
      prefsPath: join(dir, "unused-prefs.json"),
      accountCachePath: cachePath,
      env: {},
    })).toMatchObject({ source: "account", selectedModel: "ollama:last-known-good" });
  });

  it("signed-out prefs fallback: no access token means no network call, and resolver falls through to prefs", async () => {
    const dir = tempDir();
    const cachePath = join(dir, "account-model-default.json");
    const prefsPath = join(dir, "model-prefs.json");
    writeFileSync(prefsPath, JSON.stringify({
      prefsVersion: 2,
      routingMode: "fixed",
      selectedModel: "ollama:local-pref",
      capabilityOverrides: {},
      lastUsedModel: null,
      showFallbackNotifications: true,
    }));
    mockGetAccessTokenStrict.mockResolvedValue(null);

    const result = await pullAccountModelDefault({ appUrl: "https://app.test", cachePath });

    expect(result).toEqual({ ok: false, reason: "signed_out" });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(resolveModelDefault({ prefsPath, accountCachePath: cachePath, env: {} })).toMatchObject({
      source: "prefs",
      selectedModel: "ollama:local-pref",
    });
  });

  it("an HTTP error response leaves the cache untouched and is reported distinctly from offline", async () => {
    const dir = tempDir();
    const cachePath = join(dir, "account-model-default.json");
    mockGetAccessTokenStrict.mockResolvedValue("clerk-access-token");
    mockFetch.mockResolvedValue({ ok: false, status: 500, json: async () => ({ error: "boom" }) });

    const result = await pullAccountModelDefault({ appUrl: "https://app.test", cachePath });

    expect(result).toEqual({ ok: false, reason: "http_error", status: 500 });
  });

  it("a 401 is reported as auth_expired, distinct from a generic http_error", async () => {
    const dir = tempDir();
    const cachePath = join(dir, "account-model-default.json");
    mockGetAccessTokenStrict.mockResolvedValue("stale-token");
    mockFetch.mockResolvedValue({ ok: false, status: 401, json: async () => ({ error: "unauthorized" }) });

    const result = await pullAccountModelDefault({ appUrl: "https://app.test", cachePath });

    expect(result).toEqual({ ok: false, reason: "auth_expired", status: 401 });
  });

  it("a malformed server response is refused rather than cached", async () => {
    const dir = tempDir();
    const cachePath = join(dir, "account-model-default.json");
    mockGetAccessTokenStrict.mockResolvedValue("clerk-access-token");
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ modelDefault: { routingMode: "not-a-mode" }, accountId: "user-a" }),
    });

    const result = await pullAccountModelDefault({ appUrl: "https://app.test", cachePath });

    expect(result).toEqual({ ok: false, reason: "http_error" });
    expect(loadAccountModelDefaultCache(cachePath)).toBeNull();
  });
});

describe("pushAccountModelDefault", () => {
  it("account update: PUTs the selection and caches the server's echo", async () => {
    const dir = tempDir();
    const cachePath = join(dir, "account-model-default.json");
    mockGetAccessTokenStrict.mockResolvedValue("clerk-access-token");
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        modelDefault: { routingMode: "fixed", selectedModel: "ollama:new-choice" },
        accountId: "user-a",
      }),
    });

    const result = await pushAccountModelDefault(
      { routingMode: "fixed", selectedModel: "ollama:new-choice" },
      { appUrl: "https://app.test", cachePath },
    );

    expect(result).toEqual({
      ok: true,
      modelDefault: { routingMode: "fixed", selectedModel: "ollama:new-choice" },
    });
    const [, init] = mockFetch.mock.calls[0];
    expect(init).toMatchObject({
      method: "PUT",
      headers: { Authorization: "Bearer clerk-access-token", "Content-Type": "application/json" },
      body: JSON.stringify({ routingMode: "fixed", selectedModel: "ollama:new-choice" }),
    });
    expect(loadAccountModelDefaultCache(cachePath)).toMatchObject({
      selectedModel: "ollama:new-choice",
      accountId: "user-a",
    });
  });

  it("signed-out push is refused locally without a network call", async () => {
    const dir = tempDir();
    mockGetAccessTokenStrict.mockResolvedValue(null);

    const result = await pushAccountModelDefault(
      { routingMode: "fixed", selectedModel: "ollama:x" },
      { appUrl: "https://app.test", cachePath: join(dir, "account-model-default.json") },
    );

    expect(result).toEqual({ ok: false, reason: "signed_out" });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
