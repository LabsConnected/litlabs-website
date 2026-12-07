"use client";

import { useCallback, useRef, useState } from "react";
import { useAuthedFetch } from "@/lib/fetch-auth";
import { isOptimisticConversationId } from "../lib/optimistic-conversation";
import type { StudioAsset } from "@/lib/assets/types";

/**
 * "Add to chat" for a Media-library image — shared by the classic
 * MediaWorkspacePanel and the board's BoardMediaPanel, whose item
 * detail views otherwise offered only Delete.
 *
 * The attach goes through the server-verified media-attach route
 * (POST /api/studio/conversations/[conversationId]/media-attach): the
 * server re-resolves the asset inside the caller's own library for
 * the conversation's bound project and persists the render markdown
 * as a message, so the image renders inline in the transcript and
 * survives refresh. This hook never supplies a URL — only the asset
 * ID — and with no open conversation it returns plain guidance
 * instead of posting.
 *
 * addToChat resolves to the note the panel should show the user
 * (success or plain-words failure); it never throws.
 */
export function useMediaAttachToChat(opts: {
  conversationId?: string | null;
  onAttachedToChat?: (conversationId: string) => void;
}) {
  const { conversationId, onAttachedToChat } = opts;
  const authedFetch = useAuthedFetch();
  const [attaching, setAttaching] = useState(false);
  // One idempotency identity per attach attempt: a retry after a
  // failed post reuses it, so if the first attempt actually landed
  // server-side the retry resolves to the same persisted message
  // instead of posting the image twice.
  const attemptRef = useRef<{ assetId: string; clientRequestId: string } | null>(null);

  const addToChat = useCallback(
    async (asset: StudioAsset): Promise<string> => {
      if (!conversationId || isOptimisticConversationId(conversationId)) {
        return "There's no open chat conversation yet. Open Chat in this project first, then add this item to it.";
      }
      setAttaching(true);
      try {
        if (attemptRef.current?.assetId !== asset.id) {
          attemptRef.current = {
            assetId: asset.id,
            clientRequestId:
              typeof crypto !== "undefined" && "randomUUID" in crypto
                ? `media-attach-${crypto.randomUUID()}`
                : `media-attach-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
          };
        }
        const res = await authedFetch(
          `/api/studio/conversations/${encodeURIComponent(conversationId)}/media-attach`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              assetId: asset.id,
              clientRequestId: attemptRef.current.clientRequestId,
            }),
          },
        ).catch(() => null);
        if (!res || !res.ok) {
          const body = res ? await res.json().catch(() => null) : null;
          return (
            (body as { error?: string } | null)?.error ||
            "Couldn't add that to the chat — please try again."
          );
        }
        attemptRef.current = null;
        onAttachedToChat?.(conversationId);
        return `Added “${asset.name}” to your chat.`;
      } finally {
        setAttaching(false);
      }
    },
    [authedFetch, conversationId, onAttachedToChat],
  );

  return { attaching, addToChat };
}
