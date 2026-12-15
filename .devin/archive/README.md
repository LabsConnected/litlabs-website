# Archived acceptance evidence — invalid, kept for audit only

These files were removed from release evidence on 2026-12-05. They are kept
on disk here so the record of what was previously claimed — and why it did
not count — is not lost.

## `FA-PHASE6-ACCEPTANCE-REPORT.invalid.json` + `litt-phase6-acceptance.invalid.mjs`

The report claims `10/10 PASS`, including "execution output verified",
"Android-to-PC inference & Tailscale route", and "Fresh Windows and Android
session setup". The script that produced it never invoked the CLI or a model:

- Test 8 ("Cancellation and timeout recovery") races a 50 ms `setTimeout`
  against a 500 ms timer. No process is started or cancelled.
- Test 9 ("Android-to-PC inference & Tailscale route") inspects
  `os.networkInterfaces()` names and passes unconditionally — it would pass
  with Ollama stopped and the PC powered off.
- Test 10 ("Fresh Windows and Android session setup") returns a hardcoded
  object literal `{ windowsSession: {...status:"active"}, androidTermux:
  {...status:"ready"} }` and asserts its own literal. Nothing is contacted.
- Tests 1–7 operate on the local filesystem and a temp directory. They do
  exercise `node`, but they never touch LiTT, so they say nothing about
  agent execution.

Conclusion: the 10/10 result is a self-report, not evidence. It was replaced
by live runs recorded in `.devin/LITT-CLI-REMEDIATION-CHECKPOINT-2026-12-05.md`.

## `tui-acceptance-evidence-stale-20261204.txt`

A raw PTY transcript from 2026-12-04 12:51 — five hours before the remediation
build. Its boot screen shows the pre-fix binary (`Litt Builder:8k`), so it
cannot be cited for the shipped build. It also contains unrendered ANSI
sequences that make parts of it unreadable. Retained as a historical artifact
only.

## Not archived, not trusted

No other acceptance artifact from the earlier session was treated as evidence.
Every PASS in the checkpoint comes from a command whose exit code, wall time,
and output are recorded there.
