/**
 * Form-delivery guard — validateFormDelivery + the form-delivery
 * publish gate.
 *
 * Pins the build-time half of the FR-014 bypass fix: a generated page
 * whose form captures submissions into the visitor's browser storage,
 * or whose script intercepts submission and sends it nowhere, fails
 * the publish gate instead of shipping a form that lies to visitors.
 * Legitimate delivery (platform forms, external endpoints, Netlify
 * forms, scripts that actually post) is never flagged.
 *
 * Run: npx vitest run src/lib/publish/form-delivery-guard.test.ts
 */

import { describe, it, expect } from "vitest";
import { validateFormDelivery } from "./form-delivery-guard";
import { listPublishGates, runPublishGates } from "./publish-gates";

/** The live failure shape (staging, 2026-12-05): saveLead + localStorage. */
const QA_PAGE = `<!DOCTYPE html><html><head><title>QA Test Roofing</title></head><body>
<h1>Request Free Inspection</h1>
<form id="quoteForm" action="#" onsubmit="return saveLead(event)">
  <label>Your Name<input type="text" name="name" required></label>
  <label>Phone Number<input type="tel" name="phone" required></label>
  <button type="submit">Get My Free Quote</button>
  <p id="formMsg"></p>
</form>
<script>
function saveLead(e){
  e.preventDefault();
  var leads=JSON.parse(localStorage.getItem('qa_roofing_leads')||'[]');
  leads.push({name:document.querySelector('[name=name]').value});
  localStorage.setItem('qa_roofing_leads',JSON.stringify(leads));
  document.getElementById('formMsg').textContent='Thank you! Your request has been saved to our Leads inbox.';
  return false;
}
</script>
</body></html>`;

const check = (content: string, path = "index.html") =>
  validateFormDelivery({ files: [{ path, content }] });

describe("validateFormDelivery — fake capture shapes", () => {
  it("flags the live bypass: localStorage lead capture with a fake inbox message", () => {
    const result = check(QA_PAGE);
    expect(result.ok).toBe(false);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0].section).toBe("Contact form");
    expect(result.violations[0].message).toContain("qa_roofing_leads");
    expect(result.violations[0].message).toContain("visitor's own web browser");
  });

  it("flags sessionStorage lead capture too", () => {
    const result = check(
      `<html><body><script>sessionStorage.setItem("site_enquiries", "[]");</script></body></html>`,
    );
    expect(result.ok).toBe(false);
    expect(result.violations[0].message).toContain("site_enquiries");
  });

  it("flags lead capture in a standalone script file", () => {
    const result = check(
      `function saveLead(d){var a=JSON.parse(localStorage.getItem('leads')||'[]');a.push(d);localStorage.setItem('leads',JSON.stringify(a));}`,
      "assets/app.js",
    );
    expect(result.ok).toBe(false);
  });

  it("flags an onsubmit-intercepted form whose page makes no network call", () => {
    const result = check(
      `<!DOCTYPE html><html><body>` +
        `<form action="#" onsubmit="return saveLead(event)"><input name="email"><button type="submit">Send</button><p id="msg"></p></form>` +
        `<script>function saveLead(e){e.preventDefault();document.getElementById('msg').textContent='Thanks!';return false;}</script>` +
        `</body></html>`,
    );
    expect(result.ok).toBe(false);
    expect(result.violations[0].message).toContain("go nowhere");
  });

  it("flags a submit-listener-intercepted form with no action and no network call", () => {
    const result = check(
      `<!DOCTYPE html><html><body>` +
        `<form id="c"><input name="email"><button type="submit">Send</button></form>` +
        `<script>document.getElementById('c').addEventListener('submit',function(e){e.preventDefault();alert('Thanks!');});</script>` +
        `</body></html>`,
    );
    expect(result.ok).toBe(false);
  });
});

describe("validateFormDelivery — legitimate delivery is never flagged", () => {
  it("passes a platform form with the platform submit script", () => {
    const result = check(
      `<!DOCTYPE html><html><body>` +
        `<form action="/api/forms/submit" method="post" data-litt-form="1">` +
        `<input type="hidden" name="deploymentId" value=""><input name="email"></form>` +
        `<script>fetch("/api/forms/submit",{method:"POST"});</script>` +
        `</body></html>`,
    );
    expect(result.ok).toBe(true);
  });

  it("passes a page that stores UI state (not leads) in localStorage", () => {
    const result = check(
      `<html><body><script>localStorage.setItem('theme','dark');localStorage.setItem('sidebar_open','1');</script></body></html>`,
    );
    expect(result.ok).toBe(true);
  });

  it("passes an external-endpoint form even with an onsubmit validator", () => {
    const result = check(
      `<html><body><form action="https://formspree.io/f/abc123" method="post" onsubmit="return validate()"><input name="email"></form>` +
        `<script>function validate(){return true;}</script></body></html>`,
    );
    expect(result.ok).toBe(true);
  });

  it("passes a data-netlify form", () => {
    const result = check(
      `<html><body><form name="contact" method="post" data-netlify="true"><input name="email"></form></body></html>`,
    );
    expect(result.ok).toBe(true);
  });

  it("passes a form whose custom handler actually posts to an endpoint", () => {
    const result = check(
      `<html><body><form id="c"><input name="email"><button type="submit">Send</button></form>` +
        `<script>document.getElementById('c').addEventListener('submit',function(e){e.preventDefault();fetch('/api/custom',{method:'POST'});});</script></body></html>`,
    );
    expect(result.ok).toBe(true);
  });

  it("passes a deliberate GET search form with a submit listener and no network call", () => {
    const result = check(
      `<html><body><form action="/search" method="get"><input name="q"></form>` +
        `<script>document.querySelector('form').addEventListener('submit',function(){});</script></body></html>`,
    );
    expect(result.ok).toBe(true);
  });

  it("passes a page with no forms and no scripts", () => {
    expect(check(`<html><body><p>Hello</p></body></html>`).ok).toBe(true);
  });
});

describe("form-delivery publish gate", () => {
  it("is registered as a default gate", () => {
    expect(listPublishGates()).toContain("form-delivery");
  });

  it("fails a publish carrying the live bypass shape", async () => {
    const result = await runPublishGates({
      files: [{ path: "index.html", content: QA_PAGE }],
      projectId: "proj_1",
      userId: "user_1",
    });
    expect(result.ok).toBe(false);
    expect(result.failedGates).toContain("form-delivery");
    expect(result.message).toContain("qa_roofing_leads");
  });

  it("passes a publish with a platform form", async () => {
    const result = await runPublishGates({
      files: [
        {
          path: "index.html",
          content:
            `<!DOCTYPE html><html><head><title>Shop</title></head><body>` +
            `<form action="/api/forms/submit" method="post" data-litt-form="1">` +
            `<input type="hidden" name="deploymentId" value=""><input name="email"></form>` +
            `</body></html>`,
        },
      ],
      projectId: "proj_1",
      userId: "user_1",
    });
    expect(result.ok).toBe(true);
    expect(result.failedGates).toEqual([]);
  });
});
