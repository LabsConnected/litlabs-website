import { readFile } from "node:fs/promises";

const STATUSES = new Set(["PASS", "FAIL", "BLOCKED", "UNVERIFIED", "NOT_APPLICABLE"]);
const PRIORITIES = new Set(["P0", "P1", "P2", "P3"]);
const REPAIR_CLASSES = new Set(["SAFE", "APPROVAL_REQUIRED", "OWNER_REQUIRED"]);
const APPROVAL_LEVELS = new Set(["NONE", "USER", "OWNER"]);
const REQUIRED_FIELDS = [
  "id", "description", "priority", "platform", "componentOwner", "dependencies",
  "acceptanceCriteria", "verificationCommand", "expectedResult", "evidenceRequirements",
  "status", "lastVerifiedTimestamp", "verifiedCommitSha", "knownLimitations",
  "repairClassification", "requiredApprovalLevel", "profiles", "relevantPaths",
];

function assertString(value, label) {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${label} must be a non-empty string`);
}

function normalize(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("registry must be an object");
  const defaults = raw.defaults ?? {};
  const requirements = Array.isArray(raw.requirements)
    ? raw.requirements.map((item) => ({ ...defaults, ...item }))
    : raw.requirements;
  return { ...raw, requirements };
}

export function validateRegistry(input) {
  const registry = normalize(input);
  if (registry.schemaVersion !== 1) throw new Error("schemaVersion must equal 1");
  if (!Array.isArray(registry.requirements)) throw new Error("requirements must be an array");
  const ids = new Set();
  for (const item of registry.requirements) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("requirement must be an object");
    for (const field of REQUIRED_FIELDS) if (!Object.hasOwn(item, field)) throw new Error(`${item.id ?? "requirement"} missing ${field}`);
    assertString(item.id, "id");
    if (!/^[A-Z][A-Z0-9-]+-\d{3}$/.test(item.id)) throw new Error(`${item.id} has an invalid requirement ID`);
    if (ids.has(item.id)) throw new Error(`duplicate requirement ID: ${item.id}`);
    ids.add(item.id);
    assertString(item.description, `${item.id}.description`);
    if (!PRIORITIES.has(item.priority)) throw new Error(`${item.id}.priority is unsupported`);
    if (!STATUSES.has(item.status)) throw new Error(`${item.id}.status is unsupported`);
    if (["EXEC-GATE-001", "RELEASE-001"].includes(item.id) && item.status === "PASS") {
      throw new Error(`${item.id} cannot declare a static PASS; use fresh trusted runtime evidence`);
    }
    if (!REPAIR_CLASSES.has(item.repairClassification)) throw new Error(`${item.id}.repairClassification is unsupported`);
    if (!APPROVAL_LEVELS.has(item.requiredApprovalLevel)) throw new Error(`${item.id}.requiredApprovalLevel is unsupported`);
    for (const field of ["platform", "dependencies", "acceptanceCriteria", "evidenceRequirements", "knownLimitations", "profiles", "relevantPaths"]) {
      if (!Array.isArray(item[field])) throw new Error(`${item.id}.${field} must be an array`);
    }
    if (!item.verificationCommand || typeof item.verificationCommand !== "object") throw new Error(`${item.id}.verificationCommand must be an object`);
    assertString(item.verificationCommand.checkId, `${item.id}.verificationCommand.checkId`);
    assertString(item.verificationCommand.display, `${item.id}.verificationCommand.display`);
    for (const dependency of item.dependencies) if (!registry.requirements.some((candidate) => candidate.id === dependency)) throw new Error(`${item.id} has unknown dependency ${dependency}`);
  }
  return Object.freeze({ ...registry, requirements: Object.freeze(registry.requirements.map((item) => Object.freeze(item))) });
}

export async function loadRegistry(filePath) {
  const parsed = JSON.parse(await readFile(filePath, "utf8"));
  return validateRegistry(parsed);
}

export function selectRequirements(registry, filters = {}) {
  const profiles = new Set((filters.profiles ?? []).map((value) => value.toLowerCase()));
  const components = new Set((filters.components ?? []).map((value) => value.toUpperCase()));
  return registry.requirements
    .filter((item) => profiles.size === 0 || item.profiles.some((profile) => profiles.has(profile.toLowerCase())))
    .filter((item) => components.size === 0 || [...components].some((component) => item.id.startsWith(`${component}-`)))
    .sort((left, right) => left.id.localeCompare(right.id));
}

export const registryVocabulary = Object.freeze({
  statuses: [...STATUSES], priorities: [...PRIORITIES], repairClassifications: [...REPAIR_CLASSES], approvalLevels: [...APPROVAL_LEVELS],
});

