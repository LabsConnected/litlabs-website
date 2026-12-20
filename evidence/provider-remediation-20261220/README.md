# Studio Voice P0 provider remediation — 2026-12-20

## Confirmed production provider root cause

1. **Groq HTTP 413 (`Request too large for model openai/gpt-oss-120b`)**
   - The V1 streaming path sent the full builder prompt and system context with no
     provider-specific token budget and no pre-send trimming.
   - Groq's free tier rejected the oversized request with HTTP 413.
   - Fix: per-provider token budgets and context trimming in `src/lib/llm.ts`
     (Groq max request 6,000 tokens, output capped at 2,048; default 1,024),
     applied before Groq/Gemini/OpenRouter/OpenAI requests.
   - Fix: a real 413 now records a short provider cooldown and fails over to the
     next free provider.

2. **Gemini HTTP 404**
   - The V1 default primary model was the alias `gemini-flash-latest`.
   - Streaming stepdown handled only HTTP 429, so a 404 on a model did not step
     down to another Gemini model.
   - Live probe on 2026-12-20 (`gemini-endpoint-probe.txt`):
     - `GET /v1beta/models` → HTTP 200, lists `gemini-2.5-flash`,
       `gemini-2.5-flash-lite`, `gemini-flash-latest`.
     - `POST gemini-2.5-flash:generateContent` → HTTP 200 in 0.90s.
     - `POST gemini-2.5-flash:streamGenerateContent?alt=sse` → HTTP 200 in 0.88s.
     - `POST gemini-2.5-flash-lite:streamGenerateContent?alt=sse` → HTTP 200 in 0.35s.
     - `POST gemini-flash-latest:streamGenerateContent?alt=sse` → timed out at 15s (HTTP 000).
   - Fix: default primary is now the verified `gemini-2.5-flash`; ladder is
     `gemini-2.5-flash → gemini-2.5-flash-lite`; 404/429 records a model-scoped
     cooldown and steps down inside the same call.

3. **OpenRouter free HTTP 429**
   - Free lane rate limits now use exponential cooldown with `Retry-After`
     support. Cooling lanes are skipped and probed again after expiry; success
     clears the cooldown.

## Free-only guarantees

- Included free chain remains `groq → gemini → openrouter-free`.
- Ordinary conversation sets `category: "free"`, `preferFree: true`,
  `allowLittPaidProviders: false`, `maxTokens: 256`.
- No paid OpenAI fallback is allowed when free lanes fail.

## Lightweight ordinary conversation

- `src/lib/studio/simple-chat.ts` classifies casual chat separately from build,
  edit, project, and file work.
- Casual turns skip memory recall, Brain context, builder prompt, project block,
  and runtime workspace context; they send only the compact identity prompt.

## Live provider evidence (`live-provider-results.json`)

| Probe | Provider / model | Result | Latency |
| --- | --- | --- | --- |
| hey what's up | groq / openai/gpt-oss-120b | ok | 979 ms |
| tell me a joke | groq / openai/gpt-oss-120b | ok | 334 ms |
| capital of Michigan | groq / openai/gpt-oss-120b | ok | 232 ms |
| oversized context | groq trimmed 126,084 → 19,872 chars | ok, 6,000-token budget | — |
| long-context-trimmed | groq / openai/gpt-oss-120b | ok | 655 ms |
| gemini-direct | gemini / gemini-2.5-flash | ok ("Hello, friend! Hi.") | 1,027 ms |
| interruption-abort | abort at 129 ms | ok (Cancelled by user) | 129 ms |
| post-abort-recovery | groq / openai/gpt-oss-120b | ok | 345 ms |

Keys present: Groq and Gemini. OpenRouter and OpenAI keys were not present in
this shell, so those live lanes were verified by unit tests only.

## Checks run

- `npx vitest run src/lib/llm-provider-remediation.test.ts src/lib/llm-gemini-stepdown.test.ts src/lib/llm-retries.test.ts src/lib/llm.test.ts src/lib/studio/simple-chat.test.ts "src/app/(app)/settings/VoicePreferencesCard.test.tsx"` — 80 passed.
- `npx vitest run "src/app/api/studio/conversations/[conversationId]/messages/route.test.ts"` — 119 passed.
- `npx eslint` on changed files — 0 errors, warnings only (existing `no-explicit-any` in route test).
- `npx tsc --noEmit` — only the pre-existing missing `@napi-rs/keyring` and `simple-git` errors remain in CLI/terminal files; no errors in changed files.
- `RUN_LIVE_PROVIDER_PROBE=1 npx vitest run tests/live-provider-remediation.test.ts` — passed, evidence refreshed.

## Not verified yet

- **Real authenticated Studio UI verification was not done.** Local dev preflight
  fails without real `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`,
  `CLERK_SECRET_KEY`, and `SUPABASE_SERVICE_ROLE_KEY`; no approved preview URL
  was used. The temporary mocked Clerk harness was removed. Clerk internals and
  authentication security were not modified.
- **Mobile layout in real authenticated Studio** still needs verification.
- **Physical Android** still needs real spoken conversation testing: mic
  permission, speech recognition, turn-taking, interruption, retry, recovery,
  continued listening, and Andrew staying selected across real reloads.
- Andrew default and remount persistence are covered by the 9 passing
  `VoicePreferencesCard` tests, not by a real authenticated browser reload.

## Scope safety

- No merge or deployment.
- No CLI changes (stable CLI left untouched).
- No authenticated acceptance is claimed from mocked or synthetic checks.
