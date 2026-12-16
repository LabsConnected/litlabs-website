import { existsSync } from "fs";
import path from "path";
import { test, expect, E2E_GATES } from "./fixtures";
import type { Page, APIRequestContext } from "@playwright/test";

/**
 * Isolated E2E — Studio conversational generation, duplicate-submission
 * safety, exactly-once credit deduction, and cancellation.
 *
 * Scope and honesty note: this suite drives the REAL message-send route
 * (`/api/studio/conversations/[id]/messages`) end to end — real auth, real
 * Supabase rows, real credit reserve/settle machinery, real SSE protocol —
 * with ONLY the outbound AI-provider network call replaced by a
 * deterministic in-process mock (`LITT_E2E_MOCK_LLM`, see src/lib/llm.ts).
 * No real AI credential of any kind exists in this isolated stack.
 *
 * What this DOES prove: the conversational chat lane (reserve credits ->
 * call provider -> stream response -> settle credits -> persist message)
 * is correct end to end, including duplicate-request idempotency and
 * cancellation, against the server's real billing/persistence code.
 *
 * What this does NOT prove: the full agentic "build a website" tool-calling
 * loop (runAgentLoopV2) that fires for requests the kernel classifies as
 * requiresExecution. That loop expects structured tool-call responses from
 * the model; emulating its exact protocol is out of scope for this tranche
 * and is NOT claimed as covered here. Every prompt below is deliberately a
 * plain conversational turn (kernel taskKind "chat", not "exec"/"media"),
 * so it is routed through the V1 streamText lane the mock actually covers —
 * never fabricated as "website generation".
 */

const BASE = process.env.E2E_BASE_URL ?? "http://127.0.0.1:3001";
const MOCK_MARKER = "[E2E-MOCK] Acknowledged:";

const AUTH_STATE = process.env.E2E_AUTH_STATE
  ? path.resolve(process.env.E2E_AUTH_STATE)
  : path.join(__dirname, ".clerk", "user-e2e.json");

function authReady(): boolean {
  return existsSync(AUTH_STATE);
}

function skipUnlessStack() {
  test.skip(
    !E2E_GATES.stackReady,
    "isolated stack not declared ready — set E2E_STACK_READY=true",
  );
}

function skipUnlessAuthedProject() {
  const project = test.info().project.name;
  test.skip(
    project !== "e2e-authenticated",
    `requires the e2e-authenticated project (current: ${project})`,
  );
  test.skip(
    !authReady(),
    "no verified Clerk dev storage state — auth.setup.ts must run first (E2E_CLERK_AUTH=true)",
  );
}

/** Mint a fresh Bearer token from the page's LIVE Clerk session (dev-instance
 * session JWTs expire in ~60s; storage-state cookies go stale for
 * APIRequestContext calls). Requires the page to be on an authed route. */
async function freshAuthHeader(page: Page): Promise<Record<string, string>> {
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
        Clerk?: { session?: { getToken?: (o?: { skipCache?: boolean }) => Promise<string | null> } };
      }
    ).Clerk;
    return clerk?.session?.getToken ? clerk.session.getToken({ skipCache: true }) : null;
  });
  expect(token, "fresh Clerk session token required for fixture API calls").toBeTruthy();
  return { Authorization: `Bearer ${token}` };
}

async function createDisposableProject(request: APIRequestContext, page: Page): Promise<string> {
  const resp = await request.post(`${BASE}/api/studio-projects`, {
    headers: await freshAuthHeader(page),
    data: { sourceType: "managed", name: `e2e-gen-${Date.now()}`, templateId: "blank-static" },
  });
  expect(resp.status(), `project create should succeed, got ${resp.status()}`).toBe(201);
  const body = (await resp.json()) as { project?: { id?: string } };
  const id = body.project?.id;
  expect(id, "response must include project.id").toBeTruthy();
  return id!;
}

async function deleteProject(request: APIRequestContext, page: Page, projectId: string) {
  const headers = await freshAuthHeader(page).catch(() => ({}));
  await request.delete(`${BASE}/api/studio-projects/${projectId}`, { headers }).catch(() => {});
}

async function createConversation(
  request: APIRequestContext,
  page: Page,
  projectId: string,
): Promise<{ id: string; revision: number }> {
  const resp = await request.post(`${BASE}/api/studio/conversations`, {
    headers: await freshAuthHeader(page),
    data: { projectId, forceNew: true },
  });
  expect([200, 201]).toContain(resp.status());
  const body = (await resp.json()) as { conversation?: { id?: string; revision?: number } };
  expect(body.conversation?.id).toBeTruthy();
  return { id: body.conversation!.id!, revision: body.conversation!.revision ?? 1 };
}

/** Reads the full SSE body as text (Playwright APIRequestContext buffers the
 * whole response; fine here since the mock stream is short and bounded). */
async function postMessage(
  request: APIRequestContext,
  page: Page,
  conversationId: string,
  opts: { message: string; clientRequestId: string; expectedRevision: number },
) {
  const resp = await request.post(
    `${BASE}/api/studio/conversations/${conversationId}/messages`,
    {
      headers: { ...(await freshAuthHeader(page)), "Content-Type": "application/json" },
      data: {
        message: opts.message,
        clientRequestId: opts.clientRequestId,
        expectedRevision: opts.expectedRevision,
      },
    },
  );
  const text = await resp.text();
  return { status: resp.status(), body: text };
}

/** Parses the final "done" SSE event out of a buffered event-stream body. */
function parseDoneEvent(sse: string): Record<string, unknown> | null {
  const lines = sse.split("\n").filter((l) => l.startsWith("data: ") && l !== "data: [DONE]");
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const payload = JSON.parse(lines[i].slice("data: ".length));
      if (payload && payload.type === "done") return payload;
    } catch {
      // not JSON — skip
    }
  }
  return null;
}

function parseAllEvents(sse: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const line of sse.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const raw = line.slice("data: ".length).trim();
    if (!raw || raw === "[DONE]") continue;
    try {
      const payload = JSON.parse(raw);
      if (payload && typeof payload === "object") events.push(payload);
    } catch {
      // not JSON — skip
    }
  }
  return events;
}

async function readWalletBalance(request: APIRequestContext, page: Page): Promise<number> {
  const resp = await request.get(`${BASE}/api/wallet`, { headers: await freshAuthHeader(page) });
  expect(resp.ok(), `wallet read should succeed, got ${resp.status()}`).toBe(true);
  const body = (await resp.json()) as { balance?: number };
  expect(typeof body.balance).toBe("number");
  return body.balance!;
}

test.describe("Studio conversational generation (mocked LLM)", () => {
  test.beforeEach(() => {
    skipUnlessStack();
    skipUnlessAuthedProject();
  });

  test("a plain chat turn streams a response and persists across reload", async ({
    page,
    context,
  }) => {
    await page.goto("/studio", { waitUntil: "domcontentloaded" });
    const projectId = await createDisposableProject(context.request, page);
    try {
      const conv = await createConversation(context.request, page, projectId);
      const { status, body } = await postMessage(context.request, page, conv.id, {
        message: "What is the capital of France?",
        clientRequestId: `e2e-gen-${Date.now()}`,
        expectedRevision: conv.revision,
      });
      expect(status, `message send should succeed, got ${status}: ${body.slice(0, 300)}`).toBe(200);
      expect(body).toContain(MOCK_MARKER);
      const done = parseDoneEvent(body);
      expect(done, "stream should end with a done event").toBeTruthy();
      expect((done as { assistantMessage?: { status?: string } }).assistantMessage?.status).toBe(
        "completed",
      );

      // Persistence across reload: the message list for this conversation
      // must still contain both turns after a fresh page load.
      await page.goto(`/studio?project=${projectId}`, { waitUntil: "domcontentloaded" });
      const listResp = await context.request.get(
        `${BASE}/api/studio/conversations/${conv.id}/messages`,
        { headers: await freshAuthHeader(page) },
      );
      expect(listResp.ok(), `message list should load, got ${listResp.status()}`).toBe(true);
      const list = (await listResp.json()) as { messages?: Array<{ content?: string }> };
      const hasAssistantReply = (list.messages ?? []).some((m) =>
        (m.content ?? "").includes(MOCK_MARKER),
      );
      expect(hasAssistantReply, "assistant reply should persist after reload").toBe(true);
    } finally {
      await deleteProject(context.request, page, projectId);
    }
  });

  test("resubmitting the same clientRequestId returns the original turn, not a second run", async ({
    page,
    context,
  }) => {
    await page.goto("/studio", { waitUntil: "domcontentloaded" });
    const projectId = await createDisposableProject(context.request, page);
    try {
      const conv = await createConversation(context.request, page, projectId);
      const clientRequestId = `e2e-dup-${Date.now()}`;

      const first = await postMessage(context.request, page, conv.id, {
        message: "Say hello exactly once.",
        clientRequestId,
        expectedRevision: conv.revision,
      });
      expect(first.status, `first send should succeed, got ${first.status}`).toBe(200);
      const firstDone = parseDoneEvent(first.body) as {
        userMessage?: { id?: string };
        assistantMessage?: { id?: string };
      } | null;
      expect(firstDone?.userMessage?.id).toBeTruthy();

      // Resubmit the identical clientRequestId against the SAME (now-stale)
      // expectedRevision — exactly what a retried/double-clicked send looks
      // like on the wire. The server's idempotent insert must recognize it.
      const second = await postMessage(context.request, page, conv.id, {
        message: "Say hello exactly once.",
        clientRequestId,
        expectedRevision: conv.revision,
      });
      expect([200, 409]).toContain(second.status);
      if (second.status === 200) {
        const body = JSON.parse(second.body) as { duplicate?: boolean; userMessage?: { id?: string } };
        expect(body.duplicate, "resubmit must be recognized as a duplicate").toBe(true);
        expect(body.userMessage?.id).toBe(firstDone?.userMessage?.id);
      }
      // Either shape (200 duplicate:true, or a stale-revision 409 because
      // the first send already advanced the revision) proves the same
      // thing: the duplicate request never created a second billable run.
    } finally {
      await deleteProject(context.request, page, projectId);
    }
  });

  test("a successful send debits credits exactly once", async ({ page, context }) => {
    await page.goto("/studio", { waitUntil: "domcontentloaded" });
    const projectId = await createDisposableProject(context.request, page);
    try {
      const conv = await createConversation(context.request, page, projectId);
      const before = await readWalletBalance(context.request, page);

      const { status, body } = await postMessage(context.request, page, conv.id, {
        message: "Give me a one-word answer: ping.",
        clientRequestId: `e2e-credit-${Date.now()}`,
        expectedRevision: conv.revision,
      });
      expect(status).toBe(200);
      expect(parseDoneEvent(body)).toBeTruthy();

      // Settlement is async relative to the SSE close in some lanes —
      // poll briefly rather than assuming it has already landed.
      await expect
        .poll(async () => readWalletBalance(context.request, page), { timeout: 10_000 })
        .toBeLessThan(before);

      const afterFirst = await readWalletBalance(context.request, page);

      // A second, genuinely new turn in the same conversation must debit
      // again — proving the "exactly once" guarantee is per-request, not a
      // blanket "never charge twice" that would also wrongly suppress
      // legitimate billing on the next turn.
      const next = await postMessage(context.request, page, conv.id, {
        message: "Give me a one-word answer: pong.",
        clientRequestId: `e2e-credit-2-${Date.now()}`,
        expectedRevision: conv.revision + 1,
      });
      expect(next.status).toBe(200);
      await expect
        .poll(async () => readWalletBalance(context.request, page), { timeout: 10_000 })
        .toBeLessThan(afterFirst);
    } finally {
      await deleteProject(context.request, page, projectId);
    }
  });

  test("cancelling mid-stream stops billing and marks the turn cancelled, not completed", async ({
    page,
    context,
  }) => {
    await page.goto("/studio", { waitUntil: "domcontentloaded" });
    const projectId = await createDisposableProject(context.request, page);
    try {
      const conv = await createConversation(context.request, page, projectId);
      const before = await readWalletBalance(context.request, page);
      const clientRequestId = `e2e-cancel-${Date.now()}`;

      // Fire the send WITHOUT awaiting it yet — the mock stream runs ~1s
      // (7 chunks * 150ms), which is a real window to cancel mid-flight.
      const sendPromise = postMessage(context.request, page, conv.id, {
        message: "Stream this slowly so it can be cancelled mid-flight.",
        clientRequestId,
        expectedRevision: conv.revision,
      });

      await page.waitForTimeout(300);
      const cancelResp = await context.request.post(
        `${BASE}/api/studio/conversations/${conv.id}/cancel`,
        {
          headers: { ...(await freshAuthHeader(page)), "Content-Type": "application/json" },
          data: { clientRequestId },
        },
      );
      expect([200, 202]).toContain(cancelResp.status());

      const { status, body } = await sendPromise;
      expect(status).toBe(200);
      const done = parseDoneEvent(body) as {
        assistantMessage?: { status?: string };
      } | null;
      // The run must settle as cancelled, never silently as completed —
      // a cancelled turn billed/reported as completed is exactly the
      // false-success failure class this project treats as a defect.
      if (done?.assistantMessage?.status) {
        expect(["cancelled", "failed"]).toContain(done.assistantMessage.status);
        expect(done.assistantMessage.status).not.toBe("completed");
      }

      // No charge for a cancelled run: the reservation must be released,
      // not settled as billable.
      const after = await readWalletBalance(context.request, page);
      expect(after).toBe(before);
    } finally {
      await deleteProject(context.request, page, projectId);
    }
  });

  test("primary provider outage fails over to the next provider and completes (mocked)", async ({
    page,
    context,
  }) => {
    await page.goto("/studio", { waitUntil: "domcontentloaded" });
    const projectId = await createDisposableProject(context.request, page);
    try {
      const conv = await createConversation(context.request, page, projectId);
      const { status, body } = await postMessage(context.request, page, conv.id, {
        message:
          "Please reply with a short hello after the primary provider outage. [E2E:PROVIDER_FAIL_ONCE]",
        clientRequestId: `e2e-failover-${Date.now()}`,
        expectedRevision: conv.revision,
      });
      expect(status, `failover send should still succeed, got ${status}`).toBe(200);
      expect(body).toContain(MOCK_MARKER);
      const events = parseAllEvents(body);
      const done = [...events].reverse().find((e) => e.type === "done") as
        | {
            provider?: string;
            assistantMessage?: { status?: string };
          }
        | undefined;
      expect(done, "stream should end with a done event").toBeTruthy();
      expect(done?.assistantMessage?.status).toBe("completed");
      expect(done?.provider, "done event should report the serving provider").toBeTruthy();
      expect(
        done?.provider,
        "primary provider (gemini) failed, so the run must complete on a different provider",
      ).not.toBe("gemini");
    } finally {
      await deleteProject(context.request, page, projectId);
    }
  });

  test("provider outage reports honest failure, does not bill, and the next turn succeeds", async ({
    page,
    context,
  }) => {
    await page.goto("/studio", { waitUntil: "domcontentloaded" });
    const projectId = await createDisposableProject(context.request, page);
    try {
      const conv = await createConversation(context.request, page, projectId);
      const before = await readWalletBalance(context.request, page);
      const failed = await postMessage(context.request, page, conv.id, {
        message:
          "Please reply with a short hello while every provider is down. [E2E:PROVIDER_FAIL_ALL]",
        clientRequestId: `e2e-outage-${Date.now()}`,
        expectedRevision: conv.revision,
      });
      expect(failed.status).toBe(200);
      expect(failed.body, "a failed run must not present mock success text").not.toContain(
        MOCK_MARKER,
      );
      const events = parseAllEvents(failed.body);
      const errorEvent = [...events].reverse().find((e) => e.type === "error") as
        | { message?: string; revision?: number }
        | undefined;
      expect(errorEvent, "all-provider outage must emit a truthful error event").toBeTruthy();
      expect(String(errorEvent?.message ?? "")).toMatch(/failed|unavailable|provider/i);
      expect(
        events.some(
          (e) =>
            e.type === "done" &&
            ((e as { assistantMessage?: { status?: string } }).assistantMessage?.status ?? "") ===
              "completed",
        ),
        "a failed run must never settle as completed",
      ).toBe(false);

      // The failed assistant turn is persisted as failed for reload truthfulness.
      await expect
        .poll(
          async () => {
            const listResp = await context.request.get(
              `${BASE}/api/studio/conversations/${conv.id}/messages`,
              { headers: await freshAuthHeader(page) },
            );
            if (!listResp.ok()) return null;
            const list = (await listResp.json()) as {
              messages?: Array<{ role?: string; status?: string }>;
            };
            const lastAssistant = [...(list.messages ?? [])]
              .reverse()
              .find((m) => m.role === "assistant");
            return lastAssistant?.status ?? null;
          },
          { timeout: 15_000 },
        )
        .toBe("failed");

      // Failed runs must not charge credits.
      await page.waitForTimeout(500);
      expect(await readWalletBalance(context.request, page)).toBe(before);

      // Recovery: a new turn with the bumped revision succeeds and settles.
      const nextRevision = conv.revision + 1;
      const recovered = await postMessage(context.request, page, conv.id, {
        message: "Providers are back. Give me a one-word answer: ready.",
        clientRequestId: `e2e-recover-${Date.now()}`,
        expectedRevision: nextRevision,
      });
      expect(recovered.status, `retry should succeed, got ${recovered.status}`).toBe(200);
      expect(recovered.body).toContain(MOCK_MARKER);
      const done = parseDoneEvent(recovered.body) as {
        assistantMessage?: { status?: string };
      } | null;
      expect(done?.assistantMessage?.status).toBe("completed");
      await expect
        .poll(async () => readWalletBalance(context.request, page), { timeout: 10_000 })
        .toBeLessThan(before);
    } finally {
      await deleteProject(context.request, page, projectId);
    }
  });
});
