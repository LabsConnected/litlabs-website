import test from "node:test";
import assert from "node:assert/strict";
import { evaluateRequest, validateInferenceBody } from "../lib/policy.mjs";

const MODELS = ["litt-builder:8k"];

test("allows exactly the three bridge endpoints", () => {
  assert.equal(evaluateRequest("GET", "/api/tags").ok, true);
  assert.equal(evaluateRequest("POST", "/api/chat").ok, true);
  assert.equal(evaluateRequest("POST", "/api/generate").ok, true);
});

test("blocks other endpoints", () => {
  for (const path of ["/api/pull", "/api/delete", "/api/create", "/api/ps", "/", "/api/version"]) {
    const result = evaluateRequest("POST", path);
    assert.equal(result.ok, false, path);
    assert.equal(result.status, 404, path);
  }
});

test("blocks unauthorized methods on allowed paths", () => {
  for (const [method, path] of [
    ["POST", "/api/tags"],
    ["DELETE", "/api/tags"],
    ["GET", "/api/chat"],
    ["PUT", "/api/generate"],
    ["HEAD", "/api/tags"],
  ]) {
    const result = evaluateRequest(method, path);
    assert.equal(result.ok, false, `${method} ${path}`);
    assert.equal(result.status, 405, `${method} ${path}`);
  }
});

test("rejects path traversal and encoded traversal before normalization", () => {
  for (const path of [
    "/api/../api/tags",
    "/api/%2e%2e/admin",
    "/api/%2E%2E/api/chat",
    "/api//tags",
    "/api/%2fetc",
    "/api\\tags",
    "/api/tags%00",
  ]) {
    const result = evaluateRequest("GET", path);
    assert.equal(result.ok, false, path);
    assert.equal(result.status, 404, path);
  }
});

test("accepts a query string on an allowed endpoint but ignores it for routing", () => {
  const result = evaluateRequest("GET", "/api/tags?fresh=1");
  assert.equal(result.ok, true);
  assert.equal(result.path, "/api/tags");
});

test("read-only allowlist contains no model-mutating routes", () => {
  for (const method of ["POST", "DELETE"]) {
    for (const path of ["/api/pull", "/api/push", "/api/delete", "/api/create", "/api/copy"]) {
      assert.equal(evaluateRequest(method, path).ok, false);
    }
  }
});

test("model must be an exact allowlist member", () => {
  const ok = validateInferenceBody(
    { model: "litt-builder:8k", messages: [{ role: "user", content: "hi" }] },
    MODELS,
    { requireMessages: true },
  );
  assert.equal(ok.ok, true);

  for (const model of ["litt-builder:16k", "litt-coder:8k", "llama3:8b", "*", ""]) {
    const result = validateInferenceBody(
      { model, messages: [{ role: "user", content: "hi" }] },
      MODELS,
      { requireMessages: true },
    );
    assert.equal(result.ok, false, model);
    assert.equal(result.code, model === "" ? "model_required" : "model_not_allowed");
  }
});

test("chat requires a non-empty messages array", () => {
  assert.equal(
    validateInferenceBody({ model: "litt-builder:8k" }, MODELS, { requireMessages: true }).code,
    "messages_required",
  );
  assert.equal(
    validateInferenceBody({ model: "litt-builder:8k", messages: [] }, MODELS, {
      requireMessages: true,
    }).code,
    "messages_required",
  );
  assert.equal(
    validateInferenceBody({ model: "litt-builder:8k", messages: [{ content: "no role" }] }, MODELS, {
      requireMessages: true,
    }).code,
    "message_invalid",
  );
});

test("generate requires a prompt", () => {
  const result = validateInferenceBody({ model: "litt-builder:8k" }, MODELS, { requireMessages: false });
  assert.equal(result.code, "prompt_required");
});

test("rejects non-object bodies", () => {
  for (const body of [null, [], "string", 42]) {
    assert.equal(validateInferenceBody(body, MODELS, { requireMessages: false }).ok, false);
  }
});
