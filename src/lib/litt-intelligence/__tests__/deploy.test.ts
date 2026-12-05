import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { runDeployFlow, resolveDeployConfig, verifyProductionUrl } from "@/lib/litt-intelligence/deploy";

describe("Deploy: resolveDeployConfig", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("missing configuration fails closed", () => {
    delete process.env.RAILWAY_API_TOKEN;
    delete process.env.RAILWAY_SERVICE_ID;
    delete process.env.RAILWAY_ENVIRONMENT_ID;
    delete process.env.VERCEL_TOKEN;
    delete process.env.VERCEL_PROJECT_ID;

    const result = resolveDeployConfig();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("Railway deployment is not configured");
    }
  });

  it("uses Railway and ignores Vercel envs (no fallback provider)", () => {
    process.env.RAILWAY_API_TOKEN = "railway-token";
    process.env.RAILWAY_SERVICE_ID = "svc-1";
    process.env.RAILWAY_ENVIRONMENT_ID = "env-1";
    process.env.LITT_INFRA_DEPLOY_CONFIRMED_TARGET = "svc-1:env-1";
    process.env.VERCEL_TOKEN = "vercel-token";
    process.env.VERCEL_PROJECT_ID = "prj-1";

    const result = resolveDeployConfig();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.provider).toBe("railway");
      expect(result.config.token).toBe("railway-token");
      expect(result.config.projectId).toBe("svc-1");
      expect(result.config.environmentId).toBe("env-1");
    }
  });

  it("Vercel-only envs fail closed (no Vercel fallback)", () => {
    delete process.env.RAILWAY_API_TOKEN;
    delete process.env.RAILWAY_SERVICE_ID;
    process.env.VERCEL_TOKEN = "vercel-token";
    process.env.VERCEL_PROJECT_ID = "prj-1";

    const result = resolveDeployConfig();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("Railway deployment is not configured");
    }
  });

  it("fails closed when Railway environment id is missing", () => {
    process.env.RAILWAY_API_TOKEN = "railway-token";
    process.env.RAILWAY_SERVICE_ID = "svc-1";
    delete process.env.RAILWAY_ENVIRONMENT_ID;

    const result = resolveDeployConfig();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("RAILWAY_ENVIRONMENT_ID");
    }
  });

  // 2026-12-01 incident: an automated staging acceptance run had
  // RAILWAY_API_TOKEN/SERVICE_ID/ENVIRONMENT_ID present and deploy:execute
  // capability granted, and its auto-approved mutation redeployed real
  // production litt-shell. Presence of credentials alone must never be
  // sufficient authorization.
  it("fails closed when credentials are present but the target is not explicitly confirmed", () => {
    process.env.RAILWAY_API_TOKEN = "railway-token";
    process.env.RAILWAY_SERVICE_ID = "svc-1";
    process.env.RAILWAY_ENVIRONMENT_ID = "env-1";
    delete process.env.LITT_INFRA_DEPLOY_CONFIRMED_TARGET;

    const result = resolveDeployConfig();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("not explicitly confirmed");
      expect(result.error).toContain("LITT_INFRA_DEPLOY_CONFIRMED_TARGET");
    }
  });

  it("fails closed when the confirmation targets a different service:environment pair", () => {
    process.env.RAILWAY_API_TOKEN = "railway-token";
    process.env.RAILWAY_SERVICE_ID = "svc-1";
    process.env.RAILWAY_ENVIRONMENT_ID = "env-1";
    process.env.LITT_INFRA_DEPLOY_CONFIRMED_TARGET = "svc-1:some-other-env";

    const result = resolveDeployConfig();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("not explicitly confirmed");
    }
  });

  it("fails closed on a known LiTT platform production target even when confirmed, without the second opt-in", () => {
    process.env.RAILWAY_API_TOKEN = "railway-token";
    process.env.RAILWAY_SERVICE_ID = "0fbedda0-0053-481c-9e4f-a3ea8100eb16";
    process.env.RAILWAY_ENVIRONMENT_ID = "56de816e-3904-4b35-9dde-031303a6d5cb";
    process.env.LITT_INFRA_DEPLOY_CONFIRMED_TARGET =
      "0fbedda0-0053-481c-9e4f-a3ea8100eb16:56de816e-3904-4b35-9dde-031303a6d5cb";
    delete process.env.LITT_INFRA_DEPLOY_ALLOW_PRODUCTION;

    const result = resolveDeployConfig();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("known LiTT platform production");
      expect(result.error).toContain("LITT_INFRA_DEPLOY_ALLOW_PRODUCTION");
    }
  });

  it("allows a known LiTT platform production target only with both the confirmation and the production opt-in", () => {
    process.env.RAILWAY_API_TOKEN = "railway-token";
    process.env.RAILWAY_SERVICE_ID = "0fbedda0-0053-481c-9e4f-a3ea8100eb16";
    process.env.RAILWAY_ENVIRONMENT_ID = "56de816e-3904-4b35-9dde-031303a6d5cb";
    process.env.LITT_INFRA_DEPLOY_CONFIRMED_TARGET =
      "0fbedda0-0053-481c-9e4f-a3ea8100eb16:56de816e-3904-4b35-9dde-031303a6d5cb";
    process.env.LITT_INFRA_DEPLOY_ALLOW_PRODUCTION = "1";

    const result = resolveDeployConfig();
    expect(result.ok).toBe(true);
  });

  it("a non-platform target needs only the confirmation, not the production opt-in", () => {
    process.env.RAILWAY_API_TOKEN = "railway-token";
    process.env.RAILWAY_SERVICE_ID = "svc-disposable";
    process.env.RAILWAY_ENVIRONMENT_ID = "env-disposable";
    process.env.LITT_INFRA_DEPLOY_CONFIRMED_TARGET = "svc-disposable:env-disposable";
    delete process.env.LITT_INFRA_DEPLOY_ALLOW_PRODUCTION;

    const result = resolveDeployConfig();
    expect(result.ok).toBe(true);
  });

  it("defaults tokenType to 'account' when RAILWAY_TOKEN_TYPE is unset", () => {
    process.env.RAILWAY_API_TOKEN = "railway-token";
    process.env.RAILWAY_SERVICE_ID = "svc-disposable";
    process.env.RAILWAY_ENVIRONMENT_ID = "env-disposable";
    process.env.LITT_INFRA_DEPLOY_CONFIRMED_TARGET = "svc-disposable:env-disposable";
    delete process.env.RAILWAY_TOKEN_TYPE;

    const result = resolveDeployConfig();
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.tokenType).toBe("account");
  });

  it("resolves tokenType 'project' when explicitly configured", () => {
    process.env.RAILWAY_API_TOKEN = "railway-token";
    process.env.RAILWAY_SERVICE_ID = "svc-disposable";
    process.env.RAILWAY_ENVIRONMENT_ID = "env-disposable";
    process.env.LITT_INFRA_DEPLOY_CONFIRMED_TARGET = "svc-disposable:env-disposable";
    process.env.RAILWAY_TOKEN_TYPE = "project";

    const result = resolveDeployConfig();
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.tokenType).toBe("project");
  });

  it("fails closed on an unrecognized RAILWAY_TOKEN_TYPE rather than guessing an auth header", () => {
    process.env.RAILWAY_API_TOKEN = "railway-token";
    process.env.RAILWAY_SERVICE_ID = "svc-disposable";
    process.env.RAILWAY_ENVIRONMENT_ID = "env-disposable";
    process.env.LITT_INFRA_DEPLOY_CONFIRMED_TARGET = "svc-disposable:env-disposable";
    process.env.RAILWAY_TOKEN_TYPE = "oauth";

    const result = resolveDeployConfig();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("RAILWAY_TOKEN_TYPE");
  });
});

describe("Deploy: runDeployFlow", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("missing configuration fails closed", async () => {
    delete process.env.RAILWAY_API_TOKEN;
    delete process.env.RAILWAY_SERVICE_ID;
    delete process.env.RAILWAY_ENVIRONMENT_ID;
    delete process.env.VERCEL_TOKEN;
    delete process.env.VERCEL_PROJECT_ID;

    const result = await runDeployFlow();
    expect(result.success).toBe(false);
    expect(result.error).toContain("Railway deployment is not configured");
  });

  it("Railway successful deploy and verify", async () => {
    process.env.RAILWAY_API_TOKEN = "test-token";
    process.env.RAILWAY_SERVICE_ID = "svc-123";
    process.env.RAILWAY_ENVIRONMENT_ID = "env-123";
    process.env.LITT_INFRA_DEPLOY_CONFIRMED_TARGET = "svc-123:env-123";
    process.env.DEPLOY_PRODUCTION_URL = "https://example.litlabs.net";

    const fetchFn = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { serviceInstanceDeployV2: "dep-1" } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { deployment: { id: "dep-1", status: "SUCCESS" } } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => "ok",
      });

    const result = await runDeployFlow({ fetchFn, poll: { intervalMs: 10, maxAttempts: 2 } });

    expect(result.success).toBe(true);
    expect(result.deploymentId).toBe("dep-1");
    expect(result.productionUrl).toBe("https://example.litlabs.net");
    expect(result.verification?.success).toBe(true);
  });

  it("Railway failed deploy", async () => {
    process.env.RAILWAY_API_TOKEN = "test-token";
    process.env.RAILWAY_SERVICE_ID = "svc-123";
    process.env.RAILWAY_ENVIRONMENT_ID = "env-123";
    process.env.LITT_INFRA_DEPLOY_CONFIRMED_TARGET = "svc-123:env-123";

    const fetchFn = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { serviceInstanceDeployV2: "dep-2" } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { deployment: { id: "dep-2", status: "FAILED" } } }),
      });

    const result = await runDeployFlow({ fetchFn, poll: { intervalMs: 10, maxAttempts: 2 } });

    expect(result.success).toBe(false);
    expect(result.error).toContain("dep-2");
    expect(result.error).toContain("FAILED");
  });

  it("sends Project-Access-Token, never Authorization, when configured as a project token", async () => {
    process.env.RAILWAY_API_TOKEN = "test-token";
    process.env.RAILWAY_SERVICE_ID = "svc-123";
    process.env.RAILWAY_ENVIRONMENT_ID = "env-123";
    process.env.LITT_INFRA_DEPLOY_CONFIRMED_TARGET = "svc-123:env-123";
    process.env.RAILWAY_TOKEN_TYPE = "project";

    const fetchFn = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { serviceInstanceDeployV2: "dep-4" } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { deployment: { id: "dep-4", status: "SUCCESS" } } }),
      });

    await runDeployFlow({ fetchFn, poll: { intervalMs: 10, maxAttempts: 2 } });

    for (const call of fetchFn.mock.calls) {
      const headers = call[1]?.headers as Record<string, string>;
      expect(headers).toHaveProperty("Project-Access-Token", "test-token");
      expect(headers).not.toHaveProperty("Authorization");
    }
  });

  it("token never appears in returned errors", async () => {
    process.env.RAILWAY_API_TOKEN = "supersecret-token-xyz";
    process.env.RAILWAY_SERVICE_ID = "svc-123";
    process.env.RAILWAY_ENVIRONMENT_ID = "env-123";
    process.env.LITT_INFRA_DEPLOY_CONFIRMED_TARGET = "svc-123:env-123";

    const fetchFn = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ errors: [{ message: "supersecret-token-xyz is invalid" }] }),
    });

    const result = await runDeployFlow({ fetchFn });

    expect(result.success).toBe(false);
    expect(result.error).not.toContain("supersecret-token-xyz");
    expect(result.error).toMatch(/\.\.\./);
  });

  it("timeout", async () => {
    process.env.RAILWAY_API_TOKEN = "test-token";
    process.env.RAILWAY_SERVICE_ID = "svc-123";
    process.env.RAILWAY_ENVIRONMENT_ID = "env-123";
    process.env.LITT_INFRA_DEPLOY_CONFIRMED_TARGET = "svc-123:env-123";

    const fetchFn = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { serviceInstanceDeployV2: "dep-t" } }),
      })
      .mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: { deployment: { id: "dep-t", status: "PENDING" } } }),
      });

    const result = await runDeployFlow({ fetchFn, poll: { intervalMs: 10, maxAttempts: 3 } });

    expect(result.success).toBe(false);
    expect(result.error).toContain("TIMEOUT");
  });

  it("cancelled deployment", async () => {
    process.env.RAILWAY_API_TOKEN = "test-token";
    process.env.RAILWAY_SERVICE_ID = "svc-123";
    process.env.RAILWAY_ENVIRONMENT_ID = "env-123";
    process.env.LITT_INFRA_DEPLOY_CONFIRMED_TARGET = "svc-123:env-123";

    const controller = new AbortController();
    controller.abort("stop");

    const fetchFn = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });

    const result = await runDeployFlow({ fetchFn, signal: controller.signal });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Cancelled");
  });

  it("deployment succeeds but no production URL", async () => {
    process.env.RAILWAY_API_TOKEN = "test-token";
    process.env.RAILWAY_SERVICE_ID = "svc-123";
    process.env.RAILWAY_ENVIRONMENT_ID = "env-123";
    process.env.LITT_INFRA_DEPLOY_CONFIRMED_TARGET = "svc-123:env-123";

    const fetchFn = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { serviceInstanceDeployV2: "dep-3" } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { deployment: { id: "dep-3", status: "SUCCESS" } } }),
      });

    const result = await runDeployFlow({ fetchFn, poll: { intervalMs: 10, maxAttempts: 2 } });

    expect(result.success).toBe(false);
    expect(result.error).toContain("no production URL");
  });
});

describe("Deploy: verifyProductionUrl", () => {
  it("production URL verification succeeds", async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => "ok" });
    const result = await verifyProductionUrl("https://example.litlabs.net", { fetchFn, timeoutMs: 100 });

    expect(result.success).toBe(true);
    expect(result.detail).toContain("HTTP 200");
  });

  it("production URL verification fails on non-2xx", async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => "error" });
    const result = await verifyProductionUrl("https://example.litlabs.net", { fetchFn, timeoutMs: 100 });

    expect(result.success).toBe(false);
    expect(result.detail).toContain("HTTP 500");
  });

  it("production URL verification falls back to /api/health", async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => "not found" })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => "ok" });

    const result = await verifyProductionUrl("https://example.litlabs.net", { fetchFn, timeoutMs: 100 });

    expect(result.success).toBe(true);
    expect(result.url).toBe("https://example.litlabs.net/api/health");
  });

  it("production URL verification fails when every candidate fails", async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: false, status: 503, text: async () => "down" });
    const result = await verifyProductionUrl("https://example.litlabs.net/", { fetchFn, timeoutMs: 100 });

    expect(result.success).toBe(false);
    expect(result.detail).toContain("HTTP 503");
  });
});
