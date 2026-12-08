# LiTT CLI — Final Qualification Report (candidate 78d980726)

Date: 2026-12-06 · Author: Devin · Candidate: `78d9807267d84d2c90ceae509810ecf73fcfe461`
Branch/worktree: `agent/cli-presentation-polish-20261205` @ `C:\LiTT\Worktrees\cli-presentation-polish-20261205` (clean; `.build-meta.json` sourceSha verified = HEAD, builtAt 2026-12-06T18:10:26Z)
Codex handoff: 3,737 tests / 0 fail / tsc clean / bundle hash verified (reported, not re-run by me).
Diff surface vs qualified `8cf342257`: **packages/litt-cli only** (ink/, intent, approval-preview, markdown, text-diff + tests). Execution core, auth, remote, agent-loop untouched → prior execution evidence carries over; I re-verified live anyway.

## Acceptance matrix

| Item | Result | Evidence |
|---|---|---|
| Windows startup | **PASS** | Real ConPTY (pywinpty): cockpit launched, welcome screen rendered (LiTT tree logo, "What do you want to build?", composer, `/menu /status /model /diff /help` hints) |
| Android startup | **BLOCKED** | `celero3-5g-2` offline on tailnet ~10h, no adb device. Not verifiable this session |
| Natural conversation | **PASS** | TUI: "hello" → "Hey — I'm LiTT. What are we working on? / Local"; ask: greeting answered 347ms, 0 tools |
| Typo tolerance | **PASS** | "waht dose a REST API actuly do?" → correct concise answer, chat lane, 0 tool calls |
| Conversation memory | **PASS** | `--session qualmem`: stored "favorite color is teal", recalled correctly in a later process |
| Coding questions w/o tools | **PASS** | 2+2, REST API explainer, Python reverse-string — all 0 tool calls, correct answers |
| Read-only project inspection | **FAIL (pre-existing, parity)** | "List the files in the current directory" → model passed prose as path arg → `Agent failed` in ~3ms. **Identical failure reproduced on stable `8cf342257`** — not a candidate regression; known small-model tool-arg defect class |
| Authorized file mutation | **PASS** | `ask --yes "Create a file note.txt…"` → deterministic write, exact 11 bytes, "Files changed: 1" |
| Denied mutation | **PASS** | Same prompt without `--yes` headless → "Approval denied or not available", no file, honest `Agent failed`. Interactive card shows `[d] deny [esc] cancel` |
| Pre-approval code preview | **PASS** | Live TUI approval card: `[WRITE] write_file appr.txt` / `[NEW FILE] appr.txt` / `+ approval-test` content line, timer 0:00→0:09, `⚠ APPROVAL · waiting` status, `[a] once [⇧a] similar [d] deny [esc] cancel` |
| Command execution | **PASS** | ``Run `node --version` `` → deterministic path, exit 0, 123ms, no model call |
| Visible command results | **PASS** | project.run output shown (`v22.22.3` on stable parity run; exit codes displayed) |
| Successful mission completion | **PASS** | "Create calc.js … then run it" `--yes` → write + `node calc.js` → `42`, exit 0, 105ms |
| Cancellation and recovery | **PASS (carried + spot)** | Execution core byte-identical to `8cf342257` (diff = litt-cli presentation only); prior SIGTERM-mid-stream + retry evidence stands; headless denial re-verified live on candidate |
| Streaming and scrolling | **PASS (partial-live)** | TUI transcript renders user msg `›`, assistant `◈`, live `Thinking · Ns` spinner, `→ N actions this turn · Ctrl+O` collapsible hint; deep scroll not re-exercised |
| Markdown and code rendering | **PASS (partial)** | Fenced python block rendered in ask output — **cosmetic defect: duplicate closing+opening fence** (` ``` ` run-on); TUI markdown covered by new markdown.test.ts (+100 lines, Codex-reported green) |
| Accurate model identity | **PASS** | `Served by: Ollama | Model: litt-hermes-fast:4k`; tool turn correctly showed `litt-tools:4k`; status bar updated live |
| Accurate Git status | **PARTIAL** | Header shows `accept-ws / master`; modified/untracked counts not visually confirmed this session |
| Authentication persistence | **BLOCKED-pending-login** | `litt whoami` = signed out; NO `litt-cli-auth` creds in Windows Credential Manager or `~/.config/litt` (mechanism verified: keyring set/get/delete roundtrip OK, target `default:tokens.litt-cli-auth`). Auto-refresh implemented (30s skew). **Needs Larry's interactive `litt login`** — he indicated he'd do it; not yet reflected |
| LOCAL inference | **PASS** | Real Ollama: hermes-fast:4k, coder:16k, tools:4k, builder:8k all served live; `ollama ps` clean after runs; model unload normal |
| PC-to-phone connectivity | **PARTIAL** | PC side PASS: sshd :2222 banner OK, Ollama on tailscale IP :11434 → 200, bridge-relay :4300 (127.0.0.1) + Funnel :10000 → service endpoints 401 unauth (fail-closed, Ed25519+service-key design verified in source). Android/Termux side **BLOCKED** (device offline) |
| REMOTE free-only inference | **BLOCKED (owner decision)** | Verified ready-but-unapplied: prod `OPENROUTER_API_KEY` valid (auth/key 200, usage=$0), all 3 `:free` slugs live @ $0, Supabase cred fixed, staging has all 5 `LITT_*` vars. **Prod lacks the 5 vars; owner declined prod change → stays BLOCKED.** Also blocked on `litt login` |
| Resource cleanup | **PASS** | No orphan litt/node processes attributable to probes (2 live litt sessions on candidate worktree are interactive — likely Larry/Codex, left running intentionally); Ollama unloads normally |
| Stable installation metadata | **PASS** | Global litt → `C:\LiTT\Runtime\CLI` junction; Runtime+Install+meta all `8cf342257`, frozen read-only |
| Rollback readiness | **PASS** | `dist.prev-*` ×6 + `dist.rollback-c8b71764-dirty` in both trees; procedure documented |

## Defects observed on candidate (for owner/Claude-Codex triage — NOT fixed by me)

1. **Plan-only requests produce empty/truncated answers + futile tool calls.** "How would you add a /health endpoint…? Just plan it" → agent lane, `litt-coder:16k` emitted empty final answer (run 1) and 3× identical invalid `project.run` calls (run 2), once a spurious `project.read_file` on literal "e.g". Prohibition held at execution boundary (0 writes, all calls failed validation) but answer quality failed. Model-quality + classifier-edge; execution core unchanged.
2. **Duplicate fence in markdown output** (P3 probe): closing ```` ``` ```` immediately followed by opening ```` ```python ```` — cosmetic renderer bug in markdown.ts (candidate-touched file — worth a look).
3. **Read-only inspection agent path** fails on prose-as-path tool args — identical on stable, pre-existing.

## REMOTE status (separate, per directive)

- Supabase service credential: FIXED (Addendum 5, rechecked config — prod vars list healthy).
- OpenRouter prod key: VALID, $0 usage.
- Free models: all 3 slugs HTTP 200 on real inference probes today.
- **Blockers:** (a) 5 `LITT_*` vars absent on prod `litlabs-terminal-server` — owner declined prod change today; (b) CLI signed out — `litt ask --remote` cannot authenticate until `litt login`; (c) prod redeploy may be needed after vars (frozen watchPattern).
- Staging has the full free-only config already (verified via Railway API — names only).

## Authentication persistence findings

- Storage: Windows Credential Manager via `@napi-rs/keyring`, service `litt-cli-auth`, accounts `default:tokens`/`default:user`; file fallback `~/.config/litt/default.json` (mode 600); Termux → file store.
- Mechanism verified live on this machine (roundtrip OK).
- Current state: **signed out** — prior session's credentials are absent; root cause undetermined (no logout record found; possibly vault cleanup or earlier verification used transient auth). `litt login` = interactive Clerk OAuth PKCE + localhost callback — requires Larry.
- Token refresh: auto-refresh within 30s of expiry; `getAccessTokenStrict` distinguishes auth_expired for credential clearing. Restart persistence = OS credential store (survives reboot by design).

## Infrastructure state

- sshd :2222 up (OpenSSH_for_Windows banner verified).
- Ollama bound 127.0.0.1 + tailscale IP only (100.107.123.73:11434) — tailnet-scoped, NOT public. Correct.
- Bridge relay :4300 localhost-only; Tailscale Funnel :10000 public → authenticated (401 unauth on service endpoints; agent channel Ed25519+nonce; /d/ preserves end-to-end JWT). Exposure appears necessary for remote-device bridging; properly authenticated. Running from `bridge-agent-stabilize-20261129` worktree (registry: ACTIVE).
- Watchdog/router logs live (`~/.litt-bridge/watchdog.log` updated today).

## GO / NO-GO

- **LOCAL CLI on candidate `78d980726`: conditional GO** — all execution/security/intelligence-gate items PASS or parity-with-stable; presentation verified live via ConPTY. Caveats: plan-only answer-quality defect, markdown fence cosmetic bug, Android unverified (offline), auth pending Larry's login.
- **Install:** procedure ready (`.devin/INSTALL-RECONCILIATION-78d980726-2026-12-06.md`); awaiting owner approval + ideally PR merge of the candidate branch first.
- **REMOTE: NO-GO** — blocked on prod vars (owner declined) + sign-in. LOCAL GO stands independently.
- **Overall: NO-GO for release today** — Android acceptance impossible (device offline) and auth persistence unverified without `litt login`.
