#!/usr/bin/env bash
# Negative + positive tests for assert-railway-token-identity.sh.
# Covers: valid token, wrong project, wrong environment, account/workspace
# token (projectToken null / GraphQL error), malformed JSON, missing token.
# No network access — fixtures only.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ASSERT="$HERE/assert-railway-token-identity.sh"
PROJ="3d5b8abe-088c-4a6c-9b34-7054829247c9"
ENV="8631ff55-0835-449b-942e-a9c3748dea98"

pass=0; fail=0

check() { # name expected_exit input_json
  local name="$1" want="$2" input="$3"
  out="$(printf '%s' "$input" | bash "$ASSERT" "$PROJ" "$ENV" 2>&1)"
  rc=$?
  if [ "$rc" -eq "$want" ]; then
    pass=$((pass+1)); echo "PASS  $name"
  else
    fail=$((fail+1)); echo "FAIL  $name (rc=$rc want=$want) :: $out"
  fi
}

check_missing_token() { :; }

# 1. Valid project token bound to expected project+env
check "valid project token" 0 \
  '{"data":{"projectToken":{"projectId":"3d5b8abe-088c-4a6c-9b34-7054829247c9","environmentId":"8631ff55-0835-449b-942e-a9c3748dea98"}}}'

# 2. Wrong project (e.g. litlabs-terminal-server token in a staging job)
check "wrong project" 1 \
  '{"data":{"projectToken":{"projectId":"69a241af-cd1b-4cf1-baff-f5a6a5a5d7d5","environmentId":"8631ff55-0835-449b-942e-a9c3748dea98"}}}'

# 3. Wrong environment (production token in a staging job — the incident class)
check "wrong environment (prod token in staging job)" 1 \
  '{"data":{"projectToken":{"projectId":"3d5b8abe-088c-4a6c-9b34-7054829247c9","environmentId":"56de816e-3904-4b35-9dde-031303a6d5cb"}}}'

# 4. Account/workspace token — projectToken null
check "account token (projectToken null)" 1 \
  '{"data":{"projectToken":null}}'

# 5. Account token — GraphQL error response
check "account token (graphql error)" 1 \
  '{"errors":[{"message":"Not Authorized","path":["projectToken"]}],"data":null}'

# 6. Malformed / non-JSON response
check "malformed response" 1 'this is not json'

# 7. Empty response (network failure surfaced as empty body)
check "empty response" 1 ''

# 8. Missing projectToken field entirely
check "missing projectToken field" 1 '{"data":{}}'

# 9. Extra whitespace / pretty-printed JSON still passes
check "pretty-printed valid JSON" 0 \
  '{
  "data": {
    "projectToken": {
      "projectId": "3d5b8abe-088c-4a6c-9b34-7054829247c9",
      "environmentId": "8631ff55-0835-449b-942e-a9c3748dea98"
    }
  }
}'

# 10. Missing RAILWAY_TOKEN is handled by the workflow credential check,
#     but the assert script must also fail closed on empty stdin — covered
#     by case 7.

echo "---"
echo "assert-railway-token-identity: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
