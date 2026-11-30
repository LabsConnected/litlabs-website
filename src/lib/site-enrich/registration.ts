/**
 * Agent image registration — Media Tranche 1 (2026-11-30).
 *
 * The diagnosis (MEDIA-PLACEMENT-INTELLIGENCE-DIAGNOSIS-2026-11-29) found
 * that images materialized by the chat agent (enrichment stock slots,
 * image.stock, project.insert_asset) were persisted as workspace FILES
 * only: no project_assets row was ever written, so the Media panel —
 * which reads project_assets + generation_jobs — could never show them,
 * and the page stripped the slot attribute, cutting image→slot identity.
 *
 * This module is the one shared registration door for those paths. It
 * writes a real project_assets row via the visual-builds repository,
 * whose (project_id, checksum) dedupe makes registration idempotent:
 * re-running a build or re-editing a page returns the existing row
 * instead of duplicating it.
 *
 * project_assets.mission_id / build_id are NOT NULL foreign keys into the
 * visual-build pipeline. Agent materialization runs outside that
 * pipeline, so registrations anchor to a per-project anchor mission +
 * visual build, created once and reused (the same get-or-create pattern
 * the visual-build orchestrator uses when no mission is supplied). The
 * anchor rows are honestly labeled `agent-asset-registry` so they are
 * distinguishable from real visual builds. No schema change.
 *
 * Registration is best-effort BY CONTRACT: it never throws. A failure is
 * returned as a named error so the caller can surface it in its report —
 * a registration failure must never break a build, and must never be
 * silent either.
 */

import { buildCanonicalId } from "@/lib/assets/ids";
import { getSupabaseAdmin } from "@/lib/supabase";
import { createMission, listMissions } from "@/lib/missions/mission-repository";
import {
  createProjectAsset,
  createVisualBuild,
  listVisualBuilds,
} from "@/lib/visual-builds/repository";
import type {
  AssetInspection,
  AssetPlacement,
  VisualBuildBudget,
  VisualSourceType,
} from "@/lib/visual-builds/types";

export const ANCHOR_KIND = "agent-asset-registry";

const ZERO_BUDGET: VisualBuildBudget = {
  maxStockSearches: 0,
  maxGeneratedAssets: 0,
  maxImageGenerationCostCents: 0,
  maxVisionReviews: 0,
  maxRepairPasses: 0,
  timeoutSeconds: 1,
};

export interface RegisterProjectImageInput {
  sourceType: VisualSourceType;
  /** Provider that produced the image ("pexels", "openverse", ...). */
  provider: string;
  /** Original remote URL the bytes came from; null for workspace files. */
  originalUrl: string | null;
  /** Site path the pages reference (what was persisted in the workspace). */
  storedUrl: string;
  attribution?: string | null;
  license?: string | null;
  /** Slot keywords / search query that selected this image, when known. */
  query?: string | null;
  /** Inspection of the FINAL persisted bytes (sha256 checksum, dims). */
  inspection: AssetInspection;
  /** Where the image was placed (page, section, purpose, focal point). */
  placement: AssetPlacement;
}

export interface RegistrationResult {
  /** Canonical asset id ("project_asset:<uuid>") on success. */
  assetId: string | null;
  /** Raw project_assets row id on success. */
  rawId: string | null;
  /** Named failure on error; null on success. */
  error: string | null;
}

export interface ProjectImageRegistrar {
  register(input: RegisterProjectImageInput): Promise<RegistrationResult>;
}

interface AnchorIds {
  missionId: string;
  buildId: string;
}

/**
 * Create a registrar bound to one project/user. The anchor mission/build
 * is resolved lazily on first use and reused for the registrar's life —
 * create one registrar per build run / tool call, not per image.
 */
export function createProjectImageRegistrar(ctx: {
  projectId: string;
  userId: string;
  workspaceId?: string | null;
}): ProjectImageRegistrar {
  let anchorPromise: Promise<AnchorIds> | null = null;

  async function resolveAnchor(): Promise<AnchorIds> {
    const missions = await listMissions(ctx.projectId, ctx.userId);
    let mission = missions.find((m) => m.graph?.kind === ANCHOR_KIND);
    if (!mission) {
      mission = await createMission({
        projectId: ctx.projectId,
        userId: ctx.userId,
        name: "Site build asset registry",
        description:
          "Anchor mission for images materialized by Studio builds " +
          "(enrichment, stock search, asset inserts). Assets registered " +
          "here appear in the project's Media panel.",
        graph: { kind: ANCHOR_KIND, version: 1 },
      });
    }
    const builds = await listVisualBuilds(ctx.projectId);
    const existing = builds.find(
      (b) =>
        b.missionId === mission.id &&
        (b.request as Record<string, unknown> | null)?.origin === ANCHOR_KIND,
    );
    if (existing) return { missionId: mission.id, buildId: existing.id };
    const build = await createVisualBuild({
      projectId: ctx.projectId,
      missionId: mission.id,
      workspaceId: ctx.workspaceId ?? "",
      userId: ctx.userId,
      budget: ZERO_BUDGET,
      request: { origin: ANCHOR_KIND, version: 1 },
      status: "complete",
      summary: { origin: ANCHOR_KIND },
    });
    return { missionId: mission.id, buildId: build.id };
  }

  function anchor(): Promise<AnchorIds> {
    if (!anchorPromise) {
      anchorPromise = resolveAnchor().catch((err) => {
        // Do not cache a rejection: a later image in the same run may
        // succeed once a transient failure clears.
        anchorPromise = null;
        throw err;
      });
    }
    return anchorPromise;
  }

  return {
    async register(input: RegisterProjectImageInput): Promise<RegistrationResult> {
      try {
        if (!getSupabaseAdmin()) {
          return {
            assetId: null,
            rawId: null,
            error: "asset registration skipped: database is not configured",
          };
        }
        const { missionId, buildId } = await anchor();
        const inspection: AssetInspection = {
          ...input.inspection,
          placement: input.placement,
        };
        const asset = await createProjectAsset({
          projectId: ctx.projectId,
          missionId,
          buildId,
          userId: ctx.userId,
          sourceType: input.sourceType,
          provider: input.provider,
          originalUrl: input.originalUrl,
          storedUrl: input.storedUrl,
          bytes: input.inspection.bytes,
          checksum: input.inspection.checksum,
          contentType: input.inspection.contentType,
          attribution: input.attribution ?? null,
          license: input.license ?? null,
          query: input.query ?? null,
          sectionKey: input.placement.sectionKey,
          width: input.inspection.width,
          height: input.inspection.height,
          inspection,
          selected: true,
        });
        return {
          assetId: buildCanonicalId("project_asset", asset.id),
          rawId: asset.id,
          error: null,
        };
      } catch (err) {
        return {
          assetId: null,
          rawId: null,
          error: `asset registration failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    },
  };
}

/** One-shot convenience for tool handlers: register a single image. */
export async function registerProjectImageAsset(
  ctx: { projectId: string; userId: string; workspaceId?: string | null },
  input: RegisterProjectImageInput,
): Promise<RegistrationResult> {
  return createProjectImageRegistrar(ctx).register(input);
}
