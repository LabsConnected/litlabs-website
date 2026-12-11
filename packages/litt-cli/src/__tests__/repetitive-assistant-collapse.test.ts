/**
 * Repetition regression: a local model that repeats its previous answer
 * verbatim produced two identical assistant turns. The duplicate LIVE
 * message is opened before the content is known, so the collapse happens
 * at finalize() — the turn is dropped when it repeats the immediately
 * preceding completed answer. Genuine follow-ups are untouched.
 */

import { describe, it, expect } from "vitest";
import { ChatTranscriptStore } from "../ink/chat-transcript-store.js";

function turn(store: ChatTranscriptStore, user: string, answer: string): string {
  store.add({ role: "user", content: user, ts: Date.now(), status: "complete" });
  const id = store.add({ role: "assistant", content: answer, ts: Date.now(), status: "streaming" });
  store.finalize(id, { content: answer, status: "complete" });
  return id;
}

describe("repetitive assistant responses", () => {
  it("collapses an identical consecutive assistant answer", () => {
    const store = new ChatTranscriptStore();
    turn(store, "what is a monad?", "A monad is a composable wrapper.");
    turn(store, "what is a monad?", "A monad is a composable wrapper.");

    const assistants = store.snapshot().filter((m) => m.role === "assistant");
    // Retained for the session record (a turn with no reply used to be
    // persisted), but marked so the renderer shows the answer once.
    expect(assistants).toHaveLength(2);
    expect(assistants.filter((m) => !m.suppressed)).toHaveLength(1);
    expect(assistants[0]!.content).toBe("A monad is a composable wrapper.");
    expect(assistants[1]!.suppressed).toBe(true);
  });

  it("keeps a genuine follow-up that differs", () => {
    const store = new ChatTranscriptStore();
    turn(store, "what is a monad?", "A monad is a composable wrapper.");
    turn(store, "and a functor?", "A functor maps between categories.");

    expect(store.snapshot().filter((m) => m.role === "assistant")).toHaveLength(2);
    expect(store.snapshot().filter((m) => m.role === "assistant" && !m.suppressed)).toHaveLength(2);
  });

  it("keeps the same text when it is not consecutive", () => {
    const store = new ChatTranscriptStore();
    turn(store, "q1", "same");
    turn(store, "q2", "different");
    turn(store, "q3", "same");

    expect(store.snapshot().filter((m) => m.role === "assistant")).toHaveLength(3);
    expect(store.snapshot().filter((m) => m.suppressed)).toHaveLength(0);
  });

  it("does not collapse an error turn into a prior answer", () => {
    const store = new ChatTranscriptStore();
    turn(store, "q1", "same");
    store.add({ role: "user", content: "q2", ts: Date.now(), status: "complete" });
    const id = store.add({ role: "assistant", content: "", ts: Date.now(), status: "streaming" });
    store.finalize(id, { content: "same", status: "error" });

    expect(store.snapshot().filter((m) => m.role === "assistant")).toHaveLength(2);
  });
});
