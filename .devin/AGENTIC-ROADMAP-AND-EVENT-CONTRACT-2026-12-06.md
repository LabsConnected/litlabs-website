# LiTT Agentic Roadmap + Structured Activity-Event Contract (2026-12-06)

**Ordered by Larry, 2026-12-06 ~21:57 ET.** This document is the implementation roadmap and event-contract specification for turning LiTT into a genuine agentic development operating system. It implements THROUGH the consolidated CLI finishing register (`CLI-FINISHING-REGISTER-2026-12-06.md`, same folder) — it creates no competing plan, no competing branch, and no duplicate implementation. Register items are cited as R#; runtime tests as T#.

**Sequencing gate (Larry's rule): finish the current Android qualification first (T1–T6). Preserve the qualified runtime. Implementation begins only once that gate is satisfied.** The audit input is the EXISTING architecture audit and the Freebuff completion register — no repeat architectural audits.

---

## 1. Mandatory execution architecture

Every task runs this loop, autonomously within authorized boundaries, until it is **completed, blocked, cancelled, or requires approval**:

```
USER REQUEST
→ Intent classification        (R3 — one authoritative router)
→ Context discovery            (R4 pipeline; batched reads)
→ Task planning when necessary (plan events below)
→ Search and investigation
→ Tool execution               (R4 — one canonical tool-call representation)
→ Result evaluation
→ Adaptive next action         (R9 — failure evaluation + recovery)
→ Verification                 (R8 — evidence-backed completion)
→ Completion                   (only with verification evidence)
```

Simple requests bypass planning and answer directly — the loop never adds ceremony to a simple ask.

## 2. Structured activity-event contract

### 2.1 Event types (complete set)

`task.started`, `intent.classified`, `context.discovered`, `plan.created`, `plan.updated`, `search.started`, `search.completed`, `read.started`, `read.completed`, `analysis.summary`, `edit.started`, `edit.completed`, `command.started`, `command.output`, `command.completed`, `test.started`, `test.completed`, `verification.completed`, `recovery.started`, `recovery.completed`, `approval.required`, `task.blocked`, `task.cancelled`, `task.completed`.

### 2.2 Required fields on every applicable event

| Field | Rule |
|---|---|
| `timestamp` | Runtime clock at emission, ISO 8601 |
| `taskId` | The task this event belongs to |
| `operationId` | Unique per operation; pairs started/completed events |
| `status` | `started` / `completed` / `failed` / `blocked` / `cancelled` as applicable |
| `durationMs` | On completion events: measured runtime duration |
| `evidence` | Actual runtime evidence — file paths read, match counts, diff statistics, command exit codes, test counts. Never a model-written claim. |

### 2.3 Origin rule (non-negotiable)

**Events originate from real runtime operations, not model-generated claims.** The runtime emits events when operations actually execute. The model may summarize (`analysis.summary` carries the model's synthesis, labeled as such), but it may never emit a progress, completion, or verification event for work the runtime did not perform. No fabricated thinking, no fake progress, no simulated execution — in the terminal, in the event stream, or anywhere else. This is R8 applied to the event layer.

### 2.4 Pairing and integrity rules

- Every `*.started` event has exactly one terminal counterpart (`*.completed`, or the task-level `task.blocked` / `task.cancelled` / `recovery.started`) with the same `operationId`.
- `command.output` events carry real captured output (bounded, with truncation marked).
- `edit.completed` evidence includes per-file statistics (lines added/removed or equivalent).
- `verification.completed` evidence names what was run (tests, diagnostics) and its measured result. A failed verification emits `status: failed` and the task cannot emit `task.completed` on that basis.
- `approval.required` halts the loop at that operation until the user decides; the halt and the decision are both events.

## 3. Intelligence requirements → register mapping

| Requirement | Register |
|---|---|
| Maintain awareness of the original objective across the whole task | R3/R11 |
| Understand relationships between files | R4 (context discovery) |
| Remember previous tool results within the task | R11 |
| Avoid rereading unchanged files unnecessarily | R12 (change detection in context discovery) |
| Batch independent reads within the current investigation step | R4 |
| Manage context limits intelligently; preserve important findings during compaction | R11 |
| Detect repeated actions and stalled execution | R9 (loop guard in result evaluation) |
| Recover from invalid tool calls | R9 |
| Evaluate failures and adapt | R9 |
| Support user instructions during active execution | R3 (mid-task instruction channel) |
| Verify all completion claims | R8 |
| Answer simple requests directly | R3 |

## 4. Verification contract

- **Code changes** require appropriate tests and diagnostics, run and evidenced.
- **Refactoring** requires behavior-parity evidence (same tests/behavior before and after).
- **Configuration changes** require targeted validation of the changed surface.
- **File-reading tasks** require actual file evidence (paths + content-derived findings).
- **Failed verification remains visible as incomplete or failed** — never rounded up to done.

## 5. Terminal experience

- Freebuff is a **behavioral reference only** — compact chronological activity, meaningful summaries, file names, search results, edit statistics, command execution, verification. No proprietary implementation copied.
- Default view stays clean; tool details expand on demand.
- Preserve: Android keyboard handling, native scrolling, cancellation, responsive resizing, the existing LiTT identity.

## 6. Model constraints

- Existing Ollama models only, deterministic routing, compact tool schemas, context budgeting, validated execution.
- Locked config stands: `litt-builder:8k` default; model switching stays ask-first (R10).
- **No model downloads. No silent paid providers. No paid inference.**

## 7. Acceptance milestones (in order)

1. **Gate: Android qualification T1–T6 passes** (repo inspection; scratch create/read/edit; script execution + verification; conversation follow-ups; cancellation + recovery; mission PLAN/PROGRESS rendering). The qualified runtime is preserved from this point.
2. **Broken-calculator milestone:** one instruction to LiTT — investigate and fix a deliberately broken calculator in an isolated test repository — requiring genuine search, read, diagnosis, edit, execution, and verification with no repeated user prompting. Every stage evidenced by §2 events.
3. **Variants:** multi-file bugs, broken imports, configuration errors, interrupted tasks (cancel mid-run; recovery must be evidenced).
4. **Comparison:** against Freebuff, OpenCode, Hermes, and Oh My Pi **only where existing authorized access permits** — no new accounts, no purchases.

## 8. Execution rules

- Isolated worktrees; existing architecture; prevent duplicate implementations.
- Incremental implementation, each verified repair committed individually, with regression tests and rollback verification.
- No production deployments. No production migrations. No fabricated evidence. Budget: $0 additional spending.
- Owner lane: Devin (CLI/infrastructure), coordinated through the register. Status reporting follows the register's states — pending / implementing / tested / accepted — and "accepted" requires live runtime evidence per §4.
