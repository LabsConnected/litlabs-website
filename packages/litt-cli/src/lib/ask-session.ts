/**
 * ask-session — persistent conversation sessions for `litt ask`.
 *
 * One JSON file per named session under ~/.litt/pocket-sessions/.
 * Sessions are machine-local (they live wherever `litt ask` runs — for
 * the POCKETOS bridge that is the PC). Each completed ask appends the
 * user question and the assistant's final answer; the next ask in the
 * same session replays them as `priorMessages` so the model sees the
 * conversation, not a blank slate.
 *
 * Context management: `compactHistory` fits the replayed history into a
 * token budget before it reaches the model — small local models (4k
 * ctx) cannot afford an unbounded transcript. The FIRST user turn is
 * always kept as the topic anchor; the NEWEST turns are kept verbatim;
 * elided middle turns are replaced by a single marker message.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { ChatMessage } from "@litt/agent-core";

export interface AskSessionMessage {
  role: "user" | "assistant";
  content: string;
  ts: number;
}

export interface AskSession {
  /** Filesystem-safe session id (derived from the requested name). */
  id: string;
  /** Display name as requested. */
  name: string;
  cwd: string;
  execMode?: string;
  model?: string | null;
  createdAt: string;
  updatedAt: string;
  messages: AskSessionMessage[];
}

/** Rough chars-per-token estimate for budget math (English prose ~4). */
const CHARS_PER_TOKEN = 4;
/** Per-message hard cap so one giant paste cannot eat the whole budget. */
const MAX_MESSAGE_CHARS = 6000;
/** Default replayed-history budget in tokens (env override). */
export const DEFAULT_HISTORY_BUDGET_TOKENS = 1200;

export function sessionBudgetTokens(): number {
  const raw = Number(process.env.LITT_SESSION_HISTORY_BUDGET);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_HISTORY_BUDGET_TOKENS;
}

export function sessionsDir(): string {
  return path.join(os.homedir(), ".litt", "pocket-sessions");
}

/**
 * Map a user-supplied session name to a safe file id. Allows
 * alphanumerics, dot, dash, underscore; anything else is hashed so the
 * name can never escape the sessions directory.
 */
export function sessionIdForName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "";
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trimmed) && !trimmed.includes("..")) {
    return trimmed;
  }
  return `s-${createHash("sha256").update(trimmed).digest("hex").slice(0, 16)}`;
}

function sessionPath(id: string): string {
  return path.join(sessionsDir(), `${id}.json`);
}

function isSessionMessage(v: unknown): v is AskSessionMessage {
  if (!v || typeof v !== "object") return false;
  const m = v as Record<string, unknown>;
  return (
    (m.role === "user" || m.role === "assistant") &&
    typeof m.content === "string" &&
    m.content.trim().length > 0
  );
}

export function loadSession(name: string): AskSession | null {
  const id = sessionIdForName(name);
  if (!id) return null;
  const file = sessionPath(id);
  if (!fs.existsSync(file)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<AskSession>;
    if (!Array.isArray(raw.messages)) return null;
    return {
      id,
      name: typeof raw.name === "string" && raw.name ? raw.name : name,
      cwd: typeof raw.cwd === "string" ? raw.cwd : "",
      execMode: typeof raw.execMode === "string" ? raw.execMode : undefined,
      model: typeof raw.model === "string" ? raw.model : null,
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
      messages: raw.messages.filter(isSessionMessage),
    };
  } catch {
    return null;
  }
}

export function saveSession(session: AskSession): void {
  const dir = sessionsDir();
  fs.mkdirSync(dir, { recursive: true });
  session.updatedAt = new Date().toISOString();
  const file = sessionPath(session.id);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(session, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

export function createSession(name: string, cwd: string, execMode?: string, model?: string | null): AskSession {
  const now = new Date().toISOString();
  return {
    id: sessionIdForName(name) || `s-${Date.now().toString(36)}`,
    name: name.trim() || "default",
    cwd,
    execMode,
    model: model ?? null,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
}

export interface SessionSummary {
  id: string;
  name: string;
  cwd: string;
  execMode?: string;
  turns: number;
  updatedAt: string;
  preview: string;
}

export function listSessions(): SessionSummary[] {
  const dir = sessionsDir();
  if (!fs.existsSync(dir)) return [];
  const out: SessionSummary[] = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith(".json") || file.includes(".tmp-")) continue;
    const id = file.slice(0, -".json".length);
    const s = loadSession(id);
    if (!s) continue;
    const firstUser = s.messages.find((m) => m.role === "user");
    out.push({
      id: s.id,
      name: s.name,
      cwd: s.cwd,
      execMode: s.execMode,
      turns: Math.floor(s.messages.length / 2),
      updatedAt: s.updatedAt,
      preview: (firstUser?.content ?? "").slice(0, 80),
    });
  }
  out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return out;
}

/**
 * Fit replayed history into a token budget.
 *
 * Strategy: keep the FIRST user turn (topic anchor) and the NEWEST
 * turns that fit; drop oldest middle turns; if anything was dropped,
 * insert a single assistant marker so the model knows context was
 * elided. Individual messages are hard-capped. Always returns messages
 * the loop's sanitizePriorMessages accepts (user/assistant only).
 */
export function compactHistory(
  messages: AskSessionMessage[],
  budgetTokens: number = sessionBudgetTokens(),
): { messages: ChatMessage[]; dropped: number } {
  const budgetChars = Math.max(500, budgetTokens * CHARS_PER_TOKEN);
  const clean = messages
    .filter(isSessionMessage)
    .map((m) => ({
      role: m.role as "user" | "assistant",
      content: m.content.length > MAX_MESSAGE_CHARS
        ? `${m.content.slice(0, MAX_MESSAGE_CHARS)}\n…[truncated]`
        : m.content,
    }));
  if (clean.length === 0) return { messages: [], dropped: 0 };

  const firstUserIdx = clean.findIndex((m) => m.role === "user");
  const anchor = firstUserIdx >= 0 ? [clean[firstUserIdx]] : [];
  const rest = firstUserIdx >= 0 ? clean.filter((_, i) => i !== firstUserIdx) : clean;

  const anchorChars = anchor.reduce((n, m) => n + m.content.length, 0);
  const keptRev: ChatMessage[] = [];
  let used = anchorChars;
  for (let i = rest.length - 1; i >= 0; i--) {
    const m = rest[i];
    if (used + m.content.length > budgetChars && keptRev.length > 0) break;
    keptRev.unshift(m);
    used += m.content.length;
  }
  const kept = [...anchor, ...keptRev];
  const dropped = clean.length - kept.length;
  if (dropped <= 0) return { messages: kept, dropped: 0 };

  const marker: ChatMessage = {
    role: "assistant",
    content: `[${dropped} earlier message${dropped === 1 ? "" : "s"} omitted to fit the context window]`,
  };
  // Marker goes after the anchor, before the kept recent turns.
  return { messages: [...anchor, marker, ...keptRev], dropped };
}

/** Session → priorMessages for runAgentLoop (already compacted). */
export function sessionPriorMessages(session: AskSession): ChatMessage[] {
  return compactHistory(session.messages).messages;
}
