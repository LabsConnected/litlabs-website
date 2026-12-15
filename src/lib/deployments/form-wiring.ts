/**
 * Serve-time form wiring for published sites.
 *
 * The platform form backend (POST /api/forms/submit) already exists:
 * it resolves the deployment id to the site owner server-side, stores
 * the submission in the owner's lead inbox (business_leads), validates
 * every field, drops honeypot submissions and rate-limits per IP. The
 * deterministic generators (site-compose, the canvas export) already
 * render the exact platform form markup for it.
 *
 * Free-hand pages were the hole: a form the model wrote without the
 * exact platform convention — action="/api/forms/submit" but no hidden
 * deploymentId input, a relative action like "/contact" that 404s on a
 * static snapshot, or no action at all — reached the visitor unwired
 * and delivered nowhere, sometimes while passing the completeness
 * judge on the strength of its action attribute alone.
 *
 * This module closes that hole at serve time, where the real
 * deployment id is known. For every form in the served HTML that has
 * no working delivery target ON THIS HOST it normalizes the form to
 * the platform contract:
 *   - action="/api/forms/submit", method="post", data-litt-form="1"
 *   - a hidden deploymentId input carrying the served deployment's id
 *     (an empty one is filled; one already carrying a real id — the
 *     canvas publish pipeline bakes it in — is never overwritten)
 *   - the standard honeypot input, when the form lacks one
 * and it injects the platform submit upgrade script once per page when
 * a LiTT form is present but the page has no submit script of its own.
 * The script is honest: it shows success only after the backend
 * confirms the lead was stored, and a failure message otherwise.
 *
 * Ownership of the submit event is total, because a live build proved
 * anything less is bypassable: a model-written page carried its own
 * saveLead handler that stored the submission in the visitor's
 * localStorage and thanked the visitor for a lead that was never
 * delivered. So wiring a form also strips its inline `onsubmit` and
 * the inline `onclick` of its submit controls, and the upgrade script
 * listens for submit at the document in the CAPTURE phase and stops
 * the event there — before any handler the page itself registered
 * (inline or addEventListener) can run. Capture that never involves a
 * real form submit at all (a div dressed up as a form, a script that
 * renders the form at runtime) cannot be rewired by string surgery;
 * the form-delivery publish gate flags those builds before they ship.
 *
 * Never touched: forms with an absolute external action (the owner's
 * own endpoint), forms carrying an explicit endpoint attribute, and
 * deliberate GET forms (search/navigation). Stored artifacts and
 * exports are never modified — this runs only on the LiTT-hosted
 * serving path, so a Netlify export of the same project keeps the
 * Netlify Forms standard untouched.
 */

export const FORM_UPGRADE_SCRIPT = `<script>
(function(){
  function showStatus(form,msg){var el=form.querySelector("[data-litt-form-status]");
    if(!el){el=document.createElement("p");el.setAttribute("data-litt-form-status","1");form.appendChild(el);}
    el.textContent=msg;}
  var forms=document.querySelectorAll("form[data-litt-form]");
  if(!forms.length)return;
  document.addEventListener("submit",function(e){
    var form=e.target;
    if(!form||form.nodeName!=="FORM"||!form.hasAttribute("data-litt-form"))return;
    e.preventDefault();e.stopPropagation();e.stopImmediatePropagation();
      var idInput=form.querySelector('input[name="deploymentId"]');
      var deploymentId=(idInput&&idInput.value)||"";
      if(!deploymentId){showStatus(form,"This form connects automatically when the site is published.");return;}
      var data=new FormData(form);var fields={};
      data.forEach(function(v,k){if(k!=="deploymentId")fields[k]=String(v);});
      var payload={deploymentId:deploymentId,formName:form.getAttribute("data-litt-form-name")||null,
        page:window.location.pathname||null,fields:fields,website:fields["website"]||""};
      var btn=form.querySelector('[type="submit"]');
      if(btn)btn.setAttribute("disabled","disabled");
      showStatus(form,"Sending\\u2026");
      fetch(form.action,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)})
        .then(function(r){return r.json();})
        .then(function(res){
          if(btn)btn.removeAttribute("disabled");
          if(res&&res.ok){showStatus(form,"Thanks \\u2014 your request was sent. We\\u2019ll be in touch soon.");form.reset();}
          else{showStatus(form,"Something went wrong sending your request \\u2014 please call us instead.");}
        })
        .catch(function(){
          if(btn)btn.removeAttribute("disabled");
          showStatus(form,"Something went wrong sending your request \\u2014 please call us instead.");
        });
  },true);
})();
</script>`;

/** The platform form endpoint every wired form posts to. */
export const LITT_FORM_ACTION = "/api/forms/submit";

/** Standard honeypot input — bots fill it, the backend silently drops them. */
const HONEYPOT_INPUT =
  `<input type="text" name="website" value="" tabindex="-1" autocomplete="off" ` +
  `style="position:absolute;left:-9999px;opacity:0;height:0" aria-hidden="true">`;

const SCRIPT_MARKER = `querySelectorAll("form[data-litt-form]")`;

// ─── Attribute helpers ──────────────────────────────────────────────

function getAttr(tag: string, name: string): string | null {
  const re = new RegExp(
    `(?<![-\\w])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    "i",
  );
  const m = re.exec(tag);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? "";
}

function hasAttr(tag: string, name: string): boolean {
  return new RegExp(`(?<![-\\w])${name}(?=[\\s=>/])`, "i").test(tag);
}

function setAttr(tag: string, name: string, value: string): string {
  const re = new RegExp(
    `((?<![-\\w])${name}\\s*=\\s*)(?:"[^"]*"|'[^']*'|[^\\s>]+)`,
    "i",
  );
  if (re.test(tag)) return tag.replace(re, `$1"${value}"`);
  return insertAttr(tag, name, value);
}

function insertAttr(tag: string, name: string, value: string): string {
  if (tag.endsWith("/>")) return `${tag.slice(0, -2)} ${name}="${value}"/>`;
  return `${tag.slice(0, -1)} ${name}="${value}">`;
}

function removeAttr(tag: string, name: string): string {
  const withValue = new RegExp(
    `\\s+(?<![-\\w])${name}\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s>]+)`,
    "i",
  );
  const bare = new RegExp(`\\s+(?<![-\\w])${name}(?=[\\s/>])`, "i");
  return tag.replace(withValue, "").replace(bare, "");
}

// ─── Form body helpers ──────────────────────────────────────────────

interface InputMatch {
  tag: string;
  index: number;
}

function findInput(body: string, name: string): InputMatch | null {
  const re = /<input\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    if ((getAttr(m[0], "name") ?? "").toLowerCase() === name.toLowerCase()) {
      return { tag: m[0], index: m.index };
    }
  }
  return null;
}

/**
 * Remove inline `onclick` handlers from the submit controls of a form
 * being wired. A click handler on the submit button is the other half
 * of the fake-capture pattern: it runs before the submit event exists,
 * so it can stash the lead in localStorage and print a success message
 * while the platform never sees the submission. Non-submit controls
 * (type="button" toggles, steppers, FAQ buttons) keep their handlers —
 * only the controls that submit the form are taken over.
 */
function stripSubmitControlHandlers(body: string): string {
  return body.replace(/<(button|input)\b[^>]*>/gi, (tag, kind: string) => {
    const type = getAttr(tag, "type")?.toLowerCase() ?? null;
    const isSubmit =
      kind.toLowerCase() === "input"
        ? type === "submit" || type === "image"
        : type === null || type === "submit";
    if (!isSubmit) return tag;
    return removeAttr(tag, "onclick");
  });
}

// ─── Wiring ─────────────────────────────────────────────────────────

interface WiredForm {
  tag: string;
  body: string;
  isLittForm: boolean;
}

function wireForm(tag: string, body: string, deploymentId: string): WiredForm {
  const marked = hasAttr(tag, "data-litt-form");
  const method = getAttr(tag, "method")?.toLowerCase() ?? null;
  const action = getAttr(tag, "action");

  // Deliberate GET forms are search/navigation, not lead capture.
  if (method === "get") return { tag, body, isLittForm: marked };
  // The owner's own external endpoint (or an endpoint attribute their
  // tooling reads) is a configured delivery target — never hijack it.
  if (action && (/^(https?:)?\/\//i.test(action) || /^(mailto|tel):/i.test(action))) {
    return { tag, body, isLittForm: marked };
  }
  if (hasAttr(tag, "data-litt-form-endpoint") || hasAttr(tag, "data-form-endpoint")) {
    return { tag, body, isLittForm: marked };
  }

  let newTag = setAttr(tag, "action", LITT_FORM_ACTION);
  newTag = setAttr(newTag, "method", "post");
  if (!marked) newTag = insertAttr(newTag, "data-litt-form", "1");
  // The platform owns submission for a wired form. A leftover inline
  // onsubmit is a competing handler: it can "save" the lead somewhere
  // the owner never sees (localStorage) and print a success message the
  // backend never confirmed — the exact fake-capture pattern this
  // wiring exists to close. Strip it; the upgrade script's
  // capture-phase listener is the only submit handler a wired form has.
  newTag = removeAttr(newTag, "onsubmit");

  let prefix = "";
  const idInput = findInput(body, "deploymentId");
  if (idInput) {
    // Fill an empty id; a form already carrying a real id (the canvas
    // publish pipeline bakes one in) keeps it — never overwrite.
    if (!getAttr(idInput.tag, "value")) {
      body =
        body.slice(0, idInput.index) +
        setAttr(idInput.tag, "value", deploymentId) +
        body.slice(idInput.index + idInput.tag.length);
    }
  } else {
    prefix += `<input type="hidden" name="deploymentId" value="${deploymentId}">`;
  }
  if (!findInput(body, "website")) prefix += HONEYPOT_INPUT;

  body = stripSubmitControlHandlers(body);

  return { tag: newTag, body: prefix + body, isLittForm: true };
}

/**
 * Wire every undeliverable form in a served HTML page to the platform
 * form backend and inject the inline submit upgrade script once when
 * the page carries a LiTT form but no submit script of its own.
 * Pages without forms are returned unchanged.
 */
export function wirePublishedForms(html: string, deploymentId: string): string {
  // The id comes from the resolved deployment record (validated by the
  // calling route); strip attribute-breaking characters defensively.
  const safeId = deploymentId.replace(/["<>]/g, "");
  if (!safeId) return html;

  const formOpenRe = /<form\b[^>]*>/gi;
  let out = "";
  let cursor = 0;
  let anyLittForm = false;
  let m: RegExpExecArray | null;
  while ((m = formOpenRe.exec(html)) !== null) {
    const tagStart = m.index;
    const tagEnd = tagStart + m[0].length;
    const closeIdx = html.toLowerCase().indexOf("</form", tagEnd);
    const bodyEnd = closeIdx === -1 ? html.length : closeIdx;
    const wired = wireForm(m[0], html.slice(tagEnd, bodyEnd), safeId);
    out += html.slice(cursor, tagStart) + wired.tag + wired.body;
    if (wired.isLittForm) anyLittForm = true;
    cursor = bodyEnd;
    formOpenRe.lastIndex = bodyEnd;
  }
  out += html.slice(cursor);

  if (anyLittForm && !out.includes(SCRIPT_MARKER)) {
    if (/<\/body\s*>/i.test(out)) {
      out = out.replace(/<\/body\s*>/i, `${FORM_UPGRADE_SCRIPT}</body>`);
    } else {
      out += FORM_UPGRADE_SCRIPT;
    }
  }
  return out;
}
