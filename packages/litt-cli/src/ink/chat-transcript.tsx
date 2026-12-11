/**
 * ChatTranscript — the canonical assistant/user conversation renderer.
 *
 * The conversation is the visual hero. Everything else (activity feed,
 * status bar) is subordinate to this. Structure per turn:
 *
 * ```
 *   › What's slowing down my PC?
 *
 *   ◈ I'm checking the processes using the most CPU and memory.
 *     GPT-5.6 Luna · 9.0s
 * ```
 *
 * Rendering rules:
 *   - Speaker markers are the compact identity per turn: "›" leads a
 *     user turn, "◈" (the LiTT shard) leads an assistant turn.
 *   - User text: bright warm white. Assistant body: near-white.
 *   - Assistant body is word-wrapped to the content measure (never the
 *     full terminal width on wide screens).
 *   - Streaming: a steady trailing cursor so the user sees live text.
 *   - Errors: red body, never blank.
 *   - Routing is COLLAPSED to `Model · seconds` (dim, one line). The
 *     full REQUESTED → RESOLVED → SERVED chain lives in /status and
 *     /route diagnostics — never in the conversation.
 *   - Mission IDs, run IDs, and raw protocol never render here.
 *
 * Safety:
 *   - Ink's <Text> renders string content as-is (no HTML injection risk
 *     in a terminal). Markdown renders as plain text — fenced code
 *     blocks are preserved. No raw model protocol (tool_call json)
 *     reaches here; the controller filters it before persisting.
 *   - Content is bounded by the store (last 50 messages); individual
 *     bodies are bounded by the agent loop's max_tokens.
 */

import React, { useMemo, useState, useEffect } from "react";
import { Box, Text } from "ink";
import { COLORS } from "./colors.js";
import { wrapText, shortModelName, singleLine, normalizeMessageBody, CONTENT_MEASURE } from "./text-wrap.js";
import type { MarkdownSegment } from "../lib/markdown.js";
import { cachedMarkdownLine } from "./render-cache.js";
import type { ChatMessage } from "./cockpit-store.js";
import { Spinner } from "./spinner.js";
import { clockIntervalMs } from "./motion.js";

export { CONTENT_MEASURE };

/**
 * Collapsed routing footer — the ONLY routing surface in conversation:
 *   "GPT-5.6 Luna · 9.0s"   (complete)
 *   "GPT-5.6 Luna"          (streaming / no duration yet)
 *   null                    (error turns — the error text is the message)
 * Truth order: served → resolved → requested (the runtime's actual model
 * wins; the policy label is the last resort).
 */
export function routingFooter(msg: ChatMessage): string | null {
  if (msg.status === "error") return null;
  const model = msg.servedModel ?? msg.resolvedModel ?? msg.requestedModel ?? null;
  if (!model) return null;
  const label = shortModelName(model);
  if (msg.durationMs == null) return label;
  return `${label} · ${(msg.durationMs / 1000).toFixed(1)}s`;
}

/**
 * Estimated rendered height of a message at a given content width.
 * Pure — used by the shell to fit messages into the fixed content
 * region (the composer never moves).
 */
/** Per-message height memo. The shell re-lays out the whole transcript on
 *  every streaming frame (the array identity changes), but only the
 *  streaming message is actually new — a WeakMap keyed by the message
 *  object turns 20 unchanged re-wraps into 20 lookups. Message objects
 *  are replaced on change (never mutated), so a stale hit is impossible. */
const heightCache = new WeakMap<ChatMessage, { width: number; height: number }>();

export function estimateMessageHeight(msg: ChatMessage, width: number): number {
  const cached = heightCache.get(msg);
  if (cached !== undefined && cached.width === width) return cached.height;
  // Marker-led layout: the ◈/› marker shares the first body line, so no
  // separate label row exists. Body wraps at width-2 (marker + space).
  // Normalization MUST match the renderer: a height estimate that counts
  // blank rows the renderer collapses makes the fixed region overflow.
  const bodyWidth = Math.max(8, width - 2);
  let height: number;
  if (msg.role === "user") {
    height = Math.max(1, wrapText(singleLine(msg.content), bodyWidth).length);
  } else {
    const body = normalizeMessageBody(msg.content);
    const bodyLines = body.length === 0 ? 1 : wrapText(body, bodyWidth).length;
    const footer = routingFooter(msg) ? 1 : 0;
    height = bodyLines + footer;
  }
  heightCache.set(msg, { width, height });
  return height;
}

/**
 * Speaker marker — the compact identity per turn.
 *   "◈" (LiTT shard, brand violet) for assistant turns
 *   "›" (prompt chevron) for user turns
 * The marker sits inline before the first body line; wrapped lines
 * align under the text, not the marker.
 */
/** One-row fence boundary: a labeled rule on open, a bare rule on close.
 *  Reuses the SAME row the raw ``` line already occupied in the wrapped
 *  line count, so no blank row appears and no height estimate changes. */
function fenceRuleText(width: number, lang?: string): string {
  const w = Math.max(8, width);
  if (!lang) return "─".repeat(w);
  // The rule MUST be exactly `width` columns. A long language tag (or one
  // wrapped inside a narrow phone column) used to overflow the row, Ink
  // wrapped it into a second physical line the height estimator never
  // counted, the fixed region overflowed, and the frame scrolled — which
  // is what looked like "corrupted code blocks". Truncate the tag, keep
  // the rule one row.
  const left = 2;
  const maxTag = Math.max(1, w - left - 2);
  let tag = lang.length + 2 > maxTag ? lang.slice(0, Math.max(1, maxTag - 3)) + "…" : lang;
  const text = ` ${tag} `;
  const right = Math.max(0, w - left - text.length);
  return "─".repeat(left) + text + "─".repeat(right);
}

/** Row clip for a message that straddles the viewport edge — the second
 *  half of row-granular scrolling (scroll-model.ts). Both fields count
 *  CONTENT rows, never the routing footer or the margin. */
export interface RowClip {
  /** Rows skipped at the top of this message. */
  skip?: number;
  /** Rows shown (null/undefined = to the end). */
  limit?: number | null;
}

/** Slice a message's wrapped rows to the clip, clamping to what exists. */
function clipLines(total: number, clip?: RowClip): { skip: number; end: number } {
  if (!clip || (clip.skip == null && clip.limit == null)) return { skip: 0, end: total };
  const skip = Math.max(0, Math.min(Math.max(0, total - 1), clip.skip ?? 0));
  const limit = clip.limit == null ? total - skip : Math.max(1, clip.limit);
  return { skip, end: Math.min(total, skip + limit) };
}

/**
 * Thinking — the ONE polished live indicator shown before the first
 * token arrives: an animated spinner, a plain-words label, and a
 * ticking elapsed clock. Once real content streams in, this is
 * replaced naturally by the streamed text itself (AssistantMessage
 * stops rendering it the instant lines.length > 0) — never a second,
 * competing indicator once generation is visibly underway.
 */
function ThinkingIndicator({ startedAt }: { startedAt: number }): React.ReactElement {
  const [elapsedMs, setElapsedMs] = useState(() => Math.max(0, Date.now() - startedAt));
  useEffect(() => {
    const timer = setInterval(() => setElapsedMs(Math.max(0, Date.now() - startedAt)), clockIntervalMs(200));
    return () => clearInterval(timer);
  }, [startedAt]);
  return (
    <Text color={COLORS.brand}>
      <Spinner type="dots" color={COLORS.brand} />
      {" Thinking · "}
      {(elapsedMs / 1000).toFixed(1)}s
    </Text>
  );
}

function AssistantMessage({ msg, width, clip }: { msg: ChatMessage; width: number; clip?: RowClip }): React.ReactElement {
  const isStreaming = msg.status === "streaming";
  const isError = msg.status === "error";
  const bodyColor = isError ? COLORS.error : COLORS.text;
  const bodyWidth = Math.max(8, width - 2);
  // Collapse excess blank rows and expand tabs before wrapping/measuring.
  const body = normalizeMessageBody(msg.content);
  const allLines = body.length === 0
    ? []
    : wrapText(body, bodyWidth);
  // Row window: the whole message when standalone, an inner line range
  // when it straddles the viewport edge.
  const window = clipLines(allLines.length, clip);
  const lines = allLines.slice(window.skip, window.end);
  const clippedTop = window.skip > 0;
  const showsTail = window.end >= allLines.length;
  const footer = showsTail ? routingFooter(msg) : null;

  // Render the body as styled markdown segments per line (code-fence
  // state threaded across lines). Errors render plain (never styled —
  // the error text is the message). Rows outside the window still pass
  // through the fence scanner (without painting) so a code block that
  // started above the window keeps its styling and its closing rule.
  const rendered = useMemo(() => {
    if (isError) return null;
    let inCode = false;
    let lang: string | undefined;
    return allLines.map((line, i) => {
      const res = cachedMarkdownLine(line, inCode, lang);
      inCode = res.inCode;
      lang = res.lang;
      if (i < window.skip || i >= window.end) return null;
      if (res.isFence) {
        // The fence delimiter becomes the code block's top/bottom edge —
        // a distinct, readable container boundary with the language
        // named on open — never a blank interruption between paragraphs.
        return (
          <Text key={i} color={COLORS.deep}>
            {fenceRuleText(bodyWidth, res.lang)}
          </Text>
        );
      }
      // An empty source line must still occupy ONE row. Ink gives an empty
      // <Text> zero height, so the blank rows the estimator counted never
      // painted: paragraph breaks disappeared and the region under-showed.
      if (line.length === 0) {
        return <Text key={i} color={bodyColor}>{" "}</Text>;
      }
      // The body already sits in its own column (after "◈ "), so wrapped
      // continuation rows must NOT be re-indented: the old "  " prefix
      // pushed a full-width row two columns past the box, Ink wrapped it
      // again, and the extra frame rows were what clipped the top of the
      // transcript and split leading characters away from their line.
      const caret = isStreaming && i === allLines.length - 1 && line.length < bodyWidth ? "▋" : "";
      return (
        <Text key={i} color={bodyColor}>
          {res.segments.map((seg, j) => (
            <StyledSegment key={j} seg={seg} />
          ))}
          {caret}
        </Text>
      );
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [msg.content, width, isStreaming, isError, window.skip, window.end]);

  const plainBody = isError || rendered === null;
  return (
    <Box flexDirection="column">
      <Box flexDirection="row">
        <Text bold color={COLORS.brand}>{clippedTop ? "  " : "◈ "}</Text>
        <Box flexDirection="column" flexGrow={1}>
          {lines.length === 0 ? (
            isStreaming
              ? <ThinkingIndicator startedAt={msg.ts} />
              : <Text color={bodyColor} dimColor={!isError}>…</Text>
          ) : plainBody ? (
            lines.map((line, i) => (
              <Text key={window.skip + i} color={bodyColor}>
                {line.length === 0 ? " " : line}
                {isStreaming && window.skip + i === allLines.length - 1 && line.length < bodyWidth ? "▋" : ""}
              </Text>
            ))
          ) : (
            rendered
          )}
        </Box>
      </Box>
      {footer && (
        <Text dimColor>{"  "}{footer}</Text>
      )}
    </Box>
  );
}

function StyledSegment({ seg }: { seg: MarkdownSegment }): React.ReactElement {
  if (seg.codeToken === "keyword") {
    return <Text bold color={COLORS.brand}>{seg.text}</Text>;
  }
  if (seg.codeToken === "string") {
    return <Text color={COLORS.lime}>{seg.text}</Text>;
  }
  if (seg.bold) {
    return <Text bold>{seg.text}</Text>;
  }
  if (seg.dim) {
    return <Text dimColor>{seg.text}</Text>;
  }
  return <Text>{seg.text}</Text>;
}

function UserMessage({ msg, width, clip }: { msg: ChatMessage; width: number; clip?: RowClip }): React.ReactElement {
  // User messages echo single-line (collapse newlines), wrapped to the
  // same measure as assistant content, led by the › prompt marker.
  const single = singleLine(msg.content);
  const all = wrapText(single, Math.max(8, width - 2));
  const window = clipLines(all.length, clip);
  const lines = all.slice(window.skip, window.end);
  return (
    <Box flexDirection="row">
      <Text bold color={COLORS.brand}>{window.skip > 0 ? "  " : "› "}</Text>
      <Box flexDirection="column" flexGrow={1}>
        {lines.map((line, i) => (
          <Text key={window.skip + i} color={COLORS.textBright}>{line}</Text>
        ))}
      </Box>
    </Box>
  );
}

export interface ChatMessageViewProps {
  msg: ChatMessage;
  /** Content width (defaults to the reading measure). */
  width?: number;
  /** Row window inside this message (row-granular scrolling). */
  clip?: RowClip;
}

/**
 * Single chat message — unbordered, for embedding in any surface.
 */
function ChatMessageViewImpl({ msg, width = CONTENT_MEASURE, clip }: ChatMessageViewProps): React.ReactElement {
  return (
    <Box flexDirection="column">
      {msg.role === "user"
        ? <UserMessage msg={msg} width={width} clip={clip} />
        : <AssistantMessage msg={msg} width={width} clip={clip} />}
    </Box>
  );
}

/**
 * Memoized per message. During streaming the transcript array identity
 * changes on every flush while only ONE message object is new; without
 * this, every settled turn rebuilt its full JSX tree (wrapping, markdown
 * segments, <Text> nodes) at 30 fps — the dominant cost of a long
 * conversation. Message objects are immutable (the store replaces the
 * changed one), so reference equality is the correct comparison.
 */
export const ChatMessageView = React.memo(
  ChatMessageViewImpl,
  (prev, next) => prev.msg === next.msg && prev.width === next.width
    && prev.clip?.skip === next.clip?.skip
    && prev.clip?.limit === next.clip?.limit,
);

export interface ChatTranscriptProps {
  messages: ChatMessage[];
  /** Max messages to render (most recent). Default 6. */
  maxMessages?: number;
}

/** Legacy bordered panel — kept for backward compatibility. */
export function ChatTranscript({ messages, maxMessages = 6 }: ChatTranscriptProps): React.ReactElement | null {
  const visible = messages.slice(-maxMessages);

  if (visible.length === 0) return null;

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={COLORS.secondary} paddingX={1}>
      <Text bold color={COLORS.text}>CHAT</Text>
      {visible.map((msg) => (
        <Box key={msg.id} flexDirection="column">
          <ChatMessageView msg={msg} />
        </Box>
      ))}
    </Box>
  );
}
