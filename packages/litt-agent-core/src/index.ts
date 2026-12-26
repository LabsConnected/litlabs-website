/**
 * @litt/agent-core — Platform-independent LiTT agent core.
 *
 * No React, Next.js, Clerk, Supabase, browser globals, or hardcoded paths.
 * Everything platform-specific is injected through adapters.
 */

// Types
export type {
  ShellResult,
  ShellExecuteOptions,
  StreamChunk,
  ToolStatus,
  ToolResult,
  ToolDefinition,
  ToolCallRequest,
  ToolCallResult,
  ToolHandler,
  ToolContext,
  ToolMetadata,
  ToolEntry,
  ShellExecutor,
  ProjectContext,
  RuntimePhase,
  RuntimeState,
  RuntimeEvent,
  RuntimeEventEmitter,
  HeartbeatStatus,
  ActiveCommand,
  LastResult,
  ModelProfile,
  ChatMessage,
  ModelProvider,
  ModelStreamEvent,
  ModelResult,
  MemoryAdapter,
  MemoryEntry,
  ApprovalLevel,
  ApprovalRequest,
  ApprovalResult,
  ApprovalProvider,
  AuthProvider,
  MissionEventSubtype,
  RuntimeEventType,
} from "./types.js";

// Shell
export { NodeShellExecutor, createShellExecutor } from "./shell.js";

// Project tools
export type { ProjectStatusResult, FindFilesArgs } from "./project.js";
export {
  detectProjectRoot,
  resolveProjectContext,
  projectStatus,
  gitStatus,
  gitDiff,
  gitLog,
  gitBranch,
  listFiles,
  readFile,
  writeFile,
  searchFiles,
  findFilesByName,
  namePatternToRegex,
  inspectPackageJson,
  isSafePath,
  resolveSandboxedPath,
  runCommand,
  runScript,
  runTypecheck,
  runTest,
  runBuild,
} from "./project.js";

// Bounded read-only project profile — the ONE repository-identity
// evidence path (framework/package-manager/scripts/workspace) shared
// by every lane and tool surface.
export type { ProjectProfile } from "./project-profile.js";
export {
  discoverProjectProfile,
  detectFramework,
  detectPackageManager,
} from "./project-profile.js";

// Porcelain v1 parser — the ONE shared git-status categorization
export type { PorcelainEntry, PorcelainSummary } from "./git-porcelain.js";
export {
  parsePorcelainPath,
  parsePorcelainEntries,
  summarizePorcelain,
} from "./git-porcelain.js";

// Identity + answer-honesty prompt blocks — ONE source for every surface.
export { LITT_IDENTITY, LITT_COMPACT_IDENTITY, LITT_HONESTY_RULES } from "./litt-identity.js";

// Tool registry
export { ToolRegistry, createDefaultRegistry } from "./tools.js";

// Realtime internet capability — shared SSRF-safe fetch, web search,
// NWS weather forecast, and the tool entries that merge into the default
// ToolRegistry. The ONE implementation every surface adapts.
export {
  safeFetch,
  assertSafeUrl,
  assertPublicHostname,
  isPrivateIp,
  webSearch,
  weatherForecast,
  locationLocalTodayKey,
  selectForecastDayPeriods,
  clearRealtimeCaches,
  FORECAST_STALE_MS,
  SafeFetchError,
  defaultDnsResolver,
  REALTIME_TOOL_ENTRIES,
  REALTIME_TOOL_IDS,
} from "./realtime.js";
export type {
  SafeFetchOptions,
  SafeFetchResult,
  ForecastPeriod,
  WeatherForecastResult,
  WeatherLocationInput,
  WebSearchResult,
  UrlSafetyViolation,
  DnsResolver,
} from "./realtime.js";

// Command router
export { CommandRouter } from "./router.js";
export type { CommandResult } from "./router.js";

// Runtime state
export { RuntimeStore, createInitialState } from "./state.js";
export type { RecoveryResult, MissionPersistence } from "./state.js";

// Hardened command executor (Phase 3B)
export { CommandExecutor, createCommandExecutor } from "./command-executor.js";
export type { CommandExecutorOptions, CommandExecutorResult } from "./command-executor.js";

// ExecutionGateway — the ONE canonical execution authority (P0 fix)
export { ExecutionGateway, createExecutionGateway } from "./execution-gateway.js";
export type {
  ExecutionGatewayOptions,
  ExecutionRequest,
  ExecutionIdentity,
  GatewayResult,
  GatewayExecutionCapsule,
} from "./execution-gateway.js";

// Remote command protocol — the ONE contract shared between CLI / Termux /
// Desktop clients and terminal-server's /internal/command endpoint.
export {
  successResponse,
  errorResponse,
  isRemoteError,
  hasRemoteResult,
} from "./remote-protocol.js";
export type {
  RemoteCommandRequest,
  RemoteCommandResponse,
  RemoteCommandError,
  RemoteCommandErrorCode,
} from "./remote-protocol.js";

// Structured execution boundary
export {
  runCommand as runCommandSecure,
  runShellCommand,
  classifyCommand,
  normalizeCommand,
  inspectScriptBody,
  resolvePackageScript,
  redactSecrets,
  ExecutionError,
} from "./execution.js";
export type {
  MissionMode,
  RiskLevel,
  RiskAssessment,
  CapabilityTier,
  ExecutionOptions,
  ExecutionErrorCode,
  ApprovalProvider as ExecutionApprovalProvider,
} from "./execution.js";

// ─── Canonical Contracts ──────────────────────────────────────────
// The ONE source of truth for LiTT execution/security vocabulary.
// Other systems (litt-kernel, litt-intelligence, terminal-server) must
// import from here, not duplicate these types.
export * from "./contracts/index.js";

// ─── Compatibility adapters ───────────────────────────────────────
// Map existing types to canonical contracts without breaking callers.
// These aliases let old code continue compiling while new code uses
// the canonical types from ./contracts/.

// MissionMode (execution.ts) → canonical ExecutionMode
export type { ExecutionMode as MissionModeAlias } from "./contracts/identity.js";

// ApprovalLevel (types.ts) → canonical PolicyEffect
// Old: "allow" | "ask" | "deny"
// New: "allow" | "deny" | "require_approval"
// "ask" maps to "require_approval"
export type { PolicyEffect as ApprovalLevelAlias } from "./contracts/policy.js";

// ActionRisk (litt-kernel) → canonical ActionRisk
// Already aligned: "low" | "medium" | "high" | "critical"
export type { ActionRisk as ActionRiskAlias } from "./contracts/policy.js";

// Compatibility exports — preserves askLiTTCode/handleLiTTCodeCommand
// for existing callers (cli/src/litt-code-cli.tsx, cli/src/ui/App.tsx).
// New code should use ModelProvider from types.ts instead.
// Marked for removal once cli/ migrates to the canonical core.
export { askLiTTCode, handleLiTTCodeCommand } from "./compat.js";

// Agent loop — canonical agent execution through the shared runtime
export {
  runAgentLoop,
  parseToolCall,
  parseToolCalls,
  stripToolCallBlocks,
  validateToolCallArgs,
  filterRedundantToolCalls,
  buildDefaultSystemPrompt,
  buildToolList,
  classifyAgentFailure,
  sanitizePriorMessages,
  detectMutationRequest,
  detectCreationRequest,
  detectExecRequest,
  decomposeSequentialRequest,
  canonicalToolCallKey,
  PROJECT_EVIDENCE_TOOL_ID,
  FILE_ABSENCE_MESSAGE_RE,
} from "./agent-loop.js";
export type {
  AgentLoopOptions,
  AgentLoopResult,
  AgentToolCallRecord,
  ParsedToolCall,
  AgentFailureKind,
  EscalationHook,
  ModelResolver,
  EscalationRecord,
} from "./agent-loop.js";

// Semantic mission planner — generates a MissionStep[] plan BEFORE tool
// execution and persists it to the canonical RuntimeStore. Tools then
// attach to existing steps via toolHistory/actionHistory/evidence.
// One step may cover many tool calls; one tool may serve many steps.
// The deterministic fallback is intent-safe: it classifies the goal's
// domain (repo/system/info/unknown) and fails closed rather than
// substituting a repository plan for an unrelated user intent.
export {
  planMission,
  parseSemanticPlan,
  normalizeSemanticPlan,
  fallbackPlan,
  classifyGoalDomain,
  isMutationStep,
  isMutationDependentPlanStep,
  dropMutationDependentSteps,
  MissionPlanningError,
  resolveStepForTool,
  attachToolToStep,
  progressMissionStepAfterTool,
  toolToEvidenceType,
  EVIDENCE_PRODUCER_TOOLS,
  isStepEvidenceSatisfied,
  updateToolResultOnStep,
} from "./mission-planner.js";
export type {
  SemanticStepSpec,
  SemanticPlan,
  PlanMissionOptions,
  PlanMissionResult,
  FallbackDomain,
} from "./mission-planner.js";
export { enforcePlanDomain } from "./mission-planner.js";

// Evidence-backed completion reporting — the done/failed summary is built
// from the tool-call ledger and mission steps, never from model prose.
export { formatEvidenceBackedCompletion } from "./completion-report.js";
export type {
  EvidenceCompletionInput,
  EvidenceToolCall,
} from "./completion-report.js";

// Authoritative date/time context — the runtime owns the calendar so
// models never invent dates or resolve "tomorrow" against memory.
export {
  buildDateContext,
  resolveRelativeDate,
  extractRelativeDate,
  zonedDateParts,
  isoDateOf,
  addDaysToDate,
  todayIso,
} from "./date-context.js";
export type { ZonedDateParts, ResolvedRelativeDate } from "./date-context.js";

// VerificationGate — the runtime truth boundary (COMPLETE = runtime proved it)
export {
  VerificationGate,
  createVerificationGate,
  assertComplete,
  VerificationEvidenceCache,
} from "./verification-gate.js";
export type {
  VerificationEvidence,
  VerificationCheckId,
  VerificationConfig,
  CheckResult,
  VerificationResult,
  BrowserVerifier,
  VerificationGateOptions,
} from "./verification-gate.js";
// Structural gate contract for runAgentLoop — surfaces can provide
// adapters (e.g. read-only evidence gates) without extending the class.
export type { VerificationGateLike } from "./agent-loop.js";

// ─── Missions Module (Autopilot V1) ─────────────────────────────────────
// Mission domain types, state machine, and persistence.
// Wraps and orchestrates existing ExecutionGateway/ToolRegistry/RuntimeStore.
export {
  MissionStore,
  createMissionStore,
  isValidMissionTransition,
  isValidStepTransition,
  validateMissionTransition,
  validateStepTransition,
  generateMissionId,
  generateStepId,
  generateEvidenceId,
  generateCheckpointId,
  createDefaultRetryBudget,
  deriveStepStatus,
  deriveMissionStatus,
} from "./missions/index.js";
export type {
  MissionStatus,
  MissionStepStatus,
  EvidenceType,
  Mission,
  MissionStep,
  RepositoryBaseline,
  MissionEvidence,
  Checkpoint,
  ActionRecord,
  VerificationResult as MissionVerificationResult,
  RetryBudget,
  ProviderFailure,
  ProviderState,
  TransitionResult,
} from "./missions/index.js";
export type { Mission as MissionModel } from "./missions/index.js";
