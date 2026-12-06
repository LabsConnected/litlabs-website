/**
 * form-delivery-guard — pre-publish check for fake form delivery.
 *
 * A generated site shipped a contact form whose model-written handler
 * stored the submission in the VISITOR's browser localStorage (key
 * "qa_roofing_leads") while telling the visitor the request "has been
 * saved to our Leads inbox". Nothing reached the server, the owner
 * never saw the lead, and no check flagged it: the fabrication guard
 * scans copy, not form behaviour, and serve-time wiring can only own
 * the submit event of a real <form> — a script-driven capture that
 * never fires a platform submit (or never uses a <form> at all)
 * bypasses it.
 *
 * This guard is the build-time half of the fix. It deterministically
 * detects the two fake-capture shapes so the publish gate fails the
 * build with a clear message instead of shipping a form that lies:
 *
 *   1. Browser-storage lead capture — a script stores lead-shaped
 *      data (localStorage/sessionStorage key naming leads, enquiries,
 *      quotes, submissions, contacts, bookings…) in the visitor's
 *      browser. That is never a delivery mechanism: the owner cannot
 *      read another browser's storage, and the data dies with the tab.
 *   2. Script-intercepted form with no delivery anywhere — a form
 *      with no real action target whose submission is intercepted by
 *      an inline onsubmit or a submit listener, on a page containing
 *      no network call at all. The handler can only discard the
 *      submission or fake a confirmation.
 *
 * Legitimate delivery is never flagged: platform forms
 * (action="/api/forms/submit" — serve-time wiring owns those, inline
 * handlers included), external endpoints (Formspree and friends),
 * data-netlify forms, endpoint-attribute forms, deliberate GET forms,
 * and any page whose script actually posts somewhere (fetch/XHR/
 * sendBeacon) all pass.
 *
 * Pure: no I/O, no app imports. Safe to use on server or client.
 */

export interface FormDeliveryCheckFile {
  path: string;
  content: string;
}

export interface FormDeliveryViolation {
  /** Human section label — names what the user must fix. */
  section: string;
  /** Non-technical, user-facing message naming the section to fix. */
  message: string;
  /** File the fake capture was found in. */
  file: string;
  /** Short excerpt of the matched text (<= 140 chars). */
  matched: string;
}

export interface FormDeliveryCheckResult {
  ok: boolean;
  violations: FormDeliveryViolation[];
}

/** Text-bearing extensions we scan — same rule as the fabrication guard. */
const SCANNABLE_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".js",
  ".css",
  ".xml",
  ".svg",
  ".rss",
  ".webmanifest",
]);

function isScannable(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return false;
  return SCANNABLE_EXTENSIONS.has(path.slice(dot).toLowerCase());
}

/** Storage keys that name captured enquiries rather than UI state. */
const LEAD_KEY_PATTERN = /lead|enquir|inquir|quote|submission|contact|booking|estimate|signup|sign-up/i;

/** Short excerpt around the first occurrence of `needle` in `content`. */
function excerpt(content: string, needle: string, radius = 40): string {
  const idx = content.toLowerCase().indexOf(needle.toLowerCase());
  if (idx < 0) return needle.slice(0, 140);
  const start = Math.max(0, idx - radius);
  const end = Math.min(content.length, idx + needle.length + radius);
  const raw = (start > 0 ? "…" : "") + content.slice(start, end) + (end < content.length ? "…" : "");
  return raw.length > 140 ? raw.slice(0, 137) + "…" : raw;
}

function getFormAttr(tag: string, name: string): string | null {
  const m = new RegExp(`(?<![-\\w])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? "";
}

/**
 * True when a <form> already delivers somewhere real without any
 * script: the platform endpoint, an external URL, a site-relative
 * endpoint the host serves, an explicit endpoint attribute, or the
 * Netlify Forms convention. Mirrors the delivery-target semantics the
 * completeness judge and the serve-time wiring already use.
 */
function formHasRealTarget(tag: string): boolean {
  const action = getFormAttr(tag, "action")?.trim();
  if (action && action !== "#" && !/^javascript:/i.test(action)) return true;
  if (/(?<![-\w])data-(?:litt-)?form-endpoint\s*=\s*["'][^"']+["']/i.test(tag)) return true;
  if (/(?<![-\w])data-netlify\b/i.test(tag)) return true;
  return false;
}

/** Any network API anywhere in the file — the script may post the form itself. */
function pageHasNetworkCall(content: string): boolean {
  return (
    /\bfetch\s*\(/i.test(content) ||
    /\bXMLHttpRequest\b/i.test(content) ||
    /\bsendBeacon\s*\(/i.test(content)
  );
}

/**
 * Scan publishable files for fake form delivery.
 *
 * Returns `{ ok: true }` when no fake capture is found, otherwise one
 * violation per offending file per shape, each with a non-technical
 * message naming the section to fix.
 */
export function validateFormDelivery(input: {
  files: FormDeliveryCheckFile[];
}): FormDeliveryCheckResult {
  const violations: FormDeliveryViolation[] = [];

  for (const file of input.files ?? []) {
    if (!file || !isScannable(file.path)) continue;
    const content = file.content ?? "";
    if (!content) continue;

    // 1. Browser-storage lead capture. The key name is the evidence:
    //    UI state (theme, layout, drafts of the owner's own Studio)
    //    never names itself a lead/enquiry/quote/submission.
    const storageRe =
      /\b(?:localStorage|sessionStorage)\s*\.\s*setItem\s*\(\s*["'`]([^"'`]+)["'`]/g;
    let sm: RegExpExecArray | null;
    let storageFlagged = false;
    while ((sm = storageRe.exec(content)) !== null) {
      if (LEAD_KEY_PATTERN.test(sm[1])) {
        violations.push({
          section: "Contact form",
          message:
            `Your contact form saves enquiries in the visitor's own web browser (storage key "${sm[1]}") ` +
            `instead of sending them to you — you can never see enquiries stored on a visitor's device, ` +
            `and they are lost when the visitor closes the tab. Connect the form so submissions are ` +
            `delivered to your lead inbox, or remove the form before publishing.`,
          file: file.path,
          matched: excerpt(content, sm[0]),
        });
        storageFlagged = true;
        break;
      }
    }
    if (storageFlagged) continue;

    // 2. Script-intercepted form with no delivery anywhere on the page.
    //    Only HTML carries forms; a bare .js file's submit listener is
    //    judged with the page that loads it (shape 1 still applies).
    if (!/\.html?$/i.test(file.path)) continue;
    const formTags = [...content.matchAll(/<form\b[^>]*>/gi)].map((m) => m[0]);
    if (formTags.length === 0) continue;
    if (pageHasNetworkCall(content)) continue;

    const intercepted =
      formTags.some((tag) => /(?<![-\w])onsubmit\s*=/i.test(tag)) ||
      /addEventListener\s*\(\s*["']submit["']/i.test(content);
    if (!intercepted) continue;

    const undeliverable = formTags.filter((tag) => {
      const method = getFormAttr(tag, "method")?.toLowerCase() ?? null;
      if (method === "get") return false;
      return !formHasRealTarget(tag);
    });
    if (undeliverable.length > 0) {
      violations.push({
        section: "Contact form",
        message:
          `Your contact form is handled by a script on the page, but nothing on the page sends the ` +
          `submission anywhere — enquiries typed into it go nowhere, even if the page says they were ` +
          `sent. Connect the form so submissions are delivered to your lead inbox, or remove the ` +
          `form before publishing.`,
        file: file.path,
        matched: excerpt(content, undeliverable[0]),
      });
    }
  }

  return { ok: violations.length === 0, violations };
}
