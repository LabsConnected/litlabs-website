/**
 * Serve-time form wiring — wirePublishedForms.
 *
 * Published pages are static snapshots; the deployment id only exists
 * once the deploy is created, so forms are connected to the platform
 * form backend (POST /api/forms/submit) at serve time. These tests pin
 * the contract:
 *   - platform forms get their empty deploymentId filled
 *   - free-hand forms with no working on-host target get wired
 *   - a form already carrying a real deployment id is never rewritten
 *   - external / owner-configured / GET forms are never hijacked
 *   - the submit upgrade script is injected once, only when needed
 *
 * Run: npx vitest run src/lib/deployments/form-wiring.test.ts
 */

import { describe, it, expect } from "vitest";
import { wirePublishedForms } from "./form-wiring";

const DEP = "dep_abc123";
const page = (body: string) =>
  `<!DOCTYPE html><html><head><title>Shop</title></head><body>${body}</body></html>`;

describe("wirePublishedForms — platform forms", () => {
  it("fills the empty deploymentId on a compose/canvas platform form", () => {
    const html = page(
      `<form class="litt-form" action="/api/forms/submit" method="post" data-litt-form="1" data-litt-form-name="contact">` +
        `<input type="hidden" name="deploymentId" value="">` +
        `<input type="text" name="website" value="">` +
        `<label>Email<input type="email" name="email" required></label>` +
        `<button type="submit">Send</button></form>`,
    );
    const out = wirePublishedForms(html, DEP);
    expect(out).toContain(`name="deploymentId" value="${DEP}"`);
    expect(out).not.toContain('name="deploymentId" value=""');
    // Honeypot already present — not duplicated.
    expect(out.match(/name="website"/g)).toHaveLength(1);
    // No submit script in the source page — the upgrade script is added.
    expect(out).toContain('querySelectorAll("form[data-litt-form]")');
  });

  it("never overwrites a deployment id a form already carries", () => {
    const html = page(
      `<form action="/api/forms/submit" method="post" data-litt-form="1">` +
        `<input type="hidden" name="deploymentId" value="dep_other">` +
        `<input name="email"></form>`,
    );
    const out = wirePublishedForms(html, DEP);
    expect(out).toContain('value="dep_other"');
    expect(out).not.toContain(`value="${DEP}"`);
  });

  it("fills a single-quoted empty deploymentId input", () => {
    const html = page(
      `<form action='/api/forms/submit' method='post' data-litt-form='1'>` +
        `<input type='hidden' name='deploymentId' value=''>` +
        `<input name='email'></form>`,
    );
    const out = wirePublishedForms(html, DEP);
    expect(out).toContain(`value="${DEP}"`);
    expect(out).not.toContain("value=''");
  });

  it("does not duplicate the upgrade script when the page already carries it", () => {
    const html = page(
      `<form action="/api/forms/submit" method="post" data-litt-form="1">` +
        `<input type="hidden" name="deploymentId" value=""><input name="email"></form>` +
        `<script>(function(){var f=document.querySelectorAll("form[data-litt-form]");})();</script>`,
    );
    const out = wirePublishedForms(html, DEP);
    expect(out.match(/querySelectorAll\("form\[data-litt-form\]"\)/g)).toHaveLength(1);
  });
});

describe("wirePublishedForms — free-hand forms (the FR-014 hole)", () => {
  it("wires a form that points at the platform endpoint but has no deploymentId input", () => {
    const html = page(
      `<form action="/api/forms/submit" method="post">` +
        `<input name="name"><input name="email"><textarea name="message"></textarea>` +
        `<button type="submit">Send</button></form>`,
    );
    const out = wirePublishedForms(html, DEP);
    expect(out).toContain('data-litt-form="1"');
    expect(out).toContain(`<input type="hidden" name="deploymentId" value="${DEP}">`);
    // Honeypot injected so the backend spam trap applies to this form too.
    expect(out).toContain('name="website"');
    expect(out).toContain('querySelectorAll("form[data-litt-form]")');
  });

  it("wires a form whose relative action 404s on a static snapshot", () => {
    const html = page(
      `<form action="/contact" method="post"><input name="email">` +
        `<textarea name="message"></textarea><button type="submit">Send</button></form>`,
    );
    const out = wirePublishedForms(html, DEP);
    expect(out).toContain('action="/api/forms/submit"');
    expect(out).not.toContain('action="/contact"');
    expect(out).toContain(`name="deploymentId" value="${DEP}"`);
  });

  it("wires a form with no action and no method at all", () => {
    const html = page(
      `<form><label>Email<input type="email" name="email"></label>` +
        `<label>Message<textarea name="message"></textarea></label>` +
        `<button type="submit">Request a quote</button></form>`,
    );
    const out = wirePublishedForms(html, DEP);
    expect(out).toContain('action="/api/forms/submit"');
    expect(out).toContain('method="post"');
    expect(out).toContain('data-litt-form="1"');
    expect(out).toContain(`name="deploymentId" value="${DEP}"`);
  });

  it("wires a form whose action is a placeholder hash", () => {
    const html = page(`<form action="#"><input name="email"><button type="submit">Send</button></form>`);
    const out = wirePublishedForms(html, DEP);
    expect(out).toContain('action="/api/forms/submit"');
    expect(out).toContain(`name="deploymentId" value="${DEP}"`);
  });

  it("wires every form on a multi-form page and injects the script once", () => {
    const html = page(
      `<form action="/quote" method="post"><input name="email"></form>` +
        `<form method="post"><input name="email"><textarea name="msg"></textarea></form>`,
    );
    const out = wirePublishedForms(html, DEP);
    expect(out.match(/data-litt-form="1"/g)).toHaveLength(2);
    expect(out.match(new RegExp(`name="deploymentId" value="${DEP}"`, "g"))).toHaveLength(2);
    expect(out.match(/querySelectorAll\("form\[data-litt-form\]"\)/g)).toHaveLength(1);
  });
});

describe("wirePublishedForms — forms that are never hijacked", () => {
  it("leaves a form with an absolute external action untouched", () => {
    const form = `<form action="https://formspree.io/f/abc123" method="post"><input name="email"></form>`;
    const out = wirePublishedForms(page(form), DEP);
    expect(out).toContain('action="https://formspree.io/f/abc123"');
    expect(out).not.toContain("deploymentId");
    expect(out).not.toContain('querySelectorAll("form[data-litt-form]")');
  });

  it("leaves a mailto form untouched", () => {
    const form = `<form action="mailto:shop@example.com" method="post"><input name="email"></form>`;
    const out = wirePublishedForms(page(form), DEP);
    expect(out).toContain('action="mailto:shop@example.com"');
    expect(out).not.toContain("deploymentId");
  });

  it("leaves a form with an explicit endpoint attribute untouched", () => {
    const form = `<form data-litt-form-endpoint="/api/custom" method="post"><input name="email"></form>`;
    const out = wirePublishedForms(page(form), DEP);
    expect(out).not.toContain('action="/api/forms/submit"');
    expect(out).not.toContain("deploymentId");
  });

  it("leaves a deliberate GET search form untouched", () => {
    const form = `<form action="/search" method="get"><input name="q"></form>`;
    const out = wirePublishedForms(page(form), DEP);
    expect(out).toContain('action="/search"');
    expect(out).not.toContain("deploymentId");
  });

  it("returns a page without forms byte-for-byte unchanged", () => {
    const html = page(`<p>Hello</p><img src="x.png">`);
    expect(wirePublishedForms(html, DEP)).toBe(html);
  });

  it("returns the page unchanged for an unusable deployment id", () => {
    const html = page(`<form method="post"><input name="email"></form>`);
    expect(wirePublishedForms(html, "")).toBe(html);
  });
});

describe("wirePublishedForms — competing page handlers (the live bypass)", () => {
  it("strips an inline onsubmit from a form it wires", () => {
    const html = page(
      `<form action="#" onsubmit="return saveLead(event)"><input name="name"><input name="email">` +
        `<button type="submit">Get My Free Quote</button></form>` +
        `<script>function saveLead(e){e.preventDefault();var leads=JSON.parse(localStorage.getItem('qa_roofing_leads')||'[]');leads.push(1);localStorage.setItem('qa_roofing_leads',JSON.stringify(leads));}</script>`,
    );
    const out = wirePublishedForms(html, DEP);
    expect(out).toContain('action="/api/forms/submit"');
    expect(out).toContain('data-litt-form="1"');
    expect(out).not.toContain("onsubmit");
    expect(out).toContain(`name="deploymentId" value="${DEP}"`);
  });

  it("strips an inline onclick from the submit control of a wired form only", () => {
    const html = page(
      `<form method="post"><input name="email">` +
        `<button type="submit" onclick="saveLead()">Send</button>` +
        `<button type="button" onclick="toggleFaq()">FAQ</button></form>`,
    );
    const out = wirePublishedForms(html, DEP);
    expect(out).not.toContain('onclick="saveLead()"');
    // Non-submit controls keep their handlers.
    expect(out).toContain('onclick="toggleFaq()"');
  });

  it("strips onclick from a button with no type (a default submit) in a wired form", () => {
    const html = page(
      `<form method="post"><input name="email"><button onclick="saveLead()">Send</button></form>`,
    );
    const out = wirePublishedForms(html, DEP);
    expect(out).not.toContain('onclick="saveLead()"');
  });

  it("binds the upgrade script at the document in the capture phase and stops the event", () => {
    const html = page(`<form method="post"><input name="email"></form>`);
    const out = wirePublishedForms(html, DEP);
    expect(out).toContain('document.addEventListener("submit"');
    expect(out).toContain("stopImmediatePropagation()");
    expect(out).toContain("},true);");
    // The marker still appears exactly once, so re-serving never duplicates it.
    expect(out.match(/querySelectorAll\("form\[data-litt-form\]"\)/g)).toHaveLength(1);
  });

  it("never strips handlers from a form it does not wire (owner's external endpoint)", () => {
    const form =
      `<form action="https://formspree.io/f/abc123" method="post" onsubmit="return validate()">` +
      `<input name="email"><button type="submit" onclick="track()">Send</button></form>`;
    const out = wirePublishedForms(page(form), DEP);
    expect(out).toContain('onsubmit="return validate()"');
    expect(out).toContain('onclick="track()"');
    expect(out).not.toContain("deploymentId");
  });
});
