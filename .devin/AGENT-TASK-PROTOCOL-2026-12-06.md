# Shared Agent Task Protocol (2026-12-06)

One protocol for Freebuff, Devin, Codex, Claude, Toad, LiTT CLI and n8n. It extends the
existing `.devin` desk; it does not replace any register (`CLI-FINISHING-REGISTER`, the
qualification checklist) or the workspace registry.

## Where tasks live

- Task records: `.devin/tasks/<TASK-ID>.md` (one file per task, append-only evidence).
- Claim/lease: the first line of a task record is `owner:`; a record may be edited only
  by its owner. Any agent that finds an unclaimed task claims it by writing its own
  `owner:` before doing work.
- No second board, no second status file, no per-agent copies.

## Required task record

```
# TASK <ID>
owner:            <freebuff | devin | codex | claude | toad | litt-cli | n8n | larry>
objective:        <one outcome, verifiable>
dependencies:     <task IDs or "none">
capabilities:     <read-repo, write-branch, run-tests, bridge-inference, deploy:NO ...>
workspace:        <branch or worktree path>
acceptance:       <the check that proves it, with the command where possible>
status:           <proposed | claimed | in-progress | blocked | verified | accepted>
evidence:         <commit SHA, command output path, runtime timestamps>
commit:           <SHA or "none">
blockers:         <what is actually stopping it>
next_action:      <the single next step>
```

Every field is mandatory. "verified" requires runtime evidence; a passing unit test alone
never marks a task accepted. "accepted" is Larry's word only.

## Coordination rules

- **No duplicate assignment.** Before creating a task, grep `.devin/tasks/` for the
  objective. Two agents may not own the same file in the same workspace.
- **No conflicting writes.** Work on the branch named in `workspace:`. Never edit another
  agent's uncommitted worktree (see `.devin/workspace-registry.md`).
- **Inference ≠ execution.** Granting a model access (e.g. the bridge's
  `litt-builder:8k`) never grants execution, deploy or spend authority. `capabilities:`
  lists them separately and defaults to the minimum.
- **Agents do not share memory.** They share this repository, the task records and (once
  proven) the same inference endpoint. Nothing is assumed to be in another agent's
  context.
- **No agent-to-agent loops.** Any automated chain has a maximum step count, a retry
  limit and an idempotency key; n8n workflows are inactive until proven.
- **Deterministic first.** Task routing, status checks, arithmetic and duplicate
  detection are code, not model calls.
- **Zero-cost boundary.** No paid inference, no new paid service, no production deploy or
  migration without explicit owner authorization recorded in the task.

## Brain Bridge task

`TASK-BRAIN-001` — record: `.devin/tasks/TASK-BRAIN-001.md`. Inference capability only;
no execution authority. The n8n proof workflow stays inactive until it returns PASS from
Railway.
