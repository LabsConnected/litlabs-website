# Brain Bridge ↔ CLI Integration Contract (2026-12-06)

Read-only integration contract between the bridge, the LiTT CLI, Studio and n8n. No CLI,
Agent Core or model-registry source is modified by this branch; the coupling is data plus
tests, so the remediation worktree can land independently.

## 1. Canonical lane registry

`tools/brain-bridge/lanes.json` is the single source of truth.

```json
{
  "version": 1,
  "updated": "YYYY-MM-DD",
  "source_of_truth": "tools/brain-bridge/lanes.json",
  "lanes": {
    "CHAT": {
      "model": "litt-builder:8k",
      "priority": 1,
      "bridge_enabled": true,
      "sync": "packages/litt-cli/src/lib/model-default.ts#BUILT_IN_DEFAULT_MODEL"
    }
  },
  "approvals": {
    "CODE": { "approved_by": "...", "approved_at": "ISO-8601", "reason": "..." }
  }
}
```

Rules:

- `model` is an Ollama tag **without** the `ollama:` prefix. Exactly one model per lane.
- `bridge_enabled` drives the proxy allowlist; the model must also exist locally.
- `priority` orders dispatch (lowest first).
- `approvals` is optional audit metadata written only by `lane-enable.mjs`; loaders ignore it.
- Models are never edited by automation; enabling a lane must not change its model.

Consumers and their pinned forms:

| Consumer | Pinned by | Drift test |
|---|---|---|
| Bridge allowlist | `lib/config.mjs` derives from `bridge_enabled` | `lane-sync.test.mjs` |
| CLI default | `packages/litt-cli/src/lib/model-default.ts#BUILT_IN_DEFAULT_MODEL` | `lane-sync.test.mjs` |
| CLI fast / mission | `local-model-resolution.ts` `FAST_LOCAL_MODEL_PREFERENCE[0]`, `MISSION_DEFAULT_LOCAL_MODEL` | `lane-sync.test.mjs` |
| Studio mirror | `src/lib/litt-intelligence/brain-bridge-lanes.ts` | `lane-sync.test.mjs` |
| n8n dispatch | `n8n/workflows/10-agent-dispatch.json` validate node | `lane-sync.test.mjs` |
| Agent Core | must stay model-agnostic (caller selects) | `lane-sync.test.mjs` |

Any lane change must update every consumer in the same commit; the drift test fails otherwise.

## 2. Health heartbeat (bridge → app)

Written by the proxy to `C:\ProgramData\LiTT\brain-bridge\health.json` every 30 s:

```json
{
  "status": "operational",
  "checked_at": "ISO-8601",
  "pid": 1234,
  "models": ["litt-builder:8k"],
  "max_concurrent_inference": 1,
  "queue_depth": 0,
  "requests": 42,
  "circuit": { "state": "closed" }
}
```

No prompts, bodies, headers or credentials. The app treats a missing file as `unconfigured` and
a heartbeat older than 120 s as `offline`.

## 3. Capability snapshot (app-side, inference only)

`src/lib/litt-intelligence/brain-bridge-capability.ts`:

```ts
type BrainBridgeStatus = "operational" | "degraded" | "offline" | "unconfigured";

interface BrainBridgeSnapshot {
  status: BrainBridgeStatus;
  detail: string;
  host: string;            // brain.litlabs.net
  model: string;           // first healthy model
  lanes: { lane: string; model: string; enabled: boolean }[];
  concurrency: number;     // always 1 today
  checkedAt: string;       // ISO-8601
  source: "health-file" | "none";
}
```

States are derived, never assumed:

- `unconfigured` — no heartbeat file;
- `offline` — unreadable/stale heartbeat or non-operational status;
- `degraded` — circuit open;
- `operational` — fresh heartbeat with `status: "operational"`.

The runtime context line and `brainBridgeDispatchCapability()` use the same snapshot. Bridge
availability never implies execution, deploy or spend authority.

## 4. Change ownership

| Change | Owner surface | Must not touch |
|---|---|---|
| Lane model/enablement | `lanes.json` + consumers + tests | Ollama binding, existing tunnels |
| Bridge protocol/limits | `tools/brain-bridge/**` | CLI defaults, Studio registry |
| App reporting | `brain-bridge-capability.ts`, injector, chat route | CLI source |
| n8n logic | `n8n/workflows/1*.json` (inactive) | Cloudflare state |

## 5. Coordination status (2026-12-06)

- CLI remediation worktree: `C:\LiTT\Worktrees\cli-remediation-20261206`, branch
  `agent/cli-remediation-20261206`, HEAD `99b937768`, clean tree.
- Its diff against `main` does not touch `runtime-context-injector.ts`,
  `src/app/api/agents/chat/route.ts`, `brain-bridge-*`, `model-default.ts` or
  `local-model-resolution.ts`. The pinned constants remain
  `BUILT_IN_DEFAULT_MODEL = "ollama:litt-builder:8k"` and
  `MISSION_DEFAULT_LOCAL_MODEL = "ollama:litt-tools:4k"`.
- This branch modifies only: an optional `brainBridge` field plus one context block in the
  injector, one import/field in the agents chat route, and new bridge-side files.
- The contract is therefore stable across both branches. If the remediation branch later changes
  the pinned CLI constants, re-run `node --test tools/brain-bridge/test/*.test.mjs`; the drift test
  will name the mismatch. Rebase only then.

## 6. Versioning

`version: 1` covers the fields above. Additive fields (like `approvals`) do not bump it. Removing
or renaming `model` / `bridge_enabled` requires a version bump and a coordinated consumer update.
