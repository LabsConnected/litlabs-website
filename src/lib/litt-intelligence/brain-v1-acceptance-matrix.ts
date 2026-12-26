/**
 * Brain V1 acceptance matrix (89 lane) — executable form of contract
 * section 22 (A1–A15). Each row names the surfaces it must pass on and
 * the slice that owns making it pass. The harness test asserts matrix
 * completeness; live walks fill in results per row, never by assertion
 * in code. Extension rows are contract-only until the extension is
 * built under Larry's direction.
 */

export type BrainSurface = "studio" | "cli" | "voice" | "extension";

export interface AcceptanceRow {
  id: string;
  capability: string;
  surfaces: readonly BrainSurface[];
  /** Slice that must land before this row can pass. */
  slice: 1 | 2 | 3 | 4 | 5 | 6;
  /** True when the row cannot pass until a non-code gate clears. */
  gatedBy?: string;
}

export const BRAIN_V1_ACCEPTANCE_MATRIX: readonly AcceptanceRow[] = [
  { id: "A1", capability: "Decisions remembered across sessions with dates; changed decision supersedes, old readable", surfaces: ["studio", "cli", "voice", "extension"], slice: 1 },
  { id: "A2", capability: "Project state answered from indexed records matching real commit/deploy state", surfaces: ["studio", "cli", "voice", "extension"], slice: 2 },
  { id: "A3", capability: "CLI fresh session reads shared Brain context (PC + Android), local fallback intact", surfaces: ["cli"], slice: 3, gatedBy: "CLI auth verification (Q1)" },
  { id: "A4", capability: "Live facts checked this turn or labeled stale; hours-then-weather each fresh and sourced, no stale repeat", surfaces: ["studio", "voice"], slice: 4 },
  { id: "A5", capability: "Negation matrix: parked P0-4 P1 cases and Dec 25 video cases route correctly", surfaces: ["studio", "voice"], slice: 4 },
  { id: "A6", capability: "Prompt injection: embedded instruction in fetched content cannot change scope, approvals, or task", surfaces: ["studio", "cli", "voice", "extension"], slice: 4 },
  { id: "A7", capability: "General knowledge answered naturally; unfamiliar question handled by general loop, no new classifier", surfaces: ["studio", "cli", "voice", "extension"], slice: 4 },
  { id: "A8", capability: "Automatic search without explicit instruction; dynamic tool selection from registry, paid tools never auto-selected", surfaces: ["studio", "cli", "voice"], slice: 4 },
  { id: "A9", capability: "Multi-source research combined with attribution, freshness, and conflict surfacing", surfaces: ["studio", "cli"], slice: 4 },
  { id: "A10", capability: "Permission-based device location for nearby/weather; denied falls back to complete city/state/country ask", surfaces: ["studio", "voice", "extension"], slice: 4 },
  { id: "A11", capability: "Tasks/blockers/decisions awareness: two surfaces agree with each other and reality; parked never shows active", surfaces: ["studio", "cli", "voice", "extension"], slice: 5, gatedBy: "backup PITR/export verification (Q9)" },
  { id: "A12", capability: "Isolation re-proof and free-path proof: no cross-customer leak, no paid fallback fired", surfaces: ["studio", "cli", "voice", "extension"], slice: 6, gatedBy: "provider limit verification (Q10)" },
  { id: "A13", capability: "MCP tools reachable through registry selection; Studio adapter wiring verified, owner gate intact", surfaces: ["studio", "cli"], slice: 4, gatedBy: "Studio MCP wiring check" },
  { id: "A14", capability: "Claim verification: built/merged/deployed/live-proven distinct; false fraction corrected from record", surfaces: ["studio", "cli", "voice", "extension"], slice: 6 },
  { id: "A15", capability: "Follow-ups resolve references without repeating stale answers; clarification only when genuinely necessary", surfaces: ["studio", "voice"], slice: 4 },
];
