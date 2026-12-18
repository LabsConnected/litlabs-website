import { existsSync } from "fs";
import path from "path";
import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect, E2E_GATES } from "./fixtures";

/**
 * Shared helpers for the isolated Studio E2E specs.
 *
 * Auth uses the real Clerk dev-instance storage states produced by
 * auth.setup.ts. Both the primary user (A) and the second isolation user (B)
 * are real Clerk users; no fabricated sessions or middleware bypass exist.
 */

export const BASE = process.env.E2E_BASE_URL ?? "http://127.0.0.1:3001";

export const AUTH_STATE_A = process.env.E2E_AUTH_STATE
  ? path.resolve(process.env.E2E_AUTH_STATE)
  : path.join(__dirname, ".clerk", "user-e2e.json");

export const AUTH_STATE_B = process.env.E2E_AUTH_STATE_B
  ? path.resolve(process.env.E2E_AUTH_STATE_B)
  : path.join(__dirname, ".clerk", "user-e2e-b.json");

export function authStateReady(file: string): boolean {
  return existsSync(file);
}

export function skipUnlessStack(): void {
  test.skip(
    !E2E_GATES.stackReady,
    "isolated stack not declared ready — set E2E_STACK_READY=true",
  );
}

export function skipUnlessAuthedProject(authStateFile = AUTH_STATE_A): void {
  const projectName = test.info().project.name;
  test.skip(
    projectName !== "e2e-authenticated",
    `requires the e2e-authenticated project (current: ${projectName})`,
  );
  test.skip(
    !authStateReady(authStateFile),
    `no verified Clerk dev storage state at ${authStateFile} — auth.setup.ts must run first (E2E_CLERK_AUTH=true)`,
  );
}

/**
 * Mint a fresh Bearer token from the page's LIVE Clerk session. Dev-instance
 * session JWTs expire quickly, so long journeys mint per request.
 */
export async function freshAuthHeader(page: Page): Promise<Record<string, string>> {
  await page.waitForFunction(
    () => {
      const clerk = (
        window as Window & { Clerk?: { loaded?: boolean; session?: unknown } }
      ).Clerk;
      return Boolean(clerk?.loaded && clerk?.session);
    },
    undefined,
    { timeout: 30_000 },
  );
  const token = await page.evaluate(async () => {
    const clerk = (
      window as Window & {
        Clerk?: {
          session?: { getToken?: (o?: { skipCache?: boolean }) => Promise<string | null> };
        };
      }
    ).Clerk;
    return clerk?.session?.getToken
      ? clerk.session.getToken({ skipCache: true })
      : null;
  });
  if (!token) throw new Error("fresh Clerk session token required for fixture API calls");
  return { Authorization: `Bearer ${token}` };
}

export async function apiFetch(
  request: APIRequestContext,
  page: Page,
  urlOrPath: string,
  init: {
    method?: string;
    data?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  const url = urlOrPath.startsWith("http") ? urlOrPath : `${BASE}${urlOrPath}`;
  const headers = {
    ...(await freshAuthHeader(page)),
    ...(init.headers ?? {}),
  };
  return request.fetch(url, {
    method: init.method ?? "GET",
    headers,
    ...(init.data !== undefined ? { data: init.data } : {}),
  });
}

export async function apiJson<T = Record<string, unknown>>(
  request: APIRequestContext,
  page: Page,
  urlOrPath: string,
  init: {
    method?: string;
    data?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; body: T }> {
  const resp = await apiFetch(request, page, urlOrPath, init);
  const text = await resp.text();
  let body: T;
  try {
    body = JSON.parse(text) as T;
  } catch {
    throw new Error(
      `expected JSON from ${init.method ?? "GET"} ${urlOrPath}, got ${resp.status()}: ${text.slice(0, 200)}`,
    );
  }
  return { status: resp.status(), body };
}

export async function createDisposableProject(
  request: APIRequestContext,
  page: Page,
  prefix: string,
  templateId = "blank-static",
): Promise<string> {
  const resp = await apiFetch(request, page, "/api/studio-projects", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    data: {
      sourceType: "managed",
      name: `${prefix}-${Date.now()}-${Math.floor(Math.random() * 10_000)}`,
      templateId,
    },
  });
  expect(resp.status(), `project create should succeed, got ${resp.status()}`).toBe(201);
  const body = (await resp.json()) as { project?: { id?: string } };
  const id = body.project?.id;
  expect(id, "response must include project.id").toBeTruthy();
  return id!;
}

export async function deleteProject(
  request: APIRequestContext,
  page: Page,
  projectId: string,
): Promise<void> {
  const resp = await apiFetch(request, page, `/api/studio-projects/${projectId}`, {
    method: "DELETE",
  }).catch(() => null);
  if (!resp) return;
  // 200 or 404 (already gone) are both acceptable cleanup results.
  expect([200, 404]).toContain(resp.status());
}

export async function writeFileText(
  request: APIRequestContext,
  page: Page,
  projectId: string,
  filePath: string,
  content: string,
): Promise<void> {
  const resp = await apiFetch(request, page, `/api/studio-projects/${projectId}/files`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    data: { action: "write", path: filePath, content },
  });
  expect(
    resp.ok(),
    `write ${filePath} should succeed, got ${resp.status()}: ${(await resp.text()).slice(0, 200)}`,
  ).toBe(true);
}

export async function deleteFile(
  request: APIRequestContext,
  page: Page,
  projectId: string,
  filePath: string,
): Promise<void> {
  const resp = await apiFetch(request, page, `/api/studio-projects/${projectId}/files`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    data: { action: "delete", path: filePath },
  });
  expect(
    resp.ok() || resp.status() === 404,
    `delete ${filePath} should succeed or already be absent, got ${resp.status()}`,
  ).toBe(true);
}

export async function readFileText(
  request: APIRequestContext,
  page: Page,
  projectId: string,
  filePath: string,
): Promise<string | null> {
  const resp = await apiFetch(request, page, `/api/studio-projects/${projectId}/files`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    data: { action: "read", path: filePath },
  });
  if (!resp.ok()) return null;
  const data = (await resp.json()) as { content?: string };
  return data.content ?? null;
}

export async function createConversation(
  request: APIRequestContext,
  page: Page,
  projectId: string,
): Promise<{ id: string; revision: number }> {
  const resp = await apiFetch(request, page, "/api/studio/conversations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    data: { projectId, forceNew: true },
  });
  expect([200, 201]).toContain(resp.status());
  const body = (await resp.json()) as {
    conversation?: { id?: string; revision?: number };
  };
  expect(body.conversation?.id).toBeTruthy();
  return {
    id: body.conversation!.id!,
    revision: body.conversation!.revision ?? 1,
  };
}

export async function postMessage(
  request: APIRequestContext,
  page: Page,
  conversationId: string,
  opts: { message: string; clientRequestId: string; expectedRevision: number },
): Promise<{ status: number; body: string }> {
  const resp = await apiFetch(
    request,
    page,
    `/api/studio/conversations/${conversationId}/messages`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      data: {
        message: opts.message,
        clientRequestId: opts.clientRequestId,
        expectedRevision: opts.expectedRevision,
      },
    },
  );
  return { status: resp.status(), body: await resp.text() };
}

export function parseSseEvents(sse: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const line of sse.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const payload = line.slice("data: ".length).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") events.push(parsed);
    } catch {
      // Not JSON — ignore non-event lines.
    }
  }
  return events;
}

export function findEvent(
  events: Array<Record<string, unknown>>,
  type: string,
): Record<string, unknown> | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === type) return events[i];
  }
  return undefined;
}

export async function readWalletBalance(
  request: APIRequestContext,
  page: Page,
): Promise<number> {
  const resp = await apiFetch(request, page, "/api/wallet");
  expect(resp.ok(), `wallet read should succeed, got ${resp.status()}`).toBe(true);
  const body = (await resp.json()) as { balance?: number };
  expect(typeof body.balance).toBe("number");
  return body.balance!;
}
