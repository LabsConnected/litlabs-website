# LiTT Unified CLI Specification — 2026-11-29

## Outcome

Windows, WSL, and Termux run the same committed `@litt/agent-core` execution
path, resolve one effective model/provider identity, emit the same semantic
events, and preserve the existing approval, workspace, and process-safety
boundaries. The default local model is `litt-builder:8k`; explicit selections
are honored exactly or fail visibly. No provider or model silently changes.

## Observed split causes

1. The qualified Pocket branch contains CHAT/CODE/AGENT classification,
   direct-answer behavior, strict PC inference, persistent ask sessions, and
   probe retry work that is absent from main.
2. `litt ask` creates a `RuntimeSession` and then creates a second shell,
   store, executor, tool registry, and gateway. The TUI uses the session-owned
   core, so the two entry points do not share one execution host.
3. `ask.ts`, the TUI controller, startup status, and doctor independently
   derive requested/resolved/served model and provider fields. An AUTO/null
   preference therefore advertises one catalog model while LOCAL execution
   serves a different Ollama preference.
4. The local preference list currently places `litt-fast`, `litt-tools`, and
   `litt-coder` ahead of the installed `litt-builder:8k` model.
5. JSON/JSONL ask output invents event names independently of the canonical
   `RuntimeEvent` to lifecycle normalization used by the TUI.
6. Windows has multiple launcher surfaces (PowerShell shim, cmd shim, shell
   functions). The pnpm shims currently point at canonical `dist/index.js`,
   so an unbuilt canonical tree can run stale bytes even when source is newer.
7. Main probes PC Ollama over configured local/LAN/Tailscale endpoints. The
   accepted physical-device handoff additionally requires correct workspace
   propagation, cancellation, cleanup, and recovery; physical Termux evidence
   remains mandatory before a FULLY VERIFIED verdict.

## Binding behavior

- `litt-builder:8k` is the default local brain. Environment and explicit
  preference pins win; missing explicit/default models fail with an actionable
  message. There is no preference-order substitution.
- One resolved-default record carries routing mode, requested model, effective
  model, provider, execution target, lane, and source (`account-cache`,
  `prefs`, `environment`, or `built-in`) to ask, TUI, doctor, and startup.
- Account-synced data, when present in the existing local account cache, wins;
  signed-out operation uses local prefs and the built-in default. Adding a new
  production account endpoint is outside this branch.
- Fixed routing with a null selection is normalized to AUTO and re-saved.
- Ask and TUI execute through the session-owned shell/store/gateway and shared
  agent loop. CHAT and CODE expose no tools; AGENT preserves all existing
  approval and workspace gates.
- Canonical semantic events cover model deltas, tool lifecycle, stdout/stderr,
  file changes, terminal results, cancellation, and plain-language failure
  receipts. Renderers may differ visually, never semantically.
- The launcher self-reports source SHA, build SHA, entry script, link target,
  and stale reason. Development builds never install a registry copy over the
  canonical pnpm link.
- Tailscale/SSH transport remains private and owner-scoped. No public Ollama
  binding, approval bypass, or automatic provider switching is introduced.
- Cancellation aborts the model stream, canonical agent loop, approvals, and
  subprocess tree, then proves no child remains.

## Workspace hygiene

- Canonical generated state is routed outside the repository under a
  configurable LiTT artifact root with `logs/`, `diagnostics/`, `temp/`,
  `missions/`, `backups/`, and `archives/`.
- Existing inactive untracked artifacts are inventoried, secret-signature
  scanned without value disclosure, hashed, and moved to a dated recoverable
  archive. Active `.workspaces.json`, the worktree registry, Pocket evidence,
  and active worktrees are preserved.
- Git and AI-context ignore rules exclude only verified generated artifacts.
  Source, recovery instructions, and evidence summaries remain indexable.
- Retention is dry-run by default and never deletes active or unclassified
  content. Expired artifacts are moved to an archive; deletion is a separate
  explicitly authorized operation.
- Workspace status reports staged, modified, conflicted, and untracked counts
  separately.

## Qualification gate

Automated Windows tests, typecheck, build, launcher/runtime provenance, real
local inference, cancellation/orphan checks, benchmarks, and semantic-event
parity are required. Physical Termux tests through the existing secured link
are required for FULLY VERIFIED. Missing physical evidence yields PARTIALLY
VERIFIED, never an inferred pass.

