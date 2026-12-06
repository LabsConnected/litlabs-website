# TASK TASK-BRAIN-001

owner:            freebuff
objective:        Make Railway n8n able to reach Larry's local Ollama brain (litt-builder:8k) through one authenticated, inference-only bridge without exposing Ollama.
dependencies:     none
capabilities:     read-repo, write-branch, run-tests, run-local-bridge, bridge-inference; deploy:NO, spend:NO, cloudflare-write:NO, railway-write:NO
workspace:        agent/brain-bridge-20261206 (worktree: C:\LiTT\Canonical-2026)
acceptance:       node --test tools/brain-bridge/test/*.test.mjs -> 54/54; node tools/brain-bridge/test/live-proof.mjs -> 15/15 real checks; then n8n "LiTT Brain — Connection Proof" returns PASS executed from Railway.
status:           blocked
evidence:         .devin/BRAIN-BRIDGE-STATUS-2026-12-06.md (unit 54/54, live 15/15, real litt-builder:8k pong, 2026-12-06T23:38Z)
commit:           see status report
blockers:         Owner-gated Cloudflare actions: create litt-brain tunnel + brain.litlabs.net DNS + service-token-only Access app (AUD). Then install the proxy task and run the n8n proof from Railway.
next_action:      Larry approves the batched Cloudflare actions; then run install-brain-bridge.ps1 and import n8n workflow 09.
