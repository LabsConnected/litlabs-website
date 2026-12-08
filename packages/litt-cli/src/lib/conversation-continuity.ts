/**
 * Conversation continuity — carry the settled conversation into lanes that
 * make their own model call.
 *
 * CHAT and MISSION already pass priorMessages to runAgentLoop, but the READ
 * lane's optional synthesis call was built from the current query and tool
 * results alone. A follow-up like "and the other one?" then reached the
 * model with no idea what "the other one" referred to.
 *
 * Kept deliberately small: the last few settled turns, whitespace
 * normalized, each message capped. This is CONTEXT, never instruction —
 * the runtime note is explicit that the current request governs.
 */

export interface PriorTurn {
  role: string;
  content: string;
}

/** Defaults chosen to stay well inside a small local model's context. */
export const PRIOR_CONTEXT_DEFAULTS = {
  maxTurns: 4,
  maxCharsPerMessage: 240,
} as const;

/**
 * Format prior conversation as a compact context block, or "" when there
 * is nothing settled to carry. Non-user/assistant roles are ignored.
 */
export function formatPriorConversationContext(
  prior: PriorTurn[],
  opts?: { maxTurns?: number; maxCharsPerMessage?: number },
): string {
  const maxTurns = opts?.maxTurns ?? PRIOR_CONTEXT_DEFAULTS.maxTurns;
  const maxChars = opts?.maxCharsPerMessage ?? PRIOR_CONTEXT_DEFAULTS.maxCharsPerMessage;

  const usable = prior
    .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .filter((m) => m.content.trim() !== "")
    .slice(-maxTurns);

  if (usable.length === 0) return "";

  const lines = usable.map((m) => {
    const oneLine = m.content.replace(/\s+/g, " ").trim();
    const text = oneLine.length > maxChars ? `${oneLine.slice(0, maxChars - 1)}…` : oneLine;
    return `${m.role}: ${text}`;
  });

  return (
    "Recent conversation (context for continuity — resolve follow-ups like " +
    "\"and the other one\" against it; the current request still governs):\n" +
    `${lines.join("\n")}\n\n`
  );
}
