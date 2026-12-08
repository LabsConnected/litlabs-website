/**
 * Request policy: exactly three endpoints, exact methods, no traversal, a
 * single allowed model by default.
 *
 * The upstream path is taken from this allowlist, never from the client, so a
 * request cannot be steered at another upstream destination.
 */

export const ROUTES = Object.freeze({
  "GET /api/tags": { kind: "tags", messages: false },
  "POST /api/chat": { kind: "inference", messages: true },
  "POST /api/generate": { kind: "inference", messages: false },
});

const ALLOWED_PATHS = new Set(["/api/tags", "/api/chat", "/api/generate"]);

/**
 * Rejects the request target before URL normalization can hide traversal.
 * `raw` is the untouched request target (e.g. "/api/../admin").
 */
export function evaluateRequest(method, raw) {
  const target = typeof raw === "string" && raw.length > 0 ? raw : "/";

  if (
    target.includes("..") ||
    /%2e/i.test(target) ||
    target.includes("\\") ||
    /%5c/i.test(target) ||
    /%2f/i.test(target) ||
    target.includes("//") ||
    target.includes("\0")
  ) {
    return { ok: false, status: 404, reason: "path_rejected" };
  }

  const path = target.split("?")[0].split("#")[0];
  const route = ROUTES[`${method} ${path}`];
  if (route) return { ok: true, route, path };

  if (ALLOWED_PATHS.has(path)) {
    return { ok: false, status: 405, reason: "method_not_allowed" };
  }
  return { ok: false, status: 404, reason: "endpoint_not_allowed" };
}

/**
 * Validates an inference body. The model must be an exact allowlist member;
 * `/api/chat` requires a non-empty `messages` array, `/api/generate` a prompt.
 */
export function validateInferenceBody(body, allowedModels, { requireMessages }) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, code: "body_not_object" };
  }

  const model = body.model;
  if (typeof model !== "string" || model.length === 0) return { ok: false, code: "model_required" };
  if (!allowedModels.includes(model)) return { ok: false, code: "model_not_allowed" };

  if (requireMessages) {
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return { ok: false, code: "messages_required" };
    }
    if (body.messages.length > 200) return { ok: false, code: "messages_too_many" };
    for (const message of body.messages) {
      if (!message || typeof message !== "object" || typeof message.role !== "string") {
        return { ok: false, code: "message_invalid" };
      }
    }
  } else {
    if (typeof body.prompt !== "string" || body.prompt.length === 0) {
      return { ok: false, code: "prompt_required" };
    }
    if (body.prompt.length > 200000) return { ok: false, code: "prompt_too_large" };
  }

  return { ok: true, model, stream: body.stream === true };
}
