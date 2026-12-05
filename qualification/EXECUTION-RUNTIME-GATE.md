# Execution reliability release gate

`EXEC-GATE-001` is a required dependency of `RELEASE-001`. The release registry
must not contain a static PASS for either requirement. Inspect the
`executionReliability` profile in `fixtures/acceptance-scenarios.json` for the
existing fixtures, coverage and acceptance criteria. Run in disposable
workspaces using the existing Studio and installed CLI surfaces, not a separate
execution runtime. A read-only deployment health check or green CI is not a
journey result.

## Release-controlled inputs

Keep the freeze and public verification key in the release owner's controlled
workspace, outside the PR/evidence bundle and unavailable to CI as writable
inputs. Preserve the freeze digest and public key fingerprint in the review
record. Never accept a verifier key or freeze supplied by the runtime bundle.
The authorized runtime collector holds the signing key outside the repository.
Reviewers must verify the collector really ran the journeys and captured the
named runtime artifacts; a signature is attribution, not proof of a journey
by itself.

The trusted freeze JSON uses `schemaVersion: 1`, `frozenAt` and `expiresAt` UTC
timestamps, `candidate: { studio, terminal, cli }` containing full SHAs, and
`collectorKeySha256` (SHA-256 of the Ed25519 public key's SPKI DER).
`routesByJourney` maps each of the ten journey IDs to
`surface: [route IDs]` entries covering the enabled route matrix. The verifier
enforces required surfaces: browser desktop and mobile for Studio, installed
Windows and Android for CLI, and staging-only for publish. Add CLI image
understanding where supported. Use named deterministic routes for non-model
steps. The freeze records `stagingTarget` and `stagingPublishApprovalId` only
after exact staging approval; this mechanism grants no deployment authority.

The runtime manifest JSON uses `schemaVersion: 1`, `freezeSha256` (raw freeze
file SHA-256), the matching `candidate`, and `records` containing one row per
required journey/surface/route. Each row includes `journey`, `surface`, `route`,
`source` (`browser-staging`, `installed-cli` or `staging-deployment`),
`evidenceType: "runtime"`, `verdict`, `runId`, `fixtureId`, `observedAt`,
`expected`, `observed`, and at least one redacted `artifacts: [{path, sha256}]`.
The staging row must also match the frozen target and approval ID. The
detached signature is the raw 64-byte Ed25519 signature over the exact manifest
bytes. Keep credentials and customer data out of records and artifacts.

```sh
node qualification/runners/qualification.mjs verify EXEC-GATE-001 \
  /release/freeze.json /release/collector-public.pem \
  /evidence/runtime.json /evidence/runtime.sig /evidence/artifacts
```

Only a zero exit with a trusted exact-freeze PASS answers this gate. A missing
or expired freeze, missing signature/artifact, stale or wrong-candidate row,
CI-only entry, or incomplete matrix blocks. The command is read-only and does
not grant a release, merge or deploy. All other release requirements remain
independently mandatory. The legacy workflow is not used or modified.
