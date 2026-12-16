/**
 * Build-quality publish gate — the build's mandatory quality verdict,
 * wired into the deploy path (FR-060 / FR-007, 2026-12-05).
 *
 * Root cause this closes: the quality verdict lived only inside the
 * build run. The agent loop's read-back judges (header/nav, design
 * contract, image topics) settle a build honestly failed, and the
 * launch flow refuses to carry a failed or unverified build to deploy
 * approval — but nothing persisted or re-checked that verdict at
 * publish time, and the deploy path (`deployUserProject` /
 * netlify deploy) consulted only the fabrication gate. A user (or a
 * resumed run) could therefore publish, minutes later and through a
 * different door, a site whose build had just failed its quality
 * checks, and the deploy reported success. Observed live on staging
 * 2026-12-05: a roofing build whose own verdict was "did not pass its
 * quality checks" published successfully with off-topic images.
 *
 * The fix evaluates the verdict where the artifact is final: this
 * gate re-runs the SAME deterministic read-back judges the build
 * settles on, over the exact files being published. Same judges, same
 * evidence rules, same bar — the verdict can no longer be lost
 * between the build door and the publish door, and edits made after
 * the build are judged as they actually ship.
 *
 * Evidence discipline (inherited from the judges, not reinvented):
 * - A judge that does not apply (no full page, no image descriptors,
 *   no recorded topic pack) renders no opinion and does not block —
 *   an unknown is never dressed up as a pass OR a fail here.
 * - A judge that applies and finds violations blocks the publish,
 *   with the violations named in plain language.
 *
 * Known limits (recorded on FR-060 / FR-007, not hidden):
 * - The launch flow's browser visual inspection (PR #1217's
 *   VISUALLY_UNVERIFIED / VISUAL_VERIFICATION_INCOMPLETE) is a
 *   per-run verdict that needs a served preview and a browser
 *   capture; it is not persisted per project and cannot be re-run
 *   inside the deploy call. A build that failed ONLY that inspection
 *   while passing every deterministic judge is not caught here —
 *   persisting the launch-flow verdict per project is the follow-up.
 * - These judges read text (slot keywords, alt text, declared
 *   styles), not pixels. A resolved photo whose content is wrong
 *   while its descriptors are on-topic — and any watermark burned
 *   into an image — is invisible to them. Pixel-level verification
 *   of resolved images is a separate, larger capability.
 */

import { checkHeaderNav } from "../litt-intelligence/rendered-layout";
import { checkDesignContract } from "../litt-intelligence/design-contract";
import { checkImageTopics } from "../litt-intelligence/image-topic-check";
import { loadProjectDesignSpec } from "../litt-intelligence/design-spec-flow";
import { assessFullLoveHtml } from "../litt-intelligence/full-love";
import { getPack } from "../litt-intelligence/topic-packs";
import type { PublishGateInput, PublishGateResult } from "./publish-gates";
import {
  validateHtmlImageBlueprint,
  validateStampedRenderedChecks,
} from "../studio/image-blueprint";

export const BUILD_QUALITY_GATE_NAME = "build-quality-checks";

interface JudgedViolation {
  path: string;
  detail: string;
}

const MAX_LISTED_VIOLATIONS = 3;

function violationLines(violations: JudgedViolation[]): string {
  const listed = violations.slice(0, MAX_LISTED_VIOLATIONS);
  const lines = listed.map((v) => `- In ${v.path}: ${v.detail}.`);
  if (violations.length > listed.length) {
    lines.push(`- …and ${violations.length - listed.length} more like these.`);
  }
  return lines.join("\n");
}

function section(heading: string, violations: JudgedViolation[]): string {
  return `${heading}\n${violationLines(violations)}`;
}

/**
 * Run the build's deterministic quality judges over the publishable
 * files. Exported separately from the registry so tests (and any
 * future caller) can run the gate without registry state.
 */
export async function runBuildQualityGate(
  input: PublishGateInput,
): Promise<PublishGateResult> {
  const pass: PublishGateResult = { ok: true, failedGates: [], message: "" };

  const htmlPaths = input.files
    .map((f) => f.path)
    .filter((p) => /\.html?$/i.test(p.trim()));
  if (htmlPaths.length === 0) return pass;

  // The judges read through a readFile callback (they were built for
  // workspace transports); here the artifact itself is the source —
  // what is judged is exactly what would be published.
  const byPath = new Map<string, string>();
  for (const f of input.files) {
    byPath.set(f.path.replace(/\\/g, "/").replace(/^\/+/, ""), f.content);
  }
  const readFile = async (path: string): Promise<{ content: string }> => {
    const content = byPath.get(path.replace(/\\/g, "/").replace(/^\/+/, ""));
    if (content === undefined) {
      throw new Error(`not in publishable artifact: ${path}`);
    }
    return { content };
  };

  const spec = await loadProjectDesignSpec(input.projectId, input.userId);
  const pack = spec?.businessCategory ? getPack(spec.businessCategory) ?? null : null;

  const sections: string[] = [];

  const headerCheck = await checkHeaderNav({
    candidatePaths: htmlPaths,
    readFile,
    navPattern: spec?.navPattern,
  });
  if (headerCheck.applies && headerCheck.violations.length > 0) {
    sections.push(
      section(
        "The top bar (header) does not meet the header standard — one clean row, a logo, readable links, and exactly one main action button:",
        headerCheck.violations,
      ),
    );
  }

  const contractCheck = await checkDesignContract({
    candidatePaths: htmlPaths,
    readFile,
  });
  if (contractCheck.applies && contractCheck.violations.length > 0) {
    sections.push(
      section(
        "The page breaks the shared design rules (consistent spacing, type, corners and shadows):",
        contractCheck.violations,
      ),
    );
  }

  if (pack) {
    const topicCheck = await checkImageTopics({
      candidatePaths: htmlPaths,
      readFile,
      pack,
    });
    if (topicCheck.applies && topicCheck.violations.length > 0) {
      sections.push(
        section(
          "An image on the page does not belong to this business's topic:",
          topicCheck.violations,
        ),
      );
    }
  }

  // Image blueprint (2026-12-16): the exact artifact being
  // published is re-judged — duplicate/foreign slots, a partial
  // blueprint, or stamped rendered evidence that does not satisfy
  // the screenshot contract block the publish. A page with no
  // blueprint and no stamped evidence renders no opinion here
  // (legacy pages); builder/placement output always stamps.
  {
    const gaps: JudgedViolation[] = [];
    for (const path of htmlPaths) {
      const content = byPath.get(path.replace(/\\/g, "/").replace(/^\/+/, "")) ?? "";
      for (const e of validateHtmlImageBlueprint(input.projectId, content)) {
        gaps.push({ path, detail: `image blueprint: ${e}` });
      }
      for (const e of validateStampedRenderedChecks(input.projectId, content)) {
        gaps.push({ path, detail: `rendered screenshot check: ${e}` });
      }
    }
    if (gaps.length) {
      sections.push(
        section(
          "An image on the page does not carry a valid project image blueprint (page, section, purpose, aspect, focal point, source) or its rendered screenshot check does not pass:",
          gaps,
        ),
      );
    }
  }

  if (pack) {
    const gaps: JudgedViolation[] = [];
    for (const path of htmlPaths) {
      const content = byPath.get(path.replace(/\\/g, "/").replace(/^\/+/, "")) ?? "";
      for (const g of assessFullLoveHtml(content)) gaps.push({ path, detail: g });
    }
    if (gaps.length) sections.push(section("The page is below Larry's full-love build standard (sticky header/mobile menu, photo hero, 6+ services, gallery, how, why, area, FAQ, quote form, footer, real photos rendering in preview):", gaps));
  }
  if (sections.length === 0) return pass;

  return {
    ok: false,
    failedGates: [BUILD_QUALITY_GATE_NAME],
    message:
      "This site did not pass its quality checks, so it can't be published yet. " +
      "Publishing it now would put a page live that the build itself already judged not finished.\n\n" +
      sections.join("\n\n") +
      "\n\nAsk LiTT to fix these problems and finish the build, then publish again.",
  };
}
