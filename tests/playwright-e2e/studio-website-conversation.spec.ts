import { test, expect } from "./fixtures";
import {
  BASE,
  AUTH_STATE_A,
  skipUnlessStack,
  skipUnlessAuthedProject,
  freshAuthHeader,
  apiJson,
  createDisposableProject,
  deleteProject,
  createConversation,
  postMessage,
  parseSseEvents,
  readFileText,
} from "./helpers";

/**
 * Isolated E2E — conversational website build + edit (real agent loop).
 *
 * Scope and honesty note:
 * - The outbound model call is still replaced by the isolated E2E mock
 *   (LITT_E2E_MOCK_LLM=true). For a website BUILD ask, production's
 *   deterministic `site.compose` precompute in `callLLMWithTools` produces the
 *   first tool plan without a model wait, and for a redesign ask it produces a
 *   corrected plan on the second turn.
 * - Everything after the model response is REAL: the V2 agent loop, site.compose
 *   plan validation, mutation approval gate, paused-run persistence, approval
 *   resume, workspace transport writes, preview readiness and `/api/preview`
 *   HTML serving. No real AI inference is claimed by this suite; real free
 *   provider inference is qualified separately by
 *   scripts/studio-free-provider-smoke.ts.
 */

const FIRST_PROMPT =
  "Make a website for a dog grooming business in Spring Lake, Michigan, blue, with services, prices and a booking button.";
const EDIT_PROMPT =
  'Redesign the website for "Spring Lake Dog Grooming Deluxe" in Spring Lake, Michigan, blue, with services, prices and a booking button.';

type SseEvent = Record<string, unknown> & {
  type?: string;
  toolId?: string;
  pausedRunId?: string;
  revision?: number;
  assistantMessage?: { status?: string; content?: string };
};

async function previewStatus(
  request: Parameters<typeof apiJson>[0],
  page: Parameters<typeof apiJson>[1],
  projectId: string,
): Promise<{ runtimeStatus: string; previewUrl: string | null }> {
  const res = await apiJson<{ runtimeStatus: string; previewUrl: string | null }>(
    request,
    page,
    `/api/studio-projects/${projectId}/preview`,
  );
  expect(res.status).toBe(200);
  return res.body;
}

async function approvePausedRun(
  request: Parameters<typeof apiJson>[0],
  page: Parameters<typeof apiJson>[1],
  conversationId: string,
  pausedRunId: string,
): Promise<void> {
  const decision = await apiJson<{
    resolved?: boolean;
    decision?: string;
    status?: string;
  }>(
    request,
    page,
    `/api/studio/conversations/${conversationId}/approvals/${pausedRunId}`,
    { method: "POST", data: { decision: "approved" } },
  );
  expect([200, 202], `approval decision should be accepted, got ${decision.status}`).toContain(
    decision.status,
  );
  expect(decision.body.resolved).toBe(true);
  expect(decision.body.decision).toBe("approved");

  const deadline = Date.now() + 90_000;
  let last: { status?: string; runStatus?: string; runError?: string } = {};
  while (Date.now() < deadline) {
    const poll = await apiJson<{
      status?: string;
      runStatus?: string;
      runError?: string;
    }>(
      request,
      page,
      `/api/studio/conversations/${conversationId}/approvals/${pausedRunId}`,
    );
    expect(poll.status, "approval status poll should return 200").toBe(200);
    last = poll.body;
    if (last.runStatus && last.runStatus !== "processing") break;
    await page.waitForTimeout(750);
  }
  expect(
    last.runStatus,
    `approved run should finish, got status=${last.status} runStatus=${last.runStatus} error=${last.runError ?? ""}`,
  ).toBe("completed");
}

test.describe("Studio conversational website build + edit (real agent loop, mocked model)", () => {
  test.beforeEach(() => {
    skipUnlessStack();
    skipUnlessAuthedProject(AUTH_STATE_A);
  });

  test("describing a website creates project files and a functional preview; a follow-up redesign updates the same site", async ({
    page,
    context,
  }) => {
    test.setTimeout(240_000);
    await page.goto("/studio", { waitUntil: "domcontentloaded" });
    await expect(page.locator(".studio-shell")).toBeVisible({ timeout: 60_000 });

    const projectId = await createDisposableProject(context.request, page, "e2e-conv-web");
    try {
      const conv = await createConversation(context.request, page, projectId);

      // ── Turn 1: describe a website → pause for approval → real file write ──
      const before = await previewStatus(context.request, page, projectId);
      expect(before.runtimeStatus).toBe("not_started");

      const send1 = await postMessage(context.request, page, conv.id, {
        message: FIRST_PROMPT,
        clientRequestId: `e2e-conv-build-${Date.now()}`,
        expectedRevision: conv.revision,
      });
      expect(
        send1.status,
        `build turn should be accepted, got ${send1.status}: ${send1.body.slice(0, 300)}`,
      ).toBe(200);
      const events1 = parseSseEvents(send1.body) as SseEvent[];
      const done1 = events1.find((e) => e.type === "done");
      expect(done1, "build turn should end with a done event").toBeTruthy();
      expect(done1?.assistantMessage?.status).toBe("awaiting_approval");
      const pending1 = events1.find((e) => e.type === "pending_approval");
      expect(pending1, "build turn should ask for mutation approval").toBeTruthy();
      expect(pending1?.toolId).toBe("site.compose");
      expect(pending1?.pausedRunId, "approval gate must carry a persisted pausedRunId").toBeTruthy();

      // Approval gate truthfulness: the blank-static starter scaffold may exist,
      // but no generated website content is written before approval and the
      // preview must not report ready.
      const preApprovalHtml =
        (await readFileText(context.request, page, projectId, "index.html")) ?? "";
      expect(preApprovalHtml).not.toContain("Spring Lake Dog Grooming");
      expect((await previewStatus(context.request, page, projectId)).runtimeStatus).not.toBe(
        "ready",
      );

      await approvePausedRun(
        context.request,
        page,
        conv.id,
        pending1!.pausedRunId as string,
      );

      let builtHtml = "";
      await expect
        .poll(
          async () => {
            builtHtml =
              (await readFileText(context.request, page, projectId, "index.html")) ?? "";
            return builtHtml;
          },
          { timeout: 30_000 },
        )
        .toContain("Spring Lake Dog Grooming");
      expect(builtHtml).toContain("<html");

      const preview1 = await previewStatus(context.request, page, projectId);
      expect(preview1.runtimeStatus).toBe("ready");
      expect(preview1.previewUrl).toMatch(new RegExp(`^/api/preview/${projectId}/`));
      const served1 = await context.request.get(`${BASE}${preview1.previewUrl}`, {
        headers: await freshAuthHeader(page),
      });
      expect(served1.status(), "functional preview should serve the generated site").toBe(200);
      expect(served1.headers()["content-type"]).toContain("text/html");
      expect(await served1.text()).toContain("Spring Lake Dog Grooming");

      // ── Turn 2: conversational redesign updates the existing website ──
      const rev2 = typeof done1?.revision === "number" ? done1.revision : conv.revision + 1;
      const htmlBeforeEdit =
        (await readFileText(context.request, page, projectId, "index.html")) ?? "";
      expect(htmlBeforeEdit).not.toContain("Spring Lake Dog Grooming Deluxe");

      const send2 = await postMessage(context.request, page, conv.id, {
        message: EDIT_PROMPT,
        clientRequestId: `e2e-conv-edit-${Date.now()}`,
        expectedRevision: rev2,
      });
      expect(
        send2.status,
        `edit turn should be accepted, got ${send2.status}: ${send2.body.slice(0, 300)}`,
      ).toBe(200);
      const events2 = parseSseEvents(send2.body) as SseEvent[];
      const done2 = events2.find((e) => e.type === "done");
      expect(done2?.assistantMessage?.status).toBe("awaiting_approval");
      const pending2 = events2.find((e) => e.type === "pending_approval");
      expect(pending2?.toolId).toBe("site.compose");
      expect(pending2?.pausedRunId).toBeTruthy();

      // Gate truthfulness: the edit is not written before approval.
      expect(
        (await readFileText(context.request, page, projectId, "index.html")) ?? "",
      ).not.toContain("Spring Lake Dog Grooming Deluxe");

      await approvePausedRun(
        context.request,
        page,
        conv.id,
        pending2!.pausedRunId as string,
      );

      let editedHtml = "";
      await expect
        .poll(
          async () => {
            editedHtml =
              (await readFileText(context.request, page, projectId, "index.html")) ?? "";
            return editedHtml;
          },
          { timeout: 30_000 },
        )
        .toContain("Spring Lake Dog Grooming Deluxe");
      expect(editedHtml).toContain("<html");

      const preview2 = await previewStatus(context.request, page, projectId);
      expect(preview2.runtimeStatus).toBe("ready");
      const served2 = await context.request.get(
        `${BASE}${preview2.previewUrl ?? preview1.previewUrl}`,
        { headers: await freshAuthHeader(page) },
      );
      expect(served2.status(), "preview should serve the updated site after edit").toBe(200);
      const served2Text = await served2.text();
      expect(served2Text).toContain("Spring Lake Dog Grooming Deluxe");
    } finally {
      await deleteProject(context.request, page, projectId);
    }
  });
});
