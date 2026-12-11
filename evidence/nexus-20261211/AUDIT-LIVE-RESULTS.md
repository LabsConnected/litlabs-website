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
