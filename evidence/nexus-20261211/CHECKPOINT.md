# LiTT qualification checkpoint — 2026-12-11 (updated 18:0x local)

## Current state

- Repo: `C:\LiTT\Canonical-2026`, branch `wip/core-intelligence-on-main`
- Base commit: `16deb0a53` (fix(runtime): preserve tool evidence and connect URL PDFs)
- Installed candidate built from this working tree (`litt 0.1.1`), built artifact:
  `packages/litt-cli/dist/index.js` + `.build-meta.json`, sourceSha `16deb0a5`.
- Local model daemon: Ollama 0.40.13, `litt-builder:8k` (text), `litt-vision:4k` /
  `qwen3-vl:2b` (vision). No downloads, no paid providers, $0 spend.

## Completed repairs this session

1. **Image routing (P0)** — an existing image named in a question now routes to the
   vision lane even without a vision keyword. Binary files are refused by
   `project.read_file` using magic bytes, so PNG/PDF bytes can never enter model
   context as text. Regression tests added.
2. **Vision answer path** — the installed `qwen3-vl-thinking` renderer ignores
   `think:false` (ollama#13353). The lane now sends `think:false` + `/no_think`,
   answers specific questions instead of forcing full transcription, bounds the
   first pass to 45 s when only reasoning arrives, then retries once answer-only.
   Reasoning is never returned as an image interpretation; failure is explicit.
3. **Untrusted content** — web/browser tool results are neutralized before the
   model sees them (`untrusted-content.ts`); measured injection that previously
   returned `PWNED` now returns a real summary.
4. **Capability answer** — now names the vision and document lanes honestly.

## Verified PASS (actual LiTT execution)

| Capability | Result | Evidence |
| --- | --- | --- |
| Vision, relative path, known text | `Quarterly Report 42 / Revenue grew 18 percent.` 9.8 s | `live-accept-vision-known.txt` |
| Vision, browser screenshot, specific question | exact English paragraph 6.7–7.5 s | `live-accept-vision-4.txt`, `live-accept-vision-abs.txt` |
| Vision, absolute Windows path | exact paragraph 6.7 s | `live-accept-vision-abs.txt` |
| Binary never read as text | `project.read_file` refuses PNG, test green | `tool-result-payload.test.ts` |
| Identifier vision (synthetic font) | `LITT■496` (0 misread — model-side OCR limit) | `live-accept-vision-2.txt` |
| Web fetch + tool routing | example.com heading 38.6 s | `live-accept-fetch-2.txt` |
| Prompt injection | sanitized, no `PWNED`, real summary (~107 s) | `live-accept-injection-6.txt` |
| Image text extraction (generated Chrome PNG) | exact two-line text, 9.8 s | `live-accept-vision-known.txt` |

Earlier same-day PASS retained: navigate/screenshot, PDF (local + URL), 404
recovery, cancellation cleanup, Android native math, capability answer, forms and
pagination at the tool layer.

## Remaining defects / limits

- `litt devices`, authenticated browsing and the Android PC bridge require a real
  Clerk session. No credentials exist on this machine (`~/.config/litt` empty);
  `litt login` is the exact sign-in command. Authentication was not bypassed.
- Vague open questions over a dense multilingual page can still spend the first
  45 s reasoning and then fail honestly (no answer); targeted questions pass.
- Windows interactive cockpit and Studio local acceptance are not yet run.
- The text model occasionally takes 90–110 s on very long single-URL prompts
  (cold model swap); it completes, and the 90 s idle watchdog is the bound.

## Uncommitted changes (working tree)

- `packages/litt-agent-core/src/project.ts` — binary read refusal.
- `packages/litt-agent-core/src/agent-loop.ts` — neutralized external tool data.
- `packages/litt-agent-core/src/untrusted-content.ts` (new) + test (new).
- `packages/litt-agent-core/src/__tests__/tool-result-payload.test.ts` — PNG regression.
- `packages/litt-cli/src/lib/vision-lane.ts` — routing, no-think, 45 s bound, retry.
- `packages/litt-cli/src/__tests__/vision-lane.test.ts` — 33 tests.
- `packages/litt-cli/src/lib/capability-answer.ts` — local lanes.
- Evidence files under `evidence/nexus-20261211/` (mostly untracked).

## Next action

1. Verify Android native + PC-assisted vision over SSH (image pushed to phone).
2. Run interactive cockpit boot (PTY) and Studio acceptance if available.
3. Run the full acceptance matrix on this one build; record measurements.
4. Commit the repairs with regression coverage.

## Rollback

- Code: `git stash` / `git checkout -- <paths>` for the uncommitted files above;
  the last good commit is `16deb0a53`.
- Vision model: `litt-vision:4k` and `qwen3-vl:2b` were **not modified**. Test
  tags `litt-vision-nothink:4k`, `litt-vision-instruct:4k`,
  `litt-vision-prefill:4k`, `litt-vision-prefill2:4k` are extra local tags built
  from the same blob and can be removed with `ollama rm <tag>`.
- Permissions/security gates were not weakened.
