# LiTT qualification checkpoint — 2026-12-11 (updated 18:0x local)

## Current state

- Repo: `C:\LiTT\Canonical-2026`, branch `wip/core-intelligence-on-main`
- Repair commit: `997f5f89d` (on top of `16deb0a53`).
- Installed candidate: global `litt` → `@litlabs1/litt-cli/dist/index.js`,
  sha256 prefix `109025e7`, `.build-meta` sourceSha `16deb0a5` (built from the
  same source before the commit was created; repo `dist` and installed `dist`
  are byte-identical). `litt 0.1.1`.
- Local model daemon: Ollama 0.40.13, `litt-builder:8k` (text), `litt-vision:4k` /
  `qwen3-vl:2b` (vision). No downloads, no paid providers, $0 spend.
- Full suites on this tree: agent-core **1348/1348**, CLI **4249 passed / 6 skipped / 0 failed**.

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
| Image text extraction (generated Chrome PNG) | exact two-line text, 9.8 s; 17.1 s via installed `litt` | `live-accept-vision-known.txt`, `live-accept-installed-vision.txt` |
| Browser screenshot description | accurate layout/language description, 67.2 s | `live-accept-shot-vision-2.txt` |
| Browser navigate + screenshot | real saved path, 161 s | `live-accept-shot-current.txt` |
| Multistep research | 3 real sources with URLs, 74 s | `live-accept-research-2.txt` |
| Windows cockpit PTY | full composer, first frame 788 ms, Ctrl+C exit 0 | `pty-cockpit-current.txt` |
| Android PC-assisted vision | exact text over Tailscale, 33.4 s | `live-accept-android-vision.txt` |
| Studio pre-flight | all checks green, owner checklist printed | `studio-acceptance-current.txt` |
| NEXUS resource manager | 3.9 s, 276 procs classified, protections active | `nexus-checkpoint.json` |

Earlier same-day PASS retained: navigate/screenshot, PDF (local + URL), 404
recovery, cancellation cleanup, Android native math, capability answer, forms and
pagination at the tool layer.

## Remaining defects / limits

- `litt devices`, authenticated browsing and the bridge device registry require a
  real Clerk session. No credentials exist on this machine (`~/.config/litt`
  empty, `litt whoami` = not signed in). Exact command: **`litt login`**. No gate
  was bypassed. Session persistence cannot be verified without that sign-in.
- Studio owner browser acceptance (9 interactive steps) needs the owner's
  signed-in browser; pre-flight passes and prints the checklist.
- Approval-gated click/type remain gated outside the headless allow-list; the
  tool layer was verified earlier (form typed/read back, HN pagination).
- Vague open questions over a dense multilingual page can spend the first 45 s
  reasoning, then the answer-only retry describes the image; a purely
  OCR-everything request may still fail honestly rather than return reasoning.

## Changed files (commit `997f5f89d`)

- `packages/litt-agent-core/src/project.ts` — binary read refusal by magic bytes.
- `packages/litt-agent-core/src/agent-loop.ts` — neutralized external tool data.
- `packages/litt-agent-core/src/untrusted-content.ts` (new) + test (new).
- `packages/litt-agent-core/src/__tests__/tool-result-payload.test.ts` — PNG regression.
- `packages/litt-cli/src/lib/vision-lane.ts` — routing, no-think, 45 s bound, retry.
- `packages/litt-cli/src/__tests__/vision-lane.test.ts` — 33 tests.
- `packages/litt-cli/src/lib/capability-answer.ts` — local lanes.
- `evidence/nexus-20261211/FINAL-ACCEPTANCE.md`, this checkpoint.

## Next action

1. Run `litt login` in an interactive terminal, then re-run `litt devices`,
   authenticated browsing, and the bridge registry checks.
2. Complete the Studio owner browser checklist while signed in.
3. Optionally re-check OCR on a new dense page with a narrower question.

## Rollback

- Code: `git revert 997f5f89d` (or reset to `16deb0a53`); the repairs are one
  commit. Nothing was pushed.
- Vision model: `litt-vision:4k` and `qwen3-vl:2b` were **not modified**. Test
  tags `litt-vision-nothink:4k`, `litt-vision-instruct:4k`,
  `litt-vision-prefill:4k`, `litt-vision-prefill2:4k` are extra local tags built
  from the same blob and can be removed with `ollama rm <tag>`.
- Permissions/security gates were not weakened.

## 2026-12-11 — `devices` restored, auth-wipe root-caused (commit `a09f90102`)

- "Unknown command: devices" was genuine: no top-level `devices` registration
  existed, only the cockpit `/devices` slash command. The earlier
  "Authentication required" was the auth gate firing before dispatch.
- Installed Windows dist, repo dist and the phone's executed worktree
  (`~/litt-f645ebd9`, the wrapper's `REAL_LITT`) are now the same bundle
  (`index.js` sha256 prefix `26625b9`). The phone had been running
  `48328f6aa`/`82afb6d7`; both stale copies were backed up
  (`dist.bak-20261211`, `dist.prev-final`) before replacement.
- New `litt devices` (text + `--json`) runs the four probes independently:
  Windows PC local all-ok; Android phone SSH round trip + execution +
  filesystem ok.
- Root cause of the disappearing Clerk session: `remote-fail-closed.test.ts`
  simulates `auth_expired`/`auth_revoked`; `executeCommand` then called the
  real `getAuthSession().logout()`, deleting the keychain credential on every
  suite run. Credential clearing is now injectable (`clearCredentials`);
  the test injects a spy and asserts it was called. 149 focused tests pass.
- Phone: signed in, final candidate, native `17*23=391`, PC-assisted vision
  exact text in 16.6 s over Tailscale.
- PC: credential was destroyed before the fix; one `litt login` restores it.
  After that, re-run the full suite to prove the session survives.

## Final state (2026-12-11, after re-auth)

- `litt devices` text + `--json`: PASS on PC and from the phone.
  PC and phone both report connection / execution / filesystem / inference.
- Final candidate `index.js` sha256 `26625b947430a4fe25043ca59965f6fdfbdc78fd13fbba17d70955949e753fdc`
  (`26625b9`) on Windows, repo and the phone worktree the launcher executes.
- Full CLI suite AFTER the credential-clearing fix: 4249 passed, 6 skipped,
  0 failed (256 files). `litt whoami` remains signed in afterwards — the
  regression that deleted the keychain is gone.
- Phone PC-assisted vision on the final bundle: exact text, 17.9 s,
  `PC-ASSISTED` over Tailscale.
- `litt studio acceptance`: pre-flight PASS. Deployed SHA `194654f8` differs
  from local `a09f9010` because the repair commits are not pushed; the
  nine owner browser steps remain for the owner to execute against
  production (creating projects/approvals is a production change).
