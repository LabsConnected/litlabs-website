import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { withRateLimit } from "@/lib/rate-limiter";
import {
  getConversation,
  insertMessage,
} from "@/lib/studio/conversation-service";
import {
  mediaAttachMarkdown,
  resolveMediaAttachAsset,
} from "@/lib/litt-intelligence/media-attach";
import { studioLog } from "@/lib/studio/logger";

export const runtime = "nodejs";

interface RouteParams {
  params: Promise<{ conversationId: string }>;
}

/**
 * POST /api/studio/conversations/[conversationId]/media-attach
 *
 * The Media library's "Add to chat" action. The Media panel offered
 * only Delete on an item, so a picture visible in Media had no path
 * into the conversation except asking for it by name (PR #1235). This
 * endpoint is the direct path: it attaches one library image to the
 * conversation as a persisted message whose content is the render
 * markdown, so the image renders inline through the existing PR
 * #1213 transcript path and survives refresh.
 *
 * Body (required): { assetId: string, clientRequestId: string }
 *   clientRequestId keys insertMessage's idempotency — a retried or
 *   double-fired attach can never post the same image twice.
 *
 * Security: requires auth; the conversation is loaded
 * ownership-scoped (another account's conversation is a 404); the
 * asset is resolved through the Asset Lake's server-verified scoped
 * read (listStudioAssets) against the CONVERSATION's bound project —
 * an asset from another project or another account never appears in
 * that scope and fails closed as a 404. The client never supplies a
 * URL: the embedded URL is derived server-side from the verified
 * asset record.
 */
async function postHandler(req: NextRequest, routeCtx: RouteParams) {
  const { userId, clerkId } = await auth(req);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { conversationId: convId } = await (routeCtx?.params ??
    Promise.resolve({ conversationId: "" }));
  const conversation = await getConversation(convId, userId);
  if (!conversation) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const body = (await req.json().catch(() => null)) as {
    assetId?: unknown;
    clientRequestId?: unknown;
  } | null;
  const assetId =
    typeof body?.assetId === "string" && body.assetId.trim()
      ? body.assetId.trim()
      : undefined;
  const clientRequestId =
    typeof body?.clientRequestId === "string" && body.clientRequestId.trim()
      ? body.clientRequestId.trim()
      : undefined;

  if (!assetId) {
    return NextResponse.json({ error: "assetId is required" }, { status: 400 });
  }
  if (!clientRequestId) {
    return NextResponse.json(
      { error: "clientRequestId is required" },
      { status: 400 },
    );
  }

  const resolution = await resolveMediaAttachAsset({
    clerkId: clerkId ?? "",
    projectId: conversation.projectId,
    assetId,
  });
  if (!resolution.ok) {
    if (resolution.reason === "unsupported_kind") {
      return NextResponse.json(
        { error: "Only images can be added to the chat." },
        { status: 400 },
      );
    }
    return NextResponse.json(
      { error: "That item isn't in this project's Media library." },
      { status: 404 },
    );
  }

  const { message, duplicate, error } = await insertMessage({
    conversationId: conversation.id,
    ownerId: userId,
    projectId: conversation.projectId,
    role: "assistant",
    agentSlug: conversation.activeAgentSlug,
    content: mediaAttachMarkdown(resolution.hit),
    status: "completed",
    clientRequestId,
  });

  if (!message) {
    return NextResponse.json(
      { error: "Failed to add the item to the chat", detail: error || undefined },
      { status: 500 },
    );
  }

  studioLog("media_attach:added", {
    conversationId: conversation.id,
    projectId: conversation.projectId,
    userId,
    clientRequestId,
    status: duplicate ? "duplicate" : "inserted",
  });

  return NextResponse.json({ message, duplicate });
}

export const POST = withRateLimit(postHandler, 60, 60);
