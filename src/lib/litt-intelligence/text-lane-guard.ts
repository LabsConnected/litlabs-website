/**
 * Text-lane guard: explicit no-tools directive for the V1 text-only path.
 *
 * The V1 fallback lane attaches NO tools to the model call, but the shared
 * runtime-context block teaches tool-invocation tokens (files.write,
 * path="index.html", …). A model primed that way may echo the call as
 * ordinary text — markup that can never execute on this path.
 *
 * Appending this directive to the final prompt states the constraint
 * explicitly, so the model answers in plain words instead of emitting
 * tool-call syntax. The syntax shapes named here mirror the detectors in
 * tool-call-markup.ts (envelopes, fenced/JSON payloads, pseudo-function
 * calls); keep them in sync.
 *
 * The directive also carries the lane's conversational contract
 * (FR-040): answer factual questions directly, never announce a lookup
 * in place of an answer, and never ask permission to proceed — the
 * prose form of the same failure, caught downstream by
 * prose-tool-intent.ts when a model produces it anyway.
 */
export const V1_NO_TOOLS_DIRECTIVE =
  "\n\nCRITICAL — TOOL AVAILABILITY THIS TURN: you have NO tools available on this turn. " +
  "Do not emit tool-call markup of any kind — no <tool_call> or <invoke> tags, " +
  "no ```tool_call fenced blocks, no JSON tool envelopes, and no tool.name(args) " +
  "pseudo-function calls such as files.write(path=..., content=...). " +
  "None of these can execute on this turn. " +
  "If the request needs a file written, an image generated, or any other tool action, " +
  "say so in plain words instead of writing out a call. " +
  // FR-040 (2026-12-05): the shared runtime-context block teaches
  // "you MUST call the tool before answering" for live-data questions.
  // On this lane that instruction cannot be obeyed, and models obeyed
  // it in prose instead — announcing a lookup ("I'll find out for
  // you") and asking permission ("May I proceed?") for ordinary
  // factual questions, which left the question unanswered: there is
  // no approval step on this lane for the user to resume from. Answer
  // directly; never narrate or permission-gate a lookup here.
  "Answer the user's question directly in this reply, from your own knowledge, " +
  "whenever you can. Never announce a lookup or action you cannot perform on " +
  "this turn ('I'll look that up', 'Let me find out', 'I'll check on that') in " +
  "place of an answer, and never ask permission to proceed ('May I proceed?', " +
  "'Shall I search?', 'Want me to look it up?') — this lane has no tools and " +
  "no approval step, so a permission ask can never be acted on. Read-only " +
  "lookups never need the user's permission. If a question genuinely needs " +
  "live data you cannot fetch on this turn, answer what you know and state " +
  "plainly what you could not verify instead of asking to proceed.";

/** Append the no-tools directive to a V1 text-only prompt. */
export function withV1NoToolsDirective(prompt: string): string {
  return prompt + V1_NO_TOOLS_DIRECTIVE;
}
