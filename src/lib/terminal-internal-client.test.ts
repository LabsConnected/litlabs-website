/**
 * Regression tests for terminal-server call timeouts.
 *
 * Covers the "Preparing preview…" eternal-spinner incident (2026-09-14):
 * every fetch in terminal-internal-client previously had NO timeout, so a
 * hung terminal server left Studio previews stuck on "starting" for hours
 * with no error and no retry. Every call must now fail loudly within a
 * bounded time.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  fetchWithTimeout,
  TERMINAL_TIMEOUTS,
  getPreviewStatusInternal,
  getWorkspaceInternal,
  getPreviewLogsInternal,
  startPreviewInternal,
  stopPreviewInternal,
  restartPreviewInternal,
  prepareWorkspaceInternal,
} from "./terminal-internal-client";

const SERVICE_KEY = "x".repeat(32);

/**
 * Like a real fetch against a hung server: never resolves on its own,
 * but rejects with AbortError when the signal aborts.
 */
function hangUntilAborted(signal?: AbortSignal | null): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const onAbort = () =>
      reject(new DOMException("This operation was aborted", "AbortError"));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function hangingFetchMock(): (
  url: string | URL | Request,
  init?: RequestInit,
) => Promise<Response> {
  return (_url, init) => hangUntilAborted(init?.signal as AbortSignal | null);
}

function okJson(payload: unknown): Promise<Response> {
  return Promise.resolve(
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

describe("fetchWithTimeout", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = vi.fn() as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it("resolves normally when fetch responds in time", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(() => okJson({ ok: true }));

    const resp = await fetchWithTimeout(
      "https://example.test/x",
      { method: "POST", body: "{}" },
      1000,
      "POST /x",
    );
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ ok: true });
  });

  it("passes init through and attaches an AbortSignal", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(() => okJson({}));

    await fetchWithTimeout(
      "https://example.test/x",
      { method: "POST", headers: { "X-A": "b" }, body: "{}" },
      1000,
      "POST /x",
    );
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "X-A": "b" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("throws a descriptive timeout error when fetch hangs", async () => {
    vi.mocked(fetch).mockImplementation(hangingFetchMock());

    const err = await fetchWithTimeout(
      "https://example.test/internal/workspace/abc/preview/start",
      { method: "POST" },
      50,
      "POST /internal/workspace/{id}/preview/start",
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toContain("timed out");
    expect(message).toContain("POST /internal/workspace/{id}/preview/start");
    expect(message).toContain("never completed");
  });

  it("propagates non-timeout fetch errors unchanged", async () => {
    const boom = new TypeError("fetch failed");
    vi.mocked(fetch).mockImplementation(() => Promise.reject(boom));

    const err = await fetchWithTimeout(
      "https://example.test/x",
      {},
      1000,
      "GET /x",
    ).catch((e: unknown) => e);

    expect(err).toBe(boom);
  });
});

describe("TERMINAL_TIMEOUTS", () => {
  it("defines a positive timeout for every terminal-server operation", () => {
    const keys = [
      "prepareWorkspace",
      "startPreview",
      "restartPreview",
      "getWorkspace",
      "getPreviewStatus",
      "stopPreview",
      "getPreviewLogs",
    ] as const;
    for (const key of keys) {
      expect(TERMINAL_TIMEOUTS[key]).toBeGreaterThan(0);
    }
  });

  it("aligns start/restart with the Studio panel's 330s start budget (round 5)", () => {
    // PR #1007 raised the panel's start-POST budget to 330s, but this
    // client kept aborting the web→terminal start at 120s — inside the
    // terminal handler's legitimate lock-queue + install window — which
    // produced the live "Terminal server timed out after 120s:
    // POST /internal/workspace/{id}/preview/start" failure. The budgets
    // must not drift apart again.
    expect(TERMINAL_TIMEOUTS.startPreview).toBe(330_000);
    expect(TERMINAL_TIMEOUTS.restartPreview).toBe(330_000);
  });

  it("gives slow operations (prepare/start) larger budgets than status checks", () => {
    expect(TERMINAL_TIMEOUTS.prepareWorkspace).toBeGreaterThan(
      TERMINAL_TIMEOUTS.getPreviewStatus,
    );
    expect(TERMINAL_TIMEOUTS.startPreview).toBeGreaterThan(
      TERMINAL_TIMEOUTS.getPreviewStatus,
    );
    expect(TERMINAL_TIMEOUTS.restartPreview).toBeGreaterThan(
      TERMINAL_TIMEOUTS.stopPreview,
    );
  });
});

describe("terminal client functions wire timeouts", () => {
  let origEnv: NodeJS.ProcessEnv;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    origEnv = { ...process.env };
    process.env.TERMINAL_INTERNAL_SERVICE_KEY = SERVICE_KEY;
    process.env.TERMINAL_SERVER_URL = "https://terminal.test";
    globalThis.fetch = vi.fn() as unknown as typeof fetch;
  });

  afterEach(() => {
    process.env = origEnv;
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it.each([
    ["prepareWorkspaceInternal", () =>
      prepareWorkspaceInternal({
        sourceType: "managed",
        userId: "u",
        projectId: "p",
        templateId: "blank-static",
      }),
    ],
    ["getWorkspaceInternal", () => getWorkspaceInternal("ws1", "u")],
    ["getPreviewStatusInternal", () => getPreviewStatusInternal("ws1", "u")],
    ["getPreviewLogsInternal", () => getPreviewLogsInternal("ws1", "u")],
    ["startPreviewInternal", () => startPreviewInternal("ws1", "u")],
    ["stopPreviewInternal", () => stopPreviewInternal("ws1", "u")],
    ["restartPreviewInternal", () => restartPreviewInternal("ws1", "u")],
  ])("%s sends an AbortSignal with fetch (timeout wired)", async (_name, invoke) => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(() =>
      okJson({ workspaceId: "ws1", status: "ready", logs: [] }),
    );

    await invoke();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    // The only code path that attaches a signal is fetchWithTimeout.
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("a hung terminal server surfaces as a timeout error, not a hang", async () => {
    vi.mocked(fetch).mockImplementation(hangingFetchMock());

    const err = await getPreviewStatusInternal("ws1", "u").catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("timed out");
  }, 30_000);

  it("uses the internal host when public and internal hosts differ", async () => {
    process.env.TERMINAL_SERVER_INTERNAL_URL = "https://terminal.internal.test";
    process.env.TERMINAL_SERVER_URL = "https://terminal.public.test";
    vi.mocked(fetch).mockImplementation(() =>
      okJson({ workspaceId: "ws1", status: "ready", logs: [] }),
    );

    await getWorkspaceInternal("ws1", "u");

    const [url] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://terminal.internal.test/internal/workspace/ws1?userId=u");
    expect(url).not.toContain("terminal.public.test");
  });

  it("getPreviewStatusInternal passes the runtime serveMode through untouched", async () => {
    vi.mocked(fetch).mockImplementation(() =>
      okJson({
        workspaceId: "ws1",
        status: "starting",
        logs: [],
        serveMode: "production-build",
      }),
    );

    const status = await getPreviewStatusInternal("ws1", "u");
    expect(status?.serveMode).toBe("production-build");
  });
});

describe("error-code threading (wave-4 truth-in-UI)", () => {
  let origEnv: NodeJS.ProcessEnv;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    origEnv = { ...process.env };
    process.env.TERMINAL_INTERNAL_SERVICE_KEY = SERVICE_KEY;
    process.env.TERMINAL_SERVER_URL = "https://terminal.test";
    globalThis.fetch = vi.fn() as unknown as typeof fetch;
  });

  afterEach(() => {
    process.env = origEnv;
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  function errorResponse(body: string, status: number): Promise<Response> {
    return Promise.resolve(new Response(body, { status, headers: { "Content-Type": "application/json" } }));
  }

  it("prepareWorkspaceInternal attaches the terminal-server's 503 code to the thrown error", async () => {
    vi.mocked(fetch).mockImplementation(() =>
      errorResponse(
        JSON.stringify({
          error: "Host execution is disabled in production (workspace.prepare(git,install)); a verified sandbox is required",
          code: "HOST_EXECUTION_DISABLED",
        }),
        503,
      ),
    );

    const err = await prepareWorkspaceInternal({
      sourceType: "github",
      userId: "u",
      projectId: "p",
      installationId: 1,
      owner: "o",
      repo: "r",
      branch: "main",
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("Workspace prepare failed (503)");
    expect((err as Error & { code?: string }).code).toBe("HOST_EXECUTION_DISABLED");
  });

  it("prepareWorkspaceInternal leaves generic failures codeless", async () => {
    vi.mocked(fetch).mockImplementation(() => errorResponse("boom", 500));

    const err = await prepareWorkspaceInternal({
      sourceType: "managed",
      userId: "u",
      projectId: "p",
      templateId: "blank-static",
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error & { code?: string }).code).toBeUndefined();
  });

  it("startPreviewInternal reads the code field the terminal-server actually sends", async () => {
    vi.mocked(fetch).mockImplementation(() =>
      errorResponse(
        JSON.stringify({ error: "Host execution is disabled", code: "HOST_EXECUTION_DISABLED" }),
        503,
      ),
    );

    const err = await startPreviewInternal("ws1", "u").catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error & { code?: string }).code).toBe("HOST_EXECUTION_DISABLED");
  });
});

describe("slept terminal service classification", () => {
  let origEnv: NodeJS.ProcessEnv;
  const origFetch = globalThis.fetch;
  const sleptBody = JSON.stringify({
    status: "error",
    code: 404,
    message: "Application not found",
    request_id: "_Spweab6SFyFNH4q0_TJvA",
  });

  beforeEach(() => {
    origEnv = { ...process.env };
    process.env.TERMINAL_INTERNAL_SERVICE_KEY = SERVICE_KEY;
    process.env.TERMINAL_SERVER_URL = "https://terminal.test";
    globalThis.fetch = vi.fn() as unknown as typeof fetch;
  });

  afterEach(() => {
    process.env = origEnv;
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  function sleptResponse(): Promise<Response> {
    return Promise.resolve(
      new Response(sleptBody, {
        status: 404,
        headers: { "Content-Type": "application/json" },
      }),
    );
  }

  it("getPreviewStatusInternal throws plain sleeping instead of returning stopped/null", async () => {
    vi.mocked(fetch).mockImplementation(sleptResponse);

    const err = await getPreviewStatusInternal("ws1", "u").catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("Preview service is asleep");
    expect((err as Error).message).not.toContain("Application not found");
    expect((err as Error & { code?: string }).code).toBe("PREVIEW_SERVICE_SLEEPING");
  });

  it("getWorkspaceInternal throws plain sleeping instead of reporting a lost workspace", async () => {
    vi.mocked(fetch).mockImplementation(sleptResponse);

    const err = await getWorkspaceInternal("ws1", "u").catch((e: unknown) => e);

    expect((err as Error & { code?: string }).code).toBe("PREVIEW_SERVICE_SLEEPING");
  });

  it("genuine terminal 404s still return null for workspace/status", async () => {
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: "Workspace not found" }), { status: 404 }),
      ),
    );

    await expect(getWorkspaceInternal("ws1", "u")).resolves.toBeNull();
    await expect(getPreviewStatusInternal("ws1", "u")).resolves.toBeNull();
  });

  it("start/restart/prepare surface plain sleeping with the structured code", async () => {
    vi.mocked(fetch).mockImplementation(sleptResponse);

    for (const invoke of [
      () => startPreviewInternal("ws1", "u"),
      () => restartPreviewInternal("ws1", "u"),
      () =>
        prepareWorkspaceInternal({
          sourceType: "managed",
          userId: "u",
          projectId: "p",
          templateId: "blank-static",
        }),
    ]) {
      const err = await invoke().catch((e: unknown) => e);
      expect((err as Error).message).toContain("Preview service is asleep");
      expect((err as Error).message).not.toContain("request_id");
      expect((err as Error & { code?: string }).code).toBe("PREVIEW_SERVICE_SLEEPING");
    }
  });
});
