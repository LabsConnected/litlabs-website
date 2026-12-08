# TASK TASK-BRAIN-001

owner:            freebuff
objective:        Make Railway n8n able to reach Larry's local Ollama brain (litt-builder:8k) through one authenticated, inference-only bridge without exposing Ollama, and give the agent team a single dispatch workflow.
dependencies:     none
capabilities:     read-repo, write-branch, run-tests, run-local-bridge, bridge-inference; deploy:NO, spend:NO, cloudflare-write:NO, railway-write:NO
workspace:        agent/brain-bridge-20261206 (worktree: C:\LiTT\Canonical-2026)
acceptance:       node --test tools/brain-bridge/test/*.test.mjs -> 110/110; node tools/brain-bridge/test/live-proof.mjs -> 18/18 real checks; pnpm exec tsc --noEmit -> 0; CI trigger audit + n8n graph validation PASS; then n8n "LiTT Brain — Connection Proof" returns PASS executed from Railway.
status:           blocked
evidence:         .devin/BRAIN-BRIDGE-STATUS-2026-12-06.md — unit 110/110, live 18/18, app 53/53, tsc 0, qualify PASS; read-only CI + trigger audit + n8n validation PASS; scope map pinned to API calls; doctor 8 pass/3 warn/2 fail (owner-gated); Cloudflare dry run blocked on Zone:DNS:Edit; owner batch in tools/brain-bridge/OWNER-SETUP-CHECKLIST-2026-12-06.md; 2026-12-06.
commit:           a5157fe1b (round 1) + round-2 commit
blockers:         Owner-gated Cloudflare: token scopes (Zone:DNS:Edit, Access apps/policies/service tokens), tunnel litt-brain, brain.litlabs.net CNAME, service-auth-only Access app (AUD). Then install the proxy task and run the n8n proof from Railway.
next_action:      Larry adds Zone:DNS:Edit + Access Apps/Policies:Edit + Access Service Tokens:Edit, runs `setup.ps1 -Apply -AcceptFreeTier`, then imports workflow 09 inactive and executes it once from Railway (not `railway run`).
