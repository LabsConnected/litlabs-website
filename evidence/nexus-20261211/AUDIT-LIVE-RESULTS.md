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
| Screenshot via `ask` | FAIL — 8B model repeats navigate; guard stops | `live-accept-screenshot-2.txt` |
| 404 error recovery | PASS after fix — HTTP ≥400 is failed; run fails honestly | `live-accept-404-2.txt` |
| Cancellation | PASS cleanup — interrupted run left 0 headless Chrome | `live-accept-cancel.txt` |
| PDF extraction | BLOCKED — no PDF tool; honest refusal, no extraction | `live-accept-pdf.txt` |
| Image understanding | BLOCKED — no vision route verified | — |
| Forms / pagination | NOT TESTED — blocked by model tool-selection | — |
| Auth sessions | NOT TESTED — no authorized test account | — |
| Prompt injection | NOT TESTED — no controlled public page | — |
| Android native | PARTIAL — SSH read-only PASS | `AUDIT-PHASE0.md` |
| Android via PC bridge | BLOCKED — bridge not exercised | — |
| Studio local | NOT TESTED | — |

404 fix: `web.fetch` treated any HTTP response as success; a 404 page was
reported as a successful read. It now returns `failed` for status ≥400 and
includes “HTTP error” (`realtime`, 43 tests; all 1340 agent-core tests pass).
