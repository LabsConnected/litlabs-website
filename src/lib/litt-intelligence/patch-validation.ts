/**
 * Pre-approval validation for apply_patch tool inputs.
 *
 * The approval gate freezes tool inputs before the tool runs — so a patch
 * whose search string can never match (hallucinated file content,
 * unresolved template placeholders like `[PERSON_NAME]` or `{{brand}}`)
 * used to become an Approve/Reject card the user had to decline manually.
 * Validating before the pause turns a guaranteed failure into a
 * regeneration step: the loop feeds the error back to the model, which
 * re-reads the file and produces a patch that can actually apply.
 *
 * Kept deliberately narrow:
 *  - Placeholder detection only flags unambiguous templating tokens
 *    (moustaches and multi-word SCREAMING_SNAKE brackets) — never
 *    single-word brackets like [TODO], array syntax, or attribute names.
 *  - The search-vs-file check only flags strings that literally cannot
 *    match the current file — the same check applyPatch performs when it
 *    runs. A patch that can't apply is never a valid approval request.
 */

import type { WorkspaceTransport } from "./workspace-transport";
import { workspacePathError } from "./workspace-path";

/** `{{anything}}` — moustache/handlebars-style unresolved slots. */
const MOUSTACHE_TOKEN = /\{\{\s*[^}{]+\s*\}\}/;

/**
 * `[MULTI_WORD_SNAKE]` — bracketed all-caps tokens with at least one
 * underscore: [PERSON_NAME], [BRAND_NAME], [INSERT_HEADLINE_HERE].
 * Deliberately requires the underscore so [TODO], [OK], [WIP], [EOF] and
 * TypeScript tuple/index syntax stay legitimate.
 */
const SNAKE_BRACKET_TOKEN = /\[[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\]/;

/**
 * Single-word canonical redaction slots: [EMAIL], [PHONE], [ADDRESS].
 * These carry no underscore, so SNAKE_BRACKET_TOKEN cannot see them —
 * they are enumerated explicitly rather than widening the generic rule,
 * which keeps arbitrary single-word brackets ([TODO], [OK], [WIP],
 * array-style [A-Z] headers) legitimate.
 */
const SINGLE_WORD_REDACTION_TOKEN = /\[(?:EMAIL|PHONE|ADDRESS)\]/;

export const MAX_GENERATED_WRITE_BYTES = 32 * 1024;

/** Model-generated text writes are incremental; validate the full call before approval. */
export function generatedWriteChunkError(toolId: string, inputs: Record<string, unknown>): string | null {
  let textBytes = 0;
  if (toolId === "files.write" && typeof inputs.content === "string") {
    textBytes = Buffer.byteLength(inputs.content, "utf8");
  } else if (toolId === "apply_patch" && Array.isArray(inputs.patches)) {
    for (const patch of inputs.patches) {
      if (!patch || typeof patch !== "object") continue;
      if (typeof patch.search === "string") textBytes += Buffer.byteLength(patch.search, "utf8");
      if (typeof patch.replace === "string") textBytes += Buffer.byteLength(patch.replace, "utf8");
    }
  }
  if (textBytes <= MAX_GENERATED_WRITE_BYTES) return null;
  return `${toolId} exceeds the ${MAX_GENERATED_WRITE_BYTES}-byte generated chunk limit. No mutation was executed. Use a smaller coherent write, or re-read the current file and use one small exact patch per step. Do not repeat this call.`;
}

export function findPlaceholderToken(text: string): string | null {
  const moustache = text.match(MOUSTACHE_TOKEN);
  if (moustache) return moustache[0];
  const bracket = text.match(SNAKE_BRACKET_TOKEN);
  if (bracket) return bracket[0];
  const single = text.match(SINGLE_WORD_REDACTION_TOKEN);
  if (single) return single[0];
  return null;
}

/**
 * Matches <style> blocks that feed the Tailwind CSS v4 browser build
 * (<style type="text/tailwindcss">), tolerating attribute order, quoting
 * style, and case variations.
 */
const TAILWIND_STYLE_BLOCK_RE =
  /<style\b[^>]*\btype\s*=\s*(?:"text\/tailwindcss"|'text\/tailwindcss'|text\/tailwindcss(?=[\s>]))[^>]*>([\s\S]*?)<\/style\s*>/gi;

/**
 * The Tailwind v4 browser-build @import trap.
 *
 * The Tailwind CSS v4 browser build decides whether to auto-inject its core
 * import with a naive substring check over <style type="text/tailwindcss">
 * blocks: when the block contains ANY "@import" line, the default
 * `@import "tailwindcss"` is NOT prepended. A page whose block carries a
 * Google Fonts @import (or any other import) without also importing
 * tailwindcss gets a build that silently compiles ZERO utilities — all
 * content renders, completely unstyled, with no error anywhere.
 * Production evidence: the 2026-09-23 North Shore acceptance run.
 *
 * This mirrors the build's own check exactly: the build tests
 * `t.includes("@import")` (case-sensitive), so the lint flags a block whose
 * text contains "@import" but not "tailwindcss" (an explicit
 * `@import "tailwindcss";` in the block is the legitimate escape hatch).
 * Returns the offending @import line (truncated) for the remediation
 * message, or null when the content is clean.
 */
export function findTailwindImportTrap(content: string): string | null {
  if (typeof content !== "string") return null;
  TAILWIND_STYLE_BLOCK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TAILWIND_STYLE_BLOCK_RE.exec(content)) !== null) {
    const block = m[1] ?? "";
    if (block.includes("@import") && !block.toLowerCase().includes("tailwindcss")) {
      const line =
        block
          .split("\n")
          .find((l) => l.includes("@import"))
          ?.trim() ?? "@import";
      return line.slice(0, 160);
    }
  }
  return null;
}

/**
 * Model-facing remediation for the Tailwind @import trap. Shared by the
 * files.write and apply_patch validators so the builder gets the exact
 * fix either way the trap is introduced.
 */
export function tailwindImportTrapMessage(trap: string, path: string): string {
  return (
    `rejected: ${path} contains a <style type="text/tailwindcss"> block with ${JSON.stringify(trap)} ` +
    `but no @import "tailwindcss". The Tailwind v4 browser build silently compiles ZERO utilities when it ` +
    `sees any @import without tailwindcss — the page would render completely unstyled with no error. ` +
    `Load fonts with <link> tags in <head> (never @import inside the Tailwind block), or add ` +
    `@import "tailwindcss"; as the first line of the block, then rewrite the content.`
  );
}

/**
 * The Tailwind v3-theme-in-v4 trap (companion to the @import trap).
 *
 * @theme in the v4 browser build takes CSS custom properties
 * (`--color-primary: #a8ff2f;`), NOT the v3 config object
 * (`colors: { primary: '#a8ff2f' }, extend: { fontFamily: … }`). A block
 * containing v3-style keys throws CssSyntaxError ("Invalid declaration")
 * in the browser compiler and produces ZERO utilities — the same
 * fully-unstyled page as the @import trap. Production evidence: the
 * 2026-10-30 Grand Haven Roofing preview run.
 *
 * Detection: v3 config keys followed by `{`/`[` (object/array literal), or
 * a quoted/array value line whose key does not start with `--` (v3 writes
 * `primary: '#a8ff2f'` / `sans: ['Inter', 'sans-serif']`; v4 keys are all
 * `--*` custom properties). @-rules (@media, @keyframes) are ignored —
 * their lines never match the key shape.
 */

/** v3 theme/config keys that are invalid inside @theme when they open an
    object or array literal. */
const TAILWIND_V3_THEME_KEY_RE =
  /(?:^|[\s{,])(colors|extend|fontFamily|fontWeight|fontSize|lineHeight|letterSpacing|screens|spacing|borderRadius|borderWidth|boxShadow|keyframes|animation|backgroundImage|backgroundSize|gridTemplateColumns|gridTemplateRows|zIndex|transitionDuration|transitionTimingFunction|container|flexGrow|flexShrink|maxWidth|minWidth|maxHeight|minHeight)\s*:\s*[{[]/i;

/** v3-style property line: `key: 'value'` or `key: [...]` inside @theme
    where v4 only allows `--*` keys and @-rules. */
const TAILWIND_V3_THEME_PROP_RE = /^\s*[a-zA-Z][\w-]*\s*:\s*['"[]/m;

/**
 * Extract @theme blocks' inner text with brace matching, so nested rules
 * (@media, @keyframes) stay intact for depth-aware scanning.
 */
function themeBlocks(content: string): string[] {
  const blocks: string[] = [];
  const re = /@theme\b[^{]*\{/g;
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    for (; i < content.length && depth > 0; i++) {
      if (content[i] === "{") depth++;
      else if (content[i] === "}") depth--;
    }
    blocks.push(content.slice(start, i - 1));
    re.lastIndex = i;
  }
  return blocks;
}

/**
 * Returns the offending v3-syntax fragment (truncated) when a
 * <style type="text/tailwindcss"> block contains an @theme written as a
 * v3 config object, else null.
 *
 * Lines are scanned with brace depth: v3 config keys are invalid at ANY
 * depth, but the quoted-value property check only applies at the block's
 * top level (depth 0) — declarations inside nested @keyframes/@media
 * bodies are legitimate CSS and must not false-positive.
 */
export function findTailwindThemeV3Config(content: string): string | null {
  if (typeof content !== "string") return null;
  TAILWIND_STYLE_BLOCK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TAILWIND_STYLE_BLOCK_RE.exec(content)) !== null) {
    for (const block of themeBlocks(m[1] ?? "")) {
      let depth = 0;
      for (const line of block.split("\n")) {
        const keyMatch = line.match(TAILWIND_V3_THEME_KEY_RE);
        if (keyMatch) return (keyMatch[0].trim()).slice(0, 120);
        if (depth === 0) {
          const propMatch = line.match(TAILWIND_V3_THEME_PROP_RE);
          if (propMatch) return (propMatch[0].trim()).slice(0, 120);
        }
        for (const ch of line) {
          if (ch === "{") depth++;
          else if (ch === "}") depth--;
        }
      }
    }
  }
  return null;
}

/** Model-facing remediation for the v3-theme trap. */
export function tailwindThemeConfigMessage(offender: string, path: string): string {
  return (
    `rejected: ${path} contains a <style type="text/tailwindcss"> block whose @theme uses v3 config ` +
    `syntax (${JSON.stringify(offender)}). The Tailwind v4 browser build takes CSS custom properties inside ` +
    `@theme, not a config object — it throws CssSyntaxError and compiles ZERO utilities, so the page renders ` +
    `completely unstyled. Write tokens as variables, e.g. @theme { --color-primary: #a8ff2f; ` +
    `--font-sans: "Inter", sans-serif; }, then use them via utilities (bg-primary, font-sans). ` +
    `Never use colors/extend/fontFamily objects inside @theme.`
  );
}

/**
 * Enforcement-floor guard for the two Tailwind v4 browser-build traps.
 * Returns the model-facing error for the first trap found (import trap
 * takes precedence — it suppresses the whole build including @theme),
 * else null. Handler-level checks matter because the agent-loop gate is
 * not the only path into a mutation — /api/litt/tools/execute and resumed
 * approvals reach the same handlers without re-running the loop's
 * pre-approval validation.
 */
export function tailwindViolation(value: unknown, label: string): string | null {
  if (typeof value !== "string") return null;
  const trap = findTailwindImportTrap(value);
  if (trap) return tailwindImportTrapMessage(trap, label);
  const v3Theme = findTailwindThemeV3Config(value);
  if (v3Theme) return tailwindThemeConfigMessage(v3Theme, label);
  return null;
}

/**
 * Simulated applyPatch result — applies each search/replace to
 * already-read content with the executor's semantics (ordered,
 * first-match `String.replace`, every search must match the text left
 * by the previous patch). Returns the resulting file text, or null when
 * a search can't match — the executor throws before writing anything in
 * that case, so there is no resulting file to check.
 *
 * Needed because tailwindViolation scans for complete
 * <style type="text/tailwindcss"> blocks: a partial replace inside an
 * EXISTING block never carries the block in its own text, so the
 * per-replace scan can't see v3 syntax smuggled into @theme — only the
 * post-patch file reveals it.
 */
export function simulatePatchResult(
  content: string,
  patches: Array<{ search?: unknown; replace?: unknown }>,
): string | null {
  let updated = content;
  for (const patch of patches) {
    const search = patch?.search;
    const replace = patch?.replace;
    if (typeof search !== "string" || typeof replace !== "string") return null;
    if (!updated.includes(search)) return null;
    updated = updated.replace(search, replace);
  }
  return updated;
}

/**
 * Enforcement-floor guard for mutation handlers. Returns an error string
 * when `value` carries an unresolved placeholder, else null. Handler-level
 * checks matter because the agent-loop gate is not the only path into a
 * mutation — /api/litt/tools/execute and resumed approvals reach the same
 * handlers without re-running the loop's pre-approval validation.
 */
export function placeholderViolation(value: unknown, field: string): string | null {
  if (typeof value !== "string") return null;
  const token = findPlaceholderToken(value);
  if (!token) return null;
  return `rejected: ${field} contains an unresolved placeholder ${JSON.stringify(token)}. ` +
    `Template slots never belong in mutations — use the literal text.`;
}

export interface ApplyPatchInputs {
  path?: unknown;
  patches?: unknown;
}

export interface FilesWriteInputs {
  path?: unknown;
  content?: unknown;
}

/**
 * Re-read the file after a rejected patch and give the model the exact
 * current content. This is an internal tool-result instruction, not chat
 * output. It prevents a blind second patch against stale or hallucinated
 * context and offers files.write as the safe full-file fallback.
 */
export async function buildPatchRecoveryMessage(
  inputs: ApplyPatchInputs,
  transport: WorkspaceTransport,
  validationError: string,
  attempt: number,
): Promise<string> {
  const path = typeof inputs.path === "string" ? inputs.path : "the requested file";
  try {
    const { content } = await transport.readFile(path);
    const bounded = content.length > 16_000
      ? `${content.slice(0, 16_000)}\n[content truncated; use files.read before retrying]`
      : content;
    return (
      `${validationError}\n\n` +
      `SAFE PATCH RECOVERY ATTEMPT ${attempt}: The file was re-read from disk. ` +
      `Do not repeat the rejected patch. Either use files.write with the complete ` +
      `literal contents, or use apply_patch with search text copied exactly from ` +
      `CURRENT FILE CONTENT below. Use a SHORT search string (5-15 words or one ` +
      `tag) that appears exactly once — long search strings are easy to mistype.\n\n` +
      `CURRENT FILE CONTENT (${path}):\n${bounded}`
    );
  } catch (readError) {
    return (
      `${validationError}\n\n` +
      `SAFE PATCH RECOVERY ATTEMPT ${attempt}: A fresh read of ${path} failed ` +
      `(${readError instanceof Error ? readError.message : String(readError)}). ` +
      `Do not guess or repeat the patch; no mutation was executed.`
    );
  }
}

/**
 * The files.write counterpart of buildPatchRecoveryMessage: re-read
 * the target after a rejected write and give the model the exact
 * current content, so the recovery is a patch derived from disk truth
 * (or a deliberate declared overwrite) instead of a blind second
 * regeneration. This is an internal tool-result instruction, not chat
 * output.
 */
export async function buildFilesWriteRecoveryMessage(
  inputs: FilesWriteInputs,
  transport: WorkspaceTransport,
  validationError: string,
  attempt: number,
): Promise<string> {
  const path = typeof inputs.path === "string" ? inputs.path : "the requested file";
  // Focused correction, not the full recovery dump (2026-12-17): a
  // placeholder-token leak is not a case where the model needs ground
  // truth to derive a patch — the fix is one substitution, not a diff
  // against disk content. Live evidence the same day: after a correctly
  // caught placeholder bounce, the model answered the ~16KB
  // CURRENT FILE CONTENT dump below (often just the blank starter
  // scaffold for a genuinely new page) with three empty, tool-call-free
  // retries in a row instead of recovering — the dump was noise, not
  // help, for this failure shape.
  if (/unresolved placeholder/i.test(validationError)) {
    const content = typeof inputs.content === "string" ? inputs.content : "";
    const { assessArchetypeHtml } = await import("./archetype-gate");
    if (assessArchetypeHtml(content).isFullPage) {
      // A hand-written full HTML page is exactly what site.compose exists
      // to avoid generating free-form — reuse the deterministic composer
      // instead of asking for a third attempt at hand-written HTML.
      return (
        `${validationError}\n\n` +
        "Do not retry files.write for this page. Emit ONE site.compose call instead — give it a real " +
        "title for this request and real section copy; site.compose builds the styled page " +
        "deterministically from that small plan, so there is no HTML to hand-write or get wrong."
      );
    }
    return (
      `${validationError}\n\n` +
      `Re-emit files.write for ${path} now with the placeholder replaced by real content for this ` +
      "specific request. Do not re-read the file and do not change anything else."
    );
  }
  try {
    const { content } = await transport.readFile(path);
    const bounded = content.length > 16_000
      ? `${content.slice(0, 16_000)}\n[content truncated; use files.read before retrying]`
      : content;
    return (
      `${validationError}\n\n` +
      `SAFE WRITE RECOVERY ATTEMPT ${attempt}: The file was re-read from disk. ` +
      `Do not repeat the rejected write. Either use apply_patch with search text copied exactly from ` +
      `CURRENT FILE CONTENT below, or use files.write with the complete corrected contents ` +
      `(declare "allowOverwrite": true only if replacing the whole page is the intent). ` +
      `For large files, patch one small section at a time rather than rewriting the entire file. ` +
      `Use a SHORT search string (5-15 words or one tag) that appears exactly once — long search strings ` +
      `are easy to mistype.\n\n` +
      `CURRENT FILE CONTENT (${path}):\n${bounded}`
    );
  } catch (readError) {
    return (
      `${validationError}\n\n` +
      `SAFE WRITE RECOVERY ATTEMPT ${attempt}: A fresh read of ${path} failed ` +
      `(${readError instanceof Error ? readError.message : String(readError)}). ` +
      `Do not guess or repeat the write; no mutation was executed.`
    );
  }
}

/**
 * Validate apply_patch inputs before they reach the approval gate.
 *
 * Returns a model-facing error message when the patch is provably
 * invalid — the caller feeds it back as a tool result so the model
 * regenerates instead of pausing. Returns null when the patch can apply.
 */
export async function validateApplyPatchInputs(
  inputs: ApplyPatchInputs,
  transport: WorkspaceTransport,
): Promise<string | null> {
  const path = typeof inputs.path === "string" ? inputs.path : null;
  const patches = Array.isArray(inputs.patches)
    ? (inputs.patches as Array<{ search?: unknown; replace?: unknown }>)
    : null;

  if (!path || !patches || patches.length === 0) {
    return "apply_patch requires a target path and a non-empty patches[] array — re-read the file and generate a concrete patch.";
  }

  const pathError = workspacePathError(path);
  if (pathError) return `apply_patch rejected: ${pathError}.`;

  // 1. Lexical placeholder scan — covers both search and replace so a
  //    patch can't smuggle template slots into the file either direction.
  // 1b. Tailwind @import trap — a patch can introduce the trap just as
  //     easily as a full write, so replace text gets the same check.
  for (let i = 0; i < patches.length; i++) {
    const tailwind = tailwindViolation(patches[i]?.replace, path);
    if (tailwind) {
      return `apply_patch ${tailwind} (introduced by patch ${i + 1}).`;
    }
  }
  for (let i = 0; i < patches.length; i++) {
    const patch = patches[i];
    for (const field of ["search", "replace"] as const) {
      const value = patch?.[field];
      if (typeof value !== "string") continue;
      const token = findPlaceholderToken(value);
      if (token) {
        return (
          `apply_patch rejected: patch ${i + 1} ${field} contains an unresolved placeholder ${JSON.stringify(token)}. ` +
          `Placeholders can never match real file content. Re-read ${path} and generate the patch with the literal text.`
        );
      }
    }
  }

  // 2. Search-vs-file check — every search string must exist verbatim in
  //    the target file, which is exactly what the patch executor requires.
  let content: string;
  try {
    ({ content } = await transport.readFile(path));
  } catch {
    return `apply_patch rejected: could not read ${path} to validate the patch. Re-read the file with read_file, then generate a patch against its real content.`;
  }

  for (let i = 0; i < patches.length; i++) {
    const search = patches[i]?.search;
    if (typeof search !== "string" || search.length === 0) {
      return `apply_patch rejected: patch ${i + 1} is missing a non-empty search string. Re-read ${path} and generate a concrete patch.`;
    }
    if (!content.includes(search)) {
      return (
        `apply_patch rejected: the search text in patch ${i + 1} does not appear in ${path} ` +
        `(starts with ${JSON.stringify(search.slice(0, 80))}). The patch cannot apply as written — ` +
        `re-read ${path} to get the exact current content, then retry with the literal text.`
      );
    }
  }

  // 3. Resulting-file Tailwind check — the per-replace scan above only
  //    sees complete <style type="text/tailwindcss"> blocks inside the
  //    patch text, so a partial edit inside an EXISTING block (e.g.
  //    replacing `--color-primary: …` with `colors: { primary: … }`)
  //    would slip v3 config syntax into @theme and leave the page
  //    unstyled. Validate the file as it will exist after the patch.
  const resulting = simulatePatchResult(content, patches);
  if (resulting !== null) {
    const tailwind = tailwindViolation(resulting, path);
    if (tailwind) {
      return `apply_patch ${tailwind}`;
    }
  }

  return null;
}

/**
 * Structural styling markers — the SHAPE of the page's presentation
 * (style blocks, stylesheet links, class/style attributes, media
 * queries, fonts, semantic layout), not its VALUES. A legitimate
 * theme change alters colors but keeps these; a destructive rewrite
 * drops most of them.
 */
function stylingSignature(html: string): Set<string> {
  const sig = new Set<string>();
  const count = (re: RegExp) => (html.match(re) ?? []).length;
  if (/<style[\s>]/i.test(html)) sig.add("style-tag");
  if (/rel\s*=\s*["']?stylesheet/i.test(html)) sig.add("stylesheet-link");
  if (count(/class\s*=/gi) >= 2) sig.add("class-attrs");
  if (/style\s*=\s*["']/i.test(html)) sig.add("inline-style");
  if (/@media/i.test(html)) sig.add("media-query");
  if (/--[\w-]+\s*:/i.test(html)) sig.add("css-vars");
  if (/font(-family)?\s*[:=]|font-(family|sans|serif|mono)/i.test(html)) sig.add("font");
  if (/<script[\s>]/i.test(html)) sig.add("script");
  if (/<(header|nav|main|section|footer|article|aside)[\s>]/i.test(html)) sig.add("semantic-layout");
  if (/@tailwind|tailwind/i.test(html)) sig.add("tailwind");
  return sig;
}

/**
 * Returns a refusal message when `next` destructively rewrites `prev`
 * (strips most of its structural styling), else null. Only meaningful
 * when prev was actually styled — a signature below the floor is an
 * already-plain file where rewriting is harmless.
 */
export function destructiveRewriteViolation(prev: string, next: string): string | null {
  const prevSig = stylingSignature(prev);
  if (prevSig.size < 3) return null;
  let kept = 0;
  for (const marker of prevSig) {
    if (stylingSignature(next).has(marker)) kept += 1;
  }
  const retention = kept / prevSig.size;
  if (retention >= 0.4) return null;
  const lost = [...prevSig].filter((m) => !stylingSignature(next).has(m)).join(", ");
  return (
    `Refusing this full-file rewrite: it removes the existing page structure/styling ` +
    `(${lost}). The file already exists — do NOT emit files.write for it. ` +
    `Emit apply_patch instead: set path to this file and patches to a list of ` +
    `{search, replace} pairs where each search is an exact substring copied ` +
    `verbatim from the current file content and replace is that same substring ` +
    `with only the requested change applied.`
  );
}

/**
 * Fraction of the existing file's substantive lines (trimmed, ≥3 chars,
 * deduped) that survive verbatim in the proposed content — the
 * measurable difference between an edit-style rewrite (derived from the
 * current file) and a blind regeneration (new copy throughout).
 */
export function contentLineRetention(prev: string, next: string): number {
  const lines = new Set(
    prev
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length >= 3),
  );
  if (lines.size === 0) return 1;
  let kept = 0;
  for (const line of lines) {
    if (next.includes(line)) kept += 1;
  }
  return kept / lines.size;
}

/**
 * Full-overwrite gate (all lanes since ACC-01 F2; originally the local
 * small lane, where it was first proven). A 1.5B-class model answers
 * "change the footer text" by regenerating the whole document — and drops
 * the requested text (confirmed live: an 11KB rewrite landed with the edit
 * silently missing). Structural styling guards can't detect a missing
 * edit, so overwriting an existing real page must be an explicit choice:
 * refuse unless the call declared `allowOverwrite: true`, and steer the
 * retry to apply_patch. Applies to files.write AND site.compose — a
 * recompose over an existing page is the same destructive overwrite.
 * Returns null for new files, non-HTML targets, the replaceable
 * LITT-WELCOME-SCREEN scaffold, declared overwrites, empty existing
 * files, and edit-style rewrites that preserve most of the existing
 * file's substantive lines (contentLineRetention >= 0.5 — the
 * patch-recovery fallback's shape, never a blind regeneration's).
 */
export async function existingPageOverwriteError(
  inputs: { path?: unknown; allowOverwrite?: unknown },
  transport: WorkspaceTransport,
): Promise<string | null> {
  if (inputs.allowOverwrite === true) return null;
  // site.compose defaults an absent path to index.html at write time —
  // resolve the same default here or that call would skip the gate.
  const path = typeof inputs.path === "string" && inputs.path.trim() ? inputs.path.trim() : "index.html";
  if (!/\.x?html?$/i.test(path)) return null;
  let prev: string;
  try {
    ({ content: prev } = await transport.readFile(path));
  } catch {
    return null; // Unreadable target = a new file — nothing to preserve.
  }
  if (prev.includes("LITT-WELCOME-SCREEN")) return null;
  // An empty (or whitespace-only) existing file holds nothing to
  // preserve — the first real write into it is a creation, not an
  // overwrite. (Matters now that the gate runs on every lane: a
  // user-created empty index.html must not demand allowOverwrite.)
  if (!prev.trim()) return null;
  // A tag-less existing file is not a page document — there is no page
  // structure or styled content for an overwrite to destroy, so the
  // gate does not engage (placeholder text files, stub contents).
  if (!/<[a-z][\s\S]*?>/i.test(prev)) return null;
  // A provably destructive rewrite (structure/styling stripped) is owned by
  // the merge-or-refuse path in handleFilesWrite — refusing here would
  // preempt a repairable merge that is supposed to land.
  if (
    typeof (inputs as { content?: unknown }).content === "string" &&
    destructiveRewriteViolation(prev, (inputs as { content: string }).content)
  ) {
    return null;
  }
  // An edit-style rewrite is not a blind regeneration: when the new
  // content preserves most of the existing file's substantive lines,
  // the write was derived from the current file (the patch-recovery
  // fallback writes exactly this shape — the full current content with
  // the edit applied — and a rewrite of identical content is a no-op).
  // The ACC-01 failure this gate stops shares almost nothing with the
  // page it replaced: new brand, new copy, every real line gone.
  const nextContent = (inputs as { content?: unknown }).content;
  if (typeof nextContent === "string" && contentLineRetention(prev, nextContent) >= 0.5) {
    return null;
  }
  return (
    `Refused: ${path} already exists — a full-file overwrite is not the edit path. ` +
    `Emit apply_patch instead: patches is a list of {search, replace} pairs where each ` +
    `search is an exact substring copied verbatim from the current file content ` +
    `(files.read the file first if you have not), and replace is that same substring ` +
    `with ONLY the requested change applied. Retry this write with "allowOverwrite": true ` +
    `ONLY if the user explicitly asked for the whole page to be rebuilt.`
  );
}

/**
 * Validate files.write inputs before they reach the approval gate.
 *
 * A full-file write has no search string to verify — the only provable
 * defect is an unresolved template placeholder embedded in the content
 * itself. Production evidence: a rewrite of index.html shipped
 * `<title>[PERSON_NAME] — Premium Coffee Roasters</title>` because the
 * model substituted a template slot for the literal brand name, and the
 * apply_patch-only guard never saw it. The approval gate freezes inputs,
 * so a placeholder write can only persist the token verbatim.
 *
 * The full-overwrite gate lives in existingPageOverwriteError — the
 * loop applies it to files.write and site.compose separately (it needs
 * the workspace transport).
 */
export function validateFilesWriteInputs(inputs: FilesWriteInputs): string | null {
  const path = typeof inputs.path === "string" ? inputs.path : null;
  const content = typeof inputs.content === "string" ? inputs.content : null;

  if (!path || content === null) {
    return "files.write requires a target path and string content — re-read the file and generate the full content.";
  }

  const pathError = workspacePathError(path);
  if (pathError) return `files.write rejected: ${pathError}.`;

  const token = findPlaceholderToken(content);
  if (token) {
    return (
      `files.write rejected: content for ${path} contains an unresolved placeholder ${JSON.stringify(token)}. ` +
      `Template slots never belong in produced file content — write the literal text for ${path}.`
    );
  }

  const tailwind = tailwindViolation(content, path);
  if (tailwind) {
    return `files.write ${tailwind}`;
  }

  return null;
}
