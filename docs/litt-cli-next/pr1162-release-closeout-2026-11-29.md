# PR #1162 release closeout — 2026-11-29

This record freezes the Codex implementation handoff for PR #1162. It does
not authorize a merge, canonical rebuild, global relink, runtime promotion,
reboot, or production deployment.

## Candidate and ownership

- Branch: `fix/cli-unification-20261129`
- Claude checkpoint: `ed346899770dd3047b3c0da6fd4be99bbc339799`
- Codex repair commit: `ffeb7b884e20a9ab8b76327972c65287eb043006`
- Final candidate: the commit containing this document (record its exact SHA
  in the PR and Devin handoff after push).
- Implementation owner: Codex. Physical Windows and Termux acceptance owner:
  Devin.

Claude's two recorded Pushary sessions were finished/offline and the branch
still matched `ed3468997` before Codex changed it. All work occurred in the
registered feature worktree; canonical `main`, the global CLI link, all other
worktrees, untracked files, and rollback runtimes were left untouched.

## Independent review of Claude's final four commits

| Commit | Result |
|---|---|
| `fd99b1321` | Correct platform-aware launcher path handling and Linux coverage. |
| `ba026ce34` | Correct shared effective-provider reporting and LiTT identity instruction. |
| `54fccdead` | Correct intent, but its recognition source was the older private CLI catalog and rejected valid canonical IDs. |
| `ed3468997` | Improved warning wording, but still allowed a stale stored Gemini preference to resolve silently to `litt-fast:2k`. |

The last defect is fixed in `ffeb7b884`. Model recognition now uses the
canonical `@litt/models` catalog. A stored/account preference that is invalid
or incompatible with the active LOCAL target blocks before inference, prints
a model-resolution warning, opens the model picker in interactive mode, and
states that no model was substituted. An explicit environment override is
still passed to the strict router, where an invalid override fails rather than
being silently replaced.

## Release invariants

- Builder 8K remains the built-in default: `ollama:litt-builder:8k`.
- Ollama remains first for the LOCAL target.
- No stored preference can silently select another local model.
- Cloud routing requires the existing explicit REMOTE transition/approval;
  there is no silent cloud fallback.
- The system identity remains LiTT across supported lanes; provider names are
  reported as providers, not as the assistant identity.
- The combined Pocket candidate retains five pins: chat/build Builder 8K,
  quick Hermes Fast 4K, code Coder 16K, and agent Hermes 16K.
- The combined candidate retains `OLLAMA_KEEP_ALIVE=30m` and its global
  phone-side `flock` serialization for the single loaded-model GPU policy.

## Targeted repairs completed

`ffeb7b884` contains only the remaining release repairs:

1. canonical catalog recognition and blocking model-resolution behavior;
2. a regression proving a stale Gemini preference cannot infer with an
   installed `litt-fast:2k` substitute;
3. filesystem-based change receipts in non-Git directories;
4. terminal handling of an exact approval denial after one tool attempt, with
   no model retry loop; and
5. aligned `ask`, interactive controller, and `doctor` reporting.

No execution-target architecture, provider selection architecture, auth,
capability rules, destructive-command protections, or Railway transport was
redesigned.

## Verification evidence

- CLI focused catalog/model/receipt tests: 24/24 passed.
- CLI routing/model-switching tests: 75/75 passed.
- CLI TypeScript check: passed.
- Agent-core TypeScript check: passed.
- Agent-core full suite: 1,083/1,083 passed.
- CLI full suite under simultaneous agent-core load: 3,382 passed, 6 failed,
  6 skipped. The six failures were 5-second timing/Windows file-lock failures
  in `acceptance-suite` and `repair-hardening`; both files then passed alone,
  70/70, in 5.55 seconds. No assertion defect remained.
- Builds passed for `litt-models`, `litt-agent-core`, and `litt-cli`.
- Hosted CI must be rerun at the final pushed SHA and is the final arbiter for
  the resource-contended local timeout observation.

No canonical or global rebuild was performed.

## PR #1161 integration ancestry

PR #1161 head `e8d87cd1929db8410ecc544bb2eeb4d68e4fdcd0` is not an ancestor of
PR #1162 itself; that is intentional because they remain separate PRs. Both
heads are ancestors of `origin/test/unified-acceptance-20261129` at
`ed11d4a9`, whose first-parent history integrates #1161 before #1162. That
combined branch is the evidence tree for the Pocket five-lane, retention,
concurrency, cancellation, and recovery checks. Final physical acceptance
must use a combined candidate containing the final PR #1162 SHA, not the old
`ed3468997` merge.

## Security and Supabase reconciliation

- The outgoing PR history and tracked tree were scanned clean and hosted
  secret scanning passed at the Claude checkpoint.
- An expired Clerk JWT finding exists only in a preserved canonical untracked
  file. It is not part of this branch or PR and was not deleted or altered.
- Earlier broad security notes include Studio/terminal-server items outside
  this CLI-only repair. They are not silently reclassified as fixed and remain
  production-promotion gates for their respective owners.
- The PR owner/website-agent record reports the Supabase transfer and backup
  closeout complete. The connected Supabase account exposed no projects to
  this session, so the earlier credentialed schema-column/migration checks
  could not be independently rerun. PR #1162 adds no Supabase migration.
  Detailed production schema verification therefore remains a promotion gate,
  not a PR #1162 source-code defect.

## Devin final delta acceptance

Devin completed Windows items 1–4 at `ed3468997`; evidence is recorded in
`.devin/windows-delta-acceptance-20261129.md`. Those results remain baseline
evidence for unchanged behavior. The catalog warning/refusal surfaces changed
after that run, so the following delta must be run at the exact final SHA:

1. With a stored Gemini preference and `litt-fast:2k` installed, run `ask` and
   confirm zero inference requests, a clear resolution warning/prompt, and no
   substitution.
2. Confirm a fresh profile resolves to Builder 8K and reports LiTT identity.
3. Deny a guarded tool action and confirm one denial receipt with no retry.
4. Run an `ask` that changes a file in a temporary non-Git directory and
   confirm the human and JSON receipts name the changed path.
5. Repeat the relevant Windows parity checks and the physical Termux sections
   in `termux-acceptance-instructions-2026-11-29.md` against a combined tree
   containing the exact final PR #1162 SHA.

The native Termux operator handoff at
`.devin/termux-acceptance-handoff-20261129.md` and the tracked Termux
instructions above are aligned on runtime location, constraints, and the
Codex delta. The `.devin` handoff's `ed3468997` candidate label is provisional;
the PR thread/this release record supplies the final SHA.

Do not relink the global CLI or change the active Pocket runtime pointer during
acceptance.

## Exact approved-future procedures

### Merge

Only after final CI, Devin acceptance, and explicit owner approval:

1. Record the accepted combined tree SHA and both exact PR head SHAs.
2. Merge PR #1161 first with head-match protection.
3. Integrate the resulting `origin/main` into PR #1162 and verify that its
   resulting tree matches the accepted combined tree (apart from merge-parent
   metadata). Rerun required checks if the PR head changes.
4. Merge PR #1162 with head-match protection.

Example head-protected commands (replace the second SHA after the approved
main integration):

```powershell
gh pr merge 1161 --merge --match-head-commit e8d87cd1929db8410ecc544bb2eeb4d68e4fdcd0
gh pr merge 1162 --merge --match-head-commit <accepted-pr1162-head>
```

### Canonical rebuild and relink

Only after merge and separate owner approval:

```powershell
Set-Location C:\LiTT\Canonical-2026
git fetch origin
git merge --ff-only origin/main
Set-Location packages\litt-models
pnpm build
Set-Location ..\litt-agent-core
pnpm build
Set-Location ..\litt-cli
pnpm build
pnpm link --global
where.exe litt
node dist\index.js --version
Get-Content dist\.build-meta.json
```

The link target and build metadata must resolve to the approved canonical
commit before any promotion.

### Pocket runtime promotion

Only after physical acceptance and separate owner approval:

1. Build a new immutable runtime directory; never overwrite the currently
   active runtime or a rollback runtime.
2. Verify its CLI by absolute path and record the old value of
   `~/.config/pocket/runtime-root` on the phone.
3. Atomically replace only that pointer file with the new Windows runtime
   path, then run `litt-pc-doctor`, one Builder 8K ask, every lane, cancellation,
   and recovery checks.
4. Keep the old runtime directory and pointer value until the acceptance
   window closes.

The runtime resolver order is `POCKET_ROOT`, then the pointer file, then the
stable `C:\LiTT\pocket-rc` default. Promotion must not set a persistent
`POCKET_ROOT` override.

### Rollback

If validation fails before merge, leave this isolated branch unused. If the
global CLI was relinked but runtime promotion did not occur, reset the
canonical checkout only through an approved Git revert/rollback commit, rebuild
the prior approved commit, and relink it. Do not hard-reset the repository.

If Pocket promotion occurred, atomically restore the saved old
`~/.config/pocket/runtime-root` value first; verify the old absolute CLI path,
doctor, and Builder ask. Preserve the rejected runtime for evidence. If the PR
must be undone on `main`, create and review a single revert of its merge commit
(`git revert -m 1 <pr1162-merge-commit>`), run the full checks, merge that
revert through normal review, then rebuild/relink only with separate approval.
No database rollback applies to this PR.

## Freeze verdict

- Source implementation candidate: **GO pending fresh hosted CI**.
- Merge: **NO-GO/HOLD** pending exact-SHA Devin Windows and Termux acceptance
  plus explicit owner approval.
- Canonical rebuild, relink, runtime promotion, reboot, and production deploy:
  **NO-GO/HOLD** pending separate owner approval.

