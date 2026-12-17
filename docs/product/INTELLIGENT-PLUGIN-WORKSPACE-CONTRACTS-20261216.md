# LiTT Studio: Intelligent Plugin Workspace — Contracts & Design

**Status:** DRAFT — design/contracts only, awaiting Larry's approval.
**Implementation:** NOT STARTED. Nothing in this document is wired, built,
or merged. Stop at the design approval gate; do not begin Phase A–G code
from this doc without an explicit go-ahead.

**Naming note:** "Intelligent Plugin Workspace" (IPW) has no prior
definition anywhere in this repo or in session memory as of 2026-12-16.
This document is my best-grounded interpretation — it treats IPW as the
plugin-shaped formalization of the already-approved
`STUDIO-WORKSPACE-ACTION-LAYER-AND-BOARD-20261216.md` (Phases A–G), not a
separate initiative. If Larry meant something else by that name, say so at
the approval gate and this draft gets replaced, not patched.

**Repo:** isolated worktree `C:\LiTT\Worktrees\studio-truth-lane-20261216`
(branch `fix/studio-truth-lane-20261216`). No canonical changes. No merge.
No deploy.

## Why "plugin"

The approved spec already treats every Board surface — chat, preview,
code, terminal, files, health, deploy, media, browser, activity, world —
as an independently classifiable unit (Phase E: WORKING / PARTIAL /
PLACEHOLDER / BROKEN / UNVERIFIED) that mounts into one shared workspace
and is driven through one action path (Phase A) and one read-only snapshot
(Phase B). That is a plugin architecture in substance; it just wasn't
named one. Naming it explicitly buys one thing the prose spec doesn't:
a single contract every current and future panel implements, so "add a
panel" stops meaning "read the whole spec and hope you matched the
pattern" and starts meaning "implement this interface."

Nothing here replaces Phases A–G. It is the type layer those phases are
written against.

## Scope boundary

This is a **contracts document**: TypeScript-shaped interface definitions
and the rules that govern them, for review. It is not:

- A new workspace mode, visual redesign, or agent (forbidden by the
  existing hard rules).
- A replacement for `useBoardLayoutStore`, `useStudioLayoutMode`, or any
  existing store — it wraps and classifies them, per Phase A's own
  requirement to extend, not duplicate.
- A green light to start Phase A–G implementation. That gate is builder
  qualification (Studio truth lane item 6, running now) plus this
  document's own approval.

## Contract 1 — Plugin Manifest

Every Board panel declares one manifest. This is the thing Phase E's
WORKING/PARTIAL/PLACEHOLDER/BROKEN/UNVERIFIED classification already
implies a panel needs; this gives it a shape.

```ts
type PluginId =
  | "chat" | "preview" | "code" | "terminal" | "files" | "health"
  | "deploy" | "media" | "browser" | "activity" | "world";

type PluginHealth = "working" | "partial" | "placeholder" | "broken" | "unverified";

interface PluginManifest {
  id: PluginId;
  /** Capability key checked against LITT-CAPABILITIES.json / useCapabilities. */
  requiresCapability: string | null;
  /** Current truth, not aspiration — matches Phase E's panel truth table. */
  health: PluginHealth;
  /** File(s) backing this panel's real data source, for the panel-truth audit. */
  dataSource: string;
  /** Test(s) that cover this panel's health claim. Empty array is itself a finding. */
  coveringTests: string[];
  /** Whether this panel accepts window.* Action Layer verbs (move/resize/lock/...). */
  windowed: boolean;
  /** Whether LiTT (not just the user) may dispatch actions into this panel. */
  littAddressable: boolean;
  /** Optional Phase G motion hooks this panel opts into. Absence = no motion. */
  motionHooks?: MotionHookId[];
}
```

**Rules:**
- A panel with `health !== "working"` must render its honest unavailable
  state, never a simulated one (same rule Phase E already states for
  Terminal).
- `littAddressable: true` requires `windowed: true` — LiTT cannot act on a
  surface that isn't part of the windowed action space.
- Manifests are static per panel type, not per-instance. Per-instance
  state (position, size, locked) stays in `useBoardLayoutStore`, exactly
  as today — the manifest never becomes a second source of layout truth.

## Contract 2 — Plugin Registry

A read path, not a new store. Derives from existing data; owns nothing.

```ts
interface PluginRegistry {
  /** Pure function over LITT-CAPABILITIES.json + the static manifest table. */
  list(): PluginManifest[];
  get(id: PluginId): PluginManifest | undefined;
  /** True only when health === "working" AND requiresCapability (if set) is on. */
  isAvailable(id: PluginId): boolean;
}
```

The registry is a derived, read-only view — it computes from
`LITT-CAPABILITIES.json`/`useCapabilities` and the manifest table, the way
Phase E already specifies panel availability should be driven. It
introduces no new persistence and no new source of truth.

## Contract 3 — Action dispatch through the registry

Phase A already specifies one typed action path. This contract adds one
thing: every window-scoped action a plugin receives must resolve through
`PluginRegistry.isAvailable()` before the existing Phase A validator runs.

```ts
interface PluginScopedAction extends WorkspaceAction /* Phase A's existing shape */ {
  pluginId: PluginId;
}

/** Added validation step, composed before Phase A's existing checks
 *  (unknown window, locked window, out-of-bounds rect, wrong scope). */
function assertPluginAvailable(action: PluginScopedAction, registry: PluginRegistry): void;
```

This is strictly additive to Phase A's existing validator chain — it does
not replace unknown-window, locked-window, out-of-bounds, or scope checks.
A plugin that is `unverified` or `broken` rejects the action with a reason
the same way a locked window already rejects an LiTT move.

## Contract 4 — Workspace Snapshot addition

Phase B's per-turn LiTT snapshot gains one bounded field:

```ts
interface WorkspaceSnapshot {
  // ...existing Phase B fields: open windows, focused window, free space,
  // unsaved files, running processes, preview status, panel availability...
  plugins: Array<{ id: PluginId; health: PluginHealth; available: boolean }>;
}
```

No secrets, no file contents — same bound Phase B already requires. This
is what lets "what windows are open and where is free space" (Phase B's
own acceptance test) extend cleanly to "why is Terminal greyed out" with a
real, honest answer instead of a hallucinated one.

## Contract 5 — Motion hook opt-in (Phase G alignment)

Phase G's effects (Neural Pulse, Holographic Placement, Magnetic Docking,
etc.) subscribe to authoritative action/runtime events, never to animation
state driving project state (Phase G's own hard rule). This contract just
names which hooks a given plugin may legally emit:

```ts
type MotionHookId =
  | "materialize" | "dock" | "complete-pulse" | "focus" | "tray-collapse";

// A plugin manifest lists only the hooks it actually fires. Phase G's
// renderer may ignore any hook a panel's manifest doesn't declare —
// closes the gap where a future panel could claim visual effects its
// health status doesn't back up.
```

## What this does NOT change about the existing hard rules

- Board stays opt-in; Regular stays default. No third mode.
- One project, one runtime, one chat surface — unchanged.
- No new agents, no paid services, no production deploy, no merge without
  Larry's explicit tap.
- `canonicalSurfaceToPersist` remains the single writer of
  `lastOpenedSurface` — the plugin registry is a reader, never a second
  writer of presentation state.
- Terminal stays unavailable until the sandbox provider actually works —
  this contract makes that fact explicit in the manifest instead of
  implicit in scattered capability checks.

## Acceptance criteria for THIS document (design gate, not runtime)

- Larry confirms "Intelligent Plugin Workspace" names this architecture
  (or redirects it) before any Phase A–G line of implementation code is
  written against it.
- Every existing Board panel (chat, preview, code, terminal, files,
  health, deploy, media, browser, activity, world) must be expressible as
  one `PluginManifest` without inventing new runtime behavior to do so —
  if one can't, that panel's current implementation is the thing to fix,
  not this contract.
- No field here duplicates a value `useBoardLayoutStore`,
  `useStudioLayoutMode`, or `LITT-CAPABILITIES.json` already owns.

## Open questions for Larry (not blockers — flagged for the approval gate)

1. Does "Intelligent Plugin Workspace" also mean exposing a *third-party*
   plugin surface (panels built outside this codebase), or is it scoped to
   formalizing the existing first-party panel set? This draft assumes the
   latter — first-party only, zero external plugin loading, since
   third-party code execution inside Studio is a new trust boundary this
   document does not attempt to design.
2. Should `PluginManifest.coveringTests` gate `isAvailable()` directly
   (empty test list ⇒ forced `unverified`), or stay informational for the
   panel-truth audit only? This draft leaves it informational, matching
   Phase E's current language ("classify... with file, data source, and
   covering test" — a report, not an enforced gate).
