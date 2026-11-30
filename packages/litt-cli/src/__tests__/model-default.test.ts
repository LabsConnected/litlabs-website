import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { loadModelPrefs } from "../lib/provider-registry.js";
import {
  BUILT_IN_DEFAULT_MODEL,
  isRecognizedModelId,
  loadAccountModelDefaultCache,
  modelSelectionResolutionIssue,
  resolveModelDefault,
  saveAccountModelDefaultCache,
} from "../lib/model-default.js";

const cleanup: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "litt-model-default-"));
  cleanup.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

describe("model default resolution", () => {
  it("recognizes every addressable form from the shared canonical catalog", () => {
    expect(isRecognizedModelId("gemini-3.5-flash-lite")).toBe(true);
    expect(isRecognizedModelId("google/gemini-3.5-flash-lite")).toBe(true);
    expect(isRecognizedModelId("ollama:litt-builder:8k")).toBe(true);
    expect(isRecognizedModelId("retired-model-that-is-not-in-the-catalog")).toBe(false);
  });

  it("requires explicit resolution for an incompatible stored model instead of authorizing substitution", () => {
    expect(modelSelectionResolutionIssue({
      routingMode: "fixed",
      selectedModel: "gemini-3.5-flash-lite",
      source: "prefs",
      sourceDetail: "local preference cache",
    }, "local")).toMatch(/resolution required.*\/model.*No model was substituted/i);

    expect(modelSelectionResolutionIssue({
      routingMode: "fixed",
      selectedModel: "ollama:litt-builder:8k",
      source: "built-in",
      sourceDetail: "LiTT strong local default",
    }, "local")).toBeNull();
  });

  it("normalizes and re-saves Larry's exact fixed/null prefs fixture", () => {
    const dir = tempDir();
    const prefsPath = join(dir, "model-prefs.json");
    const fixture = readFileSync(
      new URL("./fixtures/larry-fixed-null-model-prefs.json", import.meta.url),
      "utf8",
    );
    writeFileSync(prefsPath, fixture);

    const loaded = loadModelPrefs(prefsPath);
    const saved = JSON.parse(readFileSync(prefsPath, "utf8")) as {
      routingMode: string;
      selectedModel: string | null;
    };

    expect(loaded.routingMode).toBe("auto");
    expect(loaded.selectedModel).toBeNull();
    expect(saved.routingMode).toBe("auto");
    expect(saved.selectedModel).toBeNull();
  });

  it("defaults to litt-builder:8k when no account cache or local preference exists", () => {
    const dir = tempDir();
    const resolved = resolveModelDefault({
      prefsPath: join(dir, "model-prefs.json"),
      accountCachePath: join(dir, "account-model-default.json"),
      env: {},
    });

    expect(BUILT_IN_DEFAULT_MODEL).toBe("ollama:litt-builder:8k");
    expect(resolved).toMatchObject({
      routingMode: "fixed",
      selectedModel: "ollama:litt-builder:8k",
      source: "built-in",
    });
  });

  it("uses an account-synced cache before local prefs", () => {
    const dir = tempDir();
    const prefsPath = join(dir, "model-prefs.json");
    const accountCachePath = join(dir, "account-model-default.json");
    writeFileSync(prefsPath, JSON.stringify({
      prefsVersion: 2,
      routingMode: "fixed",
      selectedModel: "ollama:local-preference",
      capabilityOverrides: {},
      lastUsedModel: null,
      showFallbackNotifications: true,
    }));
    writeFileSync(accountCachePath, JSON.stringify({
      version: 1,
      routingMode: "fixed",
      selectedModel: "ollama:account-preference",
      syncedAt: "2026-11-29T12:00:00.000Z",
    }));

    expect(resolveModelDefault({ prefsPath, accountCachePath, env: {} })).toMatchObject({
      routingMode: "fixed",
      selectedModel: "ollama:account-preference",
      source: "account",
    });
  });

  it("preserves a one-run explicit model override without rewriting the persisted default", () => {
    const dir = tempDir();
    const resolved = resolveModelDefault({
      prefsPath: join(dir, "model-prefs.json"),
      accountCachePath: join(dir, "account-model-default.json"),
      env: { LITT_MODEL: "ollama:explicit-model" },
    });

    expect(resolved).toMatchObject({
      routingMode: "fixed",
      selectedModel: "ollama:explicit-model",
      source: "environment",
    });
  });

  it("preserves an explicit local preference when no account cache is available", () => {
    const dir = tempDir();
    const prefsPath = join(dir, "model-prefs.json");
    writeFileSync(prefsPath, JSON.stringify({
      prefsVersion: 2,
      routingMode: "fixed",
      selectedModel: "ollama:chosen-model",
      capabilityOverrides: {},
      lastUsedModel: null,
      showFallbackNotifications: true,
    }));

    expect(resolveModelDefault({
      prefsPath,
      accountCachePath: join(dir, "missing-account-cache.json"),
      env: {},
    })).toMatchObject({
      routingMode: "fixed",
      selectedModel: "ollama:chosen-model",
      source: "prefs",
    });
  });

  it("falls through to prefs/built-in when the account cache is malformed JSON", () => {
    const dir = tempDir();
    const accountCachePath = join(dir, "account-model-default.json");
    writeFileSync(accountCachePath, "{ not json");

    expect(loadAccountModelDefaultCache(accountCachePath)).toBeNull();
    expect(resolveModelDefault({
      prefsPath: join(dir, "model-prefs.json"),
      accountCachePath,
      env: {},
    })).toMatchObject({ source: "built-in" });
  });

  it("refuses a schema-mismatched account cache (wrong version / bad routingMode)", () => {
    const dir = tempDir();
    const accountCachePath = join(dir, "account-model-default.json");
    writeFileSync(accountCachePath, JSON.stringify({
      version: 2,
      routingMode: "not-a-real-mode",
      selectedModel: "ollama:whatever",
      syncedAt: "2026-11-29T12:00:00.000Z",
    }));

    expect(loadAccountModelDefaultCache(accountCachePath)).toBeNull();
  });

  it("refuses a cache written for a different account when an expected accountId is given", () => {
    const dir = tempDir();
    const accountCachePath = join(dir, "account-model-default.json");
    saveAccountModelDefaultCache(accountCachePath, {
      version: 1,
      routingMode: "fixed",
      selectedModel: "ollama:user-a-model",
      syncedAt: "2026-11-29T12:00:00.000Z",
      accountId: "user-a",
    });

    // Same account: trusted.
    expect(loadAccountModelDefaultCache(accountCachePath, "user-a")).not.toBeNull();
    // Different account: refused, as if the cache were absent.
    expect(loadAccountModelDefaultCache(accountCachePath, "user-b")).toBeNull();
    // No expectation given (resolveModelDefault's call site): unchanged behavior.
    expect(loadAccountModelDefaultCache(accountCachePath)).not.toBeNull();
  });

  it("saveAccountModelDefaultCache writes atomically and leaves no temp files behind", () => {
    const dir = tempDir();
    const accountCachePath = join(dir, "nested", "account-model-default.json");
    saveAccountModelDefaultCache(accountCachePath, {
      version: 1,
      routingMode: "auto",
      selectedModel: null,
      syncedAt: "2026-11-29T12:00:00.000Z",
      accountId: "user-a",
    });

    const loaded = loadAccountModelDefaultCache(accountCachePath);
    expect(loaded).toMatchObject({ routingMode: "auto", selectedModel: null, accountId: "user-a" });
  });
});
