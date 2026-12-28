# Shared Brain Integration Handoff — Freebuff Master (2026-12-28)

Status: **blocked on `LITT_BRAIN_KEY` in staging.** No secret value is in this repository or this note.

Exact Windows path: `C:\LiTT\Worktrees\studio-port-shell-20261227\docs\qa\freebuff-master-brain-handoff-20261228.md`

## Current staging behavior

- `src/lib/brain-context.ts` calls `https://n8n-production-313dbc71.up.railway.app/webhook/litt-brain-reader`.
- The request sends header `X-LiTT-Brain-Key`.
- Staging web env has no `LITT_BRAIN_KEY`. The call fails safe to no Shared Brain context and logs `brain_context_unavailable reason="key_unset"`. Live chat logs on staging build `fa6a55457` still show `reason="key_unset"`.
- `GET /api/brain/context` still returns `200` with local project Brain data; it is not the n8n Shared Brain injection path.
- `LITT_BRAIN_V1_STUDIO_BLOCK` is also absent in staging.

## Coordination request for Freebuff Master

Please confirm or provide:

1. The staging-only `LITT_BRAIN_KEY` value for the n8n reader webhook (send through the secure secret channel, not in chat or a commit).
2. That the n8n workflow serving `/webhook/litt-brain-reader` is active and expects the same header name.
3. Whether staging should enable `LITT_BRAIN_V1_STUDIO_BLOCK` now, or keep it off until the Brain migrations are approved.

## Verification after the key is set in staging

1. Confirm `/api/health` is `ok` on the intended staging build.
2. Send an authenticated Studio chat turn for a test project.
3. Confirm staging logs no longer contain `brain_context_unavailable reason="key_unset"` and do show a successful brain context read.
4. Clean up the staging test project.
5. Do not put the key value in source, logs, or reports.
