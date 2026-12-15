# Credential Verification Safety (P0 incident rules — 2026-12-02)

These rules are in force for ALL agents verifying Railway/service
configuration during the security recovery. Violations have already
caused four transcript exposure events.

## Prohibited

- `railway variables`, `railway variable list` (table, `--json`, `--kv`)
  output containing values — the CLI prints RAW secret values and its
  JSON/KV output is corrupted by an unescaped-value artifact (numeric
  props/lines). Names may be extracted only via in-memory filtering;
  never let the raw stream reach a file, log, or transcript.
- GraphQL queries that return variable values unfiltered
  (`variables`, `variablesForServiceDeployment`, `environment.config`
  is names-only and safe). Capture to a variable, extract only the
  needed classification (prefix class, length, SHA-256), print
  nothing else.
- PowerShell function/scriptblock names that collide with aliases —
  specifically `h`/`H` (Get-History), `g`/`G` variants, `r`/`R`,
  `cat`, etc. Use distinctive names (`Get-VarSha256`, `ConvertTo-Sha`).
  The `H`-alias collision has now echoed ~110 secret values across two
  incidents.
- Shell history (`Get-History`, `history`) during verification — it
  replays command arguments including secrets.
- Writing variable values to any file except the authorized DPAPI
  clixml backup. Temp credential files must be secure-deleted
  immediately after use.

## Required pattern

1. Names-only inventories: parse output in-memory, emit name lists.
2. Value checks: SHA-256 or prefix-class/length comparisons only.
3. Reference checks: verify `${{shared.*}}` semantics via write-path
  attestation or post-deploy snapshot — all read APIs resolve
  references and cannot show stored form.
4. Any accidental exposure: secure-delete the overflow/temp file
  immediately, then record the event (file path + count, never the
  values) in the security ledger.
