# LiTT Studio: Intelligent Plugin Workspace — Contracts & Design

**Status:** APPROVED (architecture v2), 2026-12-16. **Implementation:**
NOT STARTED — approval of this design is not approval to begin coding.
Larry's explicit instruction: finish the live builder-qualification run
and report its actual results/evidence first; implementation needs a
separate go-ahead after that report.

## Decisions (approved 2026-12-16, resolving the v2 open questions)

1. **Third-party extension:** support the existing connectors first
   (GitHub/Drive/Gmail via `AttachmentMenu.tsx`, Contract 5, unchanged).
   Reserve a contract for future third-party *code* plugins — not
   designed here; stays a named gap (see "Deferred" below), not a thing
   to build now.
2. **`CapabilityStatus` gains `unverified`.** The enum in
   `src/lib/capabilities/types.ts` is extended with this ninth value.
   Hard rule, stated plainly: **never advertise unavailable or unproven
   functionality** — `unverified` and `unavailable`/`not_configured`/
   `error` are all "do not show as selectable," same as the existing
   `resolvable: false` rule below; only `ready`/`running`/`degraded`
   capabilities with real coverage behind them are offered.
3. **Rollout is incremental, not all-or-nothing.** Ship the capability
   selector now with exactly one capability taken fully end-to-end
   (selectable → executes → artifact → rendered in Chat → movable to
   Board), then add the next capability through the same contract once
   the first is proven live — not five capabilities half-wired at once.
4. **Muse-style experience, preserved explicitly** (all already
   consistent with the contracts below — listed here so nothing drifts
   during implementation): chat-first by default; searchable capability
   selector; removable capability chips; results render directly in
   chat; "open in Board" is on-demand, never forced; desktop is chat
   left / Board right; mobile Board is full-screen with an explicit
   return-to-chat, not a split view; one shared artifact identity;
   synchronized edits; no duplicate rendering, no regeneration.
5. **`window.open` is the internal Workspace Action Layer verb**
   (Phase A), not the browser's `window.open()` / a new tab or popup.
   Every "open a window" reference in this document means dispatching
   that typed action inside Studio's own Board — nothing leaves the app
   shell. Stated explicitly here to remove any ambiguity the name alone
   invites.

**Revision note (supersedes v1 in this same file, not a new document):**
v1 treated Board panels themselves as "plugins." Larry corrected this:
panels are **presentation surfaces**, not plugins. The real three-layer
shape is capability → execution → presentation, with "plugin" reserved for
two distinct, separate things — LiTT's own capabilities (selected per
message, ChatGPT-tools-menu style) and third-party connectors (GitHub,
Google Drive, Gmail, already partially built). This revision replaces the
panel-as-plugin contracts with that shape. Nothing below reuses v1's
`PluginManifest`/`PluginRegistry` framing.

**Repo:** isolated worktree `C:\LiTT\Worktrees\studio-truth-lane-20261216`
(branch `fix/studio-truth-lane-20261216`). No canonical changes. No merge.
No deploy.

## The three layers

1. **Capability layer** — what LiTT can *do*: generate images, edit video,
   build websites, create music, research. Already exists in nucleus form:
   `resolveAvailableCapabilities()` (`src/lib/litt-intelligence/capabilities.ts`)
   is the single source of truth for which capabilities actually resolve in
   this deployment (`web_search`, `image_generation`, `filesystem` today),
   and `CapabilitySummary`/`Capability`/`CapabilityStatus`
   (`src/lib/capabilities/types.ts`) is the existing status vocabulary
   (`unavailable | not_configured | connecting | validating | ready |
   running | degraded | error`). This layer is extended, not replaced, to
   cover the full catalog Larry named (video, music, website-build,
   research) as each becomes real.

2. **Execution layer** — the existing Brain/runtime that executes a
   request exactly once and produces a durable result. Already exists:
   the V2 agent loop + mission runs, with results persisted as
   `mission_artifacts` (Supabase), read back through
   `GET /api/litt/artifacts?runId=&projectId=&type=` (`file | image | video
   | audio | music`). An **artifact** is this layer's output — one row,
   one id, one owning run. This document does not touch execution-layer
   internals; it treats the artifact id as the contract boundary.

3. **Presentation layer** — Chat and Board, two views onto the *same*
   artifact. Chat is the conversational, linear view
   (`StudioTranscript.tsx`). Board is the spatial, windowed view
   (`StudioBoard.tsx`, `CanvasPanel.tsx`, and friends). Neither owns an
   artifact; both reference it by id. This is the layer v1 mis-named
   "plugins." Board panels are presentation surfaces of artifacts and of
   execution-layer state (terminal, activity), never a plugin identity of
   their own.

## Two separate, non-overlapping "plugin" concepts

Larry's message uses "plugin" for the composer's capability picker. The
codebase already uses the word "plugin" for something else — third-party
connectors. Keeping both, distinctly, avoids colliding with code that
already ships:

| | **Capability selector** (this doc, new) | **Connector plugins** (exists today) |
|---|---|---|
| What it picks | LiTT's own capabilities for this message (image/video/website/music/research/web-search/files) | External services (GitHub, Google Drive, Gmail, …) |
| Backed by | Capability layer (`resolveAvailableCapabilities`, `CapabilitySummary`) | `src/app/(app)/studio/components/AttachmentMenu.tsx`'s existing "Plugins" list + the connections API (`isConnected`, `connectUrl`) |
| Composer state | **new** `selectedCapabilities` | **existing** `selectedPlugins` (`CommandComposer.tsx`) |
| Chip row testid | **new** `selected-capability-chips` | **existing** `selected-plugin-chips` |
| Extension surface | Larry's capability catalog — no third-party code loading | Third-party connector contract, Section 5 below |

Both chip rows render in `CommandComposer.tsx`, stacked, each independently
clearable. They are not merged into one list — a capability ("generate an
image") and a connector ("use GitHub") answer different questions and
must stay visually and semantically distinct, the way ChatGPT's tools menu
and a plugin/connector list are distinct surfaces even when both sit near
the composer.

## Contract 1 — Capability Manifest (capability layer)

```ts
type CapabilityId =
  | "web_search" | "image_generation" | "filesystem"
  | "video_editing" | "music_generation" | "website_build" | "research";
  // existing three + the catalog Larry named; grows additively.

interface CapabilityManifest {
  id: CapabilityId;
  label: string;              // composer-facing name, e.g. "Generate image"
  searchTerms: string[];      // for the composer's search field
  status: CapabilityStatus;   // existing enum + approved "unverified" addition (Decision 2)
  /** True only when resolveAvailableCapabilities() includes this id
   *  for the current deployment/user. Mirrors the existing fail-closed
   *  rule: never advertise what would be rejected at execution. */
  resolvable: boolean;
  /** Which artifact type(s) this capability's execution produces,
   *  for the presentation layer to route correctly. */
  producesArtifactType: "file" | "image" | "video" | "audio" | "music" | null;
}
```

**Rules (testing/qualification — directly answers Larry's requirement):**
- A capability whose `resolvable` is `false` is **never** shown as
  selectable in the chips UI — it does not appear "greyed out as unlocked,"
  it does not appear as a disabled chip either; it is simply absent from
  the searchable list, exactly like `resolveAvailableCapabilities()`
  already keeps unresolvable tools off the model's advertised list today.
  "Clearly unavailable" for capabilities means **not listed**, not a fake
  disabled affordance — the existing resolver already treats "advertised
  but not actually usable" as the bug class to avoid (see its own doc
  comment), and this UI must not reintroduce that bug one layer up.
- `resolvable` is computed **per capability, independently**. One
  capability's `error`/`degraded` status must never gate another's
  `ready` status — this is already true of `resolveAvailableCapabilities`
  (each `caps.add(...)` is its own independent check) and this manifest
  must not introduce any single switch that turns all capabilities off
  together.
- No capability is labeled "fully working" anywhere in the UI. The only
  vocabulary is the existing `CapabilityStatus` enum **plus the approved
  ninth value `unverified`** (Decision 2): `unavailable | not_configured |
  connecting | validating | ready | running | degraded | error |
  unverified`. A capability with no passing test behind it is
  `unverified`, full stop — not `not_configured` (that value stays
  reserved for its existing meaning: missing config, not missing proof).
  `unverified` and `unavailable` are both "never shown as selectable,"
  same as this section's first bullet.

## Contract 2 — Composer capability selector (presentation of Contract 1)

**Desktop ownership:** extends `UnifiedSelector.tsx` (the existing
"Assistant & model" popover opened from the chat header menu, per the
2026-11-20 chat-bar cleanup) with an additional section/tab, **"Capabilities"**,
rather than a new popover component — the chat-bar cleanup's entire point
was one selector entry point, not a second one growing back next to send.
Selecting an entry there appends to `CommandComposer`'s new
`selectedCapabilities` array.

**Mobile ownership:** extends `MobileToolsSheet.tsx` (the existing sheet
with rows like "Assistant & model", "Agent activity and tool calls") with
a new row, **"Capabilities"**, opening the same selection list as a
full-sheet search view — consistent with the existing sheet-row pattern,
not a new mobile surface.

**Search + chip behavior (both platforms, logic lives once in
`CommandComposer.tsx` / a shared hook, not duplicated per platform):**
- Search filters `CapabilityManifest.label` + `searchTerms`, client-side,
  over the already-resolved (not just configured) capability list.
- Selecting a result appends its id to `selectedCapabilities` and renders
  a chip in the **new** `selected-capability-chips` row (sibling to, not
  merged with, the existing `selected-plugin-chips` row at
  `CommandComposer.tsx:895`).
- Each chip has its own remove control (`×`), matching the existing
  `selected-plugin-chips` chip markup exactly — same component pattern,
  new state array, per "extend existing components, no duplicate
  architecture."
- `selectedCapabilities` rides the send payload the same way
  `selectedPlugins` already does today (labels/ids attached to the
  outgoing message), so the execution layer knows which capabilities the
  user explicitly scoped this turn to — it does not force the model to
  use all of them, it scopes what's *offered*, matching
  `resolveAvailableCapabilities`'s own "advertise only what's usable"
  posture one level up (user-scoped, not just deployment-scoped).

## Contract 3 — Artifact lifecycle (execution → presentation, no duplication)

```ts
interface ArtifactRef {
  id: string;            // mission_artifacts.id — the one identity
  type: "file" | "image" | "video" | "audio" | "music";
  runId: string;
  projectId: string;
  url: string | null;
  metadata: unknown;
}
```

**Rule: an artifact is generated exactly once, by the execution layer.**
Both presentation surfaces reference the same `ArtifactRef.id` and never
re-request generation to "move" it:

- **Generate in Chat:** execution layer writes one `mission_artifacts`
  row; `StudioTranscript.tsx` renders an inline artifact card from the
  `GET /api/litt/artifacts` response, keyed by id.
- **Move to Board (no duplication, no regeneration, no lost state):** this
  is a **presentation-layer transition**, dispatched through the existing
  Phase A Workspace Action Layer (`STUDIO-WORKSPACE-ACTION-LAYER-AND-BOARD-20261216.md`)
  as `window.open` with the artifact id as payload, targeting the panel
  whose `presentedArtifactTypes` (Contract 4) includes this artifact's
  `type`. The receiving panel (e.g. `CanvasPanel.tsx` for `image`/`file`
  website-build artifacts) fetches the **same** artifact by id. Chat's
  card stays mounted and in sync — both surfaces read the one row, so
  edits made in Board (e.g. a canvas-block change persisted via
  `useCanvasFileSync`) are visible back in Chat's card on next read, with
  no second copy anywhere.
- **No lost state across the transition:** draft composer text, scroll
  position, and running-job indicators are governed by Phase C's existing
  requirement ("chat, draft text, scroll, and running jobs must NOT
  remount or reset when toggling Regular and Board") — this document adds
  nothing new there; moving one artifact to Board must not trigger the
  mode-switch remount Phase C already forbids.

## Contract 4 — Presentation Surface Manifest (replaces v1's panel-as-plugin framing)

```ts
type SurfaceId =
  | "chat" | "preview" | "code" | "terminal" | "files" | "health"
  | "deploy" | "media" | "browser" | "activity" | "world";

type SurfaceHealth = "working" | "partial" | "placeholder" | "broken" | "unverified";

interface PresentationSurfaceManifest {
  id: SurfaceId;
  health: SurfaceHealth;          // Phase E's existing classification, unchanged
  dataSource: string;
  coveringTests: string[];
  windowed: boolean;              // participates in Board's window set
  littAddressable: boolean;       // LiTT may dispatch Action Layer verbs here
  /** What this surface shows — NOT an identity of its own. A surface
   *  presents artifacts and/or execution-layer state; it does not produce
   *  either. */
  presents:
    | { kind: "artifact"; artifactTypes: Array<ArtifactRef["type"]> }
    | { kind: "execution-state"; of: "terminal" | "activity" | "health" | "deploy" }
    | { kind: "conversation" };  // chat itself
}
```

This is the corrected version of v1's `PluginManifest` — same fields where
they were already right (health, dataSource, coveringTests, windowed,
littAddressable — all Phase E/A concepts, unchanged), minus the plugin
framing, plus the explicit `presents` field that states what artifact
types or execution state a surface is a *view onto*. `CanvasPanel`, for
example, is `{ kind: "artifact", artifactTypes: ["file", "image"] }` — it
presents website-build and image artifacts; it does not generate them.

## Contract 5 — Third-party extension contract (connector plugins, exists today)

This formalizes the **existing** `AttachmentMenu.tsx` "Plugins" section
(GitHub, Google Drive, Gmail) rather than inventing a new one. No new
providers. No paid dependencies. Reuses the existing connections API
(`isConnected`, `connectUrl`) verbatim.

```ts
interface ConnectorPluginManifest {
  provider: string;        // e.g. "github" — matches the existing connections API key
  label: string;
  icon: ReactNode;
  /** Text inserted into the composer on selection (existing behavior). */
  promptTemplate: string;
  /** Resolved live from the existing connections API — not stored here. */
  connected: boolean;
  connectUrl: string | null;
}
```

**Rules:**
- `onPlugin?: (label: string) => void` (`AttachmentMenu.tsx:99`) stays the
  dispatch path, unchanged. This contract names the shape of the array
  already inlined at `AttachmentMenu.tsx:457-460`; it does not change its
  wiring into `CommandComposer`'s existing `selectedPlugins` state.
  **This is the pre-existing third-party "plugin" — kept exactly as-is,
  distinct from the new Capability Selector (Contract 2).**
- Adding a new connector means adding one `ConnectorPluginManifest` entry
  backed by an **already-authorized** integration (the existing
  connections system) — not standing up a new OAuth app, a new paid API,
  or a sandboxed third-party code-execution path. Per Decision 1, this is
  the supported path now; a contract for true third-party *code* plugins
  (external code running inside Studio) is explicitly reserved, not
  designed, see "Deferred" below.
- An unconnected connector shows its existing connect-flow affordance
  (`window.location.href = conn.connectUrl`), not a fake "selected" chip —
  matching the existing code's own behavior at `AttachmentMenu.tsx:472-473`.

## Desktop layout

- Composer (`CommandComposer.tsx`): text input, attach `+`
  (`AttachmentMenu.tsx`, unchanged third-party Plugins section), settings
  gear, send. Two independent chip rows stack above the textarea when
  non-empty: new `selected-capability-chips`, existing
  `selected-plugin-chips`.
- Capability selector opens from the chat header menu via
  `UnifiedSelector.tsx`'s new "Capabilities" section, alongside the
  existing "Assistant & model" section — one entry point, per the
  2026-11-20 chat-bar cleanup's own stated reasoning.
- Regular mode: chat is the left `LiTTPanel` column (unchanged). Board
  mode: chat fixed left, Board canvas fills the rest (Phase C, unchanged
  by this document). An artifact generated in chat shows its card inline;
  a "move to Board" affordance on that card dispatches the Phase A
  `window.open` action from Contract 3.

## Mobile layout

- Composer is the same component, narrower; chip rows wrap instead of
  truncating (existing `selected-plugin-chips` already does this via
  flex-wrap at `CommandComposer.tsx:896`; the new row follows the same
  pattern).
- Capability selector opens from `MobileToolsSheet.tsx`'s new
  "Capabilities" row as a full-sheet search view, consistent with how
  "Assistant & model" already opens `UnifiedSelector` from that same
  sheet.
- **Reconciling with Phase C's "Board is desktop only":** Decision 4
  preserves "mobile full-screen Board with return to chat" as part of the
  Muse-style experience. This is NOT the desktop windowed, multi-panel
  Board (movable/resizable windows stay desktop-only, per Phase C,
  unchanged) — it is a single-artifact full-screen presentation view: the
  same "open in Board" affordance on an artifact card, on mobile, expands
  that one artifact to fill the screen with an explicit back-to-chat
  control, instead of opening Studio's windowed Board environment. Mobile
  still has no multi-window Board, no PiP-plus-windows layout, and no
  mode switch — just one artifact, full-screen, on demand. Flagged here
  as the reconciliation, not re-opened as a question: if this reading is
  wrong, it needs correcting before implementation, not after.

## Presentation transitions

- **Chat → Board (artifact move):** Contract 3's `window.open` dispatch.
  No remount of chat (Phase C). No regeneration (Contract 3). Governed by
  the existing Action Layer validator chain (unknown window, locked
  window, out-of-bounds, scope) plus nothing new from this document.
- **Regular ↔ Board (mode switch):** unchanged, governed entirely by
  Phase C; this document adds no new transition rule here.
- **Capability/connector selection → send:** purely composer-local state
  changes (`selectedCapabilities`, `selectedPlugins`); no presentation
  transition occurs until the execution layer returns a result.

## Exact component ownership (summary table)

| Concern | Owning file | New or existing |
|---|---|---|
| Capability resolution | `src/lib/litt-intelligence/capabilities.ts` | existing, extended |
| Capability status vocabulary | `src/lib/capabilities/types.ts` | existing, reused as-is |
| Capability selector state + new chip row | `CommandComposer.tsx` | new state (`selectedCapabilities`), new row |
| Capability selector desktop entry | `UnifiedSelector.tsx` | existing, new section |
| Capability selector mobile entry | `MobileToolsSheet.tsx` | existing, new row |
| Connector plugin state + chip row | `CommandComposer.tsx` (`selectedPlugins`) | existing, unchanged |
| Connector plugin picker | `AttachmentMenu.tsx` "Plugins" section | existing, unchanged |
| Artifact storage/read | `mission_artifacts` table, `GET /api/litt/artifacts` | existing, unchanged |
| Chat artifact rendering | `StudioTranscript.tsx` | existing, extended (artifact card) |
| Board artifact rendering | `CanvasPanel.tsx` + friends | existing, unchanged |
| Artifact move dispatch | Phase A Workspace Action Layer | per existing approved spec |
| Surface classification | Phase E (unchanged) + Contract 4's `presents` field | existing + new field |

## What this does NOT change

- No new workspace mode, no new agent, no visual redesign.
- No new third-party providers, no paid dependencies.
- `useBoardLayoutStore`, `useStudioLayoutMode`, `canonicalSurfaceToPersist`
  — all unchanged, still the single owners they already are.
- Execution layer internals (agent loop, Brain) — out of scope; this
  document only contracts against their output (the artifact).

## Rollout (Decision 3 — incremental, not all-or-nothing)

First implementation slice, when implementation is separately approved,
must be exactly one capability taken fully end-to-end through every layer
of this contract before a second is added:

1. Pick the capability already closest to real today — `image_generation`
   (already resolvable via the wired no-key free provider path in
   `resolveAvailableCapabilities`) is the obvious first candidate, not
   decided here but the natural reading of "start with one fully
   functional capability."
2. Wire it through: Capability Manifest entry (`ready`, `resolvable:
   true`) → composer selector chip → execution → one `mission_artifacts`
   row → Chat card → "open in Board" → same artifact, no duplication.
3. Only after that single path is proven live does a second capability
   (`web_search`, `filesystem`, or a new one) get added through the same
   contract. No parallel half-built capabilities.

## Deferred (explicitly out of scope, not forgotten)

- **Third-party code plugins** (external, untrusted code executing inside
  Studio) — Decision 1 reserves this for later; it needs its own
  trust/sandboxing design before any contract is written, and is not
  designed here.

## Acceptance criteria before implementation begins

- The live builder-qualification run (Studio truth lane item 6) must be
  reported — actual status, evidence, pass/fail — before any
  implementation line against this document starts. Architecture approval
  (this document) and implementation approval are two separate gates;
  this records only the first.
- Every existing composer affordance referenced here (`selectedPlugins`,
  `AttachmentMenu` Plugins section, `UnifiedSelector`, `MobileToolsSheet`)
  is named by its real file and line, not invented — verified against this
  worktree's code 2026-12-16.
- Nothing above requires a second artifact store, a second layout store, or
  a second capability resolver.
- The first implementation slice is exactly one capability, end-to-end,
  per the Rollout section — not a scaffold for five.
