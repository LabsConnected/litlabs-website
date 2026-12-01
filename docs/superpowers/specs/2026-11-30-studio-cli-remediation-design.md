# Studio and CLI Remediation Design

## Intent

Repair three Studio integrity defects and bring the CLI welcome surface into the approved 2026-11-29 visual/interaction shape. The outcome must be proven by executable tests, remain isolated on `fix/studio-cli-remediation-20261130`, and avoid production deploys, merges, billing S6, Chatterbox, the bridge, capability/approval policy, and locked model configuration.

## Goals

- A successful, read-back-verified Studio file write must not be failed solely because Git change evidence is unavailable or clean.
- A Studio tool whose lazy loader never resolves must terminate on the declared execution deadline.
- Provider/internal reasoning must never appear in Studio conversation SSE payloads or transcript UI.
- The CLI welcome surface must use the black standard, show `Litt Builder:8k` in the header, display the five-word menu, and expose the exact 16-command inline slash panel with filtering and keyboard selection.

## Non-goals and anti-goals

- No production deploy, merge, billing S6, Chatterbox, bridge, provider selection, locked model config, approval policy, or capability-gate changes.
- The 16-command work is UX-only. It does not add or alter command semantics; selecting a row only places that command in the existing composer path.
- No source-inspection-only proof. Each behavior needs an executable regression test that fails before its production change.

## Approaches

1. **Chosen: narrow boundary fixes.** Correct each defect at its evidence/output boundary and add focused runtime tests. This is the smallest change and preserves protected systems.
2. **Rejected: broad Studio loop refactor.** A unified execution/verifier redesign could remove duplicated logic but would enlarge risk in the large loop and cross the assignment boundary.
3. **Rejected: full 16-command implementation.** Implementing all command semantics would change protected approval, model, and billing behavior. The approved scope is discoverability and keyboard UX only.

## Design

### ACC-06 verifier

Add a helper that recognizes only successful file-writing calls whose read-back evidence is explicitly `persisted: true`, and refuses the override if any successful write is contradicted or unverified. Use it at both initial and resumed settlement sites to suppress only the Git-diff false negative. Existing no-write and contradicted-write failures remain intact.

### Run termination

Apply the existing execution deadline to lazy handler resolution. A loader that never settles must reject with `ToolExecutionTimeoutError`; handler execution retains its current deadline and cancellation behavior.

### Reasoning isolation

Stop the Studio messages route from forwarding provider reasoning or persisting it on assistant messages. Remove transcript rendering of any legacy `message.reasoning` value as a defense-in-depth boundary. Safe status/tool activity remains available; raw model thought text does not.

### CLI welcome and slash panel

Keep the current Ink shell/controller architecture. Render a black framed welcome panel with the five-word menu (`status`, `sync`, `services`, `help`, `menu`) and make the header show the truthfully resolved local model as `Litt Builder:8k`. Add a focused slash-command catalog/panel to the composer: `/` opens all 16 rows, command-token text filters them, Tab/Shift+Tab moves the highlight, Enter accepts the highlighted command into the draft, and a space after a command closes the panel. No command handler or protected semantic changes are included.

## Verification

Each track follows red-green TDD, then targeted suites, TypeScript checks, package builds, and the repository-level test suite. Commits are created on the feature branch only; no push, PR merge, or deploy is performed.
