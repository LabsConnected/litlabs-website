#!/usr/bin/env bash
# Assert that a Railway project token is bound to the expected
# project + environment. Reads the GraphQL response JSON on stdin
# (the `projectToken { projectId environmentId }` query result).
#
# Usage: assert-railway-token-identity.sh <expected-project-id> <expected-env-id>
#
# Exit 0  — token is a project token bound to exactly the expected pair.
# Exit 1  — anything else: account/workspace token (projectToken null),
#           wrong project, wrong environment, malformed response.
#           Fails closed in all cases.
#
# This is the single implementation used by the deploy workflows and
# exercised by test-assert-railway-token-identity.sh — do not inline
# copies of this check into workflows.
set -euo pipefail

EXPECTED_PROJECT="${1:?usage: assert-railway-token-identity.sh <project-id> <env-id>}"
EXPECTED_ENV="${2:?usage: assert-railway-token-identity.sh <project-id> <env-id>}"

body="$(cat)"

if ! printf '%s' "$body" | jq -e . >/dev/null 2>&1; then
  echo "::error::Railway identity probe returned non-JSON response."
  exit 1
fi

if printf '%s' "$body" | jq -e '.errors and (.errors | length > 0)' >/dev/null 2>&1; then
  echo "::error::Railway identity probe was rejected (account/workspace tokens cannot answer projectToken). Response: $body"
  exit 1
fi

if ! printf '%s' "$body" | jq -e \
  --arg p "$EXPECTED_PROJECT" \
  --arg e "$EXPECTED_ENV" \
  '.data.projectToken.projectId == $p and .data.projectToken.environmentId == $e' >/dev/null; then
  actual_p="$(printf '%s' "$body" | jq -r '.data.projectToken.projectId // "null"' 2>/dev/null || echo 'unparseable')"
  actual_e="$(printf '%s' "$body" | jq -r '.data.projectToken.environmentId // "null"' 2>/dev/null || echo 'unparseable')"
  echo "::error::RAILWAY_TOKEN is not a project token bound to the expected project/environment."
  echo "::error::  expected project=$EXPECTED_PROJECT env=$EXPECTED_ENV"
  echo "::error::  actual   project=$actual_p env=$actual_e"
  exit 1
fi

echo "Railway token identity verified: project=$EXPECTED_PROJECT env=$EXPECTED_ENV."
