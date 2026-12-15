/**
 * Owner Leads inbox — the read model behind GET /api/business/leads and
 * the Studio Leads tool.
 *
 * `listLeads` returns the stored rows; this module derives the display
 * fields the inbox list genuinely needs and the row does not carry:
 *
 *  - serviceRequested — which service the visitor asked about. Form
 *    submissions keep every submitted field in `metadata.fields`; the
 *    service lands there (and in `notes`), never in a column.
 *  - siteName — the name of the project/site the form was submitted on.
 *    The row records only the deployment id (server-set at submit
 *    time). The name is resolved here through the deployment record
 *    and the project tables, both checked against the requesting
 *    owner: a deployment or project that does not belong to the
 *    requester resolves to null, never to another tenant's name.
 *
 * Tenant isolation is inherited from `listLeads` (owner_id filter) and
 * preserved by the fail-closed resolution below.
 */

import { supabaseAdmin } from "@/lib/supabase";
import { supabaseDeploymentStore } from "@/lib/deployments/deployment-store";
import { listLeads } from "./operations";
import type {
  BusinessLead,
  BusinessLeadInboxItem,
  BusinessResult,
} from "./types";

function ok<T>(data: T, status = 200): BusinessResult<T> {
  return { ok: true, data, status };
}

/** Field keys (normalized) that carry the requested service, best first. */
const SERVICE_FIELD_KEYS = [
  "service",
  "service_requested",
  "service_needed",
  "service_type",
  "services_requested",
  "interested_in",
  "request_type",
  "subject",
] as const;

function normalizeFieldKey(key: string): string {
  return key.toLowerCase().replace(/[\s-]+/g, "_");
}

/** The raw submitted form fields recorded on a lead, as strings. */
export function leadFormFields(
  lead: Pick<BusinessLead, "metadata">,
): Record<string, string> {
  const fields = lead.metadata?.fields;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(
    fields as Record<string, unknown>,
  )) {
    if (value === null || value === undefined) continue;
    out[key] = typeof value === "string" ? value : String(value);
  }
  return out;
}

/** Which service the visitor asked about, from the submitted fields. */
export function leadServiceRequested(
  lead: Pick<BusinessLead, "metadata">,
): string | null {
  const fields = leadFormFields(lead);
  const byNormalized = new Map<string, string>();
  for (const [key, value] of Object.entries(fields)) {
    byNormalized.set(normalizeFieldKey(key), value);
  }
  for (const key of SERVICE_FIELD_KEYS) {
    const value = byNormalized.get(key)?.trim();
    if (value) return value;
  }
  return null;
}

function metadataString(
  lead: Pick<BusinessLead, "metadata">,
  key: string,
): string | null {
  const value = lead.metadata?.[key];
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * Resolve the display name of the site a lead was submitted on.
 * Fail-closed: any step that cannot verify the deployment AND the
 * project belong to the requesting owner yields null.
 */
async function resolveSiteName(
  ownerId: string,
  deploymentId: string,
): Promise<string | null> {
  let record;
  try {
    record = await supabaseDeploymentStore.findById(deploymentId);
  } catch {
    return null;
  }
  if (!record || record.userId !== ownerId || !record.projectId) {
    return null;
  }
  const projectId = record.projectId;

  const { data: studioRow } = await supabaseAdmin
    .from("studio_projects")
    .select("name")
    .eq("id", projectId)
    .eq("user_id", ownerId)
    .maybeSingle();
  const studioName = (studioRow as { name?: unknown } | null)?.name;
  if (typeof studioName === "string" && studioName.trim()) return studioName;

  const { data: legacyRow } = await supabaseAdmin
    .from("projects")
    .select("repository_full_name, repository")
    .eq("id", projectId)
    .eq("user_id", ownerId)
    .maybeSingle();
  const legacy = legacyRow as {
    repository_full_name?: unknown;
    repository?: unknown;
  } | null;
  const legacyName = legacy?.repository_full_name ?? legacy?.repository;
  if (typeof legacyName === "string" && legacyName.trim()) return legacyName;

  return null;
}

/**
 * Owner-scoped inbox query: the owner's leads, newest first, each with
 * its derived display fields. Same options and result contract as
 * `listLeads`.
 */
export async function listLeadsInbox(
  ownerId: string,
  opts: {
    status?: BusinessLead["status"];
    limit?: number;
    offset?: number;
  } = {},
): Promise<BusinessResult<BusinessLeadInboxItem[]>> {
  const result = await listLeads(ownerId, opts);
  if (!result.ok) {
    return { ok: false, error: result.error, status: result.status };
  }
  const leads = result.data ?? [];

  const deploymentIds = [
    ...new Set(
      leads
        .map((lead) => metadataString(lead, "deploymentId"))
        .filter((id): id is string => id !== null),
    ),
  ];
  const siteNameByDeployment = new Map<string, string | null>();
  await Promise.all(
    deploymentIds.map(async (deploymentId) => {
      siteNameByDeployment.set(
        deploymentId,
        await resolveSiteName(ownerId, deploymentId),
      );
    }),
  );

  return ok(
    leads.map((lead) => {
      const deploymentId = metadataString(lead, "deploymentId");
      return {
        ...lead,
        serviceRequested: leadServiceRequested(lead),
        siteName: deploymentId
          ? (siteNameByDeployment.get(deploymentId) ?? null)
          : null,
        sitePage: metadataString(lead, "page"),
        formName: metadataString(lead, "formName"),
      };
    }),
  );
}
