/**
 * Form fields the user's own brief explicitly names (Larry,
 * 2026-12-18).
 *
 * The booking-form defect from the Dec 18 live rerun: the brief asked
 * for "a booking form with name, phone, dog breed, and preferred
 * date", and the built form shipped name, phone, email, pet name,
 * service, preferred date, notes — every brief-named field except the
 * dog breed. Two causes: nothing in the plan path read the brief's
 * field list (the deterministic composer hardcoded its fields, and a
 * model's list was never checked against the brief), and repair's
 * field canonicalization collapsed "breed" into "pet", renaming the
 * breed field to "Pet name" and merging it away.
 *
 * This parser is the one place that reads the brief's field words,
 * the form-fields sibling of brief-sections.ts. Callers apply the
 * same rule as sections and design: fields the brief explicitly names
 * must be present in the form, under the brief's own labels; a brief
 * that names no form fields leaves the caller's existing defaults
 * untouched (null, not an empty list).
 */

export interface BriefFormField {
  /** Plan field name (snake_case), as site-compose renders it. */
  name: string;
  /** The label the brief's own wording implies. */
  label: string;
  type: "text" | "tel" | "email" | "date" | "time" | "textarea";
  required?: boolean;
}

/**
 * One named field in the brief's list, in the vocabulary a customer
 * actually types. Ordered: the first matcher that hits a list chunk
 * wins, so specific phrases ("dog breed", "pet name", "preferred
 * date") are checked before the generic words they contain ("breed"
 * before "pet"/"name", "preferred date" before "date").
 */
const FIELD_MATCHERS: Array<{
  test: RegExp;
  field: BriefFormField;
}> = [
  { test: /\bbreed\b/, field: { name: "dog_breed", label: "Dog breed", type: "text" } },
  { test: /\bpet'?s?\s+name\b|\bdog'?s?\s+name\b|\bpet\s+name\b/, field: { name: "pet_name", label: "Pet name", type: "text" } },
  { test: /\be-?mail\b/, field: { name: "email", label: "Email", type: "email" } },
  { test: /\bphone\b|\btelephone\b|\bcell\b|\bmobile\b/, field: { name: "phone", label: "Phone", type: "tel", required: true } },
  { test: /\bpreferred\s+date\b/, field: { name: "date", label: "Preferred date", type: "date" } },
  { test: /\bdate\b/, field: { name: "date", label: "Date", type: "date" } },
  { test: /\btime\b/, field: { name: "time", label: "Time", type: "time" } },
  { test: /\bservice\b|\btreatment\b|\bpackage\b/, field: { name: "service", label: "Service", type: "text" } },
  { test: /\baddress\b/, field: { name: "address", label: "Address", type: "text" } },
  { test: /\bnotes?\b|\bdetails\b|\bcomments?\b/, field: { name: "notes", label: "Notes", type: "textarea" } },
  { test: /\bmessage\b/, field: { name: "notes", label: "Message", type: "textarea" } },
  { test: /\bname\b/, field: { name: "name", label: "Name", type: "text", required: true } },
];

/**
 * Read the fields a brief explicitly names for its form ("a booking
 * form with name, phone, dog breed, and preferred date"). Returns the
 * fields in brief order, or null when the brief names no form fields
 * at all — callers keep their current defaults byte for byte then.
 * Deliberately literal: only a "form … with …" clause is read, and
 * only chunks matching a known field word become fields.
 */
export function formFieldsFromBrief(text: string): BriefFormField[] | null {
  if (!text) return null;
  const clause = text.match(
    /\bform\b[^.]*?\bwith\b\s+([^.]+)/i,
  )?.[1];
  if (!clause) return null;
  const chunks = clause
    .split(/,|\band\b/i)
    .map((c) => c.trim().toLowerCase())
    .filter(Boolean);
  const fields: BriefFormField[] = [];
  const seen = new Set<string>();
  for (const chunk of chunks) {
    const hit = FIELD_MATCHERS.find((m) => m.test.test(chunk));
    if (!hit || seen.has(hit.field.name)) continue;
    seen.add(hit.field.name);
    fields.push({ ...hit.field });
  }
  return fields.length ? fields : null;
}
