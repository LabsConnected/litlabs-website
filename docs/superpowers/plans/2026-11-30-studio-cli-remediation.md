# Studio and CLI Remediation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the Studio verifier, bounded tool execution, and reasoning isolation defects, then implement the approved CLI welcome/slash-panel UX.

**Architecture:** Make four narrow changes at existing boundaries: settlement evidence, tool handler resolution, Studio output serialization/rendering, and Ink composer presentation. Preserve controller semantics and all locked systems.

**Tech Stack:** TypeScript, Next.js route handlers, React, Ink, Vitest, Testing Library

**Spec:** `docs/superpowers/specs/2026-11-30-studio-cli-remediation-design.md`

## Global Constraints

- No production deploys or merges.
- Do not touch billing S6, Chatterbox, the bridge, capability/approval policy, provider selection, or locked model configs.
- The 16-command CLI change is UX-only; command semantics remain unchanged.
- Runtime tests are required; source inspection alone is not proof.

## Review Focus

- Mixed verified/unverified writes must not receive the ACC-06 override.
- A never-resolving lazy loader must reject with the normal timeout error and not leak a timer.
- A provider reasoning sentinel must be absent from both streamed route output and rendered legacy transcript data.
- Slash filtering must ignore arguments and close after a command-token space.
- Tab/Shift+Tab wrapping and Enter acceptance must not submit or mutate controller semantics.

---

### Task 1: ACC-06 verifier evidence

**Files:** `src/lib/litt-intelligence/agent-loop-v2.ts`, `src/lib/litt-intelligence/agent-loop-v2.build-reliability.test.ts`

- [ ] Add runtime tests for a lone `files.write` with `persisted: true` and clean Git evidence, plus a contradicted write that must still fail.
- [ ] Run the focused test and observe the good-build case fail for the ACC-06 sentence.
- [ ] Implement the minimal explicit-read-back predicate at both settlement sites.
- [ ] Run the focused test green and commit the verifier change.

### Task 2: Bounded lazy tool loading

**Files:** `src/lib/litt-intelligence/tool-registry.ts`, `src/lib/litt-intelligence/tool-registry-execute.test.ts`

- [ ] Add a runtime test whose zero-argument lazy loader never resolves.
- [ ] Run it and observe that the execution outlives the declared deadline.
- [ ] Resolve lazy handlers through the existing deadline helper.
- [ ] Run the focused tests green and commit the termination fix.

### Task 3: Studio reasoning isolation

**Files:** `src/app/api/studio/conversations/[conversationId]/messages/route.ts`, `src/app/(app)/studio/components/StudioTranscript.tsx`, and their focused tests.

- [ ] Add a route test that injects a unique provider-reasoning sentinel and asserts it is absent from all response bytes and the done message.
- [ ] Add a transcript test that supplies legacy reasoning and asserts the sentinel is not rendered.
- [ ] Run both tests and observe the leaks.
- [ ] Remove reasoning forwarding/persistence and transcript rendering while preserving safe activity/status output.
- [ ] Run both suites green and commit the guard.

### Task 4: CLI welcome and 16-command panel

**Files:** create `packages/litt-cli/src/ink/shell/slash-command-panel.tsx`; modify composer, welcome, header, and focused CLI tests.

- [ ] Replace obsolete slash expectations with tests for the exact 16 rows, filtering, close-on-space, Tab/Shift+Tab navigation, and Enter acceptance without submission.
- [ ] Add rendered welcome/header tests for black framing, five menu words, and `Litt Builder:8k`.
- [ ] Run the focused CLI tests and observe the missing UI behavior.
- [ ] Implement the catalog/panel and composer state, then update welcome/header presentation without controller changes.
- [ ] Run focused CLI tests green and commit the UX change.

### Task 5: Branch verification and evidence

- [ ] Run all targeted Studio and CLI regression suites.
- [ ] Run root and CLI TypeScript checks.
- [ ] Run root and CLI builds.
- [ ] Run the full relevant Vitest suites and report any pre-existing failures by name.
- [ ] Inspect `git diff`, protected paths, and commit SHAs; confirm no deploy, merge, or protected-system edit occurred.
