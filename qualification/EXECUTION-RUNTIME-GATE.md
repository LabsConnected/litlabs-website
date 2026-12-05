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
`collectorKeySha256` (SHA-256 of the Ed25519 public key's SPKI DER), and
`profileSha256` (SHA-256 of the reviewed acceptance fixture bytes).
`routesByJourney` maps each of the ten journey IDs to
`surface: [route IDs]` entries covering the enabled route matrix. The verifier
enforces required surfaces: browser desktop and mobile for Studio, installed
Windows and Android for CLI, a separate isolated Docker execution lane, and staging-only for publish. Add CLI image
understanding where supported. Use named deterministic routes for non-model
steps. The freeze records `stagingTarget` and `stagingPublishApprovalId` only
after exact staging approval; this mechanism grants no deployment authority.

The runtime manifest JSON uses `schemaVersion: 1`, `freezeSha256` (raw freeze
file SHA-256), the matching `candidate`, and `records` containing one row per
required journey/surface/route. Each row includes `journey`, `surface`, `route`,
`source` (`browser-staging`, `installed-cli`, `docker-runtime` or `staging-deployment`),
`evidenceType: "runtime"`, `verdict`, `runId`, `fixtureId`, `observedAt`,
`expected`, `observed`, and at least one redacted `artifacts: [{path, sha256}]`.
Rows additionally include `observedBuilds` for the surface and
`assertions` recording every required observation named by the reviewed profile.
Run identifiers and tracked artifacts must be unique to each record. Keep
artifacts immutable while verifying; review the collector and evidence before
accepting results. The staging row must also match the frozen target and approval ID. The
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

For the overall release decision, use the same command with `RELEASE-001`
in place of `EXEC-GATE-001`. It runs the runtime verifier in the same
invocation and separately checks the canonical ledger’s other P0/P1
requirements. The protected freeze can map each ledger requirement to its
applicable frozen component in `releaseRequirementBuilds`; absent mapping,
missing or stale PASS, or wrong SHA is a blocker. Treat this output as a
qualification result, never as authorization to merge or deploy. Production’s
existing monitoring workflow intentionally remains unchanged.

## Website quality, within the same ten journeys

Use Grand Haven Roofing and Sterling as reference points for finish and
usability, not as templates or sources of reusable assets. Do not mutate them.
Judge the generated output against the requested project type. For the
representative website, request licensed, relevant images, meaningful links,
a form, and responsive layouts. Retain redacted license/provenance,
network/render proof that images loaded, form response and local/staging
sink proof (no outbound messages), mobile and desktop viewport evidence,
and file readback after reopening. Non-site journeys do not inherit website
requirements. Run the ordinary static build, edit, preview and approved
staging publish with E2B disabled. Separately verify unrelated Studio paths
under a terminal transport outage. Interactive shell availability is its own
capability and must not induce host access or an E2B purchase.

For #1226, rerun the delayed project-switch cases in the existing Studio
preview and conversation suites as a regression preflight. Then collect
runtime evidence for late preview status/Stop, interrupted-run settlement
and the separate signed-in foreign account. Unit and component test logs
cannot replace this run. Qualify Docker only in an isolated runtime lane
with execution gates intact; no host or E2B fallback is allowed.
