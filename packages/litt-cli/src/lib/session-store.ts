/**
 * SessionStore — persisted LiTT shell sessions (/resume, /new).
 *
 * A session is a snapshot of the shell's conversational state:
 * transcript, workspace, branch, mode, model route. Persisted to
 * ~/.litt/sessions.json (most recent sessions). Pure + testable — no
 * React, no Ink.
 *
 * Session identity: the most recent saved session for the SAME
 * project + summary (i.e. the same ongoing conversation) is updated
 * in place for 10 minutes; otherwise a new session is created. This
 * gives `/resume` "recent conversations" semantics instead of one
 * giant blob per project.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, openSync, writeSync, closeSync, unlinkSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { getLittHome } from "./config.js";

export interface SessionMessage {
  role: "user" | "assistant";
  content: string;
  status: string;
  ts: number;
  /** Submission correlation ID, when the message originated from a
   *  submit() call. Persisted so append-idempotency survives a reload —
   *  see mergeAppend(). Absent on restored/historical messages. */
  submissionId?: string;
}

export interface SessionSnapshot {
  id: string;
  createdAt: number;
  updatedAt: number;
  /** Project display name (repo dir name). */
  project: string;
  /** Workspace root. */
  cwd: string;
  branch: string;
  mode: "plan" | "act";
  routingMode: string;
  selectedModel: string | null;
  /** First user message — the resume list label. */
  summary: string;
  messages: SessionMessage[];
}

// Bounds exist to keep one file from growing without limit — not to drop
// history the operator can still reach. A 30-message / 12-session cap meant
// /resume silently lost every turn past the fifteenth exchange and evicted
// whole conversations once a dozen existed on the device.
const MAX_SAVED_MESSAGES = 120;
const MAX_SAVED_CHARS = 6000;
const MAX_SESSIONS = 200;
/** Same conversation if resumed within this window. */
const SAME_CONVERSATION_MS = 10 * 60_000;

/** Per-process counter — two ids minted in the same millisecond must
 *  still differ (a burst of saves from effect + exit paths can land in
 *  one ms, and duplicate ids make /resume select the wrong record). */
let sessionSeq = 0;

export function newSessionId(): string {
  sessionSeq = (sessionSeq + 1) % 1296;
  return `s_${Date.now().toString(36)}_${sessionSeq.toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

function sessionsFile(): string {
  // LITT_SESSIONS_FILE overrides the location (tests use a temp file).
  const override = process.env.LITT_SESSIONS_FILE;
  if (override) return override;
  return join(getLittHome(), "sessions.json");
}

export function readAllSessions(): SessionSnapshot[] {
  try {
    const raw = readFileSync(sessionsFile(), "utf8");
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SessionSnapshot[]) : [];
  } catch {
    return [];
  }
}

// ─── Cross-process coordination ───────────────────────────────────
//
// saveSession()/deleteSession() are read-modify-write: read the whole
// file, compute a new array in memory, write it back. Two separate LiTT
// processes doing this against the SAME sessions.json at nearly the
// same moment can both read the same old state, then both write — the
// second write wins and silently discards whatever the first one added
// (a lost update, not a corruption: writeAllSessions()'s temp+rename
// still guarantees the file itself is never left truncated).
//
// Fixed with a plain exclusive-create lockfile (no new dependency,
// consistent with this file's existing style): acquire by creating
// `sessions.json.lock` with the "wx" flag, which fails with EEXIST if
// another process already holds it. A lock left behind by a process
// that crashed or was killed WHILE holding it (see acc703cc's SIGTERM/
// SIGHUP findings — Windows delivers no signal to clean it up) would
// otherwise block every future save forever, so a lock older than
// LOCK_STALE_MS is treated as abandoned and stolen.
const LOCK_STALE_MS = 5_000;
const LOCK_WAIT_TIMEOUT_MS = 2_000;

/** Set when a save proceeded WITHOUT the lock after LOCK_WAIT_TIMEOUT_MS.
 *  Fail-open is the upstream contract (do not regress it), but an
 *  unprotected write must never be silent: persistSession() consumes
 *  this flag via consumeUnlockedWrite() and surfaces a throttled
 *  warning in the activity feed. */
let lastWriteUnlocked = false;
export function consumeUnlockedWrite(): boolean {
  const v = lastWriteUnlocked;
  lastWriteUnlocked = false;
  return v;
}
const LOCK_POLL_MS = 5;

function lockFilePath(): string {
  return `${sessionsFile()}.lock`;
}

/** Test-only: widen the critical section deterministically so a real
 *  concurrent-process test can reproduce the race without relying on
 *  natural timing. No-op unless LITT_SESSIONS_LOCK_HOLD_MS is set. */
function testHoldDelay(): void {
  const ms = Number(process.env.LITT_SESSIONS_LOCK_HOLD_MS ?? "");
  if (!ms) return;
  const until = Date.now() + ms;
  while (Date.now() < until) { /* deliberate synchronous hold */ }
}

/**
 * Acquire the cross-process sessions lock. Blocking and synchronous —
 * matches this module's existing synchronous API (saveSession() has
 * always been a plain function call, not a Promise, and changing that
 * would ripple into every caller). Lock hold times here are a JSON
 * read+write of a small file — microseconds in practice — so a bounded
 * busy-wait is an acceptable trade for not introducing async into a
 * synchronous API used from React effects and key handlers.
 *
 * Fails open after LOCK_WAIT_TIMEOUT_MS: proceeding unlocked is still
 * better than hanging the UI indefinitely, and by that point either the
 * other process is almost certainly gone (stale-lock theft already
 * tried first) or something is seriously wrong that a longer wait won't
 * fix either.
 */
function acquireSessionsLock(): () => void {
  const lockPath = lockFilePath();
  // The lock lives beside sessions.json — on a fresh state home its
  // parent dir may not exist yet (dir creation otherwise happens inside
  // writeAllSessions(), which already runs under the lock). Create it
  // here or the exclusive create fails with ENOENT, not EEXIST.
  const lockDir = dirname(lockPath);
  if (!existsSync(lockDir)) mkdirSync(lockDir, { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
  while (true) {
    try {
      const fd = openSync(lockPath, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => { try { unlinkSync(lockPath); } catch { /* already released or stolen */ } };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
          try { unlinkSync(lockPath); } catch { /* another process already stole it */ }
          continue;
        }
      } catch { continue; } // lock vanished between the EEXIST and the stat — retry now
      if (Date.now() > deadline) { lastWriteUnlocked = true; return () => {}; }
      const until = Date.now() + LOCK_POLL_MS;
      while (Date.now() < until) { /* bounded poll wait */ }
    }
  }
}

function withSessionsLock<T>(fn: () => T): T {
  const release = acquireSessionsLock();
  try {
    return fn();
  } finally {
    release();
  }
}

/** Rename errors worth retrying — transient filesystem contention (an
 *  antivirus scan, a second LiTT process, Explorer holding the file open),
 *  not a real permission/corruption problem. */
const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
/** Bounded: a short fixed backoff schedule, never an indefinite retry. */
const RENAME_RETRY_DELAYS_MS = [10, 40];

function sleepSync(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) { /* deliberate bounded synchronous wait */ }
}

/**
 * Windows briefly denies renaming over a file another process still has
 * open; that denial (EPERM/EACCES/EBUSY) usually clears within
 * milliseconds. Retry only those codes, on a short bounded schedule — any
 * other error, or exhausting the schedule, fails immediately. The final
 * error names the exact target path and states plainly that the rename
 * never happened, so the previously saved sessions were not touched.
 */
function renameWithRetry(tmp: string, target: string): void {
  let lastErr: NodeJS.ErrnoException | undefined;
  const attempts = RENAME_RETRY_DELAYS_MS.length + 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      renameSync(tmp, target);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!code || !TRANSIENT_RENAME_CODES.has(code)) throw err;
      lastErr = err as NodeJS.ErrnoException;
      if (attempt < RENAME_RETRY_DELAYS_MS.length) sleepSync(RENAME_RETRY_DELAYS_MS[attempt]);
    }
  }
  throw new Error(
    `Failed to save session: could not replace ${target} (${lastErr?.code}: ${lastErr?.message}) `
    + `after ${attempts} attempts — current turn was not saved; previously saved sessions were preserved.`,
  );
}

function writeAllSessions(sessions: SessionSnapshot[]): void {
  const target = sessionsFile();
  const dir = dirname(target);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  // Atomic write: sibling temp file + rename, same rule as
  // saveModelPrefs — a kill mid-write must not corrupt sessions.json.
  // The tmp name is per-pid, so a stale leftover is simply overwritten;
  // on failure the partial tmp is removed before the error propagates.
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, JSON.stringify(sessions, null, 2), "utf8");
    renameWithRetry(tmp, target);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // best-effort cleanup — preserve the original error
    }
    throw err;
  }
}

/**
 * Mark any message still `"streaming"` — never finalized before the
 * process ended (a crash, a forced kill, a closed terminal) — as
 * interrupted. Restoring it as a normal "complete" turn (the old
 * behavior) would silently claim the response finished when it never
 * did. Pure — used by the controller's restore path.
 */
export function markInterrupted(messages: SessionMessage[]): SessionMessage[] {
  return messages.map((m) => {
    if (m.status !== "streaming") return m;
    const note = "[Interrupted — LiTT exited before this response finished.]";
    return {
      ...m,
      status: "error",
      content: m.content.length > 0 ? `${m.content}\n\n${note}` : note,
    };
  });
}

/** Build a compact summary from the first user message. */
export function summarize(firstUserText: string): string {
  const single = firstUserText.replace(/\s+/g, " ").trim();
  if (!single) return "(untitled)";
  return single.length > 90 ? single.slice(0, 89) + "…" : single;
}

/**
 * Persisted message times must be strictly increasing within a turn.
 * Turns that produce their user+assistant pair in one tick carry the SAME
 * `Date.now()` on both, so any later ordering by ts is ambiguous — restored
 * transcripts showed two messages as simultaneous. Only the collision is
 * adjusted; real times are preserved as-is.
 */
export function normalizeMessageTimes(messages: SessionMessage[]): SessionMessage[] {
  let last = Number.NEGATIVE_INFINITY;
  return messages.map((msg) => {
    const ts = Number.isFinite(msg.ts) && msg.ts > last ? msg.ts : last + 1;
    last = ts;
    return ts === msg.ts ? msg : { ...msg, ts };
  });
}

/** Bound a message body before persisting. */
export function boundMessage(msg: SessionMessage): SessionMessage {
  return {
    ...msg,
    content: msg.content.length > MAX_SAVED_CHARS
      ? msg.content.slice(0, MAX_SAVED_CHARS) + "\n…[truncated]"
      : msg.content,
  };
}

/**
 * Append-identity for a message. Two messages are the SAME message iff
 * they came from the same submission and play the same role.
 *
 * Content is deliberately not part of the key: an assistant message can
 * be persisted mid-stream and again at finalize with different content,
 * and both are the same message. Conversely, identical content from two
 * different turns ("yes" twice) has different submission IDs and must
 * stay two messages.
 *
 * Messages with no submissionId (restored from disk, or historical) are
 * unidentifiable and are therefore never treated as duplicates.
 */
function appendKey(msg: SessionMessage): string | null {
  return msg.submissionId ? `${msg.submissionId}::${msg.role}` : null;
}

/**
 * Append `appended` to `prior`, skipping any message `prior` already
 * contains. Idempotent: appending the same pair twice yields it once.
 *
 * This makes the caller's capture timing irrelevant — passing a live
 * transcript that ALREADY contains the new pair and passing a stale one
 * that does not both produce the same, correct result.
 */
export function mergeAppend(
  prior: SessionMessage[],
  appended: SessionMessage[],
): SessionMessage[] {
  const seen = new Set<string>();
  for (const msg of prior) {
    const key = appendKey(msg);
    if (key) seen.add(key);
  }

  const merged = [...prior];
  for (const msg of appended) {
    const key = appendKey(msg);
    if (key !== null && seen.has(key)) continue; // already present — never twice
    if (key !== null) seen.add(key);
    merged.push(msg);
  }
  return merged;
}

/** Workspace + routing context for a conversation. Same shape as
 *  SaveSessionInput minus the derived summary/messages — what the
 *  controller already has in hand when it needs to persist. */
export interface ConversationContext {
  project: string;
  cwd: string;
  branch: string;
  mode: "plan" | "act";
  routingMode: string;
  selectedModel: string | null;
}

export interface SaveSessionInput extends ConversationContext {
  id?: string;
  summary: string;
  messages: SessionMessage[];
}

/**
 * Build a SaveSessionInput from the live transcript + an appended pair.
 *
 * - Merges the pair into the transcript via mergeAppend() (dedupes
 *   replayed pairs by submissionId+role), so the persist is idempotent
 *   regardless of when the transcript snapshot was captured.
 * - Derives the summary from the FIRST user message of the merged
 *   conversation — NOT the current input. This anchors the session
 *   label to the conversation's opening turn so a mid-conversation
 *   no-key/remote submit does not relabel (and thus fork) the session.
 *
 * The returned object is a complete SaveSessionInput; pass it straight
 * to saveSession().
 */
export function buildConversationSave(
  ctx: ConversationContext,
  transcript: SessionMessage[],
  appended: SessionMessage[],
): SaveSessionInput {
  const merged = mergeAppend(transcript, appended);
  const firstUser = merged.find((m) => m.role === "user");
  const summary = summarize(firstUser?.content ?? "untitled");
  return {
    project: ctx.project,
    cwd: ctx.cwd,
    branch: ctx.branch,
    mode: ctx.mode,
    routingMode: ctx.routingMode,
    selectedModel: ctx.selectedModel,
    summary,
    messages: merged,
  };
}

/**
 * Save (or update) a session. Returns the persisted snapshot.
 * When a conversation has an identity, update that record directly.
 * Older callers can still coalesce recent saves within the same workspace.
 */
export function saveSession(input: SaveSessionInput): SessionSnapshot {
  return withSessionsLock(() => {
    const all = readAllSessions();
    testHoldDelay(); // test-only — see acquireSessionsLock() doc comment
    const now = Date.now();
    const recent = all[0] ?? null;
    const sameConversation = (
      recent
      && recent.project === input.project
      && recent.cwd === input.cwd
      && recent.summary === input.summary
      && now - recent.updatedAt < SAME_CONVERSATION_MS
    );
    const previous = input.id ? all.find((item) => item.id === input.id) : sameConversation ? recent : null;

    const snapshot: SessionSnapshot = {
      ...input,
      id: input.id ?? previous?.id ?? newSessionId(),
      createdAt: previous?.createdAt ?? now,
      // Never move a record backwards in time: an NTP correction on the
      // phone can step the clock back, and a save that stamped the older
      // time would drop the conversation the operator just continued below
      // stale rows in /resume.
      updatedAt: Math.max(now, previous?.updatedAt ?? 0),
      messages: normalizeMessageTimes(input.messages.slice(-MAX_SAVED_MESSAGES)).map(boundMessage),
    };

    const rest = all.filter((item) => item.id !== snapshot.id);
    writeAllSessions([snapshot, ...rest].slice(0, MAX_SESSIONS));
    return snapshot;
  });
}

/**
 * All sessions, most recent first.
 *
 * Ties are broken deterministically (createdAt, then id) so two records
 * saved in the same millisecond never swap places between renders — a
 * list that reorders under the cursor is how Enter restores a row the
 * operator did not choose.
 */
export function listSessions(): SessionSnapshot[] {
  return readAllSessions().sort((a, b) =>
    b.updatedAt - a.updatedAt
    || b.createdAt - a.createdAt
    || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}

export function loadSession(id: string): SessionSnapshot | null {
  return readAllSessions().find((s) => s.id === id) ?? null;
}

export function deleteSession(id: string): void {
  withSessionsLock(() => {
    writeAllSessions(readAllSessions().filter((s) => s.id !== id));
  });
}

/** Short, human-quotable fragment of a session id (last 4 chars). */
export function shortSessionId(id: string): string {
  const tail = id.replace(/^s_/, "").split("_").pop() ?? id;
  return tail.slice(-4);
}

/**
 * Row labels for /resume.
 *
 * Two conversations that open with the same sentence render as identical
 * rows — picking the wrong one looks like "resume loaded another session".
 * Collided summaries get a short id suffix so the rows are distinguishable
 * and the operator can quote the id (`/resume <id>`).
 */
export function resumeLabels(sessions: SessionSnapshot[]): string[] {
  const counts = new Map<string, number>();
  for (const s of sessions) counts.set(s.summary, (counts.get(s.summary) ?? 0) + 1);
  return sessions.map((s) =>
    (counts.get(s.summary) ?? 0) < 2 ? s.summary : `${s.summary} · ${shortSessionId(s.id)}`);
}

/** Relative "time ago" label for the resume list. */
export function timeAgo(ts: number): string {
  const diff = Math.max(0, Date.now() - ts);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return "now";
  if (min < 60) return `${min}m`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  const weeks = Math.floor(days / 7);
  return `${weeks}w`;
}
