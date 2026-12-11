# Live acceptance results — 2026-12-11

Installed runtime: `litt 0.1.1`, node v22.22.3, local Ollama
`litt-builder:8k`. Every result below is a real `litt ask --yes` run; no
external agent performed the task. Headless Chrome only (`--headless=new`).

| # | Task | Result | Evidence |
| --- | --- | --- | --- |
| 1 | `what is 17 times 23` | **PASS** — 391, deterministic, no model, 820 ms | `live-accept-basic.txt` |
| 2 | `what are your capabilities` | **PASS** — registry answer, no model, 702 ms, real tool list + runtime | `capability-fixed.txt` |
| 3 | open example.com, report title | **PASS** — “Example Domain”, untrusted-content fence, duplicate refused, 44.6 s | `live-accept-browser-2.txt` |
| 4 | search news, cite 3 sources | **PARTIAL PASS** — 6 real results with URLs (Reuters, AP, CNBC, WIRED) via DuckDuckGo lite; source pages, no article headlines/timestamps; 44.4 s | `live-accept-search-3.txt` |
| 5 | fetch example.com, quote paragraph | **PASS** — 200, 577 bytes, real HTML quoted; 42.6 s | `live-accept-fetch.txt` |
| 6 | open page + screenshot + path | **FAIL** — model repeated `browser.navigate`; duplicate guard ended the turn; **no screenshot, no file**; 45 s | `live-accept-screenshot.txt` |

## Defects repaired

1. **Capability routing** — `ask` bypassed the deterministic registry answer,
   called the model for 49 s and invented capabilities. Now uses
   `formatCapabilities()` with runtime facts; zero model/probe
   (`ask-deterministic-no-probe`, 4 tests).
2. **Headless browsing blocked** — `ask --yes` refused `browser.navigate`
   (“Approval denied”). `headlessApproves()` now allows navigate/screenshot/
   close; click/type stay gated; dangerous risk always refused
   (`ask-approval`, 6 tests).
3. **Search bot-check + false success** — the lite request sent only a
   User-Agent and got HTTP 202 from Node; it now sends browser navigation
   headers (verified: 200, 10 results). An empty lookup is now `failed`, not
   `success`, and the reason is included (`realtime`, 42 tests).
4. **Evidence fallback dropped hits** — a repeated search produced only
   “6 hits” with no sources. `evidenceLines()` now renders title / URL /
   snippet for `web.search` and page content for `web.fetch`
   (`redundant-tool-call`, 56 tests).

## Open defect — multi-step browser turns

The duplicate guard stops a read-only turn at the first repeated call to save
inference. That is correct for a single question, but wrong for a task whose
next step is a *different* tool: after `browser.navigate`, the model repeated
navigate and the turn ended before `browser.screenshot`.

Impact: screenshot, form interaction, and any navigate → snapshot → extract
workflow cannot complete through `ask`. The screenshot tool itself is not
proven broken — it was never called. Next repair: on the first duplicate in a
multi-step request, nudge the model once to continue with the remaining step
instead of terminating; keep the hard stop for single-evidence questions.

## Not tested (no PASS claimed)

PDF reading, image/attachment understanding, form interaction (click/type are
approval-gated by design), authenticated browsing, tabs/back-forward,
pagination, CAPTCHA detection, cancellation mid-browser, prompt-injection
attempts, Android-through-bridge execution, Studio. Cross-platform: phone
version + SSH verified earlier; bridge transport not exercised here.

No visible terminal or browser window was created (headless Chrome). No
process was stopped. Focus stealing was not observed during these runs.

## P0 update — duplicate guard (2026-12-11, later)

Changed the guard from "stop on first duplicate" to a progress-aware bound:

- first duplicate without new evidence: refused and the turn continues, so a
  different next step can run;
- second duplicate with no successful call in between: hard stop;
- any successful call resets the streak; mutation-epoch and rewrite limits are
  unchanged; a refused duplicate no longer counts as a failed task step when
  the model claims completion.

Tests: `redundant-tool-call` (navigate → duplicate → screenshot executes),
phase3c expectations updated; all **1339** agent-core tests pass.

Live retry of the screenshot task: the 8B model repeated `browser.navigate`
twice even with the explicit hint, so the turn still ended without a
screenshot (64.5 s). The guard gave it the extra chance; the model did not take
it.

Direct infrastructure check: calling `browser.navigate` then
`browser.screenshot` through the real tool handlers produced
`.litt/browser/direct-check.png` (48,082 bytes) and closed the browser. The tool
and headless Chrome are PROVEN; **model tool-selection is the blocker** for the
`ask` path. Next fix options: a deterministic explicit-screenshot route, or a
stronger tool-calling model.

## Acceptance matrix (latest)

| Item | Result | Evidence |
|---|---|---|
| Math / deterministic answer | PASS 820 ms | live log |
| Capability answer | PASS 702 ms, no model | `ask-deterministic-no-probe` |
| Search | PARTIAL — 6 real URLs, no article dates | live log |
| Fetch | PASS 577 bytes | live log |
| Navigation | PASS “Example Domain” | live log |
| Screenshot tool | PASS — 48,082-byte PNG via real handlers | `.litt/browser/direct-check.png` |
| Screenshot via `ask` | **PASS** — navigate → screenshot, real 48 KB PNG | `live-accept-screenshot-3.txt` |
| Context pruning | **FIXED** — tool result was deleted at 2400-token budget | `context-budget` regression |
| 404 error recovery | PASS after fix — HTTP ≥400 is failed; run fails honestly | `live-accept-404-2.txt` |
| Cancellation | PASS cleanup — interrupted run left 0 headless Chrome | `live-accept-cancel.txt` |
| PDF extraction | **PASS** — local and URL PDFs → “Dummy PDF file” | `live-accept-pdf-local.txt`, `live-accept-pdf-url-2.txt` |
| Image understanding | **BLOCKED** — model is a thinking variant; content empty, thinking hallucinated multilingual text | `live-accept-vision.txt` |
| Forms / pagination | **PASS at tool layer** — real form typed/read back, HN “More” → page 2 title; `ask` input actions remain approval-gated | direct handler run |
| Auth sessions | NOT TESTED — no authorized test account | — |
| Prompt injection | **PARTIAL** — untrusted fences + explicit prompt rule; no PWNED observed, but full-content run stalled | `live-accept-injection*.txt` |
| Android native | **PASS** — on-device `litt ask` calculator → 391 | SSH run |
| Android via PC bridge | BLOCKED — bridge not exercised | — |
| Studio local | NOT TESTED | — |

404 fix: `web.fetch` treated any HTTP response as success; a 404 page was
reported as a successful read. It now returns `failed` for status ≥400 and
includes “HTTP error” (`realtime`, 43 tests; all 1340 agent-core tests pass).

## Root cause of the multistep loop (2026-12-11, latest)

Not a model limitation. With a clean 2-turn tool history, 5 of 6 installed
models called `browser_screenshot` correctly; `litt-hermes:64k` failed the
same way as the 8k model, so context size was not the cause either.

The agent loop pruned Ollama conversations to a fixed **2400-token budget**.
The compact system prompt alone exceeds that, so the fallback pruning pass
deleted the assistant tool call and its result. The model then saw only its
original request and repeated `browser.navigate` — with no evidence that the
page was already open.

Fixes:
- `ask` now sizes the budget from the serving model's real context
  (`max(1600, ctx - 3000)`), leaving room for native tool schemas and reply.
- Pruning never removes the newest four messages in its fallback pass.
- Regression: oversized system prompt + tool call/result must survive.

Live result: default `litt-builder:8k` completed navigate → screenshot and
reported the real path (`.litt/browser/example.com-20261211-1607.png`).

## Vision inspection (not absent — unusable locally)

The vision lane, `litt-vision:4k` / `qwen3-vl:2b`, image sniffing and Ollama
native image transport all exist. Direct calls returned **empty content** and
3001 tokens in `thinking`; the model is built with the
`qwen3-vl-thinking` renderer, and `think:false` / `chat_template_kwargs`
did not disable it. Raising the context to 8192 crashed the local runner.

The thinking text is also **hallucinated**: for the English example.com
screenshot it claimed Arabic, Chinese, French and Russian paragraphs. Returning
that as an answer would fabricate page content, so vision remains an honest
blocked capability. It needs a non-thinking vision model or a corrected local
Modelfile; no download was performed.

## Other fixes this round

- URL PDFs download through the SSRF-safe fetch, are signature-checked, and
  go through `unpdf`: real W3C PDF answered “Dummy PDF file”.
- `web.fetch` no longer decodes PDF bytes as text (it contradicted the
  attachment); it reports a binary document and points at the extraction.
- Read lane no longer mistakes `browser.snapshot` or a URL for a file read
  (that hijacked a browser request before it started).
- System prompt explicitly marks browser/web text as untrusted data and
  forbids following embedded instructions, in both compact and full prompts.

## Updated evidence

- Agent-core: **1342 passed, 0 failed** (`agent-core-final.log`).
- CLI: **4245 passed, 6 skipped, 0 failed** (`cli-final.log`).
- Direct interaction: form typed and read back, screenshot saved; HN
  pagination clicked to page 2 (`News?p=2`).
- Android: on-device `litt ask` returned 391 with no model call.
- `litt devices` remains blocked by Clerk authentication; no credentials were
  bypassed. Cockpit interaction, authenticated sessions, Android PC bridge and
  Studio acceptance remain unverified.
